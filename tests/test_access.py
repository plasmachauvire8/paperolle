import json
import sqlite3

from conftest import HEADERS, PASSWORD, make_image, make_pdf
from fastapi.testclient import TestClient

from paperolle.store import Store

IDENTITY = {"name": "Exemple SARL", "kind": "company", "fields": [{"label": "SIRET", "value": "000 000 000 00000"}]}


def login(app, username, password=PASSWORD):
    c = TestClient(app, headers=HEADERS)
    assert c.post("/api/login", json={"username": username, "password": password}).status_code == 200
    if c.get("/api/state").json()["user"]["must_change"]:
        change = {"current": password, "password": password + " choisi"}
        assert c.post("/api/password", json=change).status_code == 200
    return c


def test_setup_needs_code_and_runs_once(app_factory):
    c = TestClient(app_factory(), headers=HEADERS)
    body = {"code": "faux", "username": "admin", "password": PASSWORD}
    assert c.post("/api/setup", json=body).status_code == 403
    body["code"] = c.app.state.code
    assert c.post("/api/setup", json=body).status_code == 200
    assert c.post("/api/setup", json=body | {"username": "autre"}).status_code == 400


def test_everything_requires_login(client):
    anonymous = TestClient(client.app, headers=HEADERS)
    for method, path in [("get", "/api/identities"), ("get", "/api/users"), ("get", "/api/images/1"),
                         ("post", "/api/tools/merge"), ("post", "/api/identities/1/images")]:
        assert getattr(anonymous, method)(path).status_code == 401, path
    assert anonymous.get("/api/state").json()["user"] is None


def test_csrf_header_required(client):
    r = client.post("/api/logout", headers={"X-Requested-With": ""})
    assert r.status_code == 403
    assert client.get("/api/state").json()["user"]


def test_registration_closed_by_default(client):
    c = TestClient(client.app, headers=HEADERS)
    assert c.post("/api/register", json={"username": "x-user", "password": PASSWORD}).status_code == 403


def test_registration_open(app_factory):
    c = TestClient(app_factory(allow_registration=True), headers=HEADERS)
    new = {"username": "nouveau", "password": PASSWORD}
    assert c.post("/api/register", json=new).status_code == 403  # pas avant l'administrateur
    c.post("/api/setup", json={"code": c.app.state.code, "username": "admin", "password": PASSWORD})
    c.cookies.clear()
    assert c.post("/api/register", json=new).status_code == 200
    assert c.get("/api/state").json()["user"]["admin"] is False
    assert c.get("/api/users").status_code == 403


def test_guests_closed_by_default(client):
    c = TestClient(client.app, headers=HEADERS)
    assert c.get("/api/state").json()["guests"] is False
    assert c.post("/api/tools/split", files=[("files", ("a.pdf", make_pdf()))]).status_code == 401


def test_guests_only_use_tools(app_factory):
    c = TestClient(app_factory(allow_guests=True, guest_jobs_per_hour=2, guest_upload_mb=1), headers=HEADERS)
    c.post("/api/setup", json={"code": c.app.state.code, "username": "admin", "password": PASSWORD})
    assert c.get("/api/state").json()["max_upload_mb"] == 200
    guest = TestClient(c.app, headers=HEADERS)
    state = guest.get("/api/state").json()
    assert (state["guests"], state["user"], state["max_upload_mb"]) == (True, None, 1)

    def split(client, pdf=None):
        return client.post("/api/tools/split", files=[("files", ("a.pdf", pdf or make_pdf()))],
                           data={"params": json.dumps({"ranges": "1"})}).status_code
    assert split(guest, b"0" * 7 * 1024 * 1024) == 413
    assert guest.post("/api/tools/split", content=iter([b"x"]),
                      headers={"Content-Type": "multipart/form-data; boundary=x"}).status_code == 413  # taille inconnue
    assert [split(guest) for _ in range(3)] == [200, 200, 429]
    assert split(c) == 200  # la limite des visiteurs ne touche pas les comptes
    for method, path in [("get", "/api/identities"), ("post", "/api/identities/1/images"), ("get", "/api/images/1"),
                         ("get", "/api/files"), ("post", "/api/files"), ("get", "/api/files/1"), ("get", "/api/ai"),
                         ("post", "/api/ai/models"), ("post", "/api/ai/page"), ("get", "/api/users")]:
        assert getattr(guest, method)(path).status_code == 401, path


