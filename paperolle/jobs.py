"""Opérations sur les fichiers, exécutées dans un sous-processus jetable.

Usage : python -m paperolle.jobs <dossier>
Le dossier contient job.json et in/0, in/1... ; on y écrit out/<fichier> et result.json.
"""
import csv
import email
import email.policy
import html
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

import pikepdf
from pikepdf import Name
from PIL import Image, ImageOps
from reportlab.lib.colors import HexColor
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

FONT_DIR = Path(__file__).parent / "fonts"
FONTS = {"sans": "LiberationSans-Regular", "bold": "LiberationSans-Bold", "serif": "Tinos-Regular",
         "mono": "Cousine-Regular", "hand": "Caveat-Regular"}
# Métriques imposées aussi au navigateur (style.css) pour un placement identique.
LINE_HEIGHT, BASELINE = 1.2, 0.925
A4 = (595.276, 841.89)

IMAGE_EXT = {"png", "jpg", "jpeg", "jfif", "gif", "bmp", "tif", "tiff", "webp", "heic", "heif", "avif", "ico", "ppm", "tga"}
OFFICE_EXT = {
    "doc", "docx", "docm", "dot", "dotx", "odt", "ott", "fodt", "rtf", "wps", "wpd", "pages",
    "xls", "xlsx", "xlsm", "xlsb", "xltx", "ods", "ots", "fods", "csv", "tsv", "numbers",
    "ppt", "pptx", "pptm", "pps", "ppsx", "potx", "odp", "otp", "fodp", "key",
    "odg", "fodg", "vsd", "vsdx", "pub", "svg", "wmf", "emf", "html", "htm", "xhtml",
}

# Au-delà, une image est réduite au lieu d'être refusée (voir load_image) : la limite de Pillow
# est remplacée par un contrôle de la mémoire nécessaire.
Image.MAX_IMAGE_PIXELS = None
MAX_PIXELS = 100_000_000


class UserError(Exception):
    """Erreur affichée telle quelle à l'utilisateur."""


# --- Aides -----------------------------------------------------------------
def number(value, low: float, high: float) -> float:
    try:
        value = float(value)
    except (TypeError, ValueError):
        raise UserError("Valeur numérique invalide.") from None
    if not math.isfinite(value) or not low <= value <= high:
        raise UserError("Valeur numérique hors limites.")
    return value


def quarter_turn(value) -> int:
    value = int(number(value or 0, -3600, 3600))
    if value % 90:
        raise UserError("Rotation invalide.")
    return value % 360


def extension(name: str) -> str:
    return name.rsplit(".", 1)[-1].lower() if "." in name else ""


def stem(name: str) -> str:
    name = re.split(r"[\\/]", name)[-1]
    name = re.sub(r'[\x00-\x1f<>:"|?*]', "", name.rsplit(".", 1)[0] if "." in name else name).strip(" .")
    return name[:120] or "document"


def is_pdf(path: Path) -> bool:
    with open(path, "rb") as f:
        return b"%PDF-" in f.read(1024)


def open_pdf(path: Path, max_pages: int) -> pikepdf.Pdf:
    try:
        pdf = pikepdf.open(path)
    except pikepdf.PasswordError:
        raise UserError("Ce PDF est protégé par un mot de passe : retirez-le d'abord.") from None
    except pikepdf.PdfError:
        raise UserError("Ce PDF est illisible.") from None
    if not len(pdf.pages):
        raise UserError("Ce PDF ne contient aucune page.")
    if len(pdf.pages) > max_pages:
        raise UserError(f"Trop de pages ({max_pages} maximum).")
    return pdf


def qpdf(*args) -> None:
    """qpdf recopie aussi les champs de formulaire, contrairement à une copie page à page."""
    job = pikepdf.Job(["pikepdf", "--warning-exit-0", "--object-streams=generate", *map(str, args)])
    job.run()


