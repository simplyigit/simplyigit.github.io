import {
    loadGenieMorphWhenIdle,
    initAmbientMesh,
    initGlobalReveal,
    initGlassParallax,
    initLibraryKeys,
    safeImg,
    safeUrl,
    safeCssUrl,
    toTransitionSlug,
    smoothMorph,
    escapeHtml
} from '../modules/core.js';
import { getCachedData, setCachedData } from '../modules/cache.js';
import { loadLiveData } from '../modules/live-data.js';

// Recent Watches and the Watchlist show six films each: they fill the row on wide screens (cinema.css
// .strip-fit), and the homepage VHS only morphs films among the recent six (index.js onCinemaPage)
const ROW_COUNT = 6;

// Strip a trailing ", 2014" / "(2014)" year from Letterboxd titles
function cleanFilmTitle(title) {
    return title ? title.replace(/\s*(?:,\s*\d{4}|\(\d{4}\))$/, '').trim() : '';
}

// Title card shown when a film has no poster
function posterPlaceholder(variant, title) {
    return `<div class="poster-bg poster-bg--${variant}"><div class="poster-bg-title">${title}</div></div>`;
}

let marqueeRafId = null;
let marqueeCleanup = null;

function renderStars(rating) {
    if (!rating) return '';
    let starsHtml = '';
    const fullStars = (rating.match(/★/g) || []).length;
    const hasHalf = rating.includes('½');
    
    for (let i = 0; i < fullStars; i++) {
        starsHtml += '<span class="star">★</span>';
    }
    if (hasHalf) {
        starsHtml += '<span class="star-half">★</span>';
    }
    return starsHtml;
}

