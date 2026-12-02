// Deferred, visibility-aware poller for /api/now-playing + ColorThief-style cover color extractor + shared library dock
import { safeUrl, escapeHtml } from './core.js';
import { displaySongTitle } from './music-text.js';

const LASTFM_PROFILE_URL = 'https://www.last.fm/user/simplyigit';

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

export function watchNowPlaying(onUpdate, { intervalMs = 15000 } = {}) {
    if (typeof onUpdate !== 'function') return () => {};

    const VISIBILITY_REFRESH_MS = 8000;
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

// Shared floating bottom-right Now Playing dock for /library/* pages (Music & Cinema).
// Collapsed pill: circular art + 4 animated equalizer bars + title only (no artist, no arrow).
// Hover on desktop (or tap/keyboard on touch) smoothly morphs the pill into a 3:4 card anchored
// at the bottom-right (desktop) or bottom-center (mobile).
export function mountNowPlayingDock(slot, { intervalMs = 15000 } = {}) {
    if (!slot) return () => {};

    let currentTrack = null;
    let isOpen = false;
    let isPinned = false;
    let suppressHoverUntilLeave = false;
    let leaveTimer = 0;
    let morphToken = 0;
    let morphAnims = [];
    let colorSeq = 0;
    let renderSeq = 0;

    const getPill = () => slot.querySelector('.now-playing-pill');
    const getCard = () => slot.querySelector('.now-playing-card');

    const clearMorphAnims = () => {
        morphToken++;
        for (const a of morphAnims) {
            try { a.cancel(); } catch {}
        }
        morphAnims = [];
        const card = getCard();
        [card, card?.querySelector('.now-playing-card-inner'), card?.querySelector('.now-playing-card-ghost')]
            .forEach(el => el?.getAnimations?.().forEach(a => { try { a.cancel(); } catch {} }));
    };

    const pillInnerHtml = (track) => {
        const shownTitle = displaySongTitle(track.title);
        const cover = safeUrl(track.cover_url);
        return `
            ${cover ? `<img src="${escapeHtml(cover)}" alt="" class="now-playing-art" width="28" height="28" decoding="async">` : ''}
            <span class="now-playing-bars" aria-hidden="true"><span class="eq-bar"></span><span class="eq-bar"></span><span class="eq-bar"></span><span class="eq-bar"></span></span>
            <span class="now-playing-title">${escapeHtml(shownTitle)}</span>`;
    };

    const renderDockDom = (track) => {
        const shownTitle = displaySongTitle(track.title);
        const artist = track.artist || '';
        const cover = safeUrl(track.cover_url);
        const spotifyHref = safeUrl(track.spotify_url)
            || `https://open.spotify.com/search/${encodeURIComponent(`${track.title} ${artist}`.trim())}`;
        const pillLabel = artist
            ? `Now playing: ${shownTitle} by ${artist}. Hover or activate to expand`
            : `Now playing: ${shownTitle}. Hover or activate to expand`;
        const cardId = `${slot.id || 'library-now-playing'}-card`;
        const wasOpen = isOpen;

        slot.innerHTML = `
            <button type="button" class="now-playing-pill${wasOpen ? ' is-expanded-hidden' : ''}" aria-expanded="${wasOpen ? 'true' : 'false'}" aria-controls="${escapeHtml(cardId)}" aria-label="${escapeHtml(pillLabel)}">
                ${pillInnerHtml(track)}
            </button>
            <div class="now-playing-card${wasOpen ? ' is-open' : ''}" id="${escapeHtml(cardId)}" role="dialog" aria-label="Now playing on Spotify"${wasOpen ? '' : ' hidden'}>
                <div class="now-playing-card-ghost" aria-hidden="true">${pillInnerHtml(track)}</div>
                <div class="now-playing-card-inner">
                    <button type="button" class="now-playing-card-close" aria-label="Close now playing card">&times;</button>
                    <a href="${escapeHtml(spotifyHref)}" target="_blank" rel="noopener noreferrer" class="now-playing-card-cover-link" aria-label="${escapeHtml(`Open ${shownTitle}${artist ? ` by ${artist}` : ''} on Spotify`)}">
                        ${cover
                            ? `<img src="${escapeHtml(cover)}" alt="" class="now-playing-card-cover" width="216" height="216" decoding="async">`
                            : `<span class="now-playing-card-cover now-playing-card-cover--empty" aria-hidden="true">♪</span>`}
                    </a>
                    <div class="now-playing-card-meta">
                        <a href="${escapeHtml(spotifyHref)}" target="_blank" rel="noopener noreferrer" class="now-playing-card-title">${escapeHtml(shownTitle)}</a>
                        ${artist ? `<span class="now-playing-card-artist">${escapeHtml(artist)}</span>` : ''}
                    </div>
                    <a href="${LASTFM_PROFILE_URL}" target="_blank" rel="noopener noreferrer" class="now-playing-card-lastfm">
                        <span>stalk on lastfm</span>
                        <span aria-hidden="true">↗</span>
                    </a>
                </div>
            </div>`;

        getPill()?.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!isOpen) {
                openCard({ pin: true });
            } else if (!isPinned) {
                isPinned = true;
            } else {
                closeCard();
            }
        });

        slot.querySelector('.now-playing-card-close')?.addEventListener('click', (e) => {
            e.stopPropagation();
            suppressHoverUntilLeave = true;
            closeCard();
        });
    };

    const closeCard = ({ instant = false } = {}) => {
        clearTimeout(leaveTimer);
        leaveTimer = 0;
        const card = getCard();
        const pill = getPill();
        if (!isOpen || !card || !pill) {
            isOpen = false;
            isPinned = false;
            return;
        }
        const liveRect = card.getBoundingClientRect();
        const liveCs = getComputedStyle(card);
        const liveRadius = liveCs.borderTopLeftRadius || '22px';
        const liveBg = liveCs.backgroundColor;
        const liveShadow = liveCs.boxShadow;

        isOpen = false;
        isPinned = false;
        clearMorphAnims();
        const token = morphToken;

        const reduced = instant || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const finish = () => {
            pill.classList.remove('is-expanded-hidden');
            pill.setAttribute('aria-expanded', 'false');
            card.hidden = true;
            card.classList.remove('is-open', 'is-morphing');
            clearMorphAnims();
        };
        if (reduced) {
            finish();
            return;
        }

        const toRect = pill.getBoundingClientRect();
        const pillCs = getComputedStyle(pill);
        const pillRadius = `${(toRect.height / 2).toFixed(1)}px`;
        const inner = card.querySelector('.now-playing-card-inner');
        const ghost = card.querySelector('.now-playing-card-ghost');

        card.classList.add('is-morphing');
        const shellAnim = card.animate([
            {
                width: `${liveRect.width.toFixed(1)}px`,
                height: `${liveRect.height.toFixed(1)}px`,
                borderRadius: liveRadius,
                backgroundColor: liveBg,
                boxShadow: liveShadow
            },
            {
                width: `${toRect.width.toFixed(1)}px`,
                height: `${toRect.height.toFixed(1)}px`,
                borderRadius: pillRadius,
                backgroundColor: pillCs.backgroundColor,
                boxShadow: pillCs.boxShadow
            }
        ], {
            duration: 280,
            easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
            fill: 'forwards'
        });

        const anims = [shellAnim];
        if (inner) {
            anims.push(inner.animate([
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
                { opacity: 0, transform: 'translate3d(0, 8px, 0) scale(0.96)' }
            ], {
                duration: 115,
                easing: 'cubic-bezier(0.4, 0, 1, 1)',
                fill: 'forwards'
            }));
        }
        if (ghost) {
            anims.push(ghost.animate([
                { opacity: 0, transform: 'translate3d(0, 3px, 0)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0)' }
            ], {
                duration: 145,
                delay: 125,
                easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                fill: 'forwards'
            }));
        }
        morphAnims = anims;
        shellAnim.onfinish = () => {
            if (token !== morphToken) return;
            finish();
        };
    };

    const openCard = ({ pin = false } = {}) => {
        clearTimeout(leaveTimer);
        leaveTimer = 0;
        const card = getCard();
        const pill = getPill();
        if (!currentTrack || !card || !pill) return;
        if (pin) isPinned = true;
        if (isOpen) return;

        // If re-entering mid-close, capture the live morphing shell rect instead of jumping back to the pill
        const midClose = !card.hidden;
        const fromRect = midClose ? card.getBoundingClientRect() : pill.getBoundingClientRect();
        const fromCs = getComputedStyle(midClose ? card : pill);
        const fromRadius = midClose
            ? (fromCs.borderTopLeftRadius || `${(fromRect.height / 2).toFixed(1)}px`)
            : `${(fromRect.height / 2).toFixed(1)}px`;
        const fromBg = fromCs.backgroundColor;
        const fromShadow = fromCs.boxShadow;

        clearMorphAnims();
        const token = morphToken;

        isOpen = true;
        pill.setAttribute('aria-expanded', 'true');
        card.hidden = false;
        card.classList.add('is-open');

        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduced) {
            pill.classList.add('is-expanded-hidden');
            return;
        }

        const toRect = card.getBoundingClientRect();
        const cardCs = getComputedStyle(card);
        const inner = card.querySelector('.now-playing-card-inner');
        const ghost = card.querySelector('.now-playing-card-ghost');

        pill.classList.add('is-expanded-hidden');
        card.classList.add('is-morphing');

        const shellAnim = card.animate([
            {
                width: `${fromRect.width.toFixed(1)}px`,
                height: `${fromRect.height.toFixed(1)}px`,
                borderRadius: fromRadius,
                backgroundColor: fromBg,
                boxShadow: fromShadow
            },
            {
                width: `${toRect.width.toFixed(1)}px`,
                height: `${toRect.height.toFixed(1)}px`,
                borderRadius: '22px',
                backgroundColor: cardCs.backgroundColor,
                boxShadow: cardCs.boxShadow
            }
        ], {
            duration: 340,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
        });

        const anims = [shellAnim];
        if (ghost) {
            anims.push(ghost.animate([
                { opacity: midClose ? 0.4 : 1, transform: 'translate3d(0, 0, 0)' },
                { opacity: 0, transform: 'translate3d(0, 4px, 0)' }
            ], {
                duration: 125,
                easing: 'cubic-bezier(0.4, 0, 1, 1)',
                fill: 'both'
            }));
        }
        if (inner) {
            anims.push(inner.animate([
                { opacity: 0, transform: 'translate3d(0, 8px, 0) scale(0.96)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
            ], {
                duration: 245,
                delay: 80,
                easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                fill: 'both'
            }));
        }
        morphAnims = anims;
        shellAnim.onfinish = () => {
            if (token !== morphToken) return;
            clearMorphAnims();
            card.classList.remove('is-morphing');
        };
    };

    const canHover = () => window.matchMedia('(hover: hover)').matches;

    const onPointerEnter = (e) => {
        if (e.pointerType === 'touch' || !canHover() || !currentTrack || suppressHoverUntilLeave) return;
        clearTimeout(leaveTimer);
        leaveTimer = 0;
        openCard({ pin: false });
    };

    const onPointerLeave = (e) => {
        if (e.pointerType === 'touch' || !canHover()) return;
        suppressHoverUntilLeave = false;
        if (!isOpen || isPinned) return;
        clearTimeout(leaveTimer);
        leaveTimer = setTimeout(() => {
            leaveTimer = 0;
            if (!isPinned && !slot.contains(document.activeElement)) {
                closeCard();
            }
        }, 160);
    };

    const onFocusOut = (e) => {
        if (!isOpen || isPinned) return;
        const next = e.relatedTarget;
        if (next instanceof Node && slot.contains(next)) return;
        if (!slot.matches(':hover')) {
            closeCard();
        }
    };

    const onDocClick = (e) => {
        if (!isOpen) return;
        if (e.target instanceof Node && slot.contains(e.target)) return;
        closeCard();
    };

    const onDocKeydown = (e) => {
        if (e.key === 'Escape' && isOpen) {
            e.preventDefault();
            suppressHoverUntilLeave = true;
            closeCard();
            getPill()?.focus();
        }
    };

    slot.addEventListener('pointerenter', onPointerEnter);
    slot.addEventListener('pointerleave', onPointerLeave);
    slot.addEventListener('focusout', onFocusOut);
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onDocKeydown);

    const resolveColor = async (coverUrl) => {
        const seq = ++colorSeq;
        if (!coverUrl) {
            slot.style.removeProperty('--np-color-rgb');
            return;
        }
        const rgb = await extractDominantColor(coverUrl);
        if (seq !== colorSeq) return;
        if (rgb) slot.style.setProperty('--np-color-rgb', rgb.join(', '));
        else slot.style.removeProperty('--np-color-rgb');
    };

    const stopWatching = watchNowPlaying((state) => {
        const seq = ++renderSeq;
        if (!state?.playing || !state.track?.title) {
            currentTrack = null;
            colorSeq++;
            closeCard({ instant: true });
            slot.classList.remove('is-visible');
            slot.hidden = true;
            slot.style.removeProperty('--np-color-rgb');
            slot.innerHTML = '';
            return;
        }
        const track = state.track;
        const wasHidden = slot.hidden;
        currentTrack = track;
        const colorTask = resolveColor(safeUrl(track.cover_url));

        const showDock = () => {
            if (seq !== renderSeq || !currentTrack) return;
            renderDockDom(track);
            slot.hidden = false;
            if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                slot.classList.add('is-visible');
            } else {
                requestAnimationFrame(() => slot.classList.add('is-visible'));
            }
        };

        if (wasHidden) {
            Promise.race([colorTask, new Promise(resolve => setTimeout(resolve, 400))]).then(showDock);
        } else {
            showDock();
        }
    }, { intervalMs });

    return () => {
        clearTimeout(leaveTimer);
        clearMorphAnims();
        stopWatching();
        slot.removeEventListener('pointerenter', onPointerEnter);
        slot.removeEventListener('pointerleave', onPointerLeave);
        slot.removeEventListener('focusout', onFocusOut);
        document.removeEventListener('click', onDocClick);
        document.removeEventListener('keydown', onDocKeydown);
    };
}
