#!/usr/bin/env python3
"""Seed Spotify listening history from a Spotify Extended Streaming History export folder.

Usage:
  # Seed local SQLite lifetime archive AND upload rolling 35-day play log to Supabase:
  python3 scripts/seed_spotify_history.py "/path/to/Spotify Extended Streaming History" \
      --sqlite ~/.local/share/simplyigit-sync/spotify_history.db \
      --upload-supabase

  # Dry-run summary only (no network, no writes):
  python3 scripts/seed_spotify_history.py "/path/to/Spotify Extended Streaming History" --dry-run
"""
import argparse
import json
import os
import sys
import time
import urllib.request

from spotify_history import (
    DEFAULT_HISTORY_DB,
    LOG_RETENTION_DAYS,
    PLAY_LOG_KEY,
    build_play_log_payload,
    compute_monthly_charts,
    extract_plays_from_row,
    merge_rolling_plays,
    parse_extended_history_dir,
    upsert_sqlite_plays,
)


def _supabase_request(url, key, method, path, body=None, extra_headers=None):
    headers = {
        "apikey": key,
        "Authorization": f"Bearer {key}",
        "Accept": "application/json",
    }
    if body is not None:
        headers["Content-Type"] = "application/json"
    if extra_headers:
        headers.update(extra_headers)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(f"{url.rstrip('/')}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=20) as res:
        raw = res.read().decode("utf-8")
        return res.status, (json.loads(raw) if raw else None)


def upload_rolling_log(url, key, qualified_plays, retention_days=LOG_RETENTION_DAYS):
    """Merges `qualified_plays` into Supabase `portfolio_data[spotify_play_log]`."""
    _, rows = _supabase_request(
        url, key, "GET", f"/rest/v1/portfolio_data?key=eq.{PLAY_LOG_KEY}&select=value"
    )
    existing = extract_plays_from_row(rows[0]["value"]) if rows else []
    merged, added, pruned = merge_rolling_plays(existing, qualified_plays, retention_days=retention_days)
    payload = build_play_log_payload(merged, retention_days=retention_days)
    status, _ = _supabase_request(
        url,
        key,
        "POST",
        "/rest/v1/portfolio_data?on_conflict=key",
        body={"key": PLAY_LOG_KEY, "value": payload},
        extra_headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
    )
    if status not in (200, 201, 204):
        raise RuntimeError(f"Supabase upsert failed with HTTP {status}")
    return merged, added, pruned, len(json.dumps(payload).encode("utf-8"))


def main():
    parser = argparse.ArgumentParser(description="Seed Spotify Extended Streaming History")
    parser.add_argument("export_dir", help="Folder containing Streaming_History_Audio_*.json")
    parser.add_argument("--sqlite", default=None, help=f"SQLite archive path (e.g. {DEFAULT_HISTORY_DB})")
    parser.add_argument("--upload-supabase", action="store_true", help="Merge & upload rolling 35-day log to Supabase")
    parser.add_argument("--dry-run", action="store_true", help="Print summary and 30-day preview without writing")
    args = parser.parse_args()

    print(f"Reading Extended Streaming History from: {args.export_dir}")
    archive_rows, qualified = parse_extended_history_dir(args.export_dir)
    merged_preview, _, _ = merge_rolling_plays([], qualified, now_ts=time.time())
    top_tracks, top_artists, top_artist_track = compute_monthly_charts(merged_preview)

    print(f"Total audio rows: {len(archive_rows):,} | Qualified (>=30s): {len(qualified):,}")
    print(f"Rolling {LOG_RETENTION_DAYS}d window plays: {len(merged_preview):,}")
    print("\n30-day Top Tracks preview:")
    for i, t in enumerate(top_tracks, 1):
        print(f"  #{i} {t['name']} — {t['artist']} ({t['playcount']} plays)")
    print("\n30-day Top Artists preview:")
    for i, a in enumerate(top_artists, 1):
        print(f"  #{i} {a['name']} ({a['playcount']} plays)")
    if top_artist_track:
        print(f"  #1 artist top song: {top_artist_track['name']} ({top_artist_track['playcount']} plays)")

    if args.dry_run:
        return

    if args.sqlite:
        inserted = upsert_sqlite_plays(args.sqlite, archive_rows)
        size_mb = os.path.getsize(args.sqlite) / (1024 * 1024)
        print(f"\nSQLite archive updated: {args.sqlite} (+{inserted:,} new rows, {size_mb:.1f} MB)")

    if args.upload_supabase:
        url = (os.environ.get("SUPABASE_URL") or "").strip().rstrip("/")
        key = (os.environ.get("SUPABASE_SERVICE_KEY") or os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or "").strip()
        if not url or not key:
            print("Missing SUPABASE_URL or SUPABASE_SERVICE_KEY in environment.", file=sys.stderr)
            sys.exit(1)
        merged, added, pruned, size_bytes = upload_rolling_log(url, key, qualified)
        print(
            f"\nSupabase `{PLAY_LOG_KEY}` updated: {len(merged):,} plays "
            f"(+{added:,} added, -{pruned:,} pruned, {size_bytes / 1024:.1f} KB)"
        )


if __name__ == "__main__":
    main()
