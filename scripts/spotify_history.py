"""Direct Spotify listening history storage, deduplication, and rolling chart computation.

Replaces Last.fm completely:
- Supabase `portfolio_data` row (`key = "spotify_play_log"`) holds a compact rolling 35-day
  log of qualified Spotify plays (~170 KB JSONB), updated hourly from
  `/v1/me/player/recently-played`.
- Optional local SQLite archive (`~/.local/share/simplyigit-sync/spotify_history.db`) holds
  the complete lifetime history (2019 -> present) seeded from Spotify Extended Streaming
  History exports and continuously appended on every sync.
"""
from collections import defaultdict
from datetime import datetime, timezone
import glob
import json
import os
import sqlite3
import time

PLAY_LOG_KEY = "spotify_play_log"
MIN_PLAY_MS = 30_000
CHART_WINDOW_DAYS = 30
LOG_RETENTION_DAYS = 35
DEDUPE_WINDOW_SEC = 10
DEFAULT_HISTORY_DB = os.path.expanduser("~/.local/share/simplyigit-sync/spotify_history.db")


def parse_iso_epoch(ts_str):
    """Parses a Spotify ISO-8601 UTC timestamp into integer epoch seconds, or None."""
    if not ts_str or not isinstance(ts_str, str):
        return None
    try:
        dt = datetime.fromisoformat(ts_str.strip().replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp())
    except ValueError:
        return None


def track_id_from_uri(uri):
    """Extracts a Spotify track ID from 'spotify:track:<id>', or ''."""
    if not uri or not isinstance(uri, str):
        return ""
    if uri.startswith("spotify:track:"):
        return uri.rsplit(":", 1)[-1].strip()
    return ""


def compact_play(ts_sec, track_id, title, artist):
    """Canonical compact 4-element representation stored in Supabase `spotify_play_log`."""
    return [int(ts_sec), (track_id or "").strip(), (title or "").strip(), (artist or "").strip()]


def parse_extended_history_dir(folder_path, min_ms=MIN_PLAY_MS):
    """Reads all `Streaming_History_Audio_*.json` files in `folder_path`.

    Returns `(all_archive_rows, qualified_compact_plays)` where:
    - `all_archive_rows` contains every audio track play dict for SQLite archival.
    - `qualified_compact_plays` contains `[ts_sec, track_id, title, artist]` for plays
      with `ms_played >= min_ms` (Spotify's 30s stream threshold).
    """
    pattern = os.path.join(folder_path, "Streaming_History_Audio_*.json")
    files = sorted(glob.glob(pattern))
    if not files:
        raise FileNotFoundError(f"No Streaming_History_Audio_*.json files found in {folder_path}")

    archive_rows = []
    qualified = []

    for path in files:
        with open(path, encoding="utf-8") as fh:
            rows = json.load(fh)
        if not isinstance(rows, list):
            continue
        for row in rows:
            if not isinstance(row, dict):
                continue
            title = (row.get("master_metadata_track_name") or "").strip()
            artist = (row.get("master_metadata_album_artist_name") or "").strip()
            if not title or not artist:
                continue
            ts_sec = parse_iso_epoch(row.get("ts"))
            if ts_sec is None:
                continue
            track_id = track_id_from_uri(row.get("spotify_track_uri"))
            album = (row.get("master_metadata_album_album_name") or "").strip()
            ms_played = int(row.get("ms_played") or 0)
            skipped = 1 if row.get("skipped") else 0

            archive_rows.append({
                "ts_sec": ts_sec,
                "track_id": track_id,
                "title": title,
                "artist": artist,
                "album": album,
                "ms_played": ms_played,
                "skipped": skipped,
                "source": "extended_export",
            })
            if ms_played >= min_ms:
                qualified.append(compact_play(ts_sec, track_id, title, artist))

    return archive_rows, qualified


