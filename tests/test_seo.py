"""Référencement : ouvert seulement pour une instance publique, neutre sinon."""
import json
import re
import xml.etree.ElementTree as ET

import pytest
from fastapi.testclient import TestClient

URL = "https://pdf.example.org"


@pytest.fixture
def public(app_factory):
    return TestClient(app_factory(public_url=URL + "/", allow_guests=True, allow_registration=True))


@pytest.mark.parametrize("options", [{}, {"public_url": URL}, {"allow_guests": True}])
def test_private_by_default(app_factory, options):
    c = TestClient(app_factory(app_name="Mes <PDF>", **options))
    r = c.get("/")
    assert r.headers["x-robots-tag"] == "noindex"
    assert "<title>Mes &lt;PDF&gt;</title>" in r.text
    assert "canonical" not in r.text and "about" not in r.text and "<!--" not in r.text
    assert all(c.get(p).status_code == 404 for p in ("/robots.txt", "/sitemap.xml", "/llms.txt"))


def test_public_page(public):
    r = public.get("/")
    assert "x-robots-tag" not in r.headers and "<!--" not in r.text
    assert f'<link rel="canonical" href="{URL}/">' in r.text
    data = json.loads(re.search(r'ld\+json">(.*?)</script>', r.text)[1])
    assert {n["@type"] for n in data["@graph"]} == {"WebSite", "WebApplication", "FAQPage"}
    assert public.head("/").status_code == 200
    for path in ("/og.png", "/icon-180.png"):
        assert public.get(path).headers["content-type"] == "image/png"
    assert public.get("/api/state").headers["x-robots-tag"] == "noindex"


def test_public_files(public):
    robots = public.get("/robots.txt")
    assert robots.headers["content-type"].startswith("text/plain") and f"Sitemap: {URL}/sitemap.xml" in robots.text
    assert [e.text for e in ET.fromstring(public.get("/sitemap.xml").content).iter() if e.tag.endswith("loc")] == [URL + "/"]
    llms = public.get("/llms.txt").text
    assert llms.startswith("# Paperolle\n\n> ") and "Code source" not in llms


def test_source_link(app_factory):
    c = TestClient(app_factory(public_url=URL, allow_guests=True, source_url="https://git.example.org/x"))
    assert "https://git.example.org/x" in c.get("/llms.txt").text and "https://git.example.org/x" in c.get("/").text


@pytest.mark.parametrize("url", ["pdf.example.org", URL + "/pdf", "ftp://x"])
def test_bad_address(app_factory, url):
    with pytest.raises(ValueError):
        app_factory(public_url=url, allow_guests=True)
