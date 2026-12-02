"""Unit tests for api/now-playing.py (no network). Run: pytest scripts/"""
import importlib.util
import io
import json
import os
import urllib.error

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODULE_PATH = os.path.join(ROOT, "api", "now-playing.py")


def load_module():
    spec = importlib.util.spec_from_file_location("api_now_playing", MODULE_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def np_mod(monkeypatch):
    mod = load_module()
    mod._TOKEN_CACHE["token"] = None
    mod._TOKEN_CACHE["expires_at"] = 0
    monkeypatch.setenv("CLIENT_ID", "test-client-id")
    monkeypatch.setenv("CLIENT_SECRET", "test-client-secret")
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key")
    monkeypatch.delenv("SUPABASE_SERVICE_KEY", raising=False)
    monkeypatch.delenv("SUPABASE_ANON_KEY", raising=False)
    monkeypatch.delenv("SPOTIFY_CLIENT_ID", raising=False)
    monkeypatch.delenv("SPOTIFY_CLIENT_SECRET", raising=False)
    return mod


class FakeResponse:
    def __init__(self, status, body=None):
        self.status = status
        self._raw = b"" if body is None else json.dumps(body).encode("utf-8")

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def make_http_error(url, code, body=None):
    raw = b"" if body is None else json.dumps(body).encode("utf-8")
    return urllib.error.HTTPError(url, code, f"HTTP {code}", {}, io.BytesIO(raw))


class FakeHttpHandler:
    path = "/api/now-playing"

    def __init__(self, mod, command="GET"):
        self.command = command
        self.status = None
        self.headers = {}
        self.wfile = io.BytesIO()
        self._mod = mod

    def send_response(self, status):
        self.status = status

    def send_header(self, k, v):
        self.headers[k] = v

    def end_headers(self):
        pass

    def run(self):
        self._mod.handler.do_GET(self)


def test_active_track_playback_payload_cover_and_headers(np_mod, monkeypatch):
    calls = []
    monkeypatch.setattr(np_mod.time, "time", lambda: 1_700_000_000)

    def fake_urlopen(req, timeout=None):
        url = req.full_url
        method = req.get_method()
        calls.append((method, url, dict(req.header_items())))
        if "portfolio_data" in url and method == "GET":
            return FakeResponse(200, [{"value": {"refresh_token": "rt-old"}}])
        if "accounts.spotify.com/api/token" in url:
            return FakeResponse(200, {
                "access_token": "at-fresh",
                "expires_in": 3600,
                "refresh_token": "rt-new",
            })
        if "portfolio_data" in url and method == "PATCH":
            return FakeResponse(200, [{"key": "spotify_refresh_token"}])
        if "currently-playing" in url:
            return FakeResponse(200, {
                "is_playing": True,
                "currently_playing_type": "track",
                "item": {
                    "id": "track123",
                    "name": "White Teeth",
                    "artists": [{"name": "Ruel"}, {"name": "Someone Else"}],
                    "external_urls": {"spotify": "https://open.spotify.com/track/track123"},
                    "album": {
                        "name": "4TH WALL",
                        "images": [
                            {"url": "https://i.scdn.co/image/640", "width": 640},
                            {"url": "https://i.scdn.co/image/300", "width": 300},
                            {"url": "https://i.scdn.co/image/64", "width": 64},
                        ],
                    },
                },
            })
        raise AssertionError(f"Unexpected request: {method} {url}")

    monkeypatch.setattr(np_mod.urllib.request, "urlopen", fake_urlopen)

    h = FakeHttpHandler(np_mod, "GET")
    h.run()
    assert h.status == 200
    assert h.headers["Content-Type"] == "application/json"
    assert h.headers["Cache-Control"] == "public, max-age=15, s-maxage=20, stale-while-revalidate=40"
    assert h.headers["Access-Control-Allow-Origin"] == "*"

    body = json.loads(h.wfile.getvalue().decode("utf-8"))
    assert body == {
        "success": True,
        "playing": True,
        "track": {
            "title": "White Teeth",
            "artist": "Ruel, Someone Else",
            "album": "4TH WALL",
            "cover_url": "https://i.scdn.co/image/300",
            "spotify_url": "https://open.spotify.com/track/track123",
        },
    }

    supa_read = calls[0]
    assert supa_read[2]["Apikey"] == "test-service-role-key"
    assert supa_read[2]["Authorization"] == "Bearer test-service-role-key"


def test_cover_url_fallback_when_no_300px_image(np_mod):
    assert np_mod._pick_cover_url([
        {"url": "https://i.scdn.co/image/640", "width": 640},
        {"url": "https://i.scdn.co/image/64", "width": 64},
    ]) == "https://i.scdn.co/image/64"
    assert np_mod._pick_cover_url([
        {"url": "https://evil.example/cover.jpg", "width": 300},
        {"url": "https://i.scdn.co/image/no-width"},
    ]) == "https://i.scdn.co/image/no-width"
    assert np_mod._pick_cover_url([]) == ""


def test_shared_supabase_access_token_cache_hit_and_warm_memory_cache(np_mod, monkeypatch):
    calls = []
    monkeypatch.setattr(np_mod.time, "time", lambda: 1_700_000_000)

    def fake_urlopen(req, timeout=None):
        calls.append(req.full_url)
        if "portfolio_data" in req.full_url:
            return FakeResponse(200, [{
                "value": {
                    "refresh_token": "rt-1",
                    "access_token": "at-cached-in-supabase",
                    "expires_at": 1_700_000_500,
                }
            }])
        if "currently-playing" in req.full_url:
            return FakeResponse(204)
        raise AssertionError(f"Unexpected call: {req.full_url}")

    monkeypatch.setattr(np_mod.urllib.request, "urlopen", fake_urlopen)

    body1, cache1 = np_mod.get_now_playing_response()
    assert body1 == {"success": True, "playing": False}
    assert cache1 == np_mod.CACHE_HEADER
    assert len([c for c in calls if "accounts.spotify.com" in c]) == 0
    assert len([c for c in calls if "portfolio_data" in c]) == 1

    # Second request uses warm in-memory cache: 0 Supabase reads & 0 Spotify token calls
    calls.clear()
    body2, cache2 = np_mod.get_now_playing_response()
    assert body2 == {"success": True, "playing": False}
    assert cache2 == np_mod.CACHE_HEADER
    assert len(calls) == 1
    assert "currently-playing" in calls[0]


def test_cas_patch_writeback_and_conflict_does_not_upsert(np_mod, monkeypatch):
    monkeypatch.setattr(np_mod.time, "time", lambda: 1_700_000_000)
    patch_reqs = []
    methods = []

    def fake_urlopen(req, timeout=None):
        methods.append((req.get_method(), req.full_url))
        if "portfolio_data" in req.full_url and req.get_method() == "GET":
            return FakeResponse(200, [{"value": {"refresh_token": "rt+old/1=", "access_token": "expired", "expires_at": 1_699_999_000}}])
        if "accounts.spotify.com/api/token" in req.full_url:
            return FakeResponse(200, {"access_token": "at-new", "expires_in": 3600, "refresh_token": "rt-rotated"})
        if "portfolio_data" in req.full_url and req.get_method() == "PATCH":
            patch_reqs.append((req.full_url, dict(req.header_items()), json.loads(req.data.decode("utf-8"))))
            # Empty representation simulates CAS conflict (another writer already rotated)
            return FakeResponse(200, [])
        if "currently-playing" in req.full_url:
            return FakeResponse(204)
        raise AssertionError(f"Unexpected: {req.get_method()} {req.full_url}")

    monkeypatch.setattr(np_mod.urllib.request, "urlopen", fake_urlopen)
    body, _ = np_mod.get_now_playing_response()
    assert body == {"success": True, "playing": False}
    assert len(patch_reqs) == 1
    url, headers, payload = patch_reqs[0]
    assert "key=eq.spotify_refresh_token" in url
    assert "value->>refresh_token=eq.rt%2Bold%2F1%3D" in url
    assert headers["Prefer"] == "return=representation"
    assert payload == {
        "value": {
            "refresh_token": "rt-rotated",
            "access_token": "at-new",
            "expires_at": 1_700_003_600,
        }
    }
    assert all(m[0] != "POST" or "portfolio_data" not in m[1] for m in methods)


@pytest.mark.parametrize("mode", ["reuse_fresh_access", "retry_rotated_refresh"])
def test_400_invalid_grant_reread_recovery(np_mod, monkeypatch, mode):
    monkeypatch.setattr(np_mod.time, "time", lambda: 1_700_000_000)
    supabase_reads = 0
    token_calls = []

    def fake_urlopen(req, timeout=None):
        nonlocal supabase_reads
        url = req.full_url
        method = req.get_method()
        if "portfolio_data" in url and method == "GET":
            supabase_reads += 1
            if supabase_reads == 1:
                return FakeResponse(200, [{"value": {"refresh_token": "rt-stale"}}])
            if mode == "reuse_fresh_access":
                return FakeResponse(200, [{"value": {
                    "refresh_token": "rt-concurrent",
                    "access_token": "at-concurrent",
                    "expires_at": 1_700_001_000,
                }}])
            return FakeResponse(200, [{"value": {"refresh_token": "rt-concurrent"}}])
        if "accounts.spotify.com/api/token" in url:
            body_str = req.data.decode("utf-8")
            token_calls.append(body_str)
            if "rt-stale" in body_str:
                raise make_http_error(url, 400, {"error": "invalid_grant"})
            return FakeResponse(200, {"access_token": "at-from-concurrent", "expires_in": 3600})
        if "portfolio_data" in url and method == "PATCH":
            return FakeResponse(200, [{"key": "spotify_refresh_token"}])
        if "currently-playing" in url:
            auth = dict(req.header_items())["Authorization"]
            expected = "Bearer at-concurrent" if mode == "reuse_fresh_access" else "Bearer at-from-concurrent"
            assert auth == expected
            return FakeResponse(204)
        raise AssertionError(f"Unexpected: {method} {url}")

    monkeypatch.setattr(np_mod.urllib.request, "urlopen", fake_urlopen)
    body, cache_hdr = np_mod.get_now_playing_response()
    assert body == {"success": True, "playing": False}
    assert cache_hdr == np_mod.CACHE_HEADER
    assert supabase_reads == 2
    assert len(token_calls) == (1 if mode == "reuse_fresh_access" else 2)


def test_401_from_currently_playing_rereads_supabase_before_refreshing(np_mod, monkeypatch):
    monkeypatch.setattr(np_mod.time, "time", lambda: 1_700_000_000)
    np_mod._TOKEN_CACHE["token"] = "at-rejected"
    np_mod._TOKEN_CACHE["expires_at"] = 1_700_002_000

    token_refresh_calls = 0
    playback_auths = []

    def fake_urlopen(req, timeout=None):
        nonlocal token_refresh_calls
        url = req.full_url
        if "currently-playing" in url:
            auth = dict(req.header_items())["Authorization"]
            playback_auths.append(auth)
            if auth == "Bearer at-rejected":
                raise make_http_error(url, 401)
            return FakeResponse(204)
        if "portfolio_data" in url and req.get_method() == "GET":
            return FakeResponse(200, [{"value": {
                "refresh_token": "rt-1",
                "access_token": "at-server-wrote",
                "expires_at": 1_700_003_000,
            }}])
        if "accounts.spotify.com/api/token" in url:
            token_refresh_calls += 1
            return FakeResponse(200, {"access_token": "at-refreshed", "expires_in": 3600})
        raise AssertionError(f"Unexpected: {url}")

    monkeypatch.setattr(np_mod.urllib.request, "urlopen", fake_urlopen)
    body, cache_hdr = np_mod.get_now_playing_response()
    assert body == {"success": True, "playing": False}
    assert cache_hdr == np_mod.CACHE_HEADER
    assert playback_auths == ["Bearer at-rejected", "Bearer at-server-wrote"]
    assert token_refresh_calls == 0


def test_401_when_supabase_has_same_rejected_token_refreshes_and_retries(np_mod, monkeypatch):
    monkeypatch.setattr(np_mod.time, "time", lambda: 1_700_000_000)
    np_mod._TOKEN_CACHE["token"] = "at-rejected"
    np_mod._TOKEN_CACHE["expires_at"] = 1_700_002_000

    playback_auths = []

    def fake_urlopen(req, timeout=None):
        url = req.full_url
        if "currently-playing" in url:
            auth = dict(req.header_items())["Authorization"]
            playback_auths.append(auth)
            if auth == "Bearer at-rejected":
                raise make_http_error(url, 401)
            return FakeResponse(204)
        if "portfolio_data" in url and req.get_method() == "GET":
            return FakeResponse(200, [{"value": {
                "refresh_token": "rt-1",
                "access_token": "at-rejected",
                "expires_at": 1_700_003_000,
            }}])
        if "accounts.spotify.com/api/token" in url:
            return FakeResponse(200, {"access_token": "at-brand-new", "expires_in": 3600})
        if "portfolio_data" in url and req.get_method() == "PATCH":
            return FakeResponse(200, [{"key": "spotify_refresh_token"}])
        raise AssertionError(f"Unexpected: {url}")

    monkeypatch.setattr(np_mod.urllib.request, "urlopen", fake_urlopen)
    body, _ = np_mod.get_now_playing_response()
    assert body == {"success": True, "playing": False}
    assert playback_auths == ["Bearer at-rejected", "Bearer at-brand-new"]


@pytest.mark.parametrize("status, payload", [
    (204, None),
    (200, {"is_playing": False, "currently_playing_type": "track", "item": {"name": "Song"}}),
    (200, {"is_playing": True, "currently_playing_type": "episode", "item": {"name": "Podcast"}}),
])
def test_non_playing_and_episode_states(np_mod, monkeypatch, status, payload):
    np_mod._TOKEN_CACHE["token"] = "at-valid"
    np_mod._TOKEN_CACHE["expires_at"] = 9_999_999_999
    monkeypatch.setattr(np_mod.urllib.request, "urlopen", lambda req, timeout=None: FakeResponse(status, payload))

    body, cache_hdr = np_mod.get_now_playing_response()
    assert body == {"success": True, "playing": False}
    assert cache_hdr == np_mod.CACHE_HEADER


def test_403_missing_scope_logs_diagnostic_and_returns_no_store(np_mod, monkeypatch, capsys):
    np_mod._TOKEN_CACHE["token"] = "secret-access-token"
    np_mod._TOKEN_CACHE["expires_at"] = 9_999_999_999

    def fake_urlopen(req, timeout=None):
        raise make_http_error(req.full_url, 403, {"error": {"status": 403}})

    monkeypatch.setattr(np_mod.urllib.request, "urlopen", fake_urlopen)
    body, cache_hdr = np_mod.get_now_playing_response()
    assert body == {"success": True, "playing": False}
    assert cache_hdr == np_mod.NO_CACHE_HEADER
    out = capsys.readouterr().out
    assert "user-read-currently-playing" in out
    assert "secret-access-token" not in out
    assert "test-client-secret" not in out
    assert "test-service-role-key" not in out


def test_missing_service_role_key_ignores_anon_key(np_mod, monkeypatch):
    monkeypatch.delenv("SUPABASE_SERVICE_ROLE_KEY")
    monkeypatch.setenv("SUPABASE_ANON_KEY", "anon-key-must-never-be-used")
    monkeypatch.setattr(
        np_mod.urllib.request,
        "urlopen",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("Must not hit network")),
    )
    body, cache_hdr = np_mod.get_now_playing_response()
    assert body == {"success": True, "playing": False}
    assert cache_hdr == np_mod.NO_CACHE_HEADER


