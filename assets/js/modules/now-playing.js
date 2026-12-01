// Deferred, visibility-aware poller for /api/now-playing
import { safeUrl } from './core.js';

export function normalizeNowPlaying(data) {
    const rawTitle = typeof data?.track?.title === 'string' ? data.track.title.trim() : '';
    if (!data?.success || !data.playing || !rawTitle) {
        return { key: 'idle', state: { playing: false, track: null } };
    }
    const artist = typeof data.track.artist === 'string' ? data.track.artist.trim() : '';
    const album = typeof data.track.album === 'string' ? data.track.album.trim() : '';
    const spotify_url = safeUrl(data.track.spotify_url);
    const cover_url = safeUrl(data.track.cover_url);
    return {
        key: `${rawTitle}|${artist}|${spotify_url}`,
        state: {
            playing: true,
            track: { title: rawTitle, artist, album, cover_url, spotify_url },
        },
    };
}

export function watchNowPlaying(onUpdate, { intervalMs = 30000 } = {}) {
    if (typeof onUpdate !== 'function') return () => {};

    const VISIBILITY_REFRESH_MS = 15000;
    let disposed = false;
    let started = false;
    let lastKey = null;
    let lastFetchAt = 0;
    let pollTimer = 0;
    let idleHandle = 0;
    let idleUsingTimeout = false;
    let activeAbort = null;

    const clearScheduledPoll = () => {
        if (pollTimer) {
            clearTimeout(pollTimer);
            pollTimer = 0;
        }
    };

    const schedulePoll = (delay = intervalMs) => {
        clearScheduledPoll();
        if (disposed || document.hidden) return;
        pollTimer = setTimeout(() => {
            pollTimer = 0;
            pollOnce();
        }, Math.max(0, delay));
    };

    const pollOnce = async () => {
        if (disposed || document.hidden) return;
        lastFetchAt = Date.now();
        activeAbort?.abort();
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        activeAbort = controller;
        try {
            const res = await fetch('/api/now-playing', {
                cache: 'no-store',
                signal: controller?.signal,
            });
            if (disposed || !res?.ok) return;
            const json = await res.json();
            if (disposed) return;
            const { key, state } = normalizeNowPlaying(json);
            if (key !== lastKey) {
                lastKey = key;
                onUpdate(state);
            }
        } catch {
            // Silent fallback: keep existing state without logging console errors
        } finally {
            if (activeAbort === controller) activeAbort = null;
            if (!disposed && !document.hidden) {
                schedulePoll(intervalMs);
            }
        }
    };

    const start = () => {
        if (disposed || started) return;
        started = true;
        if (!document.hidden) {
            pollOnce();
        }
    };

    const scheduleInitialStart = () => {
        if (disposed || started) return;
        if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
            idleUsingTimeout = false;
            idleHandle = window.requestIdleCallback(start, { timeout: 1500 });
        } else {
            idleUsingTimeout = true;
            idleHandle = setTimeout(start, 250);
        }
    };

    const onLoad = () => scheduleInitialStart();
    if (typeof document !== 'undefined' && document.readyState === 'complete') {
        scheduleInitialStart();
    } else if (typeof window !== 'undefined') {
        window.addEventListener('load', onLoad, { once: true });
    }

    const onVisibilityChange = () => {
        if (disposed) return;
        if (document.hidden) {
            clearScheduledPoll();
            activeAbort?.abort();
            activeAbort = null;
            return;
        }
        if (!started) {
            start();
            return;
        }
        const elapsed = Date.now() - lastFetchAt;
        if (elapsed >= VISIBILITY_REFRESH_MS) {
            pollOnce();
        } else {
            schedulePoll(intervalMs - elapsed);
        }
    };

    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
        if (disposed) return;
        disposed = true;
        clearScheduledPoll();
        if (idleHandle) {
            if (idleUsingTimeout) clearTimeout(idleHandle);
            else if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
                window.cancelIdleCallback(idleHandle);
            }
            idleHandle = 0;
        }
        activeAbort?.abort();
        activeAbort = null;
        if (typeof window !== 'undefined') {
            window.removeEventListener('load', onLoad);
        }
        if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibilityChange);
        }
    };
}
