"""Mode vision, avec un faux moteur d'IA sur un vrai serveur HTTP local."""
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from conftest import HEADERS, PASSWORD
from fastapi.testclient import TestClient

from paperolle import ai

PAGE = {"image": "/9j/", "width": 900, "height": 1200, "texts": "10,10,50,20 Nom :", "labels": ["Nom complet"], "kind": "person"}
ZONE = {"kind": "text", "label": "Nom", "field": 0, "topic": "person_name", "part": "all", "x0": 60, "y0": 5, "x1": 300, "y1": 25}


@pytest.fixture
def engine():
    class Handler(BaseHTTPRequestHandler):
        def answer(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or "{}")
            self.server.seen.append((self.path, dict(self.headers), body))
            status, data = self.server.reply(self.path, body)
            raw = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        do_GET = do_POST = answer

        def log_message(self, *_):
            pass
    server = HTTPServer(("127.0.0.1", 0), Handler)
    server.seen = []
    server.url = f"http://127.0.0.1:{server.server_port}/v1"
    server.reply = lambda path, body: (200, {"choices": [{"finish_reason": "stop", "message": {"content": json.dumps({"zones": [ZONE]})}}]})
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server
    server.shutdown()
    server.server_close()


@pytest.fixture
def local(app_factory):
    c = TestClient(app_factory(ai_allow_private=True), headers=HEADERS)
    c.post("/api/setup", json={"code": c.app.state.code, "username": "admin", "password": PASSWORD})
    return c


def configure(client, server, **changes):
    body = {"provider": "custom", "format": "openai", "url": server.url, "model": "vision-1", "token": "jeton-secret"}
    return client.put("/api/ai", json=body | changes)


def test_nothing_is_configured_by_default(client):
    assert client.get("/api/ai").json()["engine"] is None
    assert client.post("/api/ai/page", json=PAGE).status_code == 400
    assert TestClient(client.app, headers=HEADERS).get("/api/ai").status_code == 401


def test_token_is_encrypted_and_never_returned(local, engine, tmp_path):
    assert configure(local, engine).status_code == 200
    r = local.get("/api/ai")
    assert r.json()["engine"]["has_token"] is True and "jeton-secret" not in r.text
    for file in (tmp_path / "data").glob("paperolle.db*"):
        assert b"jeton-secret" not in file.read_bytes()
    # Gardé pour la même adresse, jamais transmis à une autre.
    configure(local, engine, token="", model="vision-2")
    local.post("/api/ai/page", json=PAGE)
    assert engine.seen[-1][1]["Authorization"] == "Bearer jeton-secret"
    configure(local, engine, token="", url=engine.url + "/autre")
    assert local.get("/api/ai").json()["engine"]["has_token"] is False
    local.delete("/api/ai")
    assert local.get("/api/ai").json()["engine"] is None


def test_engine_belongs_to_one_account(local, engine):
    configure(local, engine)
    local.post("/api/users", json={"username": "bob", "password": PASSWORD})
    bob = TestClient(local.app, headers=HEADERS)
    bob.post("/api/login", json={"username": "bob", "password": PASSWORD})
    r = bob.get("/api/ai")
    assert r.status_code != 200 or r.json()["engine"] is None


def test_preset_needs_token(client):
    body = {"provider": "mistral", "model": "m"}
    assert client.put("/api/ai", json=body).status_code == 422
    assert client.put("/api/ai", json=body | {"token": "t", "url": "https://ailleurs.example"}).status_code == 200
    assert client.get("/api/ai").json()["engine"]["url"] == "https://api.mistral.ai/v1"


def test_openai_format(local, engine):
    configure(local, engine)
    r = local.post("/api/ai/page", json=PAGE | {"hint": "je suis le locataire"})
    assert r.json() == {"zones": [ZONE], "usage": None}, r.text
    path, _, body = engine.seen[0]
    assert path == "/v1/chat/completions" and body["model"] == "vision-1"
    assert "locataire" in body["messages"][1]["content"][1]["text"]