def test_guest_mode_does_not_skip_password_change(app_factory):
    c = TestClient(app_factory(allow_guests=True), headers=HEADERS)
    c.post("/api/setup", json={"code": c.app.state.code, "username": "admin", "password": PASSWORD})
    c.post("/api/users", json={"username": "bob", "password": PASSWORD})
    bob = TestClient(c.app, headers=HEADERS)
    bob.post("/api/login", json={"username": "bob", "password": PASSWORD})
    assert bob.post("/api/tools/split", files=[("files", ("a.pdf", make_pdf()))]).status_code == 403


def test_login_is_rate_limited(client):
    c = TestClient(client.app, headers=HEADERS)
    codes = [c.post("/api/login", json={"username": "admin", "password": "faux"}).status_code for _ in range(9)]
    assert codes == [403] * 8 + [429]


def test_simultaneous_logins_do_not_bypass_the_limit(client):
    from collections import Counter
    from concurrent.futures import ThreadPoolExecutor
    c = TestClient(client.app, headers=HEADERS)
    attempt = lambda i: c.post("/api/login", json={"username": "admin", "password": f"faux{i}"}).status_code
    with c, ThreadPoolExecutor(20) as pool:
        assert Counter(pool.map(attempt, range(20))) == {403: 8, 429: 12}


def test_successful_logins_are_not_counted(client):
    c = TestClient(client.app, headers=HEADERS)
    assert {c.post("/api/login", json={"username": "admin", "password": PASSWORD}).status_code for _ in range(12)} == {200}


def test_guessable_passwords_are_refused(client):
    weak = ["motdepasse2026", "Password1234!", "aaaaaaaaaaaa", "123456789012", "bernadette12", "azertyuiop123"]
    for password in weak:
        r = client.post("/api/users", json={"username": "bernadette", "password": password})
        assert r.status_code == 400 and "deviner" in r.json()["error"], password
    assert client.post("/api/users", json={"username": "bernadette", "password": "74 09 31 58 26"}).status_code == 200
    assert client.post("/api/password", json={"current": PASSWORD, "password": "motdepasse2026"}).status_code == 400
    assert client.get("/api/identities").status_code == 200


def test_old_password_hash_is_strengthened(client, tmp_path):
    from argon2 import PasswordHasher
    with sqlite3.connect(tmp_path / "data" / "paperolle.db") as db:
        old = PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1).hash(PASSWORD)
        db.execute("UPDATE users SET password=?", (old,))
    login(client.app, "admin")
    with sqlite3.connect(tmp_path / "data" / "paperolle.db") as db:
        assert "m=65536" in db.execute("SELECT password FROM users").fetchone()[0]
    login(client.app, "admin")


def test_other_sessions_can_be_closed(client):
    other = login(client.app, "admin")
    assert client.post("/api/sessions/close").status_code == 200
    assert other.get("/api/identities").status_code == 401
    assert client.get("/api/identities").status_code == 200


def test_password_hashing_is_bounded(monkeypatch):
    # Des connexions simultanées ne doivent pas épuiser la mémoire du serveur.
    import threading
    import time
    from concurrent.futures import ThreadPoolExecutor

    from argon2 import PasswordHasher

    from paperolle import store
    lock, running, peak = threading.Lock(), 0, 0

    def slow(*_):
        nonlocal running, peak
        with lock:
            running += 1
            peak = max(peak, running)
        time.sleep(0.05)
        with lock:
            running -= 1
        return True
    monkeypatch.setattr(PasswordHasher, "verify", slow)
    with ThreadPoolExecutor(12) as pool:
        assert all(pool.map(lambda _: store._hasher.verify("h", "p"), range(12)))
    assert peak == 4