def parse_recently_played_items(items):
    """Converts Spotify `/v1/me/player/recently-played` items into archive dicts and compact plays.

    Spotify's `recently-played` endpoint only returns tracks played >= 30s, so every track
    item qualifies for monthly charts.
    """
    archive_rows = []
    compact = []
    if not isinstance(items, list):
        return archive_rows, compact

    for item in items:
        if not isinstance(item, dict):
            continue
        track = item.get("track")
        if not isinstance(track, dict):
            continue
        title = (track.get("name") or "").strip()
        artists = track.get("artists") or []
        artist = (artists[0].get("name") or "").strip() if artists and isinstance(artists[0], dict) else ""
        if not title or not artist:
            continue
        ts_sec = parse_iso_epoch(item.get("played_at"))
        if ts_sec is None:
            continue
        track_id = (track.get("id") or "").strip() or track_id_from_uri(track.get("uri"))
        album_obj = track.get("album") or {}
        album = (album_obj.get("name") or "").strip() if isinstance(album_obj, dict) else ""
        duration_ms = int(track.get("duration_ms") or MIN_PLAY_MS)

        archive_rows.append({
            "ts_sec": ts_sec,
            "track_id": track_id,
            "title": title,
            "artist": artist,
            "album": album,
            "ms_played": max(duration_ms, MIN_PLAY_MS),
            "skipped": 0,
            "source": "spotify_api",
        })
        compact.append(compact_play(ts_sec, track_id, title, artist))

    return archive_rows, compact


def _normalize_compact_play(entry):
    if not isinstance(entry, (list, tuple)) or len(entry) < 4:
        return None
    try:
        ts_sec = int(entry[0])
    except (TypeError, ValueError):
        return None
    track_id = (entry[1] or "").strip() if isinstance(entry[1], str) else ""
    title = (entry[2] or "").strip() if isinstance(entry[2], str) else ""
    artist = (entry[3] or "").strip() if isinstance(entry[3], str) else ""
    if ts_sec <= 0 or not title or not artist:
        return None
    return [ts_sec, track_id, title, artist]


def _play_identity_keys(play):
    _, track_id, title, artist = play
    keys = [("ta", title.casefold(), artist.casefold())]
    if track_id:
        keys.append(("id", track_id))
    return keys


def merge_rolling_plays(existing_plays, new_plays, now_ts=None, retention_days=LOG_RETENTION_DAYS):
    """Deduplicates and merges `new_plays` into `existing_plays`, pruning entries older than `retention_days`.

    Two plays of the same track (by `track_id` or case-insensitive `(title, artist)`) within
    `DEDUPE_WINDOW_SEC` seconds are treated as the same play so Extended History exports and
    Spotify `recently-played` API timestamps never double-count.

    Returns `(merged_sorted_plays, added_count, pruned_count)`.
    """
    now = int(now_ts if now_ts is not None else time.time())
    cutoff = now - int(retention_days) * 86400

    seen_by_key = defaultdict(list)
    kept = []
    pruned = 0

    def is_duplicate(play):
        ts = play[0]
        for k in _play_identity_keys(play):
            for prev_ts in seen_by_key.get(k, ()):
                if abs(ts - prev_ts) <= DEDUPE_WINDOW_SEC:
                    return True
        return False

    def record(play):
        ts = play[0]
        kept.append(play)
        for k in _play_identity_keys(play):
            seen_by_key[k].append(ts)

    for raw in existing_plays or ():
        play = _normalize_compact_play(raw)
        if not play:
            continue
        if play[0] < cutoff:
            pruned += 1
            continue
        if not is_duplicate(play):
            record(play)

    added = 0
    for raw in new_plays or ():
        play = _normalize_compact_play(raw)
        if not play or play[0] < cutoff:
            continue
        if not is_duplicate(play):
            record(play)
            added += 1

    kept.sort(key=lambda p: (p[0], p[1], p[2]))
    return kept, added, pruned


def build_play_log_payload(plays, retention_days=LOG_RETENTION_DAYS):
    """Wraps a rolling play list for storage in Supabase `portfolio_data`."""
    return {
        "version": 1,
        "retention_days": int(retention_days),
        "plays": plays,
    }


def extract_plays_from_row(row_value):
    """Reads the `plays` list from a stored `spotify_play_log` row, or []."""
    if isinstance(row_value, dict) and isinstance(row_value.get("plays"), list):
        return row_value["plays"]
    if isinstance(row_value, list):
        return row_value
    return []


