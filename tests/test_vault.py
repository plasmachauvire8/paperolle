"""Coffre : le serveur ne garde que des blocs opaques et n'accepte plus rien de lisible."""
import base64
import sqlite3

import pytest
from conftest import HEADERS, PASSWORD, make_image
from fastapi.testclient import TestClient
from test_access import IDENTITY

from paperolle import totp
from paperolle.store import Store

PROOF, RECOVERY = "p" * 43, "r" * 43
KEY = {"salt": "c2Vs", "iterations": 1_000_000, "key": "Y2xl"}
VAULT = {"current": PASSWORD, "proof": PROOF, "recovery_key": "c2Vjb3Vycw", "recovery_proof": RECOVERY, **KEY}


@pytest.fixture
def vault(client):
    assert client.post("/api/vault", json=VAULT).status_code == 200
    return client


def fresh(client):
    return TestClient(client.app, headers=HEADERS)


def test_activation_replaces_the_password(client):
    other = fresh(client)
    other.post("/api/login", json={"username": "admin", "password": PASSWORD})
    assert client.post("/api/vault", json=VAULT | {"current": "faux"}).status_code == 403
    assert client.post("/api/vault", json=VAULT | {"iterations": 1000}).status_code == 422
    assert client.post("/api/login/params", json={"username": "admin"}).json() == {"vault": False}
    assert client.post("/api/vault", json=VAULT).status_code == 200
    assert client.post("/api/vault", json=VAULT).status_code == 400
    assert other.get("/api/identities").status_code == 401
    c = fresh(client)
    assert c.post("/api/login/params", json={"username": "ADMIN"}).json() == {"vault": True, "salt": "c2Vs", "iterations": 1_000_000}
    assert c.post("/api/login/params", json={"username": "inconnu"}).json() == {"vault": False}
    assert c.get("/api/vault").status_code == 401
    assert c.post("/api/login", json={"username": "admin", "password": PASSWORD}).status_code == 403
    assert c.post("/api/login", json={"username": "admin", "password": PROOF}).status_code == 200
    assert c.get("/api/vault").json() == KEY


def test_plain_content_is_refused(vault):
    vault.patch("/api/users/1", json={"can_store": True})
    iid = vault.post("/api/vault/identities", json={"vault": "YWJj"}).json()["id"]
    assert vault.post("/api/identities", json=IDENTITY).status_code == 400
    assert vault.put(f"/api/identities/{iid}", json=IDENTITY).status_code == 400
    assert vault.post(f"/api/identities/{iid}/images", files=[("files", ("s.png", make_image()))]).status_code == 400
    assert vault.post("/api/files", content=b"x", headers={"X-Name": "a"}).status_code == 400
    assert vault.post("/api/password", json={"current": PROOF, "password": "un autre mot de passe"}).status_code == 400
    assert vault.post("/api/vault/identities", json={"vault": "pas un bloc !"}).status_code == 422


def test_conversion(client, tmp_path):
    client.patch("/api/users/1", json={"can_store": True})
    iid = client.post("/api/identities", json=IDENTITY).json()["id"]
    image = client.post(f"/api/identities/{iid}/images", files=[("files", ("s.png", make_image()))]).json()["id"]
    fid = client.post("/api/files", content=b"contenu", headers={"X-Name": "a.txt"}).json()["id"]
    client.post("/api/vault", json=VAULT)
    client.patch("/api/users/1", json={"can_store": False})
    state = lambda: client.get("/api/state").json()["user"]
    assert (state()["vault"], state()["vault_complete"]) == (True, False)
    assert client.get("/api/identities").json()[0]["name"] == "Exemple SARL"  # encore lisible tant que non converti
    assert client.post("/api/vault/complete").status_code == 400

    block = base64.urlsafe_b64encode(b"\x00\xff opaque").decode().rstrip("=")
    assert client.put(f"/api/vault/identities/{iid}", json={"vault": "aWQ"}).status_code == 200
    assert client.put(f"/api/vault/images/{image}", json={"name": "bm9t", "data": block}).status_code == 200
    assert client.post("/api/vault/complete").status_code == 400  # il reste le fichier
    before = client.get("/api/files").json()["files"][0]["created_at"]
    assert client.post("/api/files", content=b"ajout", headers={"X-Vault": "bWV0YQ"}).status_code == 403
    r = client.post(f"/api/files?replaces={fid}", content=b"chiffre", headers={"X-Vault": "bWV0YQ"})
    assert r.status_code == 200, r.text
    assert client.post("/api/vault/complete").status_code == 200 and state()["vault_complete"]

    assert client.get("/api/identities").json() == [{"id": iid, "vault": "aWQ", "images": [{"id": image, "vault": "bm9t"}]}]
    assert client.get(f"/api/images/{image}").content == b"\x00\xff opaque"
    [kept] = client.get("/api/files").json()["files"]
    assert (kept["vault"], kept["created_at"], "name" in kept) == ("bWV0YQ", before, False)
    assert client.get(f"/api/files/{kept['id']}").content == b"chiffre"
    assert len(list((tmp_path / "data" / "files").iterdir())) == 1
    # Avec la clé du serveur, il ne reste rien de lisible.
    store = Store(tmp_path / "data")
    with sqlite3.connect(tmp_path / "data" / "paperolle.db") as db:
        assert store._unseal(db.execute("SELECT data FROM identities").fetchone()[0]) == {"vault": "aWQ"}