def test_anthropic_format(local, engine):
    engine.reply = lambda path, body: (200, {"stop_reason": "end_turn", "content": [
        {"type": "thinking", "thinking": ""}, {"type": "text", "text": json.dumps({"zones": [ZONE]})}]})
    configure(local, engine, format="anthropic")
    assert local.post("/api/ai/page", json=PAGE).json()["zones"] == [ZONE]
    path, headers, body = engine.seen[0]
    assert path == "/v1/messages" and headers["x-api-key"] == "jeton-secret" and "Authorization" not in headers
    assert body["output_config"]["format"]["type"] == "json_schema"
    engine.reply = lambda path, body: (200, {"stop_reason": "refusal", "content": []})
    r = local.post("/api/ai/page", json=PAGE)
    assert r.status_code == 422 and "refusé" in r.json()["error"]


def test_retry_without_schema(local, engine):
    normal = engine.reply
    engine.reply = lambda path, body: (400, {"error": "schema"}) if "response_format" in body else normal(path, body)
    configure(local, engine)
    assert local.post("/api/ai/page", json=PAGE).json()["zones"] == [ZONE]


def test_errors_do_not_close_the_session(local, engine):
    configure(local, engine)
    for status in (401, 429, 500):
        engine.reply = lambda path, body: (status, {"error": {"message": "détail"}})
        assert local.post("/api/ai/page", json=PAGE).status_code == 422


def test_models(local, engine):
    engine.reply = lambda path, body: (200, {"data": [{"id": "b"}, {"id": "a"}]})
    r = local.post("/api/ai/models", json={"provider": "custom", "url": engine.url})
    assert r.json() == {"models": ["a", "b"]}


def test_private_network_is_closed_by_default(client, engine):
    for url in (engine.url, engine.url.replace("127.0.0.1", "localhost"), "http://169.254.169.254/v1", "http://[::ffff:127.0.0.1]/v1"):
        r = client.post("/api/ai/models", json={"provider": "custom", "url": url})
        assert r.status_code == 422 and "réseau local" in r.json()["error"], url
    assert engine.seen == []
    r = client.post("/api/ai/models", json={"provider": "custom", "url": "http://1.1.1.1/v1"})
    assert "HTTPS" in r.json()["error"]
    for url in ("file:///etc/passwd", "https://a:b@example.org/v1", "https://example.org/v1?x=1", "rien"):
        assert client.post("/api/ai/models", json={"provider": "custom", "url": url}).status_code == 422


def test_answers_are_checked():
    page = {"width": 100, "height": 100, "labels": ["Nom"]}
    zones = [ZONE | {"x0": -50, "x1": 5000, "field": 7}, ZONE | {"x1": 60}, {"kind": "text"}, None,
             ZONE | {"kind": "signature"}, ZONE | {"x0": "NaN"}, ZONE | {"kind": "autre", "part": "autre"}]
    zones[4:] = [z | {"x0": 10, "x1": 90} if z["x0"] != "NaN" else z for z in zones[4:]]
    found = ai.parse_zones("```json\n" + json.dumps({"zones": zones}) + "\n```", page)
    assert [(z["kind"], z["field"], z["part"]) for z in found] == [("text", -1, "all"), ("signature", -1, "all"), ("text", 0, "all")]
    assert (found[0]["x0"], found[0]["x1"]) == (0, 100)
    with pytest.raises(ai.AiError):
        ai.parse_zones("désolé", page)


@pytest.mark.parametrize("usage,expected", [
    ({"prompt_tokens": 1200, "completion_tokens": 300, "total_tokens": 1500}, {"input": 1200, "output": 300}),
    ({"prompt_tokens": 1200, "completion_tokens": 300, "total_tokens": 2000}, {"input": 1200, "output": 800}),
    ({"input_tokens": 10, "cache_read_input_tokens": 990, "output_tokens": 50}, {"input": 1000, "output": 50}),
    ({"prompt_tokens": "x", "completion_tokens": None}, None), ("rien", None),
])
def test_usage(usage, expected):
    assert ai.read_usage({"usage": usage}) == (expected and expected | {"billed": None})