function renderFavorites(favContainer, favList) {
    if (!favContainer || !Array.isArray(favList) || favList.length === 0) return;
    if (marqueeCleanup) marqueeCleanup();

    let html = '';
    const duplicatedFavorites = [...favList, ...favList]; // Duplicate for infinite scroll
    duplicatedFavorites.forEach((film, idx) => {
        const className = 'landscape';
        const imgUrl = safeImg(film.backdrop_url || film.cover_url, 800);
        const safeTitle = escapeHtml(cleanFilmTitle(film.title));
        const frameNum = String((idx % favList.length) + 1).padStart(2, '0');
        const priorityAttr = idx < 2 ? 'fetchpriority="high"' : 'loading="lazy" decoding="async"';
        const ariaHiddenAttr = idx >= favList.length ? 'aria-hidden="true" tabindex="-1"' : '';

        html += `
            <a href="${escapeHtml(safeUrl(film.link) || "#")}" target="_blank" rel="noopener noreferrer" class="filmstrip-card ${className}" ${ariaHiddenAttr} aria-label="${safeTitle}">
                <div class="filmstrip-card-inner">
                    ${imgUrl ? `<img src="${escapeHtml(imgUrl)}" alt="" ${priorityAttr}>` : posterPlaceholder('fav', safeTitle)}
                    <span class="filmstrip-sheen" aria-hidden="true"></span>
                    <span class="filmstrip-frame-code" aria-hidden="true">${frameNum}</span>
                    <div class="poster-overlay filmstrip-overlay">
                        <span class="overlay-title">${safeTitle}</span>
                    </div>
                </div>
            </a>`;
    });
    favContainer.innerHTML = html;

    // Speed in px/sec (60 px/s = 1 px/frame at 60Hz), delta-time normalized across refresh rates
    const normalSpeed = 60;
    let currentSpeed = normalSpeed;
    let position = 0;
    let isPointerOver = false;
    let isFocusWithin = false;
    let isRunning = false;
    let lastTime = 0;
    let halfWidth = favContainer.scrollWidth / 2;
    const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    const canTrackPointer = window.matchMedia('(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)').matches;

    const updateHalfWidth = () => {
        if (favContainer.scrollWidth > 0) {
            halfWidth = favContainer.scrollWidth / 2;
        }
    };

    window.addEventListener('resize', updateHalfWidth, { passive: true });
    favContainer.querySelectorAll('img').forEach(img => {
        if (img.complete) {
            updateHalfWidth();
        } else {
            img.addEventListener('load', updateHalfWidth, { once: true });
        }
    });

    // Scrolled out of view, the strip stops asking for frames; it picks up where it was on return
    let onScreen = true;
    const visibilityObserver = 'IntersectionObserver' in window
        ? new IntersectionObserver(([entry]) => {
            onScreen = entry.isIntersecting;
            if (onScreen) startMarqueeLoop();
        })
        : null;
    visibilityObserver?.observe(favContainer.parentElement || favContainer);

    function startMarqueeLoop() {
        if (!isRunning && onScreen && !document.hidden && !reducedMotionQuery.matches) {
            isRunning = true;
            lastTime = 0;
            marqueeRafId = requestAnimationFrame(animateMarquee);
        }
    }

    const cardFromNode = (node) => {
        const el = node instanceof Element ? node : node?.parentElement;
        return el?.closest?.('.filmstrip-card') || null;
    };
    const onPointerOver = (e) => {
        if (e.pointerType === 'touch') return;
        if (!cardFromNode(e.target)) return;
        isPointerOver = true;
        startMarqueeLoop();
    };
    const onPointerOut = (e) => {
        if (e.pointerType === 'touch') return;
        if (cardFromNode(e.relatedTarget)) return;
        isPointerOver = false;
        startMarqueeLoop();
    };
    const onFocusIn = (e) => {
        const card = e.target.closest('.filmstrip-card');
        if (!card) return;
        isFocusWithin = true;
        currentSpeed = 0;
        if (!reducedMotionQuery.matches) {
            const container = favContainer.parentElement;
            if (container) {
                container.scrollLeft = 0;
                const containerW = container.clientWidth || 0;
                const maxScroll = Math.max(0, favContainer.scrollWidth - containerW);
                const ideal = (containerW / 2) - (card.offsetLeft + card.offsetWidth / 2);
                position = Math.min(0, Math.max(-maxScroll, ideal));
                favContainer.style.transform = `translate3d(${position}px, 0, 0)`;
                requestAnimationFrame(() => { container.scrollLeft = 0; });
            }
        }
        startMarqueeLoop();
    };
    const onFocusOut = (e) => {
        if (favContainer.contains(e.relatedTarget)) return;
        isFocusWithin = false;
        startMarqueeLoop();
    };

    favContainer.addEventListener('pointerover', onPointerOver);
    favContainer.addEventListener('pointerout', onPointerOut);
    favContainer.addEventListener('focusin', onFocusIn);
    favContainer.addEventListener('focusout', onFocusOut);

    // Subtle desktop projector parallax & tungsten sheen, throttled to 1 rAF per frame
    const pointerCleanups = [];
    if (canTrackPointer) {
        favContainer.querySelectorAll('.filmstrip-card').forEach(card => {
            let frame = 0;
            let lastX = 0;
            let lastY = 0;
            const onCardPointerMove = (e) => {
                if (e.pointerType === 'touch' || reducedMotionQuery.matches) return;
                lastX = e.clientX;
                lastY = e.clientY;
                if (frame) return;
                frame = requestAnimationFrame(() => {
                    frame = 0;
                    const rect = card.getBoundingClientRect();
                    if (!rect.width || !rect.height) return;
                    const nx = Math.max(-1, Math.min(1, ((lastX - rect.left) / rect.width) * 2 - 1));
                    const ny = Math.max(-1, Math.min(1, ((lastY - rect.top) / rect.height) * 2 - 1));
                    const sx = Math.max(0, Math.min(100, ((lastX - rect.left) / rect.width) * 100));
                    const sy = Math.max(0, Math.min(100, ((lastY - rect.top) / rect.height) * 100));
                    card.style.setProperty('--fx', nx.toFixed(3));
                    card.style.setProperty('--fy', ny.toFixed(3));
                    card.style.setProperty('--sx', `${sx.toFixed(1)}%`);
                    card.style.setProperty('--sy', `${sy.toFixed(1)}%`);
                    card.classList.add('is-tracking');
                });
            };
            const onCardPointerLeave = () => {
                if (frame) {
                    cancelAnimationFrame(frame);
                    frame = 0;
                }
                card.classList.remove('is-tracking');
                card.style.setProperty('--fx', '0');
                card.style.setProperty('--fy', '0');
            };
            card.addEventListener('pointermove', onCardPointerMove, { passive: true });
            card.addEventListener('pointerleave', onCardPointerLeave);
            pointerCleanups.push(() => {
                if (frame) cancelAnimationFrame(frame);
                card.removeEventListener('pointermove', onCardPointerMove);
                card.removeEventListener('pointerleave', onCardPointerLeave);
            });
        });
    }

    const onVisibilityOrFocus = () => {
        if (!document.hidden) startMarqueeLoop();
    };
    const onPageHide = () => {
        if (marqueeRafId) cancelAnimationFrame(marqueeRafId);
        isRunning = false;
        lastTime = 0;
        marqueeRafId = null;
    };
    document.addEventListener('visibilitychange', onVisibilityOrFocus);
    window.addEventListener('focus', onVisibilityOrFocus);
    window.addEventListener('blur', onVisibilityOrFocus);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onVisibilityOrFocus);

    function animateMarquee(now) {
        if (!onScreen || document.hidden || reducedMotionQuery.matches) {
            isRunning = false;
            lastTime = 0;
            marqueeRafId = null;
            return;
        }
        const dt = lastTime ? Math.min((now - lastTime) / 1000, 0.1) : 0;
        lastTime = now;

        const isInactive = document.hidden || !document.hasFocus() || document.documentElement.classList.contains('page-inactive');
        const targetSpeed = (isPointerOver || isFocusWithin || isInactive) ? 0 : normalSpeed;
        if (dt > 0) {
            const decay = targetSpeed === 0 ? 0.80 : 0.94;
            const alpha = 1 - Math.pow(decay, dt * 60);
            currentSpeed += (targetSpeed - currentSpeed) * alpha;
        }

        if (targetSpeed === 0 && Math.abs(currentSpeed) < 0.12) {
            currentSpeed = 0;
            isRunning = false;
            lastTime = 0;
            marqueeRafId = null;
            return;
        }

        // Left to right: wrap back one copy as soon as the strip's left edge comes into view
        position += currentSpeed * dt;

        if (halfWidth > 0 && position > 0) {
            position -= halfWidth;
        }

        favContainer.style.transform = `translate3d(${position}px, 0, 0)`;
        marqueeRafId = requestAnimationFrame(animateMarquee);
    }

    startMarqueeLoop();

    marqueeCleanup = () => {
        if (marqueeRafId) cancelAnimationFrame(marqueeRafId);
        isRunning = false;
        lastTime = 0;
        marqueeRafId = null;
        visibilityObserver?.disconnect();
        window.removeEventListener('resize', updateHalfWidth);
        favContainer.removeEventListener('pointerover', onPointerOver);
        favContainer.removeEventListener('pointerout', onPointerOut);
        favContainer.removeEventListener('focusin', onFocusIn);
        favContainer.removeEventListener('focusout', onFocusOut);
        document.removeEventListener('visibilitychange', onVisibilityOrFocus);
        window.removeEventListener('focus', onVisibilityOrFocus);
        window.removeEventListener('blur', onVisibilityOrFocus);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onVisibilityOrFocus);
        pointerCleanups.forEach(fn => fn());
    };
}

