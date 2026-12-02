// Deferred, visibility-aware poller for /api/now-playing + ColorThief-style cover color extractor
import { safeUrl } from './core.js';

const COLOR_CACHE = new Map();
const MAX_COLOR_CACHE = 16;

// Quantize RGBA pixel data into 4-bit-per-channel color buckets (ColorThief-style clustering)
// and select the strongest vibrant cluster so multi-hue album covers yield a rich dominant color
// instead of averaging opposite hues into muddy grey.
export function quantizeDominantColor(rgba) {
    if (!rgba || rgba.length < 4) return null;
    const vibrantBuckets = new Map();
    const fallbackBuckets = new Map();

    const addPixel = (map, r, g, b) => {
        const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
        let bucket = map.get(key);
        if (!bucket) {
            bucket = { count: 0, r: 0, g: 0, b: 0 };
            map.set(key, bucket);
        }
        bucket.count++;
        bucket.r += r;
        bucket.g += g;
        bucket.b += b;
    };

    for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i + 3] < 125) continue;
        const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        addPixel(fallbackBuckets, r, g, b);
        if (max < 28 || min > 235) continue;
        addPixel(vibrantBuckets, r, g, b);
    }

    const pickWinner = (map, preferChroma) => {
        let best = null;
        let bestScore = -1;
        for (const bucket of map.values()) {
            const r = bucket.r / bucket.count;
            const g = bucket.g / bucket.count;
            const b = bucket.b / bucket.count;
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);
            const sat = max ? (max - min) / max : 0;
            const val = max / 255;
            if (preferChroma && sat < 0.14) continue;
            const score = bucket.count * (0.15 + sat * sat * 3.8) * (0.35 + val * 0.65);
            if (score > bestScore) {
                bestScore = score;
                best = [r, g, b, sat, max];
            }
        }
        return best;
    };

    let winner = pickWinner(vibrantBuckets, true)
        || pickWinner(vibrantBuckets, false)
        || pickWinner(fallbackBuckets, false);
    if (!winner) return null;

    let [r, g, b, sat, max] = winner;
    // Pure monochrome/B&W cover: use a clean cool-silver glow that stays readable on dark glass
    if (sat < 0.08) return [200, 212, 226];
    // Lift dark saturated covers so the bubble/dock glow pops against deep navy glass
    if (max > 0 && max < 185) {
        const scale = 215 / max;
        r = Math.min(255, r * scale);
        g = Math.min(255, g * scale);
        b = Math.min(255, b * scale);
    }
    return [Math.round(r), Math.round(g), Math.round(b)];
}

export function extractDominantColor(url) {
    if (!url) return Promise.resolve(null);
    if (COLOR_CACHE.has(url)) return Promise.resolve(COLOR_CACHE.get(url));
    return new Promise((resolve) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onerror = () => resolve(null);
        img.onload = () => {
            try {
                const size = 40;
                const canvas = document.createElement('canvas');
                canvas.width = size;
                canvas.height = size;
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                ctx.drawImage(img, 0, 0, size, size);
                const { data } = ctx.getImageData(0, 0, size, size);
                const rgb = quantizeDominantColor(data);
                if (rgb) {
                    if (COLOR_CACHE.size >= MAX_COLOR_CACHE) {
                        COLOR_CACHE.delete(COLOR_CACHE.keys().next().value);
                    }
                    COLOR_CACHE.set(url, rgb);
                }
                resolve(rgb);
            } catch {
                resolve(null);
            }
        };
        img.src = url;
    });
}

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