def test_accounts_admin(client):
    weak = client.post("/api/users", json={"username": "bob", "password": "court"})
    assert weak.status_code == 422 and "12" in weak.json()["error"]
    uid = client.post("/api/users", json={"username": "bob", "password": PASSWORD}).json()["id"]
    bob = login(client.app, "bob")
    assert bob.get("/api/users").status_code == 403
    client.patch(f"/api/users/{uid}", json={"disabled": True})
    assert bob.get("/api/identities").status_code == 401
    assert bob.post("/api/login", json={"username": "bob", "password": PASSWORD + " choisi"}).status_code == 403


def test_account_deleted_by_its_owner(client, tmp_path):
    assert client.post("/api/account/delete", json={"password": PASSWORD}).status_code == 400  # dernier administrateur
    uid = client.post("/api/users", json={"username": "bob", "password": PASSWORD}).json()["id"]
    client.patch(f"/api/users/{uid}", json={"can_store": True})
    bob, password = login(client.app, "bob"), PASSWORD + " choisi"
    iid = bob.post("/api/identities", json=IDENTITY).json()["id"]
    assert bob.post(f"/api/identities/{iid}/images", files=[("files", ("s.png", make_image()))]).status_code == 200
    assert bob.post("/api/files", content=b"contenu", headers={"X-Name": "a.txt"}).status_code == 200
    assert bob.post("/api/account/delete", json={"password": "faux"}).status_code == 403
    assert len(bob.get("/api/identities").json()) == 1
    other = login(client.app, "bob", password)
    assert bob.post("/api/account/delete", json={"password": password}).status_code == 200
    assert other.get("/api/identities").status_code == 401
    assert [u["username"] for u in client.get("/api/users").json()] == ["admin"]
    assert not list((tmp_path / "data" / "files").iterdir())
    with sqlite3.connect(tmp_path / "data" / "paperolle.db") as db:
        for table in ("identities", "images", "files", "engines"):
            assert db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] == 0, table


def test_legal_page_only_on_open_instances(client, app_factory, tmp_path):
    assert client.get("/api/state").json()["legal"] is None
    c = TestClient(app_factory(allow_guests=True, legal_name="Exemple"), headers=HEADERS)
    assert c.get("/api/state").json()["legal"]["name"] == "Exemple"


def test_last_admin_is_kept(client):
    me = client.get("/api/state").json()["user"]["id"]
    assert client.delete(f"/api/users/{me}").status_code == 400
    assert client.patch(f"/api/users/{me}", json={"is_admin": False}).status_code == 400
    assert client.patch(f"/api/users/{me}", json={"disabled": True}).status_code == 400
    assert client.get("/api/users").status_code == 200


def test_password_change_closes_other_sessions(client):
    other = login(client.app, "admin")
    r = client.post("/api/password", json={"current": PASSWORD, "password": "un autre mot de passe"})
    assert r.status_code == 200
    assert other.get("/api/identities").status_code == 401
    assert client.get("/api/identities").status_code == 200


def test_identities_private_and_encrypted(client, tmp_path):
    iid = client.post("/api/identities", json=IDENTITY).json()["id"]
    r = client.post(f"/api/identities/{iid}/images", files=[("files", ("sign.png", make_image()))],
                    headers={"X-Name": "Paraphe.png"})
    image = r.json()["id"]
    saved = client.get("/api/identities").json()[0]
    assert saved["fields"] == IDENTITY["fields"] and saved["images"] == [{"id": image, "name": "Paraphe"}]
    assert client.get(f"/api/images/{image}").content.startswith(b"\x89PNG")

    client.post("/api/users", json={"username": "bob", "password": PASSWORD})
    bob = login(client.app, "bob")
    assert bob.get("/api/identities").json() == []
    assert bob.get(f"/api/images/{image}").status_code == 404
    assert bob.put(f"/api/identities/{iid}", json=IDENTITY).status_code == 400
    assert bob.post(f"/api/identities/{iid}/images", files=[("files", ("s.png", make_image()))]).status_code == 404
    bob.delete(f"/api/identities/{iid}")
    bob.delete(f"/api/images/{image}")
    assert client.get(f"/api/images/{image}").status_code == 200

    for file in (tmp_path / "data").glob("paperolle.db*"):
        raw = file.read_bytes()
        assert b"Exemple" not in raw and b"SIRET" not in raw and b"Paraphe" not in raw
    client.delete(f"/api/identities/{iid}")
    assert client.get(f"/api/images/{image}").status_code == 404


