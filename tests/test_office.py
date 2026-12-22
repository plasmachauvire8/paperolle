"""Conversions par LibreOffice : ignorées s'il n'est pas installé (à lancer dans l'image Docker)."""
import io
import shutil
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from test_tools import texts

pytestmark = pytest.mark.skipif(not shutil.which("soffice"), reason="LibreOffice absent")


def docx() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                   '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                   '<w:body><w:p><w:r><w:t>Bonjour été</w:t></w:r></w:p></w:body></w:document>')
    return buf.getvalue()


@pytest.mark.parametrize("name,data,expected", [
    ("a.docx", docx(), "Bonjour été"),
    ("a.rtf", rb"{\rtf1 Texte riche}", "Texte riche"),
    ("a.csv", "Nom;Été\nDupont;12,5\n".encode("cp1252"), "Dupont"),
    ("a.html", "<h1>Titre été</h1>".encode(), "Titre"),
    ("a.md", "# Titre\n\n| a | b |\n|---|---|\n| été | 2 |".encode(), "été"),
    ("a.eml", "From: a@example.org\nSubject: Sujet\nContent-Type: text/plain; charset=utf-8\n\nCorps été".encode(), "Corps été"),
    ("a.svg", b'<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><text x="10" y="50">Dessin</text></svg>', "Dessin"),
])
def test_office(tool, name, data, expected):
    r = tool("convert", [(name, data)])
    assert r.status_code == 200, r.text
    assert expected in " ".join(texts(r.content))


def test_two_office_files_in_one_job(tool):
    r = tool("merge", [("a.docx", docx()), ("b.rtf", rb"{\rtf1 Suite}")])
    assert len(texts(r.content)) == 2


def test_html_does_not_fetch_remote_content(tool):
    hits = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append(self.path)
            self.send_response(404)
            self.end_headers()
        do_HEAD = do_OPTIONS = do_PROPFIND = do_GET

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}"
    page = f'<link rel="stylesheet" href="{url}/c.css"><img src="{url}/i.png"><iframe src="{url}/f"></iframe>texte'
    assert tool("convert", [("a.html", page.encode())]).status_code == 200
    server.shutdown()
    assert hits == []
