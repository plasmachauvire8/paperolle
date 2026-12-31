"""Double authentification : activation, connexion, codes à usage unique, secours."""
import sqlite3
from types import SimpleNamespace

import pytest
from conftest import HEADERS, PASSWORD
from fastapi.testclient import TestClient

from paperolle import totp

NOW = 1_900_000_000


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    # Heure fixe : un changement de période pendant un test fausserait les codes.
    monkeypatch.setattr(totp, "time", SimpleNamespace(time=lambda: NOW))


def test_reference_values():
    # RFC 6238, annexe B (SHA-1), six derniers chiffres.
    secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    for moment, code in ((59, "287082"), (1111111109, "081804"), (2000000000, "279037")):
        assert totp.code_at(secret, moment // 30) == code


def code(secret, shift=0):
    return totp.code_at(secret, NOW // 30 + shift)


def enable(client):
    secret = client.post("/api/totp/start", json={"password": PASSWORD}).json()["secret"]
    r = client.post("/api/totp/enable", json={"code": code(secret, -1)})
    assert r.status_code == 200, r.text
    return secret, r.json()["recovery"]


def attempt(client, **extra):
    c = TestClient(client.app, headers=HEADERS)
    return c, c.post("/api/login", json={"username": "admin", "password": PASSWORD, **extra})


def test_activation_needs_password_and_code(client):
    assert client.post("/api/totp/start", json={"password": "faux"}).status_code == 403
    r = client.post("/api/totp/start", json={"password": PASSWORD}).json()
    assert r["qr"].startswith("<svg") and r["secret"] not in r["qr"]
    assert client.post("/api/totp/enable", json={"code": "abc"}).status_code == 400
    assert attempt(client)[1].status_code == 200  # pas confirmée : sans effet
    assert client.get("/api/state").json()["user"]["totp"] is False


def test_login_with_code(client, tmp_path):
    other, _ = attempt(client)
    secret, recovery = enable(client)
    assert other.get("/api/identities").status_code == 401 and client.get("/api/identities").status_code == 200
    c, r = attempt(client)
    assert r.status_code == 403 and r.json()["totp"] is True
    assert c.get("/api/state").json()["user"] is None
    assert attempt(client, code=code(secret, -1))[1].status_code == 403  # déjà servi à l'activation
    now = code(secret, 1)
    assert attempt(client, code=now)[1].status_code == 200
    assert attempt(client, code=now)[1].status_code == 403
    assert attempt(client, code=recovery[0].upper())[1].status_code == 200
    assert attempt(client, code=recovery[0])[1].status_code == 403
    for file in (tmp_path / "data").glob("paperolle.db*"):
        raw = file.read_bytes()
        assert secret.encode() not in raw and recovery[1].encode() not in raw


def test_codes_are_rate_limited(client):
    _, recovery = enable(client)
    assert [attempt(client, code=f"faux{i}")[1].status_code for i in range(9)] == [403] * 8 + [429]
    assert attempt(client, code=recovery[0])[1].status_code == 429


def test_disable_needs_both(client):
    _, recovery = enable(client)
    assert client.post("/api/totp/start", json={"password": PASSWORD}).status_code == 400  # ne remplace pas l'ancienne
    assert client.post("/api/totp/disable", json={"password": PASSWORD, "code": ""}).status_code == 403
    assert client.post("/api/totp/disable", json={"password": "faux", "code": recovery[0]}).status_code == 403
    assert client.post("/api/totp/disable", json={"password": PASSWORD, "code": recovery[0]}).status_code == 200
    assert attempt(client)[1].status_code == 200


def test_admin_can_remove_it(client, tmp_path):
    enable(client)
    user = client.get("/api/users").json()[0]
    assert user["totp"] == 1
    assert client.patch(f"/api/users/{user['id']}", json={"remove_totp": True}).status_code == 200
    assert attempt(client)[1].status_code == 200
    with sqlite3.connect(tmp_path / "data" / "paperolle.db") as db:
        assert db.execute("SELECT COUNT(*) FROM totp").fetchone()[0] == 0
