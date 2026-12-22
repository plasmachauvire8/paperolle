"""Espace personnel : autorisation, quota, chiffrement, cloisonnement."""
import os

import pytest
from conftest import HEADERS, PASSWORD
from cryptography.exceptions import InvalidTag
from fastapi.testclient import TestClient
from test_access import login

from paperolle import files
from paperolle.store import Store

CONTENT = b"contenu secret " * 200_000  # 3 Mo : plusieurs morceaux


def allow(client, uid, value=True):
    assert client.patch(f"/api/users/{uid}", json={"can_store": value}).status_code == 200


def keep(client, content=CONTENT, name="Bail%20%C3%A9t%C3%A9.pdf"):
    return client.post("/api/files", content=content, headers={"X-Name": name, "Content-Type": "application/pdf"})


@pytest.fixture
def me(client):
    uid = client.get("/api/state").json()["user"]["id"]
    allow(client, uid)
    return uid


def test_closed_until_an_admin_allows_it(client):
    assert client.get("/api/state").json()["user"]["can_store"] is False
    assert keep(client).status_code == 403
    assert TestClient(client.app, headers=HEADERS).get("/api/files").status_code == 401


def test_round_trip_is_encrypted(client, me, tmp_path):
    fid = keep(client).json()["id"]
    listed = client.get("/api/files").json()["files"][0]
    assert (listed["name"], listed["type"], listed["size"]) == ("Bail été.pdf", "application/pdf", len(CONTENT))
    r = client.get(f"/api/files/{fid}")
    assert r.content == CONTENT and r.headers["content-disposition"] == "attachment"
    for path in (tmp_path / "data").rglob("*"):
        if path.is_file():
            assert b"contenu secret" not in path.read_bytes() and b"Bail" not in path.read_bytes()
    assert next(u for u in client.get("/api/users").json() if u["id"] == me)["stored"] == len(CONTENT)
    client.delete(f"/api/files/{fid}")
    assert client.get(f"/api/files/{fid}").status_code == 404
    assert not list((tmp_path / "data" / "files").iterdir())


def test_files_are_private_and_removed_with_the_account(client, me, tmp_path):
    fid = keep(client).json()["id"]
    uid = client.post("/api/users", json={"username": "bob", "password": PASSWORD}).json()["id"]
    bob = login(client.app, "bob")
    allow(client, uid)
    assert bob.get(f"/api/files/{fid}").status_code == 404
    bob.delete(f"/api/files/{fid}")
    assert client.get(f"/api/files/{fid}").status_code == 200
    assert bob.patch(f"/api/users/{uid}", json={"can_store": True}).status_code == 403
    keep(bob)
    assert len(list((tmp_path / "data" / "files").iterdir())) == 2
    client.delete(f"/api/users/{uid}")
    assert len(list((tmp_path / "data" / "files").iterdir())) == 1


def test_withdrawn_permission_keeps_existing_files(client, me):
    fid = keep(client).json()["id"]
    allow(client, me, False)
    assert keep(client).status_code == 403
    assert client.get(f"/api/files/{fid}").status_code == 200
    assert client.get("/api/state").json()["user"]["has_files"] is True


def test_quota_and_refusals_leave_nothing(app_factory, tmp_path):
    c = TestClient(app_factory(storage_quota_mb=4), headers=HEADERS)
    c.post("/api/setup", json={"code": c.app.state.code, "username": "admin", "password": PASSWORD})
    allow(c, 1)
    assert keep(c).status_code == 200
    r = keep(c)
    assert r.status_code == 400 and "plein" in r.json()["error"]
    assert keep(c, b"0" * 5 * 1024 * 1024).status_code == 413
    assert keep(c, b"").status_code == 422
    assert len(list((tmp_path / "data" / "files").iterdir())) == 1


@pytest.mark.parametrize("size", [1, files.CHUNK - 1, files.CHUNK, files.CHUNK + 1, 2 * files.CHUNK])
def test_tampering_is_detected(tmp_path, size):
    key, data = os.urandom(32), os.urandom(size)
    writer = files.Writer(tmp_path, key)
    for i in range(0, size, 70_000):
        writer.write(data[i:i + 70_000])
    path = writer.finish()
    assert b"".join(files.read(path, key)) == data
    raw = path.read_bytes()
    changed = bytearray(raw)
    changed[20] ^= 1
    cut = raw[:16 + files.CHUNK + files.TAG] if size > files.CHUNK else raw[:-1]
    for bad in (bytes(changed), cut):
        path.write_bytes(bad)
        with pytest.raises(InvalidTag):
            list(files.read(path, key))


def test_leftovers_are_swept_at_startup(tmp_path):
    Store(tmp_path)
    (tmp_path / "files" / "abc.part").write_bytes(b"x")
    Store(tmp_path)
    assert not list((tmp_path / "files").iterdir())