// As the page appears, cards to the right of the morphed slot slide out from under it while its poster flies in.
function dealFromUnder(anchor) {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const siblings = [...(anchor.parentElement?.children || [])];
    const anchorIdx = siblings.indexOf(anchor);
    const cards = anchorIdx >= 0 ? siblings.slice(anchorIdx + 1) : [];
    if (cards.length === 0) return;
    const slot = anchor.getBoundingClientRect();
    anchor.style.zIndex = String(cards.length + 1);
    const anims = cards.map((card, i) => {
        const dx = card.getBoundingClientRect().left - slot.left;
        if (dx <= 0) return null;
        card.style.zIndex = String(cards.length - i);
        // Each card is clipped at the slot's right edge, so it only shows once it's out from under the
        // slot (`clear`: the progress where it is all out)
        const clear = Math.min(1, slot.width / dx);
        return card.animate([
            { transform: `translateX(${-dx}px)`, clipPath: 'inset(0 0 0 100%)' },
            { offset: clear, transform: `translateX(${slot.width - dx}px)`, clipPath: 'inset(0 0 0 0)' },
            { transform: 'none', clipPath: 'inset(0 0 0 0)' }
        ], { duration: 640 + i * 40, easing: 'cubic-bezier(0.25, 1, 0.5, 1)', fill: 'both' });
    }).filter(Boolean);
    if (anims.length === 0) {
        anchor.style.zIndex = '';
        return;
    }
    Promise.allSettled(anims.map(a => a.finished)).then(() => {
        anims.forEach(a => a.cancel());
        [anchor, ...cards].forEach(card => { card.style.zIndex = ''; });
    });
}