class Context:
    def __init__(self, work: Path):
        self.work = work
        job = json.loads((work / "job.json").read_text(encoding="utf-8"))
        self.op, self.params, self.names = job["op"], job["params"], job["names"]
        self.max_pages, self.memory_mb = job["max_pages"], job["memory_mb"]
        self.files = [work / "in" / str(i) for i in range(len(self.names))]
        self.out = work / "out"
        self.out.mkdir(exist_ok=True)
        self._tmp = 0

    def tmp(self, suffix=".pdf") -> Path:
        self._tmp += 1
        return self.work / f"tmp{self._tmp}{suffix}"

    def pdf_input(self, index: int = 0) -> Path:
        if index >= len(self.files):
            raise UserError("Aucun fichier reçu.")
        if not is_pdf(self.files[index]):
            raise UserError(f"« {self.names[index]} » n'est pas un PDF.")
        return self.files[index]

    def deliver(self, outputs: list[tuple[str, Path]], archive: str, **info) -> dict:
        """Un fichier : livré tel quel. Plusieurs : dans un ZIP."""
        if len(outputs) == 1:
            name, path = outputs[0]
            shutil.move(path, self.out / "result.pdf")
            return {"file": "result.pdf", "filename": name, "media": "application/pdf", **info}
        used = set()
        with zipfile.ZipFile(self.out / "result.zip", "w", zipfile.ZIP_STORED) as z:
            for name, path in outputs:
                base, n = name, 1
                while name.lower() in used:
                    n += 1
                    name = f"{base[:-4]} ({n}).pdf"
                used.add(name.lower())
                z.write(path, name)
        return {"file": "result.zip", "filename": archive, "media": "application/zip", **info}


# --- Conversion ------------------------------------------------------------
def to_pdf(ctx: Context, index: int, page_mode: str = "a4") -> Path:
    path, name = ctx.files[index], ctx.names[index]
    ext = extension(name)
    if not path.stat().st_size:
        raise UserError(f"« {name} » est vide.")
    if is_pdf(path):
        open_pdf(path, ctx.max_pages).close()
        return path
    try:
        if ext in IMAGE_EXT:
            return image_to_pdf(ctx, path, page_mode)
        if ext in OFFICE_EXT:
            return office_to_pdf(ctx, path, ext)
        if ext in ("md", "markdown"):
            import markdown
            body = markdown.markdown(read_text(path), extensions=["tables", "fenced_code"])
            return html_to_pdf(ctx, body)
        if ext == "eml":
            return html_to_pdf(ctx, eml_to_html(path))
        return text_to_pdf(ctx, read_text(path))
    except UserError as e:
        raise UserError(f"« {name} » : {e}") from None


def image_to_pdf(ctx: Context, path: Path, page_mode: str) -> Path:
    import pillow_heif
    pillow_heif.register_heif_opener()
    out = ctx.tmp()
    c, turns = None, []
    try:
        with Image.open(path) as im:
            # Un TIFF peut contenir plusieurs pages ; une animation donne sa première image.
            frames = getattr(im, "n_frames", 1) if im.format == "TIFF" else 1
            if frames > ctx.max_pages:
                raise UserError(f"Trop de pages ({ctx.max_pages} maximum).")
            for n in range(frames):
                im.seek(n)
                orientation = im.getexif().get(274, 1)
                # JPEG intégré sans réencodage : l'orientation passe par la rotation de la page.
                huge, longest = im.width * im.height > MAX_PIXELS, max(im.size)
                dpi = im.info.get("dpi", (96, 96))[0]
                if not huge and im.format == "JPEG" and im.mode in ("RGB", "L") and orientation in (1, 3, 6, 8):
                    src, turn = path, {1: 0, 3: 180, 6: 90, 8: 270}[orientation]
                else:
                    src, turn = flatten(ImageOps.exif_transpose(load_image(ctx, im))), 0
                w, h = im.size if src is path else src.size
                if page_mode == "image":
                    dpi = float(dpi) if 50 <= float(dpi) <= 1200 else 96
                    dpi *= max(w, h) / longest  # image réduite : la page garde sa taille
                    pw, ph = w * 72 / dpi, h * 72 / dpi
                    shrink = min(1, 14400 / max(pw, ph))
                    pw, ph, margin = pw * shrink, ph * shrink, 0
                else:
                    pw, ph = A4 if h >= w else A4[::-1]
                    margin = 24
                scale = min((pw - 2 * margin) / w, (ph - 2 * margin) / h)
                if page_mode != "image":
                    scale = min(scale, 1)  # 72 ppp au minimum : ne pas agrandir une petite image
                c = c or canvas.Canvas(str(out))
                c.setPageSize((pw, ph))
                if src is path:
                    src = str(jpeg_copy(ctx, path))
                elif huge:
                    small, src = src, str(ctx.tmp(".jpg"))
                    small.save(src, "JPEG", quality=90)
                else:
                    from reportlab.lib.utils import ImageReader
                    src = ImageReader(src)
                c.drawImage(src,
                            (pw - w * scale) / 2, (ph - h * scale) / 2, w * scale, h * scale)
                c.showPage()
                turns.append(turn)
        c.save()
    except MemoryError:
        raise UserError("image trop grande pour la mémoire du serveur.") from None
    except (OSError, SyntaxError, ValueError):
        raise UserError("image illisible.") from None
    if any(turns):
        with pikepdf.open(out, allow_overwriting_input=True) as pdf:
            for page, turn in zip(pdf.pages, turns):
                page.obj.Rotate = turn
            pdf.save(out)
    return out


