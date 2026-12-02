import test from 'node:test';
import assert from 'node:assert/strict';

function setupDom({ hidden = false, readyState = 'complete' } = {}) {
    const docListeners = {};
    const winListeners = {};
    const doc = {
        hidden,
        readyState,
        documentElement: { classList: { contains: () => false } },
        getElementById: () => null,
        addEventListener: (evt, fn) => { (docListeners[evt] ??= []).push(fn); },
        removeEventListener: (evt, fn) => {
            if (!docListeners[evt]) return;
            docListeners[evt] = docListeners[evt].filter(f => f !== fn);
        },
        dispatch(evt) {
            (docListeners[evt] || []).slice().forEach(fn => fn());
        },
    };
    const win = {
        addEventListener: (evt, fn) => { (winListeners[evt] ??= []).push(fn); },
        removeEventListener: (evt, fn) => {
            if (!winListeners[evt]) return;
            winListeners[evt] = winListeners[evt].filter(f => f !== fn);
        },
        dispatch(evt) {
            (winListeners[evt] || []).slice().forEach(fn => fn());
        },
    };
    globalThis.document = doc;
    globalThis.window = win;
    return { doc, win };
}

setupDom();
const { normalizeNowPlaying, watchNowPlaying, quantizeDominantColor } = await import('../../assets/js/modules/now-playing.js');

test('normalizeNowPlaying handles active tracks, sanitizes unsafe URLs, and returns idle otherwise', () => {
    const active = normalizeNowPlaying({
        success: true,
        playing: true,
        track: {
            title: '  White Teeth ',
            artist: 'Ruel',
            album: '4TH WALL',
            cover_url: 'https://i.scdn.co/image/300',
            spotify_url: 'https://open.spotify.com/track/123',
        },
    });
    assert.equal(active.state.playing, true);
    assert.deepEqual(active.state.track, {
        title: 'White Teeth',
        artist: 'Ruel',
        album: '4TH WALL',
        cover_url: 'https://i.scdn.co/image/300',
        spotify_url: 'https://open.spotify.com/track/123',
    });

    const sanitized = normalizeNowPlaying({
        success: true,
        playing: true,
        track: {
            title: 'Song',
            artist: 'Artist',
            cover_url: 'javascript:alert(1)',
            spotify_url: 'http://insecure.example/x',
        },
    });
    assert.equal(sanitized.state.track.cover_url, '');
    assert.equal(sanitized.state.track.spotify_url, '');

    assert.equal(normalizeNowPlaying({ success: true, playing: false }).key, 'idle');
    assert.equal(normalizeNowPlaying(null).key, 'idle');
    assert.equal(normalizeNowPlaying({ success: false, playing: true, track: { title: 'X' } }).key, 'idle');
});

test('watchNowPlaying deduplicates identical updates and pauses while document.hidden is true', async () => {
    const { doc } = setupDom({ hidden: false, readyState: 'complete' });
    const origFetch = globalThis.fetch;

    let fetchCount = 0;
    const payloads = [
        { success: true, playing: true, track: { title: 'Track A', artist: 'Artist 1', spotify_url: 'https://open.spotify.com/track/a', cover_url: 'https://i.scdn.co/image/a' } },
        { success: true, playing: true, track: { title: 'Track A', artist: 'Artist 1', spotify_url: 'https://open.spotify.com/track/a', cover_url: 'https://i.scdn.co/image/a' } },
        { success: true, playing: false },
    ];
    globalThis.fetch = async () => {
        fetchCount++;
        const body = payloads.shift() || { success: true, playing: false };
        return { ok: true, json: async () => body };
    };

    const updates = [];
    const cleanup = watchNowPlaying((s) => updates.push(s), { intervalMs: 25 });

    await new Promise(r => setTimeout(r, 340));
    const countBeforeHide = fetchCount;
    assert.ok(countBeforeHide >= 2, `expected >= 2 fetches, got ${countBeforeHide}`);
    // Identical consecutive Track A payloads should emit only once, then idle
    assert.equal(updates[0].playing, true);
    assert.equal(updates[0].track.title, 'Track A');
    assert.equal(updates.filter(u => u.playing).length, 1);

    // Emulate hidden: polling stops completely
    doc.hidden = true;
    doc.dispatch('visibilitychange');
    const countAfterHide = fetchCount;
    await new Promise(r => setTimeout(r, 120));
    assert.equal(fetchCount, countAfterHide);

    cleanup();
    globalThis.fetch = origFetch;
});

test('quantizeDominantColor picks dominant vibrant cluster instead of muddy average', () => {
    // Mix of crimson red, sky blue, and grey backdrop (averaging would turn muddy grey)
    const pixels = [];
    for (let i = 0; i < 60; i++) pixels.push(110, 110, 110, 255); // neutral grey backdrop
    for (let i = 0; i < 40; i++) pixels.push(220, 42, 60, 255);   // vibrant crimson
    for (let i = 0; i < 20; i++) pixels.push(55, 160, 235, 255);  // sky blue
    const rgb = quantizeDominantColor(new Uint8ClampedArray(pixels));
    assert.ok(Array.isArray(rgb) && rgb.length === 3);
    assert.ok(rgb[0] > 190 && rgb[1] < 80 && rgb[2] < 90, `expected crimson dominant, got ${rgb}`);

    // Pure monochrome falls back to clean silver glow
    const mono = [];
    for (let i = 0; i < 40; i++) mono.push(90, 90, 90, 255);
    assert.deepEqual(quantizeDominantColor(new Uint8ClampedArray(mono)), [200, 212, 226]);
});