const SHORT_MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

// "2026-11-20" -> "NOV 20" for the Recent Watches popover date stamp
function formatTicketDate(iso) {
    if (!iso || typeof iso !== 'string') return '';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
    if (!m) return '';
    const month = SHORT_MONTHS[Number(m[2]) - 1];
    return month ? `${month} ${Number(m[3])}` : '';
}

let recentWatchItems = [];

function renderRecent(recentContainer, recList) {
    if (!recentContainer || !Array.isArray(recList) || recList.length === 0) return;
    const seenSlugs = new Set();
    recentWatchItems = recList.slice(0, ROW_COUNT);
    recentContainer.innerHTML = recentWatchItems.map((film, index) => {
        const dateStamp = formatTicketDate(film.watched_date);
        const labelNotes = [film.rating, dateStamp, film.is_favorite && 'liked', film.is_rewatch && 'rewatch'].filter(Boolean).join(', ');
        const cTitle = cleanFilmTitle(film.title);
        const safeTitle = escapeHtml(cTitle);
        const imgUrl = safeImg(film.cover_url, 240);
        let vtSlug = toTransitionSlug('rec-film', cTitle || `idx-${index}`);
        if (seenSlugs.has(vtSlug)) vtSlug = `${vtSlug}-${index}`;
        seenSlugs.add(vtSlug);

        // Posters stay completely unobstructed; metadata opens in the floating caret popover below
        // data-film / data-thumb: the homepage VHS poster of this film morphs into this card (initCinema)
        return `
            <a href="${escapeHtml(safeUrl(film.link) || "#")}" target="_blank" rel="noopener noreferrer" class="strip-card fade-in" data-recent-idx="${index}" data-film="${escapeHtml(film.title)}" data-thumb="${escapeHtml(safeImg(film.cover_url, 150))}" style="transition-delay: ${index * 0.05}s; view-transition-name: ${vtSlug}" aria-label="${safeTitle}${labelNotes ? ` (${escapeHtml(labelNotes)})` : ''}">
                ${imgUrl ? `<img src="${escapeHtml(imgUrl)}" alt="" crossorigin="anonymous" decoding="async">` : posterPlaceholder('recent', safeTitle)}
            </a>`;
    }).join('');
}

function recentPopoverContentHtml(film) {
    const safeTitle = escapeHtml(cleanFilmTitle(film.title));
    const dateStamp = formatTicketDate(film.watched_date);
    const marks = (film.is_favorite ? '<span class="overlay-mark mark-liked" title="Liked">♥\uFE0E</span>' : '')
        + (film.is_rewatch ? '<span class="overlay-mark mark-rewatch" title="Rewatch">↺</span>' : '');
    const stars = (film.rating || marks) ? `<div class="overlay-rating recent-popover-rating">${renderStars(film.rating)}${marks}</div>` : '';
    const excerpt = film.review_excerpt ? `<p class="recent-popover-excerpt">"${escapeHtml(film.review_excerpt)}"</p>` : '';
    const href = escapeHtml(safeUrl(film.link) || '#');
    return `
        <div class="recent-popover-head">
            <span class="recent-popover-title">${safeTitle}</span>
            ${dateStamp ? `<span class="recent-popover-date">${escapeHtml(dateStamp)}</span>` : ''}
        </div>
        ${stars}
        ${excerpt}
        <a href="${href}" target="_blank" rel="noopener noreferrer" class="recent-popover-open">Letterboxd ↗</a>`;
}

