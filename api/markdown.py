"""Markdown representation of simplyigit.me pages for agents sending Accept: text/markdown.

Pure stdlib for fast Vercel cold starts. Reads live data from Supabase when configured and falls
back cleanly to the checked-in /data/*.json snapshots so agents always get a 200 Markdown response.
"""
from http.server import BaseHTTPRequestHandler
import json
import os
import sys
from urllib.parse import parse_qs, urlsplit

API_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(API_DIR)
sys.path.insert(0, API_DIR)
from _supabase import CACHE_HEADER, fetch_values, strip_full_lyrics  # noqa: E402


def _load_snapshot(name):
    path = os.path.join(ROOT_DIR, "data", f"{name}.json")
    try:
        with open(path, encoding="utf-8") as f:
            payload = json.load(f)
        return payload.get("data", payload) if isinstance(payload, dict) else payload
    except OSError:
        return {}


def _load_sections(keys):
    """Fetch requested sections from Supabase, falling back per-key to static /data snapshots."""
    values = {}
    try:
        values = fetch_values(list(keys)) or {}
    except Exception:
        values = {}
    out = {}
    for key in keys:
        val = values.get(key)
        if not val:
            val = _load_snapshot(key)
        out[key] = strip_full_lyrics(val) if key == "spotify" else val
    return out


def _render_home():
    data = _load_sections(["spotify", "movies", "projects"])
    spotify = data.get("spotify") or {}
    movies = data.get("movies") or {}
    projects = data.get("projects") or []
    qa = _load_snapshot("memoji-qa")

    tracks = spotify.get("top_tracks_last_month") or []
    artists = spotify.get("top_artists_last_month") or []
    recent_films = movies.get("recent_activity") or []

    lines = [
        "# yiğit — ML & Software Developer",
        "",
        "Personal portfolio of Yiğit (`simplyigit.me`): machine learning engineering, creative web UI, and live Spotify & Letterboxd feeds.",
        "",
        "## Links",
        "- Website: https://simplyigit.me/",
        "- GitHub: https://github.com/simplyigit",
        "- LinkedIn: https://www.linkedin.com/in/simplyigit/",
        "- Music: https://simplyigit.me/library/music",
        "- Cinema: https://simplyigit.me/library/cinema",
        "- Real, Deepfake or AI Detector: https://simplyigit.me/projects/real-deepfake-or-ai",
        "- Public API Catalog: https://simplyigit.me/.well-known/api-catalog",
        "",
    ]

    proj_entries = []
    if isinstance(projects, dict):
        for repo, meta in list(projects.items())[:6]:
            if isinstance(meta, dict):
                proj_entries.append((meta.get("name") or repo, meta.get("description") or "", meta.get("url") or f"https://github.com/{repo}"))
            else:
                proj_entries.append((repo, "", f"https://github.com/{repo}"))
    elif isinstance(projects, list):
        for proj in projects[:6]:
            if isinstance(proj, dict):
                proj_entries.append((proj.get("name") or proj.get("title") or "Project", proj.get("description") or "", proj.get("url") or proj.get("html_url") or ""))

    if proj_entries:
        lines.append("## Projects")
        for name, desc, url in proj_entries:
            entry = f"- **{name}**"
            if desc:
                entry += f": {desc}"
            if url:
                entry += f" ({url})"
            lines.append(entry)
        lines.append("")

    if tracks or artists or recent_films:
        lines.append("## Right Now (Live Data)")
        if tracks:
            t0 = tracks[0]
            lines.append(f"- **#1 Track this month:** {t0.get('title', '')} — {t0.get('artist', '')} ({t0.get('playcount', 0)} plays)")
        if artists:
            a0 = artists[0]
            lines.append(f"- **#1 Artist this month:** {a0.get('name', '')} ({a0.get('playcount', 0)} plays)")
        if recent_films:
            f0 = recent_films[0]
            rating = f" ({f0['rating']})" if f0.get("rating") else ""
            lines.append(f"- **Latest film watched:** {f0.get('title', '')}{rating}")
        lines.append("")

    prompts = qa.get("prompts") if isinstance(qa, dict) else None
    if prompts:
        lines.append("## Quick Q&A")
        for item in prompts:
            if not isinstance(item, dict):
                continue
            q = item.get("question")
            a = item.get("answer")
            if q and a:
                lines.append(f"- **{q}** {a}")
        lines.append("")

    return "\n".join(lines).strip() + "\n"


