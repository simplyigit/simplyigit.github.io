"""Vercel Python serverless function for live Spotify playback (/api/now-playing).

Pure stdlib for fast cold starts. Shares the unified `spotify_refresh_token` row
in Supabase `portfolio_data` (via SUPABASE_SERVICE_ROLE_KEY only) using a two-level
access_token cache and compare-and-swap (CAS) writeback to avoid refresh races.
"""
import base64
from http.server import BaseHTTPRequestHandler
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

CACHE_HEADER = "public, max-age=15, s-maxage=20, stale-while-revalidate=40"
NO_CACHE_HEADER = "no-store, no-cache, must-revalidate, max-age=0"
TOKEN_EXPIRY_MARGIN = 90
REQUEST_TIMEOUT = 4

SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token"
SPOTIFY_NOW_PLAYING_URL = "https://api.spotify.com/v1/me/player/currently-playing?additional_types=track"
TOKEN_ROW_KEY = "spotify_refresh_token"

_TOKEN_CACHE = {"token": None, "expires_at": 0}


def _load_config():
    """Returns Spotify/Supabase service-role config, or None if any required var is missing."""
    client_id = (os.environ.get("CLIENT_ID") or os.environ.get("SPOTIFY_CLIENT_ID") or "").strip()
    client_secret = (os.environ.get("CLIENT_SECRET") or os.environ.get("SPOTIFY_CLIENT_SECRET") or "").strip()
    supabase_url = (os.environ.get("SUPABASE_URL") or "").strip().rstrip("/")
    # Strictly service key (matches scripts/sync_data.py): never fall back to SUPABASE_ANON_KEY.
    service_key = (
        os.environ.get("SUPABASE_SERVICE_KEY")
        or os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
        or ""
    ).strip()
    if not all((client_id, client_secret, supabase_url, service_key)):
        return None
    return {
        "client_id": client_id,
        "client_secret": client_secret,
        "supabase_url": supabase_url,
        "service_key": service_key,
    }


def _supabase_headers(service_key, extra=None):
    headers = {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
        "Accept": "application/json",
    }
    if extra:
        headers.update(extra)
    return headers


def _read_token_row(supabase_url, service_key):
    """Reads the unified `spotify_refresh_token` value dict from Supabase, or returns None."""
    req = urllib.request.Request(
        f"{supabase_url}/rest/v1/portfolio_data?key=eq.{TOKEN_ROW_KEY}&select=value",
        headers=_supabase_headers(service_key),
    )
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as res:
        if res.status != 200:
            raise RuntimeError(f"Supabase read returned HTTP {res.status}")
        rows = json.loads(res.read().decode("utf-8"))
    if not isinstance(rows, list) or not rows:
        return None
    value = rows[0].get("value")
    return value if isinstance(value, dict) else None


def _cas_write_token_row(supabase_url, service_key, old_refresh, new_value):
    """Conditionally updates `spotify_refresh_token` only if refresh_token still matches `old_refresh`."""
    encoded_old = urllib.parse.quote(old_refresh, safe="")
    url = (
        f"{supabase_url}/rest/v1/portfolio_data"
        f"?key=eq.{TOKEN_ROW_KEY}&value->>refresh_token=eq.{encoded_old}"
    )
    body = json.dumps({"value": new_value}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="PATCH",
        headers=_supabase_headers(
            service_key,
            {"Content-Type": "application/json", "Prefer": "return=representation"},
        ),
    )
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as res:
            if res.status not in (200, 204):
                print(f"/api/now-playing token writeback returned HTTP {res.status}")
                return False
            raw = res.read().decode("utf-8").strip()
            if not raw:
                return False
            rows = json.loads(raw)
            return isinstance(rows, list) and len(rows) > 0
    except Exception as e:
        print(f"/api/now-playing token writeback failed: {type(e).__name__}")
        return False