def test_upload_limit(app_factory):
    c = TestClient(app_factory(max_upload_mb=1), headers=HEADERS)
    c.post("/api/setup", json={"code": c.app.state.code, "username": "admin", "password": PASSWORD})
    big = b"0" * 7 * 1024 * 1024
    assert c.post("/api/tools/convert", files=[("files", ("a.txt", big))]).status_code == 413

    def chunked():
        for _ in range(7):
            yield b"0" * 1024 * 1024
    r = c.post("/api/tools/convert", content=chunked(),
               headers={"Content-Type": "multipart/form-data; boundary=x"})
    assert r.status_code in (400, 413)


def test_hourly_quota(app_factory):
    c = TestClient(app_factory(jobs_per_hour=1), headers=HEADERS)
    c.post("/api/setup", json={"code": c.app.state.code, "username": "admin", "password": PASSWORD})
    send = lambda: c.post("/api/tools/split", files=[("files", ("a.pdf", make_pdf()))],
                          data={"params": json.dumps({"ranges": "1"})}).status_code
    assert [send(), send()] == [200, 429]


def test_pages_and_headers(client):
    r = client.get("/")
    assert r.status_code == 200 and "frame-ancestors 'none'" in r.headers["content-security-policy"]
    assert r.headers["cross-origin-opener-policy"] == r.headers["cross-origin-resource-policy"] == "same-origin"
    assert "camera=()" in r.headers["permissions-policy"]
    assert client.get("/healthz").json() == {"ok": True}


def test_temporary_password_must_be_changed(client):
    uid = client.post("/api/users", json={"username": "bob", "password": PASSWORD}).json()["id"]
    c = TestClient(client.app, headers=HEADERS)
    c.post("/api/login", json={"username": "bob", "password": PASSWORD})
    assert c.get("/api/identities").status_code == 403
    assert c.post("/api/tools/merge").status_code == 403
    assert c.post("/api/password", json={"current": PASSWORD, "password": PASSWORD}).status_code == 400
    assert c.post("/api/password", json={"current": PASSWORD, "password": "mon propre secret"}).status_code == 200
    assert c.get("/api/identities").status_code == 200
    client.patch(f"/api/users/{uid}", json={"password": "encore provisoire"})
    assert c.get("/api/identities").status_code == 401
    c.post("/api/login", json={"username": "bob", "password": "encore provisoire"})
    assert c.get("/api/state").json()["user"]["must_change"] is True


def test_user_list_and_forced_logout(client):
    uid = client.post("/api/users", json={"username": "bob", "password": PASSWORD}).json()["id"]
    row = lambda: next(u for u in client.get("/api/users").json() if u["id"] == uid)
    assert row()["last_login"] is None and row()["must_change"] == 1
    bob = login(client.app, "bob")
    bob.post("/api/identities", json=IDENTITY)
    assert (row()["sessions"], row()["identities"], row()["must_change"]) == (1, 1, 0) and row()["last_login"]
    assert "password" not in row()
    assert bob.post(f"/api/users/{uid}/logout").status_code == 403
    assert client.post(f"/api/users/{uid}/logout").status_code == 200
    assert bob.get("/api/identities").status_code == 401


def test_old_database_is_upgraded(tmp_path):
    db = sqlite3.connect(tmp_path / "paperolle.db")
    db.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, "
               "password TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, "
               "created_at INTEGER NOT NULL)")
    db.execute("INSERT INTO users(username, password, is_admin, created_at) VALUES ('ancien', 'x', 1, 1)")
    db.commit()
    db.close()
    for _ in range(2):  # rejouable
        user = Store(tmp_path).list_users()[0]
    assert (user["username"], user["must_change"], user["last_login"]) == ("ancien", 0, None)