def test_usage_is_reported_even_on_failure(local, engine):
    engine.reply = lambda path, body: (200, {"usage": {"prompt_tokens": 900, "completion_tokens": 100}, "choices": [
        {"finish_reason": "length", "message": {"content": "{"}}]})
    configure(local, engine)
    r = local.post("/api/ai/page", json=PAGE)
    assert r.status_code == 422 and r.json()["usage"] == {"input": 900, "output": 100, "cost": None}


def test_place_and_split_date():
    page = {"width": 900, "height": 1200, "labels": ["Nom"]}
    zones = [ZONE | {"kind": "place"}, ZONE | {"kind": "date", "part": "year_end"}]
    found = ai.parse_zones(json.dumps({"zones": zones}), page)
    assert [(z["kind"], z["field"], z["part"]) for z in found] == [("place", -1, "all"), ("date", -1, "year_end")]


PRICES = {"anthropic/claude-x-5.6": (4, 20), "anthropic/claude-x-5.6:batch": (2, 10), "mistralai/pixtral-2502": (2, 6),
          "google/gemini-9": (1, 5), "openai/gpt-9": (3, 9), "openai/gpt-9-mini": (1, 2)}


@pytest.mark.parametrize("provider,model,expected", [
    ("anthropic", "claude-x-5-6", (4, 20)), ("anthropic", "claude-x-5-6-20261101", (4, 20)),
    ("gemini", "models/gemini-9", (1, 5)), ("openai", "gpt-9-2026-08-07", (3, 9)), ("openai", "gpt-9-mini", (1, 2)),
    ("mistral", "pixtral-2502", (2, 6)), ("openai", "claude-x-5-6", None), ("openai", "gpt-9-nano", None),
    ("openrouter", "anthropic/claude-x-5.6:batch", (2, 10)),
])
def test_price_lookup(provider, model, expected):
    assert ai.match_price(PRICES, provider, model) == expected


def test_price_list_is_checked():
    data = {"data": [{"id": "a/b", "pricing": {"prompt": "0.000004", "completion": "0.00002"}},
                     {"id": "a/auto", "pricing": {"prompt": "-1", "completion": "-1"}}, {"id": "a/c"}, None]}
    assert ai.read_prices(data) == {"a/b": (4, 20)} and ai.read_prices({}) == {}


def test_cost(local, engine):
    reply = {"choices": [{"finish_reason": "stop", "message": {"content": json.dumps({"zones": []})}}]}
    engine.reply = lambda path, body: (200, reply | {"usage": {"prompt_tokens": 2000, "completion_tokens": 500}})
    cost = lambda: local.post("/api/ai/page", json=PAGE).json()["usage"]["cost"]
    configure(local, engine)
    assert cost() is None
    configure(local, engine, price_in=4, price_out=20)
    assert cost() == pytest.approx(0.018)
    configure(local, engine, price_in=0, price_out=0)
    assert cost() == 0
    # Montant facturé annoncé par le moteur : prioritaire.
    engine.reply = lambda path, body: (200, reply | {"usage": {"prompt_tokens": 2000, "completion_tokens": 500, "cost": 0.5}})
    assert cost() == 0.5
    assert configure(local, engine, price_in=-1).status_code == 422


def test_missing_price_is_completed_once(client, monkeypatch):
    async def found(provider, model):
        return (4.0, 20.0)
    monkeypatch.setattr(ai, "find_price", found)
    assert client.post("/api/ai/price").json() == {"price_in": None, "price_out": None}
    body = {"provider": "mistral", "model": "m", "token": "t"}
    client.put("/api/ai", json=body)
    assert client.post("/api/ai/price").json() == {"price_in": 4, "price_out": 20}
    client.put("/api/ai", json=body | {"price_in": 1, "price_out": 2})
    assert client.post("/api/ai/price").json() == {"price_in": 1, "price_out": 2}


def test_topic_is_kept_only_for_known_text_zones():
    zones = [ZONE | {"field": -1, "topic": "representative"}, ZONE | {"topic": "inconnu"}, ZONE | {"kind": "initials"}]
    found = ai.parse_zones(json.dumps({"zones": zones}), PAGE)
    assert [(z["kind"], z["topic"]) for z in found] == [("text", "representative"), ("text", "none"), ("initials", "none")]