// Shared floating caret popover anchored directly underneath the hovered, focused, or tapped Recent Watches poster
function initRecentPopover(recentContainer) {
    if (!recentContainer || !recentContainer.parentElement) return { close: () => {} };
    const section = recentContainer.parentElement;
    section.classList.add('recent-watches-section');

    let popover = section.querySelector('.recent-popover');
    if (!popover) {
        popover = document.createElement('div');
        popover.id = 'recent-watch-popover';
        popover.className = 'recent-popover';
        popover.setAttribute('aria-hidden', 'true');
        popover.innerHTML = '<span class="recent-popover-caret" aria-hidden="true"></span><div class="recent-popover-body"></div>';
        section.appendChild(popover);
    }
    const bodyEl = popover.querySelector('.recent-popover-body');

    let activeCard = null;
    let hideTimer = 0;

    // Geometry is read before any of a hover's DOM writes (the popover's width is fixed in CSS, so its
    // content doesn't matter), so reading it never forces a layout mid-handler
    const measureFor = (card) => {
        if (!card || !card.isConnected) return null;
        const secRect = section.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const popW = popover.offsetWidth || 248;
        const cardCenterX = (cardRect.left + cardRect.width / 2) - secRect.left;
        const maxLeft = Math.max(0, secRect.width - popW);
        const left = Math.max(0, Math.min(maxLeft, cardCenterX - popW / 2));
        const caretX = Math.max(18, Math.min(popW - 18, cardCenterX - left));
        // Anchor to the resting strip bottom so hover scale/lift on the poster never jitters the popover
        const top = recentContainer.offsetTop + recentContainer.offsetHeight - 2;
        return { left, top, caretX };
    };

    const applyPosition = (pos) => {
        if (!pos) return;
        popover.style.setProperty('--pop-x', `${pos.left.toFixed(1)}px`);
        popover.style.setProperty('--pop-y', `${pos.top.toFixed(1)}px`);
        popover.style.setProperty('--caret-x', `${pos.caretX.toFixed(1)}px`);
    };

    const positionFor = (card) => applyPosition(measureFor(card));

    const showFor = (card) => {
        clearTimeout(hideTimer);
        const idx = Number(card?.dataset?.recentIdx);
        const film = Number.isInteger(idx) ? recentWatchItems[idx] : null;
        if (!film) return;
        const wasOpen = popover.classList.contains('is-open');
        const pos = measureFor(card);
        if (activeCard !== card) {
            if (activeCard) activeCard.classList.remove('is-popover-active');
            activeCard = card;
            activeCard.classList.add('is-popover-active');
            bodyEl.innerHTML = recentPopoverContentHtml(film);
        }
        if (!wasOpen) {
            // Place before opening so the popover rises cleanly in place rather than gliding from (0, 0)
            popover.classList.add('is-positioning');
            applyPosition(pos);
            // Commit that resting state before opening: a style flush is enough, no layout needed
            void getComputedStyle(popover).transform;
            popover.classList.remove('is-positioning');
            popover.classList.add('is-open');
            popover.setAttribute('aria-hidden', 'false');
        } else {
            applyPosition(pos);
        }
    };

    const close = () => {
        clearTimeout(hideTimer);
        if (activeCard) {
            activeCard.classList.remove('is-popover-active', 'is-revealed');
            activeCard = null;
        }
        popover.classList.remove('is-open');
        popover.setAttribute('aria-hidden', 'true');
    };

    const scheduleClose = () => {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(close, 110);
    };

    const isTouchOnly = () => window.matchMedia('(hover: none)').matches;

    recentContainer.addEventListener('pointerover', (e) => {
        if (e.pointerType === 'touch' || isTouchOnly()) return;
        const card = e.target.closest('.strip-card');
        if (card) showFor(card);
    });

    recentContainer.addEventListener('pointerleave', (e) => {
        if (e.pointerType === 'touch' || isTouchOnly()) return;
        scheduleClose();
    });

    recentContainer.addEventListener('focusin', (e) => {
        const card = e.target.closest('.strip-card');
        if (card) showFor(card);
    });

    recentContainer.addEventListener('focusout', (e) => {
        if (!recentContainer.contains(e.relatedTarget) && !popover.contains(e.relatedTarget)) {
            scheduleClose();
        }
    });

    recentContainer.addEventListener('scroll', () => {
        if (!activeCard || !popover.classList.contains('is-open')) return;
        const stripRect = recentContainer.getBoundingClientRect();
        const cardRect = activeCard.getBoundingClientRect();
        if (cardRect.right < stripRect.left + 16 || cardRect.left > stripRect.right - 16) {
            close();
        } else {
            positionFor(activeCard);
        }
    }, { passive: true });

    window.addEventListener('resize', () => {
        if (activeCard && popover.classList.contains('is-open')) positionFor(activeCard);
    }, { passive: true });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && popover.classList.contains('is-open')) close();
    });

    return { showFor, close, getActiveCard: () => activeCard, popover };
}