def compute_monthly_charts(plays, now_ts=None, window_days=CHART_WINDOW_DAYS, top_n=5):
    """Computes rolling `window_days` top tracks, top artists, and #1 artist's top song.

    Tracks are grouped case-insensitively by `(title, artist)` so single/album editions merge
    cleanly while retaining the most recently played Spotify track ID and display casing.
    Returns `(top_tracks, top_artists, top_artist_track)`.
    """
    now = int(now_ts if now_ts is not None else time.time())
    cutoff = now - int(window_days) * 86400

    track_stats = {}  # (title_cf, artist_cf) -> {count, latest_ts, title, artist, spotify_id}
    artist_stats = {}  # artist_cf -> {count, latest_ts, name}

    for raw in plays or ():
        play = _normalize_compact_play(raw)
        if not play or play[0] < cutoff:
            continue
        ts_sec, track_id, title, artist = play
        t_key = (title.casefold(), artist.casefold())
        a_key = artist.casefold()

        ts_entry = track_stats.get(t_key)
        if ts_entry is None:
            track_stats[t_key] = {
                "count": 1,
                "latest_ts": ts_sec,
                "title": title,
                "artist": artist,
                "spotify_id": track_id,
            }
        else:
            ts_entry["count"] += 1
            if ts_sec >= ts_entry["latest_ts"]:
                ts_entry["latest_ts"] = ts_sec
                ts_entry["title"] = title
                ts_entry["artist"] = artist
                if track_id:
                    ts_entry["spotify_id"] = track_id
            elif not ts_entry["spotify_id"] and track_id:
                ts_entry["spotify_id"] = track_id

        ar_entry = artist_stats.get(a_key)
        if ar_entry is None:
            artist_stats[a_key] = {"count": 1, "latest_ts": ts_sec, "name": artist}
        else:
            ar_entry["count"] += 1
            if ts_sec >= ar_entry["latest_ts"]:
                ar_entry["latest_ts"] = ts_sec
                ar_entry["name"] = artist

    ranked_tracks = sorted(
        track_stats.values(),
        key=lambda x: (-x["count"], -x["latest_ts"], x["title"].casefold()),
    )
    ranked_artists = sorted(
        artist_stats.values(),
        key=lambda x: (-x["count"], -x["latest_ts"], x["name"].casefold()),
    )

    # Map each artist to their most-played track's Spotify ID so we can resolve artist IDs via /v1/tracks
    artist_sample_track = {}
    for tr in ranked_tracks:
        a_key = tr["artist"].casefold()
        if a_key not in artist_sample_track and tr["spotify_id"]:
            artist_sample_track[a_key] = tr["spotify_id"]

    top_tracks = [
        {
            "name": tr["title"],
            "artist": tr["artist"],
            "playcount": str(tr["count"]),
            "spotify_id": tr["spotify_id"] or None,
        }
        for tr in ranked_tracks[:top_n]
    ]

    top_artists = [
        {
            "name": ar["name"],
            "playcount": str(ar["count"]),
            "sample_track_id": artist_sample_track.get(ar["name"].casefold()),
        }
        for ar in ranked_artists[:top_n]
    ]

    top_artist_track = None
    if top_artists:
        top_a_key = top_artists[0]["name"].casefold()
        hit = next((tr for tr in ranked_tracks if tr["artist"].casefold() == top_a_key), None)
        if hit:
            top_artist_track = {
                "name": hit["title"],
                "artist": hit["artist"],
                "playcount": str(hit["count"]),
                "spotify_id": hit["spotify_id"] or None,
            }

    return top_tracks, top_artists, top_artist_track


# --- Local SQLite lifetime archive helpers ---

SQLITE_SCHEMA = """
CREATE TABLE IF NOT EXISTS plays (
    ts_sec INTEGER NOT NULL,
    track_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT NOT NULL DEFAULT '',
    ms_played INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'spotify_api',
    PRIMARY KEY (ts_sec, track_id, title)
);
CREATE INDEX IF NOT EXISTS idx_plays_ts ON plays(ts_sec);
CREATE INDEX IF NOT EXISTS idx_plays_artist ON plays(artist COLLATE NOCASE);
"""


def open_history_db(db_path):
    """Opens (and initializes if needed) the SQLite lifetime Spotify history archive."""
    parent = os.path.dirname(os.path.abspath(db_path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(db_path)
    conn.executescript(SQLITE_SCHEMA)
    return conn


def upsert_sqlite_plays(db_path, rows):
    """Inserts archive play dicts into SQLite idempotently. Returns newly inserted row count."""
    if not rows:
        return 0
    conn = open_history_db(db_path)
    try:
        before = conn.total_changes
        with conn:
            conn.executemany(
                """
                INSERT OR IGNORE INTO plays
                    (ts_sec, track_id, title, artist, album, ms_played, skipped, source)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        int(r["ts_sec"]),
                        r.get("track_id") or "",
                        r["title"],
                        r["artist"],
                        r.get("album") or "",
                        int(r.get("ms_played") or 0),
                        int(r.get("skipped") or 0),
                        r.get("source") or "spotify_api",
                    )
                    for r in rows
                ],
            )
        return conn.total_changes - before
    finally:
        conn.close()