def jpeg_copy(ctx: Context, path: Path) -> Path:
    """reportlab reconnaît un JPEG à son extension."""
    copy = ctx.tmp(".jpg")
    shutil.copyfile(path, copy)
    return copy


def load_image(ctx: Context, im: Image.Image, limit: int = MAX_PIXELS) -> Image.Image:
    """Image prête à l'emploi, ramenée sous `limit` pixels si elle les dépasse."""
    if im.width * im.height <= limit:
        return im
    orientation = im.getexif().get(274, 1)
    factor = math.ceil(math.sqrt(im.width * im.height / limit))
    # Un JPEG se décode directement en plus petit ; sans effet sur les autres formats.
    im.draft(None, (im.width // factor, im.height // factor))
    if im.width * im.height * 4 > ctx.memory_mb * 1024 * 1024 * 0.6:
        raise MemoryError
    factor = math.ceil(math.sqrt(im.width * im.height / limit))
    if factor == 1:
        return im
    # Par bandes : la conversion d'une image entière doublerait la mémoire utilisée.
    small, step = None, factor * 256
    for top in range(0, im.height, step):
        band = im.crop((0, top, im.width, min(top + step, im.height)))
        if band.mode in ("RGBA", "LA", "PA") or "transparency" in band.info:
            band = band.convert("RGBA")
        elif band.mode.startswith("I;16"):
            band = band.convert("I")
        elif band.mode in ("1", "P"):
            band = band.convert("L" if band.mode == "1" else "RGB")
        band = band.reduce(factor)
        if small is None:
            small = Image.new(band.mode, (math.ceil(im.width / factor), math.ceil(im.height / factor)))
        small.paste(band, (0, top // factor))
    small.getexif()[274] = orientation
    return small


def flatten(im: Image.Image) -> Image.Image:
    """Transparence sur fond blanc, 8 bits par couleur."""
    if im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info:
        im = im.convert("RGBA")
        base = Image.new("RGB", im.size, "white")
        base.paste(im, mask=im.getchannel("A"))
        return base
    if im.mode.startswith("I") or im.mode == "F":
        # 16 bits : ramené à 8 bits selon les valeurs présentes.
        low, high = im.convert("F").getextrema()
        span = (high - low) or 1
        return im.convert("F").point(lambda v: v * (255 / span) - low * (255 / span)).convert("L")
    return im if im.mode in ("RGB", "L") else im.convert("RGB")


LO_PROFILE = """<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableActiveContent" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>0</value></prop></item>
<item oor:path="/org.openoffice.Office.Calc/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>1</value></prop></item>
</oor:items>"""


def office_to_pdf(ctx: Context, path: Path, ext: str) -> Path:
    soffice = shutil.which("soffice")
    if not soffice:
        raise UserError("LibreOffice n'est pas installé sur ce serveur.")
    folder = ctx.tmp("")
    folder.mkdir()
    src = folder / f"doc.{ext}"
    if ext in ("html", "htm", "xhtml"):
        # LibreOffice charge les feuilles de style liées malgré ses réglages : balises retirées.
        # Le vrai rempart reste l'absence de réseau du conteneur de traitement.
        src.write_bytes(re.sub(rb"(?i)<(link|base|iframe|object|embed)\b[^>]*>|@import[^;]*;", b"", path.read_bytes()))
    else:
        shutil.copyfile(path, src)
    profile = ctx.work / "lo-profile"
    if not profile.exists():
        (profile / "user").mkdir(parents=True)
        (profile / "user" / "registrymodifications.xcu").write_text(LO_PROFILE, encoding="utf-8")
    cmd = [soffice, f"-env:UserInstallation={profile.as_uri()}", "--headless", "--norestore", "--nolockcheck"]
    if ext in ("csv", "tsv"):
        text = read_text(path)
        try:
            sep = csv.Sniffer().sniff(text[:8192], ";,\t|").delimiter
        except csv.Error:
            sep = "\t" if ext == "tsv" else ","
        src.write_text(text, encoding="utf-8")
        cmd.append(f"--infilter=Text - txt - csv (StarCalc):{ord(sep)},34,76,1")
    subprocess.run([*cmd, "--convert-to", "pdf", "--outdir", str(folder), str(src)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    out = folder / "doc.pdf"
    if not out.exists():
        raise UserError("conversion impossible (fichier abîmé, protégé ou non pris en charge).")
    return out


def html_to_pdf(ctx: Context, body: str) -> Path:
    src = ctx.tmp(".html")
    src.write_text('<!doctype html><html><head><meta charset="utf-8"><style>'
                   "body{font-family:'Liberation Sans',sans-serif;font-size:11pt}"
                   "code,pre{font-family:'Liberation Mono',monospace;font-size:9.5pt}"
                   "td,th{border:1px solid #999;padding:4px}</style></head><body>"
                   + body + "</body></html>", encoding="utf-8")
    return office_to_pdf(ctx, src, "html")


def eml_to_html(path: Path) -> str:
    msg = email.message_from_bytes(path.read_bytes(), policy=email.policy.default)
    head = "".join(f"<p><b>{label} :</b> {html.escape(str(msg[key]))}</p>" for label, key in
                   (("De", "From"), ("À", "To"), ("Cc", "Cc"), ("Date", "Date"), ("Objet", "Subject")) if msg[key])
    files = [a.get_filename() for a in msg.iter_attachments() if a.get_filename()]
    if files:
        head += f"<p><b>Pièces jointes :</b> {html.escape(', '.join(files))}</p>"
    part = msg.get_body(("html", "plain"))
    text = part.get_content() if part else ""
    if part and part.get_content_subtype() == "plain":
        text = html.escape(text).replace("\n", "<br>")
    return head + "<hr>" + text


def read_text(path: Path) -> str:
    raw = path.read_bytes()
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return raw.decode("utf-16", errors="replace")
    if b"\x00" in raw[:65536]:
        raise UserError("format non pris en charge.")
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return raw.decode("cp1252", errors="replace")


def text_to_pdf(ctx: Context, text: str) -> Path:
    register_fonts()
    out, size, margin = ctx.tmp(), 9.5, 42
    cols = int((A4[0] - 2 * margin) / pdfmetrics.stringWidth("0", "mono", size))
    rows = int((A4[1] - 2 * margin) / (size * 1.3))
    lines = []
    for line in text.splitlines() or [""]:
        line = "".join(ch for ch in line.expandtabs(4) if ch.isprintable())
        lines += [line[i:i + cols] for i in range(0, len(line), cols)] or [""]
    if len(lines) > rows * ctx.max_pages:
        raise UserError("texte trop long.")
    c = canvas.Canvas(str(out), pagesize=A4)
    for start in range(0, len(lines), rows):
        for i, line in enumerate(lines[start:start + rows]):
            draw_line(c, line, "mono", size, margin, A4[1] - margin - size - i * size * 1.3)
        c.showPage()
    c.save()
    return out


def convert(ctx: Context) -> dict:
    mode = ctx.params.get("page_mode", "a4")
    outputs = []
    for i, name in enumerate(ctx.names):
        outputs.append((stem(name) + ".pdf", to_pdf(ctx, i, mode)))
    if not outputs:
        raise UserError("Aucun fichier reçu.")
    return ctx.deliver(outputs, "conversion.zip")


# --- Assemblage, découpe, compression --------------------------------------
def merge(ctx: Context) -> dict:
    if not ctx.files:
        raise UserError("Aucun fichier reçu.")
    mode, rotations = ctx.params.get("page_mode", "a4"), ctx.params.get("rotations", [])
    pages, turns, total = [], [], 0
    for i in range(len(ctx.files)):
        pdf = to_pdf(ctx, i, mode)
        with open_pdf(pdf, ctx.max_pages) as p:
            count = len(p.pages)
        pages += [pdf, "1-z"]
        turn = quarter_turn(rotations[i]) if i < len(rotations) else 0
        if turn:
            turns.append(f"--rotate=+{turn}:{total + 1}-{total + count}")
        total += count
    if total > ctx.max_pages:
        raise UserError(f"Trop de pages ({ctx.max_pages} maximum).")
    out = ctx.tmp()
    qpdf("--empty", "--pages", *pages, "--", *turns, out)
    name = stem(ctx.params.get("name") or "assemblage") + ".pdf"
    return ctx.deliver([(name, out)], "", pages=total)


def parse_ranges(text: str, count: int) -> list[tuple[int, int]]:
    """« 1-3, 5, 8- » → [(1, 3), (5, 5), (8, count)]"""
    ranges = []
    for part in filter(None, (p.strip() for p in re.split(r"[,;]", text))):
        m = re.fullmatch(r"(\d{1,6})\s*(?:(-)\s*(\d{1,6})?)?", part)
        if not m:
            raise UserError(f"Plage invalide : « {part[:30]} ». Exemple : 1-3, 5, 8-")
        first = int(m[1])
        last = int(m[3]) if m[3] else (count if m[2] else first)
        if not 1 <= first <= last <= count:
            raise UserError(f"Plage hors du document : « {part} » ({count} pages).")
        ranges.append((first, last))
    if not ranges:
        raise UserError("Indiquez au moins une page.")
    if len(ranges) > 2000:
        raise UserError("Trop de plages.")
    return ranges


def split(ctx: Context) -> dict:
    src = ctx.pdf_input()
    with open_pdf(src, ctx.max_pages) as pdf:
        count = len(pdf.pages)
    mode, base = ctx.params.get("mode"), stem(ctx.names[0])
    if mode == "every":
        n = int(number(ctx.params.get("every"), 1, 100000))
        ranges = [(i, min(i + n - 1, count)) for i in range(1, count + 1, n)]
    else:
        ranges = parse_ranges(str(ctx.params.get("ranges", "")), count)
    if mode == "extract":
        groups = [(f"{base} - extrait.pdf", ",".join(f"{a}-{b}" for a, b in ranges))]
    else:
        groups = [(f"{base} - p{a}{f'-{b}' if b > a else ''}.pdf", f"{a}-{b}") for a, b in ranges]
    outputs = []
    for name, spec in groups:
        out = ctx.tmp()
        qpdf("--empty", "--pages", src, spec, "--", out)
        outputs.append((name, out))
    return ctx.deliver(outputs, f"{base} - découpe.zip", files=len(outputs))


LEVELS = {"light": (200, 85), "medium": (150, 75), "strong": (96, 55)}


def compress(ctx: Context) -> dict:
    if not ctx.files:
        raise UserError("Aucun fichier reçu.")
    if ctx.params.get("level", "medium") not in LEVELS:
        raise UserError("Niveau de compression inconnu.")
    dpi, quality = LEVELS[ctx.params.get("level", "medium")]
    outputs, before, after = [], 0, 0
    for i, name in enumerate(ctx.names):
        src, out = ctx.pdf_input(i), ctx.tmp()
        with open_pdf(src, ctx.max_pages) as pdf:
            shrink_images(pdf, dpi, quality)
            pdf.remove_unreferenced_resources()
            pdf.save(out, object_stream_mode=pikepdf.ObjectStreamMode.generate,
                     compress_streams=True, recompress_flate=True)
        size = src.stat().st_size
        if out.stat().st_size >= size:
            out = src  # déjà optimal : on rend l'original
        before, after = before + size, after + out.stat().st_size
        outputs.append((stem(name) + " - compressé.pdf", out))
    return ctx.deliver(outputs, "compression.zip", before=before, after=after)


def shrink_images(pdf: pikepdf.Pdf, dpi: int, quality: int) -> None:
    # Une image n'est jamais affichée plus grande que la page : cela borne ses pixels utiles.
    longest = max(max(abs(float(p.mediabox[2]) - float(p.mediabox[0])),
                      abs(float(p.mediabox[3]) - float(p.mediabox[1]))) for p in pdf.pages)
    limit = max(200, int(longest / 72 * dpi))
    images = [o for o in pdf.objects if isinstance(o, pikepdf.Stream) and o.get("/Subtype") == "/Image"]
    masks = {o[key].objgen for o in images for key in ("/SMask", "/Mask")
             if isinstance(o.get(key), pikepdf.Stream)}
    for obj in images:
        try:
            if obj.objgen not in masks:
                shrink_image(obj, limit, quality)
        except (pikepdf.PdfError, pikepdf.models.image.UnsupportedImageTypeError, NotImplementedError,
                OSError, ValueError, TypeError, AttributeError, KeyError):
            continue  # image inhabituelle : laissée intacte


def shrink_image(obj: pikepdf.Stream, limit: int, quality: int) -> None:
    space = obj.get("/ColorSpace")
    if isinstance(space, pikepdf.Array):
        known = space[0] in ("/CalRGB", "/CalGray") or (space[0] == "/ICCBased" and int(space[1].N) in (1, 3))
    else:
        known = space in ("/DeviceRGB", "/DeviceGray")
    mask = obj.get("/SMask")
    if (not known or obj.get("/BitsPerComponent") != 8 or obj.get("/ImageMask") or "/Decode" in obj
            or int(obj.Width) * int(obj.Height) > 2 * MAX_PIXELS
            or isinstance(obj.get("/Mask"), pikepdf.Array) or (mask is not None and "/Matte" in mask)):
        return
    raw = len(obj.read_raw_bytes())
    if raw < 8192:
        return
    im = pikepdf.PdfImage(obj).as_pil_image()
    if im.mode not in ("RGB", "L"):
        return
    im.thumbnail((limit, limit), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    # Le profil couleur reste celui du PDF, inutile de le dupliquer dans le JPEG.
    im.save(buf, "JPEG", quality=quality, optimize=True, icc_profile=None)
    if buf.tell() < raw * 0.95:
        obj.write(buf.getvalue(), filter=Name.DCTDecode)
        obj.Width, obj.Height = im.size


# --- Modification ----------------------------------------------------------
def register_fonts() -> None:
    for key, file in FONTS.items():
        pdfmetrics.registerFont(TTFont(key, str(FONT_DIR / f"{file}.ttf")))


def draw_line(c: canvas.Canvas, line: str, font: str, size: float, x: float, y: float) -> None:
    """Écrit une ligne ; un caractère absent de la police est pris dans une autre."""
    runs = []
    for ch in line:
        use = next((f for f in (font, "sans", "serif", "mono")
                    if ord(ch) in pdfmetrics.getFont(f).face.charToGlyph), None)
        if use is None:
            use, ch = font, "?"
        if runs and runs[-1][0] == use:
            runs[-1][1] += ch
        else:
            runs.append([use, ch])
    for use, text in runs:
        c.setFont(use, size)
        c.drawString(x, y, text)
        x += pdfmetrics.stringWidth(text, use, size)


def edit(ctx: Context) -> dict:
    """Pages : ordre, suppression, rotation. Éléments : textes et images.

    Les coordonnées sont en points dans la page non tournée, origine en haut à gauche ; la
    rotation de la page s'applique donc aux éléments comme au reste du contenu.
    """
    pdf = open_pdf(ctx.pdf_input(), ctx.max_pages)
    plan = ctx.params.get("pages") or []
    order = [int(number(p.get("index"), 0, len(pdf.pages) - 1)) for p in plan]
    if not order:
        raise UserError("Il doit rester au moins une page.")
    if len(set(order)) != len(order):
        raise UserError("Page en double.")

    register_fonts()
    overlay_path = ctx.tmp()
    c, targets = canvas.Canvas(str(overlay_path)), []
    for index, spec in zip(order, plan):
        page = pdf.pages[index]
        x0, y0, x1, y1 = visible_box(page)
        if spec.get("items"):
            c.setPageSize((x1 - x0, y1 - y0))
            for item in spec["items"]:
                draw_item(ctx, c, item, y1 - y0)
            c.showPage()
            targets.append((page, pikepdf.Rectangle(x0, y0, x1, y1)))
        turn = quarter_turn(spec.get("rotate"))
        if turn:
            page.rotate(turn, relative=True)
    if targets:
        c.save()
        with pikepdf.open(overlay_path) as overlay:
            for (page, rect), layer in zip(targets, overlay.pages):
                # add_overlay compense /Rotate et /UserUnit : neutralisés le temps de la pose.
                rotate, unit = page.rotation, page.obj.get("/UserUnit")
                page.obj.Rotate = 0
                if unit is not None:
                    del page.obj["/UserUnit"]
                page.add_overlay(layer, rect)
                page.obj.Rotate = rotate
                if unit is not None:
                    page.obj.UserUnit = unit

    out = ctx.tmp()
    if order != list(range(len(pdf.pages))):
        moved = ctx.tmp()
        pdf.save(moved)
        # Le fichier reste la source principale : signets et métadonnées sont conservés.
        qpdf(moved, "--pages", ".", ",".join(str(i + 1) for i in order), "--", out)
    else:
        pdf.save(out, object_stream_mode=pikepdf.ObjectStreamMode.generate)
    pdf.close()
    return ctx.deliver([(stem(ctx.names[0]) + " - modifié.pdf", out)], "", pages=len(order))


def visible_box(page: pikepdf.Page) -> tuple[float, float, float, float]:
    """Zone affichée : intersection de CropBox et MediaBox, comme dans pdf.js."""
    def norm(box):
        a, b, c, d = map(float, box)
        return min(a, c), min(b, d), max(a, c), max(b, d)
    media, crop = norm(page.mediabox), norm(page.cropbox)
    box = max(media[0], crop[0]), max(media[1], crop[1]), min(media[2], crop[2]), min(media[3], crop[3])
    return box if box[2] > box[0] and box[3] > box[1] else media


def draw_item(ctx: Context, c: canvas.Canvas, item: dict, page_height: float) -> None:
    x, y = number(item.get("x"), -20000, 20000), number(item.get("y"), -20000, 20000)
    w, h = number(item.get("w"), 0.1, 20000), number(item.get("h"), 0.1, 20000)
    c.saveState()
    # Repère centré sur l'élément, pour tourner autour de son centre.
    c.translate(x + w / 2, page_height - y - h / 2)
    c.rotate(-number(item.get("angle", 0), -3600, 3600))
    if item.get("type") == "text":
        size, font = number(item.get("size"), 1, 1000), item.get("font")
        if font not in FONTS:
            raise UserError("Police inconnue.")
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", str(item.get("color"))):
            raise UserError("Couleur invalide.")
        c.setFillColor(HexColor(item["color"]))
        for i, line in enumerate(str(item.get("text", ""))[:20000].split("\n")):
            draw_line(c, line, font, size, -w / 2, h / 2 - (BASELINE + i * LINE_HEIGHT) * size)
    elif item.get("type") == "image":
        index = int(number(item.get("file"), 1, len(ctx.files) - 1))
        c.drawImage(str(normalized(ctx, index)), -w / 2, -h / 2, w, h, mask="auto")
    else:
        raise UserError("Élément inconnu.")
    c.restoreState()


def normalized(ctx: Context, index: int, limit: int = 3000) -> Path:
    """Image reçue, réencodée en PNG (orientation appliquée, transparence gardée)."""
    out = ctx.work / f"image{index}.png"
    if not out.exists():
        import pillow_heif
        pillow_heif.register_heif_opener()
        try:
            with Image.open(ctx.files[index]) as im:
                im = ImageOps.exif_transpose(load_image(ctx, im))
                has_alpha = im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info
                im = im.convert("RGBA" if has_alpha else "RGB")
                im.thumbnail((limit, limit), Image.Resampling.LANCZOS)
                im.info.clear()
                im.save(out)
        except (OSError, SyntaxError, ValueError, MemoryError):
            raise UserError("Image illisible ou trop grande.") from None
    return out


def image(ctx: Context) -> dict:
    """Prépare une signature ou un logo avant enregistrement."""
    if not ctx.files:
        raise UserError("Aucun fichier reçu.")
    shutil.move(normalized(ctx, 0, 1600), ctx.out / "image.png")
    return {"file": "image.png", "filename": "image.png", "media": "image/png"}


OPERATIONS = {"convert": convert, "merge": merge, "split": split, "compress": compress, "edit": edit, "image": image}


def main() -> None:
    ctx = Context(Path(sys.argv[1]))
    if os.name == "posix":
        import resource
        limit = ctx.memory_mb * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    try:
        if ctx.op not in OPERATIONS:
            raise UserError("Opération inconnue.")
        result = OPERATIONS[ctx.op](ctx)
    except UserError as e:
        result = {"error": str(e)}
    (ctx.work / "result.json").write_text(json.dumps(result), encoding="utf-8")


if __name__ == "__main__":
    main()