function renderWatchlist(watchlistContainer, watchList) {
    if (!watchlistContainer || !Array.isArray(watchList) || watchList.length === 0) return;
    const seenSlugs = new Set();
    watchlistContainer.innerHTML = watchList.slice(0, ROW_COUNT).map((film, index) => {
        const cTitle = cleanFilmTitle(film.title);
        const safeTitle = escapeHtml(cTitle);
        const imgUrl = safeImg(film.cover_url, 240);
        let vtSlug = toTransitionSlug('watch-film', cTitle || `idx-${index}`);
        if (seenSlugs.has(vtSlug)) vtSlug = `${vtSlug}-${index}`;
        seenSlugs.add(vtSlug);

        return `
        <a href="${escapeHtml(safeUrl(film.link) || "#")}" target="_blank" rel="noopener noreferrer" class="watchlist-card fade-in" style="transition-delay: ${index * 0.05}s; view-transition-name: ${vtSlug}" aria-label="${safeTitle}">
            ${imgUrl ? `<img src="${escapeHtml(imgUrl)}" alt="" decoding="async">` : posterPlaceholder('watch', safeTitle)}
            <div class="poster-overlay">
                <div class="overlay-title">${safeTitle}</div>
            </div>
            <div class="watchlist-badge" aria-hidden="true">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <circle cx="8" cy="8" r="6"/><path d="M8 5v3l2 2"/>
                </svg>
            </div>
        </a>`;
    }).join('');
}

