import { initAmbientMesh, loadGenieMorphWhenIdle, setAmbientTint, glowColor, imageColor, initGlobalReveal, initGlassParallax, initLibraryKeys, safeImg, safeUrl, safeCssUrl, safeRgb, smoothMorph, morphText, escapeHtml } from '../modules/core.js';
import { initAvatarDepth } from '../modules/avatar-depth.js';
import { getCachedDashboard, setDashboardCachedData } from '../modules/cache.js';
import { loadLiveData } from '../modules/live-data.js';
import { displaySongTitle } from '../modules/music-text.js';
import { togglePreview, stopPreview } from '../modules/preview-player.js';

// The project card's picture: a small fully connected network, drawn as SVG so it can animate.
// On hover (always, on touch screens) a signal crosses it and the output node cycles through the
// three verdicts; the motion itself is CSS (home.css). Same 960x716 frame as the image it replaced.
const NN_LAYERS = [
    { x: 127, ys: [161, 260, 360, 459, 562], color: '#c8f1df' },
    { x: 309, ys: [161, 260, 360, 459, 562], color: '#ccd3fb' },
    { x: 490, ys: [161, 260, 360, 459, 562], color: '#dccbf0' },
    { x: 672, ys: [260, 360, 459], color: '#fddfb6' },
    { x: 833, ys: [360], color: '#ff9c92' }
];

function neuralNetSvg() {
    let edges = '', pulses = '', nodes = '';
    NN_LAYERS.forEach((layer, l) => {
        const next = NN_LAYERS[l + 1];
        if (next) {
            layer.ys.forEach(y1 => next.ys.forEach(y2 => {
                const line = `x1="${layer.x}" y1="${y1}" x2="${next.x}" y2="${y2}"`;
                edges += `<line ${line}/>`;
                pulses += `<line ${line} pathLength="1" style="--l: ${l}"/>`;
            }));
        }
        layer.ys.forEach(y => {
            nodes += `<circle cx="${layer.x}" cy="${y}" r="30" fill="${layer.color}" style="--l: ${l}"${next ? '' : ' class="nn-output"'}/>`;
        });
    });
    const live = window.matchMedia('(hover: none)').matches ? ' is-live' : '';
    return `
        <svg class="card-visual-cover nn-art${live}" viewBox="0 0 960 716" preserveAspectRatio="xMidYMid slice" role="img" aria-label="A neural network classifying an image as real, AI-generated or deepfake">
            <defs>
                <linearGradient id="nn-backdrop" x1="0" y1="1" x2="1" y2="0">
                    <stop offset="0" stop-color="#262b40"/>
                    <stop offset="0.5" stop-color="#25222a"/>
                    <stop offset="1" stop-color="#2b2e25"/>
                </linearGradient>
            </defs>
            <rect width="960" height="716" fill="url(#nn-backdrop)"/>
            <g class="nn-edges">${edges}</g>
            <g class="nn-pulses">${pulses}</g>
            <g class="nn-nodes">${nodes}</g>
            <g aria-hidden="true">
                <text class="nn-verdict nn-verdict-real" x="833" y="448" style="--v: 0">REAL</text>
                <text class="nn-verdict nn-verdict-ai" x="833" y="448" style="--v: 1">AI FAKE</text>
                <text class="nn-verdict nn-verdict-df" x="833" y="448" style="--v: 2">DEEPFAKE</text>
            </g>
        </svg>`;
}

// A wide project card hugs its text: the text column narrows to its longest line, so the gap to
// the right of the text equals the card's padding, like the gap to the left of the picture
function fitCardToText(card) {
    const content = card.querySelector('.card-content');
    if (!content) return;
    const fit = () => {
        // Back to the stylesheet's column width, where the text wraps as designed
        content.style.width = '';
        // Stacked layout (phones): the text is centred across the full width
        if (getComputedStyle(card).flexDirection !== 'row') return;
        const left = content.getBoundingClientRect().left;
        const range = document.createRange();
        let longest = 0;
        content.querySelectorAll('h3, p, .tags').forEach(el => {
            range.selectNodeContents(el);
            for (const line of range.getClientRects()) longest = Math.max(longest, line.right - left);
        });
        if (longest > 0) content.style.width = `${Math.ceil(longest)}px`;
    };
    fit();
    // Line breaks move when the web font replaces the fallback: fit again after every font load
    // ("ready" alone can resolve before the stylesheet has even asked for the font)
    document.fonts?.ready.then(fit);
    document.fonts?.addEventListener?.('loadingdone', fit);
    window.addEventListener('resize', fit, { passive: true });
}

const projects = [
    {
        title: "Real, Deepfake or AI",
        description: "A hybrid machine learning pipeline utilizing CNNs and SVM to detect manipulated images.",
        tags: ["ML & DL", "Image Processing"],
        type: "wide",
        customClass: "project-real",
        visualHtml: neuralNetSvg(),
        url: "/projects/real-deepfake-or-ai"
    }
];

