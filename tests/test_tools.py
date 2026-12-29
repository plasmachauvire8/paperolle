import io
import json
import random
import tempfile
import zipfile
from urllib.parse import unquote

import pikepdf
import pypdfium2
import pytest
from conftest import make_image, make_pdf
from PIL import Image

from paperolle.jobs import UserError, parse_ranges


def pdf_of(r):
    assert r.status_code == 200, r.text
    return pikepdf.open(io.BytesIO(r.content))


def info(r):
    return json.loads(unquote(r.headers["x-result"]))


def texts(data: bytes):
    doc = pypdfium2.PdfDocument(data)
    return [p.get_textpage().get_text_range().strip() for p in doc]


def render(data: bytes, page=0) -> Image.Image:
    return pypdfium2.PdfDocument(data)[page].render(scale=1).to_pil().convert("RGB")


def reddish(im):
    """Boîte englobante des pixels rouges."""
    r, g, _ = im.split()
    mask = Image.merge("RGB", (r, g, g)).convert("RGB")
    points = [(x, y) for x in range(im.width) for y in range(im.height)
              if mask.getpixel((x, y))[0] > 200 and mask.getpixel((x, y))[1] < 90]
    xs, ys = [p[0] for p in points], [p[1] for p in points]
    return min(xs), min(ys), max(xs) + 1, max(ys) + 1


def test_ranges():
    assert parse_ranges("1-3, 5 ; 8-", 10) == [(1, 3), (5, 5), (8, 10)]
    for bad in ("", "0", "4-2", "11", "a", "--", "1-11"):
        with pytest.raises(UserError):
            parse_ranges(bad, 10)


def test_merge_mixed_with_rotation(tool):
    r = tool("merge", [("a.pdf", make_pdf(2)), ("b.png", make_image()), ("c.txt", "Été €".encode())],
             rotations=[0, 90, 0], name="../dossier")
    pdf = pdf_of(r)
    assert [int(p.obj.get("/Rotate", 0)) for p in pdf.pages] == [0, 0, 90, 0]
    assert "Été €" in texts(r.content)[3]
    assert info(r)["filename"] == "dossier.pdf"


def test_exif_orientation(tool):
    exif = Image.Exif()
    exif[274] = 6
    r = tool("convert", [("p.jpg", make_image("JPEG", (300, 200), exif=exif))], page_mode="image")
    im = render(r.content)
    assert im.height > im.width


@pytest.mark.parametrize("name,data", [
    ("a.png", make_image(color="#ff000080")), ("a.webp", make_image("WEBP")), ("a.bmp", make_image("BMP")),
    ("a.gif", make_image("GIF")), ("a.tiff", make_image("TIFF")), ("a.avif", make_image("AVIF")),
    ("a.txt", b"bonjour"), ("a.py", b"print(1)"), ("sansextension", "accentué".encode("cp1252")),
])
def test_convert(tool, name, data):
    r = tool("convert", [(name, data)])
    assert len(pdf_of(r).pages) == 1
    assert info(r)["filename"].endswith(".pdf")


def test_convert_16_bits(tool):
    im = Image.new("I;16", (50, 50), 30000)
    im.putpixel((0, 0), 60000)
    buf = io.BytesIO()
    im.save(buf, "PNG")
    pdf_of(tool("convert", [("a.png", buf.getvalue())]))