function initCinema() {
    initAmbientMesh();
    loadGenieMorphWhenIdle();
    initGlobalReveal();
    initGlassParallax();
    initLibraryKeys();

    const favContainer = document.getElementById("movies-favorites-container");
    const recentContainer = document.getElementById("movies-recent-container");
    const watchlistContainer = document.getElementById("movies-watchlist-container");
    if (!favContainer && !recentContainer && !watchlistContainer) return;

    const recentPopover = initRecentPopover(recentContainer);

    // Touch tap-to-reveal: Recent Watches opens the below-poster caret popover; Watchlist reveals its overlay
    if (window.matchMedia('(hover: none)').matches) {
        let revealedWatchlist = null;
        // Which card's popover was already open when this tap began. Chromium focuses a tapped link
        // before its click, and focusin opens the popover, so by click time every tap would look
        // like a second tap and the first one would already open Letterboxd.
        let tapStartCard = null;
        document.addEventListener('pointerdown', (e) => {
            const card = e.target.closest?.('.strip-card');
            tapStartCard = card && recentPopover.getActiveCard() === card ? card : null;
        }, true);
        document.addEventListener('click', (e) => {
            if (e.target.closest('.recent-popover-open')) return;
            const stripCard = e.target.closest('.strip-card');
            if (stripCard) {
                if (revealedWatchlist) {
                    revealedWatchlist.classList.remove('is-revealed');
                    revealedWatchlist = null;
                }
                // A keyboard click (detail 0) has no tap start: its card's popover opened on focus
                const wasOpen = e.detail === 0 ? recentPopover.getActiveCard() === stripCard : tapStartCard === stripCard;
                tapStartCard = null;
                if (!wasOpen) {
                    e.preventDefault();
                    stripCard.classList.add('is-revealed');
                    recentPopover.showFor(stripCard);
                }
                return;
            }
            const watchCard = e.target.closest('.watchlist-card');
            if (watchCard) {
                recentPopover.close();
                if (revealedWatchlist !== watchCard) {
                    e.preventDefault();
                    if (revealedWatchlist) revealedWatchlist.classList.remove('is-revealed');
                    watchCard.classList.add('is-revealed');
                    revealedWatchlist = watchCard;
                }
                return;
            }
            if (!e.target.closest('.recent-popover')) {
                recentPopover.close();
                if (revealedWatchlist) {
                    revealedWatchlist.classList.remove('is-revealed');
                    revealedWatchlist = null;
                }
            }
        });
    }

    // Page transitions (vt-nav.js): a poster on the homepage VHS morphs into the same film's card in
    // Recent Watches, and back. Leaving, it's the film that flew in (else the first card).
    let morphedFilm = '';
    const recentCard = (title) => {
        const cards = [...(recentContainer?.querySelectorAll('.strip-card[data-film]') || [])];
        return (title && cards.find(card => card.dataset.film === title)) || null;
    };
    window.__vtMorph = {
        source: (library) => {
            if (library !== 'cinema') return null;
            const card = recentCard(morphedFilm) || recentContainer?.querySelector('.strip-card[data-film]');
            const img = card?.querySelector('img');
            return card ? { el: img || card, key: card.dataset.film } : null;
        },
        target: (library, key) => {
            const card = library === 'cinema' ? recentCard(key) : null;
            if (!card) return null;
            morphedFilm = key;
            const img = card.querySelector('img');
            if (img) {
                img.fetchPriority = 'high';
            } else if (card.dataset.thumb) {
                // The poster may still be loading: show the small copy the homepage already has
                const thumbCss = safeCssUrl(card.dataset.thumb);
                if (thumbCss) card.style.background = `${thumbCss} center / cover`;
            }
            const target = img || card;
            dealFromUnder(card);
            return target;
        }
    };

    const sections = [
        {
            container: favContainer,
            sig: (d) => (d?.favorite_films || []).map(m => m.title).join('|'),
            images: (d) => (d.favorite_films || []).map(f => safeImg(f.backdrop_url || f.cover_url, 800)),
            render: (d) => renderFavorites(favContainer, d.favorite_films)
        },
        {
            container: recentContainer,
            sig: (d) => (d?.recent_activity || []).slice(0, ROW_COUNT).map(m => `${m.title}|${m.rating || ''}|${m.is_favorite ? 'l' : ''}${m.is_rewatch ? 'r' : ''}|${m.watched_date || ''}|${m.review_excerpt || ''}`).join('|'),
            images: (d) => (d.recent_activity || []).slice(0, ROW_COUNT).map(f => safeImg(f.cover_url, 240)),
            render: (d) => renderRecent(recentContainer, d.recent_activity)
        },
        {
            container: watchlistContainer,
            sig: (d) => (d?.watchlist || []).slice(0, ROW_COUNT).map(m => m.title).join('|'),
            images: (d) => (d.watchlist || []).slice(0, ROW_COUNT).map(f => safeImg(f.cover_url, 240)),
            render: (d) => renderWatchlist(watchlistContainer, d.watchlist)
        }
    ];
    const renderedSigs = sections.map(() => '');

    // First call paints directly; later calls morph ONLY the sections that actually changed, one at a time
    const render = async (data) => {
        for (const [i, section] of sections.entries()) {
            const sig = section.sig(data);
            if (!sig || sig === renderedSigs[i]) continue;
            const isUpdate = renderedSigs[i] !== '';
            renderedSigs[i] = sig;
            if (isUpdate) {
                await smoothMorph(section.container, () => section.render(data), section.images(data));
            } else {
                section.render(data);
            }
        }
    };

    loadLiveData({
        prefetch: window.__PREFETCH_MOVIES__,
        api: "/api/movies",
        snapshot: "/data/movies.json",
        isValid: (d) => (Array.isArray(d?.recent_activity) && d.recent_activity.length > 0)
            || (Array.isArray(d?.favorite_films) && d.favorite_films.length > 0),
        readCache: () => getCachedData("simplyigit_cache_movies"),
        saveCache: (data) => setCachedData("simplyigit_cache_movies", data),
        loadSeed: () => import('../modules/seed-data.js').then(m => m.SEED_MOVIES),
        render
    });

    const nowPlayingSlot = document.getElementById("library-now-playing");
    let nowPlayingCleanup = null;
    const startNowPlaying = () => {
        if (!nowPlayingSlot) return;
        import('../modules/now-playing.js')
            .then(({ mountNowPlayingDock }) => {
                nowPlayingCleanup = mountNowPlayingDock(nowPlayingSlot);
            })
            .catch(() => {});
    };
    if (document.readyState === "complete") startNowPlaying();
    else window.addEventListener("load", startNowPlaying, { once: true });
    window.addEventListener("pagehide", () => nowPlayingCleanup?.());
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initCinema);
} else {
    initCinema();
}