def test_vault_belongs_to_one_account(vault):
    iid = vault.post("/api/vault/identities", json={"vault": "YWJj"}).json()["id"]
    image = vault.post(f"/api/vault/identities/{iid}/images", json={"name": "bm9t", "data": "YWJj"}).json()["id"]
    vault.post("/api/users", json={"username": "bob", "password": PASSWORD})
    bob = fresh(vault)
    bob.post("/api/login", json={"username": "bob", "password": PASSWORD})
    bob.post("/api/password", json={"current": PASSWORD, "password": PASSWORD + " choisi"})
    assert bob.post("/api/vault/identities", json={"vault": "YWJj"}).status_code == 400  # pas de coffre
    assert bob.post("/api/vault", json=VAULT | {"current": PASSWORD + " choisi"}).status_code == 200
    assert bob.put(f"/api/vault/identities/{iid}", json={"vault": "eA"}).status_code == 400
    assert bob.put(f"/api/vault/images/{image}", json={"name": "eA", "data": "eA"}).status_code == 400
    assert bob.post(f"/api/vault/identities/{iid}/images", json={"name": "eA", "data": "eA"}).status_code == 400
    assert vault.get("/api/identities").json()[0]["vault"] == "YWJj"


def test_admin_cannot_take_over(vault):
    r = vault.patch("/api/users/1", json={"password": "encore provisoire"})
    assert r.status_code == 400 and "coffre" in r.json()["error"]
    assert vault.get("/api/users").json()[0]["vault"] == 1


def test_password_change(vault):
    new = {"salt": "bmV1Zg", "iterations": 2_000_000, "key": "YXV0cmU"}
    assert vault.post("/api/vault/password", json=new | {"current": "faux", "proof": "n" * 43}).status_code == 403
    assert vault.post("/api/vault/password", json=new | {"current": PROOF, "proof": "n" * 43}).status_code == 200
    assert vault.get("/api/vault").json() == new
    c = fresh(vault)
    assert c.post("/api/login", json={"username": "admin", "password": PROOF}).status_code == 403
    assert c.post("/api/login", json={"username": "admin", "password": "n" * 43}).status_code == 200


def test_recovery(vault, monkeypatch):
    c = fresh(vault)
    start = {"username": "admin", "recovery_proof": RECOVERY}
    assert c.post("/api/recover/start", json=start | {"recovery_proof": "x" * 43}).status_code == 403
    assert c.post("/api/recover/start", json=start | {"username": "inconnu"}).status_code == 403
    assert c.post("/api/recover/start", json=start).json() == {"recovery_key": "c2Vjb3Vycw"}
    end = start | {"proof": "n" * 43, "salt": "bmV1Zg", "iterations": 1_000_000, "key": "YXV0cmU"}
    secret = vault.post("/api/totp/start", json={"password": PROOF}).json()["secret"]
    recovery = vault.post("/api/totp/enable", json={"code": totp.code_at(secret, int(totp.time.time()) // 30)}).json()["recovery"]
    r = c.post("/api/recover/finish", json=end)
    assert r.status_code == 403 and r.json()["totp"] is True  # la double authentification tient toujours
    assert c.post("/api/recover/finish", json=end | {"code": recovery[0]}).status_code == 200
    assert c.get("/api/vault").json()["key"] == "YXV0cmU"
    assert vault.get("/api/vault").status_code == 401
    # Clé de récupération remplacée : l'ancienne ne vaut plus rien.
    assert c.post("/api/vault/recovery", json={"current": "n" * 43, "recovery_key": "eA", "recovery_proof": "s" * 43}).status_code == 200
    assert c.post("/api/recover/start", json=start).status_code == 403


def test_recovery_is_rate_limited(vault):
    c = fresh(vault)
    body = {"username": "admin", "recovery_proof": "x" * 43}
    assert [c.post("/api/recover/start", json=body).status_code for _ in range(9)] == [403] * 8 + [429]