function initIndex() {
    // One glow per library object, tinted by its cover once the data is in (showCardColor)
    initAmbientMesh({ layout: 'library', tinted: true });
    loadGenieMorphWhenIdle();
    initLibraryKeys();

    // Memoji: depth-map parallax, so the head turns toward the pointer and nods on status changes
    let avatarCtrl = null;
    initAvatarDepth(document.querySelector('.unified-hero-tube .avatar-memoji'), '/images/pp-depth.webp')
        .then(ctrl => { avatarCtrl = ctrl || null; })
        .catch(() => {});

    // Living Memoji status bubble + "/" Q&A palette (lazy-loaded on demand so <head> stays light)
    const memojiTrigger = document.getElementById('memoji-trigger');
    const memojiBubble = document.getElementById('memoji-bubble');
    const memojiBubbleText = document.getElementById('memoji-bubble-text');
    const memojiNpCard = document.getElementById('memoji-np-card');
    const statusContext = { track: null, film: null, nowPlaying: null };
    const BUBBLE_LIVE_MS = 10000;
    const BUBBLE_DEFAULT_MS = 3200;
    const LASTFM_PROFILE_URL = 'https://www.last.fm/user/simplyigit';
    let bubblePaused = false;
    let bubbleIndex = 0;
    let bubbleTimer = 0;
    let bubbleSwitchTimer = 0;
    let bubbleWidthAnim = null;
    let paletteMod = null;
    let npCardOpen = false;
    let npMorphAnims = [];
    let npMorphToken = 0;
    let npColorSeq = 0;
    let npColorRgb = null;

    const applyNpGlowColor = (rgb) => {
        npColorRgb = rgb || null;
        const val = rgb ? rgb.join(', ') : '';
        [memojiBubble, memojiNpCard].forEach(el => {
            if (!el) return;
            if (val) el.style.setProperty('--np-color-rgb', val);
            else el.style.removeProperty('--np-color-rgb');
        });
    };

    const resolveNpColor = async (coverUrl, extractColor) => {
        const seq = ++npColorSeq;
        if (!coverUrl) {
            applyNpGlowColor(null);
            return;
        }
        const rgb = typeof extractColor === 'function'
            ? await extractColor(coverUrl)
            : await imageColor(coverUrl);
        if (seq !== npColorSeq) return;
        applyNpGlowColor(rgb);
    };

    const getStatusLines = () => {
        const lines = [];
        if (statusContext.nowPlaying?.title) {
            const title = displaySongTitle(statusContext.nowPlaying.title);
            lines.push({ text: `Listening now · ${title}`, isLive: true, duration: BUBBLE_LIVE_MS });
        }
        lines.push({ text: 'role: ML & software developer', isLive: false, duration: BUBBLE_DEFAULT_MS });
        if (statusContext.track) {
            lines.push({ text: `now looping: "${statusContext.track.title}" — ${statusContext.track.artist}`, isLive: false, duration: BUBBLE_DEFAULT_MS });
        }
        if (statusContext.film) {
            const stars = statusContext.film.rating ? ` ${statusContext.film.rating}` : '';
            lines.push({ text: `last watched: ${statusContext.film.title}${stars}`, isLive: false, duration: BUBBLE_DEFAULT_MS });
        }
        lines.push({ text: 'press / or click me to ask anything', isLive: false, duration: BUBBLE_DEFAULT_MS });
        return lines;
    };

    const scheduleNextBubble = (delayMs) => {
        clearTimeout(bubbleTimer);
        if (!memojiBubble) return;
        const wait = Number.isFinite(delayMs) ? delayMs : BUBBLE_DEFAULT_MS;
        bubbleTimer = setTimeout(advanceBubble, wait);
    };

    const showBubbleLine = (item, { nod = false } = {}) => {
        const text = typeof item === 'string' ? item : item?.text;
        const isLive = typeof item === 'object' ? Boolean(item?.isLive) : false;
        const duration = typeof item === 'object' && item?.duration ? item.duration : BUBBLE_DEFAULT_MS;
        if (!memojiBubbleText || !text) return;

        scheduleNextBubble(duration);

        const alreadySame = memojiBubbleText.textContent === text
            && Boolean(memojiBubble?.classList.contains('is-live')) === isLive;
        if (alreadySame) return;

        const applyLine = () => {
            memojiBubbleText.textContent = text;
            memojiBubble?.classList.toggle('is-live', isLive);
            if (memojiBubble) {
                memojiBubble.title = isLive
                    ? 'Click to expand now playing'
                    : 'Click or press / to ask me anything';
            }
        };

        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        clearTimeout(bubbleSwitchTimer);
        if (bubbleWidthAnim) {
            try { bubbleWidthAnim.cancel(); } catch {}
            bubbleWidthAnim = null;
        }
        if (reduced) {
            memojiBubbleText.classList.remove('is-switching', 'is-entering');
            applyLine();
            return;
        }
        memojiBubbleText.classList.remove('is-entering');
        memojiBubbleText.classList.add('is-switching');
        bubbleSwitchTimer = setTimeout(() => {
            bubbleSwitchTimer = 0;
            const beforeW = memojiBubble ? memojiBubble.getBoundingClientRect().width : 0;
            applyLine();
            const afterW = memojiBubble ? memojiBubble.getBoundingClientRect().width : 0;
            if (memojiBubble && beforeW > 0 && afterW > 0 && Math.abs(afterW - beforeW) > 1) {
                const anim = memojiBubble.animate([
                    { width: `${beforeW.toFixed(1)}px` },
                    { width: `${afterW.toFixed(1)}px` }
                ], {
                    duration: 280,
                    easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
                });
                bubbleWidthAnim = anim;
                const clear = () => { if (bubbleWidthAnim === anim) bubbleWidthAnim = null; };
                anim.onfinish = clear;
                anim.oncancel = clear;
            }
            memojiBubbleText.classList.remove('is-switching');
            memojiBubbleText.classList.add('is-entering');
            void memojiBubbleText.offsetWidth;
            memojiBubbleText.classList.remove('is-entering');
            if (nod) avatarCtrl?.nod?.();
        }, 150);
    };

    const advanceBubble = () => {
        if (bubblePaused || npCardOpen || document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            const current = getStatusLines()[bubbleIndex];
            scheduleNextBubble(current?.duration || BUBBLE_DEFAULT_MS);
            return;
        }
        const lines = getStatusLines();
        bubbleIndex = (bubbleIndex + 1) % lines.length;
        showBubbleLine(lines[bubbleIndex], { nod: true });
    };

    const renderNpCardContent = (track) => {
        if (!memojiNpCard || !track?.title) return;
        const shownTitle = displaySongTitle(track.title);
        const artist = track.artist || '';
        const cover = safeUrl(track.cover_url);
        const spotifyHref = safeUrl(track.spotify_url)
            || `https://open.spotify.com/search/${encodeURIComponent(`${track.title} ${artist}`.trim())}`;
        memojiNpCard.innerHTML = `
            <div class="memoji-np-pill-ghost" aria-hidden="true">
                <span class="memoji-bubble-caret">&gt;</span>
                <span class="memoji-bubble-text">${escapeHtml(`Listening now · ${shownTitle}`)}</span>
            </div>
            <div class="memoji-np-inner">
                <button type="button" class="memoji-np-close" aria-label="Close now playing card">&times;</button>
                <a href="${escapeHtml(spotifyHref)}" target="_blank" rel="noopener noreferrer" class="memoji-np-cover-link" aria-label="${escapeHtml(`Open ${shownTitle}${artist ? ` by ${artist}` : ''} on Spotify`)}">
                    ${cover
                        ? `<img src="${escapeHtml(cover)}" alt="" class="memoji-np-cover" width="216" height="216" decoding="async">`
                        : `<span class="memoji-np-cover memoji-np-cover--empty" aria-hidden="true">♪</span>`}
                </a>
                <div class="memoji-np-meta">
                    <a href="${escapeHtml(spotifyHref)}" target="_blank" rel="noopener noreferrer" class="memoji-np-title">${escapeHtml(shownTitle)}</a>
                    ${artist ? `<span class="memoji-np-artist">${escapeHtml(artist)}</span>` : ''}
                </div>
                <a href="${LASTFM_PROFILE_URL}" target="_blank" rel="noopener noreferrer" class="memoji-np-lastfm">
                    <span>stalk on lastfm</span>
                    <span aria-hidden="true">↗</span>
                </a>
            </div>`;
        memojiNpCard.querySelector('.memoji-np-close')?.addEventListener('click', (e) => {
            e.stopPropagation();
            closeNpCard();
        });
    };

    const clearNpMorphAnims = () => {
        npMorphToken++;
        for (const a of npMorphAnims) {
            try { a.cancel(); } catch {}
        }
        npMorphAnims = [];
        [memojiNpCard, memojiNpCard?.querySelector('.memoji-np-inner'), memojiNpCard?.querySelector('.memoji-np-pill-ghost')]
            .forEach(el => el?.getAnimations?.().forEach(a => { try { a.cancel(); } catch {} }));
    };

    const closeNpCard = ({ instant = false } = {}) => {
        if (!npCardOpen || !memojiNpCard || !memojiBubble) return;
        npCardOpen = false;
        clearNpMorphAnims();
        const token = npMorphToken;
        const reduced = instant || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const finish = () => {
            memojiBubble.classList.remove('is-expanded-hidden');
            memojiBubble.setAttribute('aria-expanded', 'false');
            memojiNpCard.hidden = true;
            memojiNpCard.classList.remove('is-open', 'is-morphing');
            clearNpMorphAnims();
            const current = getStatusLines()[bubbleIndex];
            scheduleNextBubble(current?.duration || BUBBLE_DEFAULT_MS);
        };
        if (reduced) {
            finish();
            return;
        }
        const fromRect = memojiNpCard.getBoundingClientRect();
        const toRect = memojiBubble.getBoundingClientRect();
        const cardCs = getComputedStyle(memojiNpCard);
        const bubbleCs = getComputedStyle(memojiBubble);
        const pillRadius = `${(toRect.height / 2).toFixed(1)}px`;
        const inner = memojiNpCard.querySelector('.memoji-np-inner');
        const ghost = memojiNpCard.querySelector('.memoji-np-pill-ghost');

        memojiNpCard.classList.add('is-morphing');
        const shellAnim = memojiNpCard.animate([
            {
                width: `${fromRect.width.toFixed(1)}px`,
                height: `${fromRect.height.toFixed(1)}px`,
                borderRadius: '22px',
                backgroundColor: cardCs.backgroundColor,
                boxShadow: cardCs.boxShadow
            },
            {
                width: `${toRect.width.toFixed(1)}px`,
                height: `${toRect.height.toFixed(1)}px`,
                borderRadius: pillRadius,
                backgroundColor: bubbleCs.backgroundColor,
                boxShadow: bubbleCs.boxShadow
            }
        ], {
            duration: 290,
            easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
            fill: 'forwards'
        });

        const anims = [shellAnim];
        if (inner) {
            anims.push(inner.animate([
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
                { opacity: 0, transform: 'translate3d(0, 8px, 0) scale(0.96)' }
            ], {
                duration: 120,
                easing: 'cubic-bezier(0.4, 0, 1, 1)',
                fill: 'forwards'
            }));
        }
        if (ghost) {
            anims.push(ghost.animate([
                { opacity: 0, transform: 'translate3d(0, -3px, 0)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0)' }
            ], {
                duration: 150,
                delay: 130,
                easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                fill: 'forwards'
            }));
        }
        npMorphAnims = anims;
        shellAnim.onfinish = () => {
            if (token !== npMorphToken) return;
            finish();
        };
    };

    const openNpCard = () => {
        const track = statusContext.nowPlaying;
        if (!track?.title || !memojiNpCard || !memojiBubble) return;
        if (npCardOpen) return;
        clearNpMorphAnims();
        const token = npMorphToken;
        renderNpCardContent(track);
        if (npColorRgb) memojiNpCard.style.setProperty('--np-color-rgb', npColorRgb.join(', '));

        const fromRect = memojiBubble.getBoundingClientRect();
        const bubbleCs = getComputedStyle(memojiBubble);
        const pillRadius = `${(fromRect.height / 2).toFixed(1)}px`;

        npCardOpen = true;
        clearTimeout(bubbleTimer);
        memojiBubble.setAttribute('aria-expanded', 'true');
        memojiNpCard.hidden = false;
        memojiNpCard.classList.add('is-open');

        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduced) {
            memojiBubble.classList.add('is-expanded-hidden');
            avatarCtrl?.nod?.();
            return;
        }

        const toRect = memojiNpCard.getBoundingClientRect();
        const cardCs = getComputedStyle(memojiNpCard);
        const inner = memojiNpCard.querySelector('.memoji-np-inner');
        const ghost = memojiNpCard.querySelector('.memoji-np-pill-ghost');
        const dy = (fromRect.top - toRect.top).toFixed(1);

        memojiBubble.classList.add('is-expanded-hidden');
        memojiNpCard.classList.add('is-morphing');

        const shellAnim = memojiNpCard.animate([
            {
                transform: `translate3d(0, ${dy}px, 0)`,
                width: `${fromRect.width.toFixed(1)}px`,
                height: `${fromRect.height.toFixed(1)}px`,
                borderRadius: pillRadius,
                backgroundColor: bubbleCs.backgroundColor,
                boxShadow: bubbleCs.boxShadow
            },
            {
                transform: 'translate3d(0, 0, 0)',
                width: `${toRect.width.toFixed(1)}px`,
                height: `${toRect.height.toFixed(1)}px`,
                borderRadius: '22px',
                backgroundColor: cardCs.backgroundColor,
                boxShadow: cardCs.boxShadow
            }
        ], {
            duration: 360,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
        });

        const anims = [shellAnim];
        if (ghost) {
            anims.push(ghost.animate([
                { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                { opacity: 0, transform: 'translate3d(0, -4px, 0)' }
            ], {
                duration: 130,
                easing: 'cubic-bezier(0.4, 0, 1, 1)',
                fill: 'both'
            }));
        }
        if (inner) {
            anims.push(inner.animate([
                { opacity: 0, transform: 'translate3d(0, 8px, 0) scale(0.96)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
            ], {
                duration: 260,
                delay: 85,
                easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                fill: 'both'
            }));
        }
        npMorphAnims = anims;
        shellAnim.onfinish = () => {
            if (token !== npMorphToken) return;
            clearNpMorphAnims();
            memojiNpCard.classList.remove('is-morphing');
        };
        avatarCtrl?.nod?.();
    };

    if (memojiBubble) {
        memojiBubble.addEventListener('mouseenter', () => { bubblePaused = true; });
        memojiBubble.addEventListener('mouseleave', () => { bubblePaused = false; });
        memojiBubble.addEventListener('focusin', () => { bubblePaused = true; });
        memojiBubble.addEventListener('focusout', () => { bubblePaused = false; });
        scheduleNextBubble(BUBBLE_DEFAULT_MS);
        window.addEventListener('pagehide', () => clearTimeout(bubbleTimer));
    }

    document.addEventListener('click', (e) => {
        if (!npCardOpen) return;
        if (e.target instanceof Node && (memojiNpCard?.contains(e.target) || memojiBubble?.contains(e.target))) return;
        closeNpCard();
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && npCardOpen) {
            e.preventDefault();
            closeNpCard();
            memojiBubble?.focus();
        }
    });

    const launchMemojiPalette = async () => {
        if (npCardOpen) closeNpCard({ instant: true });
        try {
            const mod = paletteMod || await import('../modules/memoji-palette.js');
            paletteMod = mod;
            mod.setMemojiLiveContext(statusContext);
            await mod.openMemojiPalette({ onNod: () => avatarCtrl?.nod?.() });
        } catch {}
    };

    // Fetch the palette module and its Q&A before they're asked for (pointer or focus on the Memoji,
    // or once the page is idle), so the first "/" opens it without waiting on the network
    let paletteWarmed = false;
    const prewarmMemojiPalette = () => {
        if (paletteWarmed) return;
        paletteWarmed = true;
        import('../modules/memoji-palette.js')
            .then(mod => {
                paletteMod = mod;
                mod.setMemojiLiveContext(statusContext);
                return mod.prefetchMemojiQa();
            })
            .catch(() => {});
    };
    [memojiTrigger, memojiBubble].forEach(el => {
        el?.addEventListener('pointerenter', prewarmMemojiPalette, { once: true, passive: true });
        el?.addEventListener('focus', prewarmMemojiPalette, { once: true });
    });
    const whenIdle = window.requestIdleCallback
        ? (fn) => requestIdleCallback(fn, { timeout: 4000 })
        : (fn) => setTimeout(fn, 1500);
    if (document.readyState === 'complete') whenIdle(prewarmMemojiPalette);
    else window.addEventListener('load', () => whenIdle(prewarmMemojiPalette), { once: true });

    let nowPlayingCleanup = null;
    const startNowPlaying = () => {
        import('../modules/now-playing.js')
            .then(({ watchNowPlaying, extractDominantColor }) => {
                nowPlayingCleanup = watchNowPlaying((state) => {
                    if (state.playing && state.track) {
                        const track = state.track;
                        statusContext.nowPlaying = track;
                        paletteMod?.setMemojiLiveContext(statusContext);
                        if (npCardOpen) renderNpCardContent(track);
                        const colorTask = resolveNpColor(track.cover_url, extractDominantColor);
                        Promise.race([
                            colorTask,
                            new Promise(resolve => setTimeout(resolve, 400))
                        ]).then(() => {
                            if (statusContext.nowPlaying !== track) return;
                            bubbleIndex = 0;
                            showBubbleLine(getStatusLines()[0], { nod: !npCardOpen });
                        });
                    } else if (statusContext.nowPlaying) {
                        statusContext.nowPlaying = null;
                        paletteMod?.setMemojiLiveContext(statusContext);
                        applyNpGlowColor(null);
                        if (npCardOpen) closeNpCard({ instant: true });
                        bubbleIndex = 0;
                        showBubbleLine(getStatusLines()[0], { nod: false });
                    }
                });
            })
            .catch(() => {});
    };
    if (document.readyState === 'complete') startNowPlaying();
    else window.addEventListener('load', startNowPlaying, { once: true });
    window.addEventListener('pagehide', () => nowPlayingCleanup?.());

    memojiTrigger?.addEventListener('click', launchMemojiPalette);
    memojiBubble?.addEventListener('click', () => {
        if (memojiBubble.classList.contains('is-live') && statusContext.nowPlaying?.title) {
            openNpCard();
        } else {
            launchMemojiPalette();
        }
    });
    document.addEventListener('keydown', (e) => {
        if (e.defaultPrevented || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key !== '/') return;
        if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]')) return;
        e.preventDefault();
        launchMemojiPalette();
    });

    // Projects Injection
    const container = document.getElementById("projects-container");
    if (container) {
        projects.forEach((proj) => {
            const cardWidthClass = proj.type === 'wide' ? 'wide-card' : proj.type === 'full-wide' ? 'full-wide-card' : 'default-card';
            const card = document.createElement("a");
            card.href = safeUrl(proj.url) || "#";
            card.className = `glass-card ${cardWidthClass} ${proj.customClass || ''}`;
            const tagsHtml = proj.tags.map(tag => `<span class="tag">${escapeHtml(tag)}</span>`).join("");
            card.innerHTML = `
                <div class="card-visual">${proj.visualHtml}</div>
                <div class="card-content">
                    <h3>${escapeHtml(proj.title)}</h3>
                    ${proj.description ? `<p>${escapeHtml(proj.description)}</p>` : ''}
                    <div class="tags">${tagsHtml}</div>
                </div>`;
            container.appendChild(card);
            if (proj.type === 'wide') fitCardToText(card);
        });
    }

    // After injection, so the project cards get the reveal and the tilt too
    initGlobalReveal();
    initGlassParallax();


    // Index Data Sync with LocalStorage Cache (Instant Load Pattern)
    const indexBooksContainer = document.getElementById("index-books-container");
    const indexMoviesContainer = document.getElementById("index-movies-container");
    const cassetteArtistName = document.getElementById("cassette-artist-name");
    const cassetteSongTitle = document.getElementById("cassette-song-title");
    const cassetteSlot = document.getElementById("cassette-slot");
    const cassettePlay = document.getElementById("cassette-play");
    const cassettePlayTime = document.getElementById("cassette-play-time");
    let cassettePreviewUrl = '';
    let cassetteArtUrl = '';

    // Each library object lends its cover's colour to the page: a glow in the background mesh
    // (`slot`: book left, music middle, cinema right) and a faint wash over its own card.
    // The colour is the sync's prominent_color, else worked out from the cover image.
    const colorRequests = {};
    async function showCardColor(slot, card, item, imageUrl) {
        const request = colorRequests[slot] = {};
        const known = safeRgb(item.prominent_color);
        const color = known || await imageColor(imageUrl);
        // A newer render of this card has asked since: its colour wins
        if (!color || colorRequests[slot] !== request) return;
        setAmbientTint(color, { slot });
        if (card) {
            card.style.setProperty('--card-art-color', `rgb(${color.join(', ')})`);
            const glow = glowColor(color);
            if (glow) card.style.setProperty('--card-glow-color', `rgb(${glow.join(', ')})`);
            else card.style.removeProperty('--card-glow-color');
        }
    }

    let renderedSpotifySig = '';
    let renderedBooksSig = '';
    let renderedMoviesSig = '';

    if (indexBooksContainer && indexMoviesContainer) {
        loadLiveData({
            prefetch: window.__PREFETCH_DASHBOARD__,
            api: "/api/dashboard",
            snapshot: "/data/dashboard.json",
            isValid: (d) => Array.isArray(d?.spotify?.top_tracks_last_month) && d.spotify.top_tracks_last_month.length > 0
                && ((Array.isArray(d?.movies?.recent_activity) && d.movies.recent_activity.length > 0)
                    || (Array.isArray(d?.movies?.favorite_films) && d.movies.favorite_films.length > 0)),
            readCache: getCachedDashboard,
            saveCache: setDashboardCachedData,
            loadSeed: () => import('../modules/seed-data.js').then(m => ({
                spotify: m.SEED_SPOTIFY,
                movies: m.SEED_MOVIES,
                books: m.SEED_BOOKS
            })),
            // One section at a time: concurrent morphs would fight over the single view transition
            render: async (data) => {
                if (data.spotify) await renderSpotify(data.spotify);
                if (data.books) await renderBooks(data.books);
                if (data.movies) await renderMovies(data.movies);
            }
        });
    }

    function renderSpotify(data) {
        if (!data) return;
        const topTrack = data.top_tracks_last_month?.[0];
        if (!topTrack) return;

        // The cassette label is ~100px wide: the 300px cover is plenty
        const artUrl = safeUrl(topTrack.cover_url_small || topTrack.cover_url);
        const songTitle = displaySongTitle(topTrack.title);
        statusContext.track = { title: songTitle, artist: topTrack.artist || '', plays: Number(topTrack.playcount) || 0 };
        const sig = `${topTrack.title}|${topTrack.artist}|${artUrl}|${topTrack.preview_url || ''}`;
        if (sig === renderedSpotifySig) return;
        const isUpdate = renderedSpotifySig !== '';
        renderedSpotifySig = sig;

        const cassetteBody = document.getElementById("cassette-body");
        showCardColor('music', cassetteBody, topTrack, artUrl);

        const applySpotifyDom = () => {
            // The deck key appears only when the sync found a preview for this track
            stopPreview();
            cassettePreviewUrl = safeUrl(topTrack.preview_url);
            if (cassettePlay) {
                cassettePlay.hidden = !cassettePreviewUrl;
                cassettePlay.setAttribute('aria-label', `Play a 30-second preview of ${songTitle} by ${topTrack.artist}`);
            }
            if (cassetteArtistName) {
                const artist = escapeHtml(topTrack.artist);
                cassetteArtistName.innerHTML = `<span class="fade-in" title="${artist}">${artist}</span>`;
            }
            if (cassetteSongTitle) {
                const marquee = cassetteSongTitle.querySelector('.cassette-song-marquee');
                if (marquee) {
                    marquee.innerHTML = Array(7).fill(`<span class="cassette-song-title-text">${escapeHtml(songTitle)} &nbsp;&nbsp; • &nbsp;&nbsp; </span>`).join('');
                    const titleLen = songTitle.length;
                    const duration = Math.max(5, Math.min(12, 4 + titleLen * 0.12));
                    marquee.style.setProperty('--marquee-duration', `${duration.toFixed(1)}s`);
                }
            }
            const artCss = safeCssUrl(artUrl);
            if (cassetteBody && artCss) {
                cassetteArtUrl = artUrl;
                cassetteBody.style.setProperty('--cassette-art', artCss);
                cassetteBody.classList.add('has-art');
                // Warm both the CORS bitmap (for WebGL Genie) and the no-cors bitmap (for CSS background-image)
                const warm = new Image();
                warm.crossOrigin = 'anonymous';
                warm.fetchPriority = 'high';
                warm.src = artUrl;
                const bgWarm = new Image();
                bgWarm.fetchPriority = 'high';
                bgWarm.src = artUrl;
                const artEl = cassetteBody.querySelector('.cassette-cover-art');
                if (artEl) {
                    artEl.__corsImg = warm;
                    artEl.__bgImg = bgWarm;
                }
            }
        };

        if (isUpdate && cassetteBody) {
            return smoothMorph(cassetteBody, applySpotifyDom, [artUrl]);
        } else {
            applySpotifyDom();
        }
    }

    function getBookAcronym(title) {
        if (!title) return '';
        const words = title.trim().split(/[\s-]+/);
        if (words.length === 1) {
            return words[0].slice(0, 3).toUpperCase();
        }
        return words.map(w => {
            const clean = w.replace(/[^a-zA-Z0-9&]/g, '');
            if (!clean) return '';
            if (clean.toLowerCase() === 'and' || clean === '&') return '&';
            return clean[0].toUpperCase();
        }).join('').slice(0, 5);
    }

    function renderBooks(bookList) {
        if (!Array.isArray(bookList) || bookList.length === 0 || !indexBooksContainer) return;

        // Prioritize 'currently-reading' books first, then 'to-read', then 'read'
        const sorted = [...bookList].sort((a, b) => {
            const order = { 'currently-reading': 0, 'to-read': 1, 'read': 2 };
            return (order[a.shelf] ?? 1) - (order[b.shelf] ?? 1);
        });
        const top3 = sorted.slice(0, 3);

        const sig = top3.map(b => `${b.title}|${b.cover_url}|${b.shelf || ''}|${b.num_pages || ''}`).join(';;');
        if (sig === renderedBooksSig) return;
        const isUpdate = renderedBooksSig !== '';
        renderedBooksSig = sig;

        const heroBook = top3[0];
        const bookCardEl = document.getElementById('book-card');
        if (!bookCardEl?.classList.contains('is-deprecated')) {
            showCardColor('book', bookCardEl?.querySelector('.hero-book-body'), heroBook, safeImg(heroBook.cover_url, 240));
        }
        const safeTitle = escapeHtml(heroBook.title);
        const safeAuthor = escapeHtml(heroBook.author);
        const heroCover = safeImg(heroBook.cover_url, 240);
        const isCurrentlyReading = heroBook.shelf === 'currently-reading';
        const statusLabel = isCurrentlyReading ? 'READING' : 'UP NEXT';
        const pageMeta = heroBook.num_pages ? `${heroBook.num_pages} pp.` : (heroBook.year || 'EX LIBRIS');
        const initials = getBookAcronym(heroBook.title);

        const book3 = top3[2] || top3[0];
        const book2 = top3[1] || top3[0];
        const leftCover = safeImg(book3.cover_url, 200);
        const rightCover = safeImg(book2.cover_url, 200);

        const applyBooksDom = () => {
            const statusEl = document.getElementById('book-bay-status');
            if (statusEl) morphText(statusEl, statusLabel);

            const initialsEl = document.getElementById('book-bay-initials') || document.querySelector('.book-bay-counter');
            if (initialsEl && initials) {
                morphText(initialsEl, initials);
            }

            // If 3D book bay already exists, update covers and text in-place so hover state never breaks
            const existingHeroImg = indexBooksContainer.querySelector('.book-cover-art');
            const existingLeftImg = indexBooksContainer.querySelector('.book-shelf-left img');
            const existingRightImg = indexBooksContainer.querySelector('.book-shelf-right img');

            if (existingHeroImg && existingLeftImg && existingRightImg) {
                existingLeftImg.src = leftCover;
                existingLeftImg.alt = book3.title || '';
                existingRightImg.src = rightCover;
                existingRightImg.alt = book2.title || '';
                existingHeroImg.src = heroCover;
                existingHeroImg.alt = heroBook.title || '';

                const headingEl = indexBooksContainer.querySelector('.book-page-heading');
                const bylineEl = indexBooksContainer.querySelector('.book-page-byline');
                const footerSpans = indexBooksContainer.querySelectorAll('.book-page-footer span');
                if (headingEl) headingEl.textContent = heroBook.title || '';
                if (bylineEl) bylineEl.textContent = heroBook.author ? `by ${heroBook.author}` : '';
                if (footerSpans.length >= 2) {
                    footerSpans[0].textContent = statusLabel;
                    footerSpans[1].textContent = pageMeta;
                }
                return;
            }

            indexBooksContainer.innerHTML = `
                <div class="book-shelf-item book-shelf-left">
                    <img src="${escapeHtml(leftCover)}" alt="${escapeHtml(book3.title)}" loading="lazy" decoding="async">
                </div>
                <div class="book-shelf-item book-shelf-right">
                    <img src="${escapeHtml(rightCover)}" alt="${escapeHtml(book2.title)}" loading="lazy" decoding="async">
                </div>

                <div class="book-shelf-item book-shelf-center" id="hero-book-wrapper">
                    <div class="book-3d-obj" id="hero-book-obj">
                        <div class="book-obj-spine"></div>
                        <div class="book-obj-base">
                            <div class="book-pages-edge-right"></div>
                        </div>

                        <div class="book-page-spread-right">
                            <div class="book-ribbon-drape"></div>
                            <div class="book-page-paper">
                                <div class="book-page-header">
                                    <span class="book-page-crest">❦</span>
                                </div>
                                <div class="book-page-body">
                                    <div class="book-page-heading">${safeTitle}</div>
                                    <div class="book-page-byline">${safeAuthor ? `by ${safeAuthor}` : ''}</div>
                                    <div class="book-page-rule"></div>
                                    <div class="book-page-text-lines">
                                        <div class="page-line line-1"></div>
                                        <div class="page-line line-2"></div>
                                        <div class="page-line line-3"></div>
                                    </div>
                                </div>
                                <div class="book-page-footer">
                                    <span>${statusLabel}</span>
                                    <span class="book-page-num">${escapeHtml(pageMeta)}</span>
                                </div>
                            </div>
                        </div>

                        <div class="book-front-cover-assembly">
                            <div class="book-cover-outside">
                                <div class="book-ribbon-tag"></div>
                                <img src="${escapeHtml(heroCover)}" class="book-cover-art" alt="${safeTitle}" loading="lazy" decoding="async">
                                <div class="book-cover-emboss-spine"></div>
                                <div class="book-cover-glare"></div>
                            </div>
                            <div class="book-cover-inside">
                                <div class="book-endpaper-vintage">
                                    <div class="bookplate-seal">
                                        <div class="bookplate-tag">EX LIBRIS</div>
                                        <div class="bookplate-monogram">Y</div>
                                        <div class="bookplate-sub">COLLECTION</div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        };

        if (isUpdate) {
            return smoothMorph(indexBooksContainer, applyBooksDom, [heroCover, leftCover, rightCover]);
        } else {
            applyBooksDom();
        }
    }

    function renderMovies(movies) {
        if (!movies || !indexMoviesContainer) return;
        const recent = Array.isArray(movies.recent_activity) ? movies.recent_activity : [];
        if (recent.length === 0) return;

        const list = recent.slice(0, 10);
        statusContext.film = {
            title: (list[0].title || '').replace(/\s*(?:,\s*\d{4}|\(\d{4}\))$/, '').trim(),
            rating: list[0].rating || ''
        };
        // Compare the final image URLs, so raw and already-proxied copies of the same poster match
        const imgUrls = list.map(f => safeImg(f.cover_url, 150));
        const sig = list.map((f, i) => `${f.title}|${imgUrls[i]}`).join(';;');
        if (sig === renderedMoviesSig) return;
        const isUpdate = renderedMoviesSig !== '';
        renderedMoviesSig = sig;

        // The latest watch colours the card
        showCardColor('cinema', document.querySelector('#vhs-card .vhs-body'), list[0], imgUrls[0]);

        const duplicated = list.length >= 4 ? [...list, ...list] : [...list, ...list, ...list, ...list];

        // Films the cinema page lists too (its first 6 recent watches, cinema.js ROW_COUNT) can morph into their poster there
        const onCinemaPage = (idx) => idx % list.length < 6;

        const applyMoviesDom = () => {
            // Update existing filmstrip items in-place if count matches so VHS marquee never resets
            const existingItems = indexMoviesContainer.querySelectorAll('.vhs-filmstrip-item');
            if (existingItems.length === duplicated.length) {
                duplicated.forEach((film, idx) => {
                    const item = existingItems[idx];
                    const img = item.querySelector('img');
                    const imgUrl = safeImg(film.cover_url, 150);
                    const cleanTitle = film.title || "";
                    item.title = cleanTitle;
                    item.toggleAttribute('data-morph', onCinemaPage(idx));
                    item.toggleAttribute('data-first', idx % list.length === 0);
                    if (img) {
                        img.src = imgUrl;
                        img.alt = cleanTitle;
                    }
                });
                return;
            }

            indexMoviesContainer.innerHTML = `
                <div class="vhs-filmstrip-track">
                    ${duplicated.map((film, idx) => {
                        const imgUrl = safeImg(film.cover_url, 150);
                        const cleanTitle = escapeHtml(film.title);
                        return `
                            <div class="vhs-filmstrip-item" title="${cleanTitle}"${onCinemaPage(idx) ? ' data-morph' : ''}${idx % list.length === 0 ? ' data-first' : ''}>
                                <img src="${escapeHtml(imgUrl)}" alt="${cleanTitle}" class="vhs-film-cover" crossorigin="anonymous" decoding="async">
                            </div>
                        `;
                    }).join('')}
                </div>
            `;
        };

        if (isUpdate) {
            return smoothMorph(indexMoviesContainer, applyMoviesDom, imgUrls);
        } else {
            applyMoviesDom();
        }
    }

    // Deck key: play or stop the #1 track's 30-second preview; the tape runs while it plays
    if (cassettePlay && cassetteSlot) {
        cassettePlay.addEventListener('click', () => {
            togglePreview(cassettePlay, cassettePreviewUrl, ({ playing, remaining }) => {
                cassettePlay.setAttribute('aria-pressed', playing ? 'true' : 'false');
                cassetteSlot.classList.toggle('is-playing', playing);
                if (cassettePlayTime) cassettePlayTime.textContent = `0:${String(playing ? remaining : 30).padStart(2, '0')}`;
            });
        });
    }

    // Touch screens have no hover: the book opens while it is on screen, and the tape (which always
    // runs there) gets its tracking glitch as it scrolls into view
    const touchOnly = window.matchMedia('(hover: none)').matches && 'IntersectionObserver' in window;
    const bookCard = document.getElementById('book-card');
    if (touchOnly && bookCard && !bookCard.classList.contains('is-deprecated')) {
        new IntersectionObserver(([entry]) => {
            bookCard.classList.toggle('is-open', entry.isIntersecting);
        }, { threshold: 0.7, rootMargin: '-12% 0px -12% 0px' }).observe(bookCard);
    }

    // Page transitions (vt-nav.js): which element of a library object flies to its page, or lands
    // back from it. `key` names the film or book, so the other page can find the same one.
    const morphElement = (library, key) => {
        if (library === 'music') {
            const el = document.querySelector('.has-art .cassette-cover-art');
            return el ? { el, key: '', imgUrl: cassetteArtUrl } : null;
        }
        if (library === 'cinema' && indexMoviesContainer) {
            // When leaving Home (!key), prefer the #1 recent film if it is visible in the VHS window;
            // otherwise (and when landing with `key`) pick the matching poster nearest the middle.
            const bay = indexMoviesContainer.getBoundingClientRect();
            const middle = (bay.left + bay.right) / 2;
            const pickBest = (selector) => {
                let best = null;
                indexMoviesContainer.querySelectorAll(selector).forEach(item => {
                    const img = item.querySelector('img');
                    if (!img || (key && item.title !== key)) return;
                    const box = item.getBoundingClientRect();
                    const centre = (box.left + box.right) / 2;
                    if (centre < bay.left || centre > bay.right) return;
                    const distance = Math.abs(centre - middle);
                    if (!best || distance < best.distance) best = { el: img, key: item.title, distance };
                });
                return best;
            };
            return (!key && pickBest('.vhs-filmstrip-item[data-morph][data-first]'))
                || pickBest('.vhs-filmstrip-item[data-morph]');
        }
        return null;
    };
    window.__vtMorph = {
        source: (library) => morphElement(library),
        target: (library, key) => morphElement(library, key)?.el
    };

    // VHS Cassette Hover Interaction: Live SP timer and state toggle
    const vhsCard = document.getElementById('vhs-card');
    if (vhsCard) {
        const vhsTimer = vhsCard.querySelector('.vhs-tape-counter');
        let hoverStartTime = null;
        let vhsInterval = null;

        // Tracking glitch as the tape starts (CSS, home.css); the class restarts it on every play
        const glitch = () => {
            vhsCard.classList.remove('is-glitching');
            void vhsCard.offsetWidth;
            vhsCard.classList.add('is-glitching');
        };
        vhsCard.addEventListener('animationend', (e) => {
            if (e.animationName === 'vhsTrackingTear') vhsCard.classList.remove('is-glitching');
        });
        const updateTimer = () => {
            if (!hoverStartTime || !vhsTimer) return;
            const elapsed = Math.floor((Date.now() - hoverStartTime) / 1000);
            const h = Math.floor(elapsed / 3600);
            const m = Math.floor((elapsed % 3600) / 60);
            const s = elapsed % 60;
            const pad = (n) => n < 10 ? '0' + n : `${n}`;
            vhsTimer.textContent = `SP ${h}:${pad(m)}:${pad(s)}`;
        };

        // Hover or keyboard focus plays the tape: the reel rolls, the OSD reads PLAY and the counter runs
        const play = ({ runGlitch = true } = {}) => {
            if (vhsInterval) return;
            hoverStartTime = Date.now();
            vhsCard.classList.add('is-playing');
            if (runGlitch) glitch();
            if (vhsTimer) vhsTimer.textContent = 'SP 0:00:00';
            vhsInterval = setInterval(updateTimer, 200);
        };

        const stop = () => {
            if (vhsCard.matches(':hover, :focus-visible')) return;
            clearInterval(vhsInterval);
            vhsInterval = null;
            hoverStartTime = null;
            vhsCard.classList.remove('is-playing');
            if (vhsTimer) vhsTimer.textContent = 'SP 0:00:00';
        };

        if (touchOnly) {
            let hasGlitched = false;
            new IntersectionObserver(([entry]) => {
                if (entry.isIntersecting) {
                    play({ runGlitch: !hasGlitched });
                    hasGlitched = true;
                } else {
                    stop();
                }
            }, { threshold: 0.7 }).observe(vhsCard);
        }

        vhsCard.addEventListener('mouseenter', () => play());
        vhsCard.addEventListener('focusin', () => play());
        vhsCard.addEventListener('mouseleave', stop);
        vhsCard.addEventListener('focusout', stop);
        // Back from another page (back/forward cache): the pointer may no longer be over the tape
        window.addEventListener('pageshow', (e) => {
            if (e.persisted) stop();
        });
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initIndex);
} else {
    initIndex();
}