def test_missing_supabase_row_and_timeout_graceful_fallback(np_mod, monkeypatch, capsys):
    monkeypatch.setattr(np_mod.urllib.request, "urlopen", lambda req, timeout=None: FakeResponse(200, []))
    body, cache_hdr = np_mod.get_now_playing_response()
    assert body == {"success": True, "playing": False}
    assert cache_hdr == np_mod.NO_CACHE_HEADER

    def raise_timeout(*args, **kwargs):
        raise TimeoutError("timed out with test-client-secret")

    monkeypatch.setattr(np_mod.urllib.request, "urlopen", raise_timeout)
    body2, cache_hdr2 = np_mod.get_now_playing_response()
    assert body2 == {"success": True, "playing": False}
    assert cache_hdr2 == np_mod.NO_CACHE_HEADER
    captured = capsys.readouterr()
    assert "test-client-secret" not in captured.out + captured.err
    assert "test-service-role-key" not in captured.out + captured.err


def test_head_request_returns_200_with_empty_body(np_mod, monkeypatch):
    monkeypatch.delenv("SUPABASE_SERVICE_ROLE_KEY")
    h = FakeHttpHandler(np_mod, "HEAD")
    h.run()
    assert h.status == 200
    assert int(h.headers["Content-Length"]) > 0
    assert h.wfile.getvalue() == b""


def test_accepts_supabase_service_key_alias(np_mod, monkeypatch):
    monkeypatch.delenv("SUPABASE_SERVICE_ROLE_KEY")
    monkeypatch.setenv("SUPABASE_SERVICE_KEY", "test-service-key-alias")
    cfg = np_mod._load_config()
    assert cfg is not None
    assert cfg["service_key"] == "test-service-key-alias"
