import io
import json

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from reportlab.pdfgen import canvas

from paperolle.config import Settings
from paperolle.main import create_app

PASSWORD = "correct horse battery"
HEADERS = {"X-Requested-With": "paperolle"}


def make_pdf(pages=3, size=(400, 600)) -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=size)
    for i in range(pages):
        c.drawString(50, 50, f"Page {i + 1}")
        c.showPage()
    c.save()
    return buf.getvalue()


def make_image(fmt="PNG", size=(60, 40), color="red", **save) -> bytes:
    buf = io.BytesIO()
    Image.new("RGBA" if len(color) == 9 else "RGB", size, color).save(buf, fmt, **save)
    return buf.getvalue()


@pytest.fixture
def app_factory(tmp_path, capfd):
    def build(**options):
        settings = Settings(data_dir=tmp_path / "data", cookie_secure=False, worker_socket="", **options)
        app = create_app(settings)
        app.state.code = capfd.readouterr().err.split("code = ")[-1].strip()
        return app
    return build


@pytest.fixture
def client(app_factory):
    c = TestClient(app_factory(), headers=HEADERS)
    r = c.post("/api/setup", json={"code": c.app.state.code, "username": "admin", "password": PASSWORD})
    assert r.status_code == 200, r.text
    return c


@pytest.fixture
def tool(client):
    def call(op, files, **params):
        return client.post(f"/api/tools/{op}", data={"params": json.dumps(params)},
                           files=[("files", f) for f in files])
    return call