def _request_spotify_token(client_id, client_secret, refresh_token):
    """Exchanges `refresh_token` for a Spotify access token. Returns (status_code, json_dict)."""
    basic = base64.b64encode(f"{client_id}:{client_secret}".encode("utf-8")).decode("ascii")
    form = urllib.parse.urlencode({"grant_type": "refresh_token", "refresh_token": refresh_token}).encode("utf-8")
    req = urllib.request.Request(
        SPOTIFY_TOKEN_URL,
        data=form,
        method="POST",
        headers={
            "Authorization": f"Basic {basic}",
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as res:
            return res.status, json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_data = {}
        try:
            raw = e.read().decode("utf-8")
            parsed = json.loads(raw) if raw else {}
            if isinstance(parsed, dict):
                err_data = parsed
        except Exception:
            pass
        return e.code, err_data


def _is_fresh_cached(access_token, expires_at, now, rejected_token=None):
    return (
        isinstance(access_token, str)
        and bool(access_token)
        and access_token != rejected_token
        and isinstance(expires_at, (int, float))
        and now < expires_at - TOKEN_EXPIRY_MARGIN
    )


def _get_access_token(cfg, *, force_refresh=False, rejected_token=None):
    """Returns a valid Spotify access token via memory cache, Supabase cache, or CAS refresh."""
    now = time.time()
    if (
        not force_refresh
        and _is_fresh_cached(_TOKEN_CACHE.get("token"), _TOKEN_CACHE.get("expires_at"), now, rejected_token)
    ):
        return _TOKEN_CACHE["token"]

    row = _read_token_row(cfg["supabase_url"], cfg["service_key"])
    if not isinstance(row, dict) or not row.get("refresh_token"):
        return None

    stored_refresh = row["refresh_token"]
    if _is_fresh_cached(row.get("access_token"), row.get("expires_at"), now, rejected_token):
        _TOKEN_CACHE["token"] = row["access_token"]
        _TOKEN_CACHE["expires_at"] = row["expires_at"]
        return row["access_token"]

    status, payload = _request_spotify_token(cfg["client_id"], cfg["client_secret"], stored_refresh)
    if status == 400 and payload.get("error") == "invalid_grant":
        fresh_row = _read_token_row(cfg["supabase_url"], cfg["service_key"])
        if isinstance(fresh_row, dict):
            if _is_fresh_cached(fresh_row.get("access_token"), fresh_row.get("expires_at"), time.time(), rejected_token):
                _TOKEN_CACHE["token"] = fresh_row["access_token"]
                _TOKEN_CACHE["expires_at"] = fresh_row["expires_at"]
                return fresh_row["access_token"]
            newer_refresh = fresh_row.get("refresh_token")
            if isinstance(newer_refresh, str) and newer_refresh and newer_refresh != stored_refresh:
                stored_refresh = newer_refresh
                status, payload = _request_spotify_token(cfg["client_id"], cfg["client_secret"], stored_refresh)

    if status != 200:
        raise RuntimeError(f"Spotify token refresh returned HTTP {status}")

    new_access = payload.get("access_token")
    if not isinstance(new_access, str) or not new_access:
        raise RuntimeError("Spotify token response missing access_token")

    expires_in = int(payload.get("expires_in") or 3600)
    new_refresh = payload.get("refresh_token") or stored_refresh
    new_expires_at = int(time.time() + expires_in)

    _TOKEN_CACHE["token"] = new_access
    _TOKEN_CACHE["expires_at"] = new_expires_at

    _cas_write_token_row(
        cfg["supabase_url"],
        cfg["service_key"],
        stored_refresh,
        {
            "refresh_token": new_refresh,
            "access_token": new_access,
            "expires_at": new_expires_at,
        },
    )
    return new_access


def _pick_cover_url(images):
    """Picks a ~300px i.scdn.co album cover URL, falling back cleanly."""
    if not isinstance(images, list):
        return ""
    valid = [
        img for img in images
        if isinstance(img, dict)
        and isinstance(img.get("url"), str)
        and img["url"].startswith("https://i.scdn.co/")
    ]
    if not valid:
        return ""
    medium = [
        img for img in valid
        if isinstance(img.get("width"), int) and 200 <= img["width"] <= 350
    ]
    if medium:
        return min(medium, key=lambda img: abs(img["width"] - 300))["url"]
    with_width = [img for img in valid if isinstance(img.get("width"), int) and img["width"] > 0]
    if with_width:
        return min(with_width, key=lambda img: img["width"])["url"]
    return valid[0]["url"]


def _fetch_currently_playing(access_token):
    req = urllib.request.Request(
        SPOTIFY_NOW_PLAYING_URL,
        headers={
            "Authorization": f"Bearer {access_token}",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as res:
            if res.status == 204:
                return 204, None
            raw = res.read().decode("utf-8").strip()
            return res.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        return e.code, None


def _build_track_payload(data):
    if (
        not isinstance(data, dict)
        or not data.get("is_playing")
        or data.get("currently_playing_type") != "track"
        or not isinstance(data.get("item"), dict)
    ):
        return {"success": True, "playing": False}

    item = data["item"]
    title = (item.get("name") or "").strip()
    if not title:
        return {"success": True, "playing": False}

    artists = [
        a.get("name", "").strip()
        for a in (item.get("artists") or [])
        if isinstance(a, dict) and a.get("name")
    ]
    album_obj = item.get("album") if isinstance(item.get("album"), dict) else {}
    ext_urls = item.get("external_urls") if isinstance(item.get("external_urls"), dict) else {}
    spotify_url = ext_urls.get("spotify") or (
        f"https://open.spotify.com/track/{item['id']}" if item.get("id") else ""
    )

    return {
        "success": True,
        "playing": True,
        "track": {
            "title": title,
            "artist": ", ".join(artists),
            "album": (album_obj.get("name") or "").strip(),
            "cover_url": _pick_cover_url(album_obj.get("images")),
            "spotify_url": spotify_url,
        },
    }


def get_now_playing_response():
    """Returns (response_dict, cache_control_header). Never raises or leaks secrets."""
    cfg = _load_config()
    if cfg is None:
        return {"success": True, "playing": False}, NO_CACHE_HEADER

    try:
        token = _get_access_token(cfg)
        if token is None:
            return {"success": True, "playing": False}, NO_CACHE_HEADER

        status, data = _fetch_currently_playing(token)
        if status == 401:
            _TOKEN_CACHE["token"] = None
            _TOKEN_CACHE["expires_at"] = 0
            token = _get_access_token(cfg, force_refresh=True, rejected_token=token)
            if token is None:
                return {"success": True, "playing": False}, NO_CACHE_HEADER
            status, data = _fetch_currently_playing(token)

        if status == 403:
            print("Spotify currently-playing returned 403 (check user-read-currently-playing scope)")
            return {"success": True, "playing": False}, NO_CACHE_HEADER
        if status == 204:
            return {"success": True, "playing": False}, CACHE_HEADER
        if status == 200:
            return _build_track_payload(data), CACHE_HEADER

        print(f"/api/now-playing Spotify returned HTTP {status}")
        return {"success": True, "playing": False}, NO_CACHE_HEADER
    except Exception as e:
        print(f"/api/now-playing error: {type(e).__name__}")
        return {"success": True, "playing": False}, NO_CACHE_HEADER


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body, cache_header = get_now_playing_response()
        payload = json.dumps(body).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", cache_header)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if getattr(self, "command", "GET") != "HEAD":
            self.wfile.write(payload)

    do_HEAD = do_GET
