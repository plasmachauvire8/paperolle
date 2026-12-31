"""Outils exécutés dans le navigateur (local.js) : fichiers valides, et rien des pages retirées n'y survit."""
import io
import json
import shutil
import subprocess
import zipfile
from pathlib import Path

import pikepdf
import pypdfium2
import pytest
from PIL import Image
from reportlab.pdfgen import canvas

NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(not NODE, reason="Node.js absent")


def source(pages: int) -> bytes:
    """Chaque page a un texte, un champ rempli et un lien vers la dernière."""
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(400, 600))
    for i in range(1, pages + 1):
        c.bookmarkPage(f"p{i}")
        c.drawString(50, 500, f"SECRET{i}")
        c.linkAbsolute("fin", f"p{pages}", (50, 480, 200, 520))
        c.acroForm.textfield(name=f"champ{i}", value=f"VALEUR{i}", x=50, y=300, width=150, height=20)
        c.showPage()
    c.save()
    return buf.getvalue()


@pytest.fixture
def local(tmp_path):
    (tmp_path / "a.pdf").write_bytes(source(5))

    def run(*tasks):
        done = subprocess.run([NODE, str(Path(__file__).with_name("local.mjs")), str(tmp_path), json.dumps(tasks)],
                              capture_output=True, encoding="utf-8", timeout=60)
        assert done.returncode == 0, done.stderr
        return [r | {"data": (tmp_path / f"sortie-{i}").read_bytes()} if "name" in r else r
                for i, r in enumerate(json.loads(done.stdout))]
    run.folder = tmp_path
    return run


def texts(data: bytes) -> list[str]:
    return [page.get_textpage().get_text_range() for page in pypdfium2.PdfDocument(data)]


def content(data: bytes) -> bytes:
    """Tout ce que contient le fichier, décompressé."""
    with pikepdf.open(io.BytesIO(data)) as pdf:
        assert pdf.check_pdf_syntax() == []
        raw = b""
        for obj in pdf.objects:
            if isinstance(obj, pikepdf.Stream) and obj.get("/Subtype") != "/Image" and "/Length1" not in obj:
                raw += obj.read_bytes()
            raw += obj.unparse()
        return raw


def secrets_in(data: bytes) -> list[int]:
    raw = content(data)
    return [i for i in range(1, 6) if f"SECRET{i}".encode() in raw or f"VALEUR{i}".encode() in raw]


def item(**changes):
    return {"type": "text", "x": 40, "y": 100, "w": 200, "h": 40, "size": 14, "font": "sans", "color": "#112233", "angle": 0,
            "text": "Élève à Noël, œuvre à 12 €"} | changes


def test_edit(local):
    pages = [{"index": i, "rotate": 90 if i == 1 else 0, "items": []} for i in range(5)]
    pages[0]["items"] = [item(), item(y=200, font="hand", angle=30), item(y=260, font="mono", text="Ω 日")]
    moved = [pages[3], pages[0]]
    kept, less = local({"op": "edit", "file": "a.pdf", "pages": pages}, {"op": "edit", "file": "a.pdf", "pages": moved})
    assert kept["name"] == "a - modifié.pdf"
    first = texts(kept["data"])[0]
    assert first.count("Élève à Noël, œuvre à 12 €") == 2 and "Ω" in first and "?" in first
    assert secrets_in(kept["data"]) == [1, 2, 3, 4, 5]
    with pikepdf.open(io.BytesIO(kept["data"])) as pdf:
        assert [p.rotation for p in pdf.pages] == [0, 90, 0, 0, 0]
    # Pages retirées : ni leur texte, ni la valeur de leurs champs ne restent dans le fichier.
    assert ["SECRET4" in t for t in texts(less["data"])] == [True, False]
    assert secrets_in(less["data"]) == [1, 4]


def test_split(local):
    one, repeated, parts, bad, outside = local(
        {"op": "split", "file": "a.pdf", "mode": "extract", "ranges": "2"},
        {"op": "split", "file": "a.pdf", "mode": "extract", "ranges": "4, 1-2, 1"},
        {"op": "split", "file": "a.pdf", "mode": "ranges", "ranges": "1-2, 5-, 5"},
        {"op": "split", "file": "a.pdf", "mode": "ranges", "ranges": "un"},
        {"op": "split", "file": "a.pdf", "mode": "ranges", "ranges": "4-9"})
    assert one["name"] == "a - extrait.pdf" and secrets_in(one["data"]) == [2]  # le lien n'embarque pas la page 5
    assert [t.strip()[:7] for t in texts(repeated["data"])] == ["SECRET4", "SECRET1", "SECRET2", "SECRET1"]
    with zipfile.ZipFile(io.BytesIO(parts["data"])) as z:
        assert z.testzip() is None
        assert z.namelist() == ["a - p1-2.pdf", "a - p5.pdf", "a - p5 (2).pdf"]
        assert secrets_in(z.read("a - p1-2.pdf")) == [1, 2]
    assert parts["name"] == "a - découpe.zip"
    assert bad["user"] and "invalide" in bad["error"] and outside["user"] and "5 pages" in outside["error"]


def test_merge(local):
    exif = Image.Exif()
    exif[274], exif[0x010F] = 6, "APPAREIL"
    Image.new("RGB", (300, 200), "red").save(local.folder / "photo.jpg", exif=exif, dpi=(150, 150))
    a4, native = local({"op": "merge", "files": ["a.pdf", "photo.jpg"], "turns": [0, 90], "name": "tout.pdf"},
                       {"op": "image", "file": "photo.jpg", "mode": "image"})
    assert a4["name"] == "tout.pdf" and secrets_in(a4["data"]) == [1, 2, 3, 4, 5]
    assert b"APPAREIL" not in content(a4["data"]) + a4["data"]  # métadonnées de la photo retirées
    with pikepdf.open(io.BytesIO(a4["data"])) as pdf:
        assert [p.rotation for p in pdf.pages] == [0] * 5 + [180]
        assert len(pdf.Root.AcroForm.Fields) == 5
    with pikepdf.open(io.BytesIO(native["data"])) as pdf:
        assert [round(float(v)) for v in pdf.pages[0].mediabox] == [0, 0, 144, 96] and pdf.pages[0].rotation == 90


def test_protected(local):
    with pikepdf.open(local.folder / "a.pdf") as pdf:
        pdf.save(local.folder / "libre.pdf", encryption=pikepdf.Encryption(owner="x", user=""))
        pdf.save(local.folder / "ferme.pdf", encryption=pikepdf.Encryption(owner="x", user="y"))
    task = {"op": "split", "mode": "extract", "ranges": "2"}
    free, closed = local(task | {"file": "libre.pdf"}, task | {"file": "ferme.pdf"})
    assert secrets_in(free["data"]) == [2] and "SECRET2" in texts(free["data"])[0]
    assert closed["user"] and "mot de passe" in closed["error"]