def huge(fmt, mode="RGB", size=(16384, 12288), **save):
    """Photo de 201 mégapixels : moitié gauche rouge, moitié droite blanche."""
    red, white = {"RGB": ((255, 0, 0), (255, 255, 255)), "RGBA": ((255, 0, 0, 255), (0, 0, 0, 0))}[mode]
    im = Image.new(mode, size, white)
    im.paste(red, (0, 0, size[0] // 2, size[1]))
    buf = io.BytesIO()
    im.save(buf, fmt, **save)
    return buf.getvalue()


def test_huge_photos_are_reduced(tool):
    exif = Image.Exif()
    exif[274] = 6
    r = tool("merge", [("a.jpg", huge("JPEG")), ("b.jpg", huge("JPEG", exif=exif)),
                       ("c.png", huge("PNG", "RGBA", compress_level=1))])
    pdf = pdf_of(r)
    assert len(pdf.pages) == 3
    for page in pdf.pages:
        image = next(iter(page.get_images().values()))
        assert int(image.Width) * int(image.Height) <= 100_000_000
    # Bandes recollées sans décalage, transparence sur blanc, orientation appliquée.
    for n in (0, 2):
        x0, y0, x1, y1 = reddish(render(r.content, n))
        assert abs((x1 - x0) - (595 - 48) * 4 / 3 / 2) < 3 and abs((y1 - y0) - (595 - 48)) < 3
    x0, y0, x1, y1 = reddish(render(r.content, 1))
    assert (x1 - x0) > (y1 - y0) * 1.3 and y0 < 100


def test_huge_photo_keeps_its_page_size(tool):
    r = tool("convert", [("a.jpg", huge("JPEG", dpi=(600, 600)))], page_mode="image")
    pdf = pdf_of(r)
    assert abs(float(pdf.pages[0].mediabox[2]) - 16384 * 72 / 600) < 1


def test_convert_many_gives_zip_with_unique_names(tool):
    r = tool("convert", [("a.png", make_image()), ("a.gif", make_image("GIF"))])
    assert zipfile.ZipFile(io.BytesIO(r.content)).namelist() == ["a.pdf", "a (2).pdf"]


@pytest.mark.parametrize("name,data", [
    ("a.bin", b"\x00\x01\x02" * 50), ("a.pdf", b"%PDF-1.4 casse"), ("a.png", b"rien"), ("vide.txt", b"")])
def test_bad_files_give_clear_error(tool, name, data):
    r = tool("convert", [(name, data)])
    assert r.status_code == 422 and r.json()["error"]


def test_encrypted_pdf(tool):
    buf = io.BytesIO()
    pikepdf.open(io.BytesIO(make_pdf())).save(buf, encryption=pikepdf.Encryption(owner="a", user="b"))
    r = tool("split", [("a.pdf", buf.getvalue())], ranges="1")
    assert r.status_code == 422 and "mot de passe" in r.json()["error"]


def test_split(tool):
    src = [("doc.pdf", make_pdf(5))]
    r = tool("split", src, mode="ranges", ranges="1-2, 5")
    z = zipfile.ZipFile(io.BytesIO(r.content))
    assert z.namelist() == ["doc - p1-2.pdf", "doc - p5.pdf"]
    assert texts(z.read("doc - p5.pdf")) == ["Page 5"]
    r = tool("split", src, mode="every", every=2)
    assert info(r)["files"] == 3
    r = tool("split", src, mode="extract", ranges="4, 1-2")
    assert texts(r.content) == ["Page 4", "Page 1", "Page 2"]


def test_compress(tool):
    rng = random.Random(1)
    noise = Image.frombytes("RGB", (300, 400), rng.randbytes(360000)).resize((2400, 3200), Image.BICUBIC)
    buf = io.BytesIO()
    noise.save(buf, "PDF", resolution=200, quality=95)
    sizes = {}
    for level in ("light", "medium", "strong"):
        r = tool("compress", [("scan.pdf", buf.getvalue())], level=level)
        assert len(pdf_of(r).pages) == 1
        sizes[level] = info(r)["after"]
        assert sizes[level] == len(r.content)
    assert sizes["strong"] < sizes["medium"] < sizes["light"] < len(buf.getvalue())
    small = tool("compress", [("s.pdf", make_pdf(1))])
    assert info(small)["after"] <= info(small)["before"]


@pytest.mark.parametrize("own,extra", [(0, 0), (90, 0), (0, 90), (90, 180), (270, 90)])
def test_edit_places_items_in_unrotated_space(tool, own, extra):
    # Page recadrée et déjà tournée : le rectangle doit tomber au même endroit du contenu.
    pdf = pikepdf.open(io.BytesIO(make_pdf(1)))
    pdf.pages[0].obj.CropBox = pikepdf.Array([20, 30, 380, 580])
    pdf.pages[0].obj.Rotate = own
    buf = io.BytesIO()
    pdf.save(buf)
    r = tool("edit", [("a.pdf", buf.getvalue()), ("s.png", make_image())],
             pages=[{"index": 0, "rotate": extra,
                     "items": [{"type": "image", "file": 1, "x": 40, "y": 70, "w": 60, "h": 40}]}])
    result = pdf_of(r)
    assert int(result.pages[0].obj.Rotate) == (own + extra) % 360
    result.pages[0].obj.Rotate = 0
    out = io.BytesIO()
    result.save(out)
    im = render(out.getvalue())
    assert im.size == (360, 550)
    assert all(abs(a - b) <= 1 for a, b in zip(reddish(im), (40, 70, 100, 110)))


def test_edit_text_and_angle(tool):
    r = tool("edit", [("a.pdf", make_pdf(1)), ("s.png", make_image())], pages=[{"index": 0, "items": [
        {"type": "text", "x": 100, "y": 200, "w": 80, "h": 48, "text": "Élan €\nдва 你", "size": 20,
         "font": "hand", "color": "#112233"},
        {"type": "image", "file": 1, "x": 100, "y": 300, "w": 60, "h": 40, "angle": 90}]}])
    text = texts(pdf_of(r) and r.content)[0]
    assert "Élan €" in text and "два ?" in text
    assert all(abs(a - b) <= 1 for a, b in zip(reddish(render(r.content)), (110, 290, 150, 350)))


def test_edit_reorder_and_delete(tool):
    r = tool("edit", [("a.pdf", make_pdf(3))], pages=[{"index": 2, "rotate": 90}, {"index": 0}])
    assert texts(r.content) == ["Page 3", "Page 1"]
    pdf = pdf_of(r)
    assert int(pdf.pages[0].obj.Rotate) == 90


@pytest.mark.parametrize("pages", [
    [], [{"index": 9}], [{"index": 0}, {"index": 0}], [{"index": 0, "rotate": 45}],
    [{"index": 0, "items": [{"type": "image", "file": 0, "x": 0, "y": 0, "w": 5, "h": 5}]}],
    [{"index": 0, "items": [{"type": "text", "x": "nan", "y": 0, "w": 5, "h": 5}]}],
])
def test_edit_rejects_bad_plans(tool, pages):
    assert tool("edit", [("a.pdf", make_pdf(1))], pages=pages).status_code == 422


def test_nothing_left_on_disk(tool, tmp_path, monkeypatch):
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    assert tool("split", [("a.pdf", make_pdf())], ranges="1").status_code == 200
    assert tool("split", [("a.pdf", make_pdf())], ranges="99").status_code == 422
    assert not list(tmp_path.glob("ppl-*"))
