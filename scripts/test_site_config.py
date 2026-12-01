"""Checks the pages against vercel.json (no network). Run: pytest scripts/"""
import base64
import glob
import hashlib
import json
import os
import re

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PAGES = [os.path.relpath(p, ROOT) for p in [
    os.path.join(ROOT, "index.html"), os.path.join(ROOT, "404.html"),
    *sorted(glob.glob(os.path.join(ROOT, "library", "*.html"))),
    *sorted(glob.glob(os.path.join(ROOT, "projects", "*", "index.html"))),
]]


def read(path):
    with open(os.path.join(ROOT, path), encoding="utf-8") as f:
        return f.read()


def csp_directives():
    config = json.loads(read("vercel.json"))
    rule = next(r for r in config["headers"] if r["source"] == "/(.*)")
    value = next(h["value"] for h in rule["headers"] if h["key"].startswith("Content-Security-Policy"))
    return {d.split()[0]: d.split()[1:] for d in (part.strip() for part in value.split(";")) if d}


@pytest.mark.parametrize("page", PAGES)
def test_inline_scripts_are_allowed_by_csp_hash(page):
    # Editing an inline <script> changes its hash: update script-src in vercel.json to match
    allowed = csp_directives()["script-src"]
    for body in re.findall(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", read(page), re.S):
        digest = base64.b64encode(hashlib.sha256(body.encode()).digest()).decode()
        assert f"'sha256-{digest}'" in allowed, f"{page}: inline script not in the CSP: {body[:60]}"


@pytest.mark.parametrize("page", PAGES)
def test_no_inline_event_handlers(page):
    # A CSP without 'unsafe-inline' scripts blocks onclick= and friends
    assert not re.search(r"<[^>]+\son[a-z]+\s*=", read(page)), page


def test_csp_hashes_are_all_in_use():
    in_use = set()
    for page in PAGES:
        for body in re.findall(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", read(page), re.S):
            in_use.add("'sha256-" + base64.b64encode(hashlib.sha256(body.encode()).digest()).decode() + "'")
    listed = {s for s in csp_directives()["script-src"] if s.startswith("'sha256-")}
    assert listed == in_use


def test_rewrite_destinations_exist():
    for rule in json.loads(read("vercel.json"))["rewrites"]:
        dest = rule["destination"].split("?", 1)[0]
        if "$" not in dest:
            rel = dest.lstrip("/")
            if rel.startswith("api/") and not rel.endswith(".py"):
                rel += ".py"
            assert os.path.isfile(os.path.join(ROOT, rel)), rule


def test_agent_readiness_markdown_negotiation_and_discovery():
    config = json.loads(read("vercel.json"))
    md_sources = {
        r["source"]
        for r in config.get("rewrites", [])
        if any(
            c.get("type") == "header" and c.get("key", "").lower() == "accept" and "text/markdown" in c.get("value", "")
            for c in r.get("has", [])
        )
    }
    assert {"/", "/library/music", "/library/cinema", "/projects/real-deepfake-or-ai"} <= md_sources

    root_headers = {
        h["key"].lower(): h["value"]
        for r in config.get("headers", [])
        if r["source"] == "/"
        for h in r["headers"]
    }
    assert "accept" in root_headers.get("vary", "").lower()
    assert 'rel="api-catalog"' in root_headers.get("link", "")
    assert 'type="text/markdown"' in root_headers.get("link", "")

    catalog = json.loads(read(".well-known/api-catalog"))
    assert isinstance(catalog.get("linkset"), list) and len(catalog["linkset"]) >= 4
    anchors = {entry["anchor"] for entry in catalog["linkset"]}
    assert "https://simplyigit.me/api/dashboard" in anchors


def test_markdown_endpoint_renders_all_pages():
    import importlib.util

    spec = importlib.util.spec_from_file_location("api_markdown", os.path.join(ROOT, "api", "markdown.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    for page in ("home", "music", "cinema", "detector"):
        md = mod.render_page_markdown(page)
        assert md.startswith("# "), page
        assert "mailto:" not in md.lower()


@pytest.mark.parametrize("page", [p for p in PAGES if p != "library/reading.html"])
def test_retired_reading_page_is_not_linked(page):
    # vercel.json redirects /library/reading home: nothing should link there
    assert 'href="/library/reading"' not in read(page), page


def test_reading_page_redirects_home():
    redirects = json.loads(read("vercel.json")).get("redirects", [])
    assert {"source": "/library/reading", "destination": "/", "permanent": False} in redirects


def test_stats_badge_does_not_use_raw_track_color_for_text():
    css = read("assets/css/music.css")
    match = re.search(r"\.stats-badge\s*\{([^}]*)\}", css)
    assert match, ".stats-badge rule not found in assets/css/music.css"
    assert not re.search(r"color\s*:\s*rgb\(var\(--track-color-rgb", match.group(1))


def test_detector_model_expected_bytes_matches_file():
    js = read("assets/js/pages/project-detail.js")
    match = re.search(r"MODEL_EXPECTED_BYTES\s*=\s*(\d+)\s*;", js)
    assert match, "MODEL_EXPECTED_BYTES not found in project-detail.js"
    model_path = os.path.join(ROOT, "assets", "models", "convnext_sgd_int8.v1.onnx")
    assert int(match.group(1)) == os.path.getsize(model_path)
