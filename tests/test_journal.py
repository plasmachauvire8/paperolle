import json

from fastapi.testclient import TestClient

from conftest import HEADERS, PASSWORD, make_pdf


def test_events_without_private_data(app_factory, tmp_path):
    log = tmp_path / "logs" / "activity.log"
    c = TestClient(app_factory(event_log=str(log), event_instance="test", allow_guests=True), headers=HEADERS)
    c.post("/api/setup", json={"code": c.app.state.code, "username": "admin", "password": PASSWORD})
    c.post("/api/logout")
    c.post("/api/login", json={"username": "motdepasse-tape-ici", "password": "faux"})
    c.post("/api/login", json={"username": "admin", "password": "faux"})
    c.post("/api/tools/split", data={"params": json.dumps({"mode": "nope"})}, files=[("files", ("secret.pdf", b"x"))])
    r = c.post("/api/tools/merge", data={"params": "{}"},
               files=[("files", ("secret.pdf", make_pdf())), ("files", ("secret2.pdf", make_pdf()))])
    assert r.status_code == 200, r.text
    c.post("/api/login", json={"username": "admin", "password": PASSWORD})
    c.get("/api/state")
    c.post("/api/login", json={}, headers={"X-Requested-With": "autre"})
    c.get("/healthz")

    text = log.read_text(encoding="utf-8")
    assert not any(word in text for word in ("secret", PASSWORD, "faux", "motdepasse"))
    lines = [json.loads(line) for line in text.splitlines()]
    assert [(e["event"], e["status"], e["user"]) for e in lines] == [
        ("setup", 200, "admin"), ("logout", 200, "admin"), ("login", 403, ""), ("login", 403, "admin"),
        ("tool", 422, ""), ("tool", 200, ""), ("login", 200, "admin"), ("visit", 200, "admin"), ("refused", 403, "")]
    merge = lines[5]
    assert (merge["op"], merge["files"], merge["instance"], merge["ok"]) == ("merge", 2, "test", True)
    assert merge["bytes_in"] > 0 and merge["bytes_out"] == len(r.content)


def test_unwritable_log_does_not_stop_the_site(app_factory, tmp_path):
    (tmp_path / "file").write_text("")
    c = TestClient(app_factory(event_log=str(tmp_path / "file" / "activity.log")), headers=HEADERS)
    assert c.get("/api/state").status_code == 200