def _render_music():
    spotify = _load_sections(["spotify"]).get("spotify") or {}
    tracks = spotify.get("top_tracks_last_month") or []
    artists = spotify.get("top_artists_last_month") or []
    albums = spotify.get("favorite_albums") or []

    lines = [
        "# Heavy Rotation — yiğit",
        "",
        "Live monthly Spotify & Last.fm listening stats plus all-time favorite albums (`https://simplyigit.me/library/music`).",
        "",
    ]

    if tracks:
        lines.append("## Top Tracks (Past Month)")
        for i, t in enumerate(tracks, 1):
            url = f" — {t['spotify_url']}" if t.get("spotify_url") else ""
            lines.append(f"{i}. **{t.get('title', '')}** by {t.get('artist', '')} ({t.get('playcount', 0)} plays){url}")
        lines.append("")

    if artists:
        lines.append("## Top Artists (Past Month)")
        for i, a in enumerate(artists, 1):
            extra = ""
            top_track = a.get("top_track")
            if i == 1 and isinstance(top_track, dict) and top_track.get("title"):
                extra = f" · Top song: {top_track['title']} ({top_track.get('playcount', 0)} plays)"
            lines.append(f"{i}. **{a.get('name', '')}** ({a.get('playcount', 0)} plays){extra}")
        lines.append("")

    if albums:
        lines.append("## All-Time Favorite Albums")
        for al in albums:
            lines.append(f"- **{al.get('title', '')}** — {al.get('artist', '')}")
        lines.append("")

    return "\n".join(lines).strip() + "\n"


def _render_cinema():
    movies = _load_sections(["movies"]).get("movies") or {}
    favorites = movies.get("favorite_films") or []
    recent = movies.get("recent_activity") or []
    watchlist = movies.get("watchlist") or []

    lines = [
        "# Cinema — yiğit",
        "",
        "Films synced live from Letterboxd (`https://simplyigit.me/library/cinema`).",
        "",
    ]

    if favorites:
        lines.append("## All-Time Favorites")
        for f in favorites:
            lines.append(f"- {f.get('title', '')}")
        lines.append("")

    if recent:
        lines.append("## Recent Watches")
        for f in recent[:6]:
            meta = []
            if f.get("rating"):
                meta.append(f["rating"])
            if f.get("watched_date"):
                meta.append(f["watched_date"])
            if f.get("is_favorite"):
                meta.append("liked")
            if f.get("is_rewatch"):
                meta.append("rewatch")
            suffix = f" ({', '.join(meta)})" if meta else ""
            excerpt = f" — \"{f['review_excerpt']}\"" if f.get("review_excerpt") else ""
            lines.append(f"- **{f.get('title', '')}**{suffix}{excerpt}")
        lines.append("")

    if watchlist:
        lines.append("## Watchlist")
        for f in watchlist[:6]:
            lines.append(f"- {f.get('title', '')}")
        lines.append("")

    return "\n".join(lines).strip() + "\n"


def _render_detector():
    return "\n".join([
        "# Real, Deepfake or AI — Live In-Browser Detector",
        "",
        "Interactive image authenticity classifier running 100% client-side in the browser (`https://simplyigit.me/projects/real-deepfake-or-ai`).",
        "",
        "## Overview",
        "- **Classes:** Real photograph, Deepfake (face swap / manipulation), or AI-generated image.",
        "- **Model:** Quantized INT8 ConvNeXt-Tiny (`convnext_sgd_int8.v1.onnx`) outputting class probabilities and a 768-D embedding vector.",
        "- **Execution:** Runs locally via ONNX Runtime Web inside a dedicated Web Worker (zero server upload; images never leave the visitor's device).",
        "- **Preprocessing:** Matches training-time Pillow 13.0.0 Lanczos resize (224×224 with 5% center crop) and ImageNet normalization.",
        "- **Telemetry:** Displays measured inference latency (ms), 768-D embedding L2 norm, and a bi-polar embedding barcode.",
        "- **Repository:** https://github.com/simplyigit/Real-Deepfake-or-AI",
        "",
    ])


RENDERERS = {
    "home": _render_home,
    "music": _render_music,
    "cinema": _render_cinema,
    "detector": _render_detector,
}


def render_page_markdown(page):
    key = (page or "home").strip().lower()
    renderer = RENDERERS.get(key, _render_home)
    return renderer()


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        query = parse_qs(urlsplit(self.path).query)
        page = (query.get("page") or ["home"])[0]
        body = render_page_markdown(page).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "text/markdown; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Vary", "Accept")
        self.send_header("Cache-Control", CACHE_HEADER)
        self.send_header("X-Markdown-Tokens", str(max(1, len(body) // 4)))
        self.end_headers()
        if getattr(self, "command", "GET") != "HEAD":
            self.wfile.write(body)

    do_HEAD = do_GET
