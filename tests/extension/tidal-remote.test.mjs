// The script in your TIDAL tab (tidal-remote.js), on a small fake of TIDAL's web player.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { playerSource } from './harness.mjs';

function fakeTidal() {
  const sent = [];
  let onMessage = null;
  const seeks = [];
  const media = {
    paused: true, currentSrc: '', readyState: 0, networkState: 0, volume: 0.8, duration: 290, seeking: false, playbackRate: 1,
    isConnected: true, error: null, id: 'video-one', tagName: 'VIDEO', _t: 0,
    get currentTime() { return this._t; },
    set currentTime(v) { seeks.push({ to: v, paused: this.paused, ready: this.readyState }); this._t = v; },
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
  };
  let barTrack = null;
  const el = (attrs = {}, extra = {}) => ({ getAttribute: (k) => attrs[k] ?? null, innerText: '', querySelector: () => null, ...extra });
  const playBtn = el({}, { click: () => media.play() });
  const pauseBtn = el({}, { click: () => media.pause() });
  const link = () => el({ href: `/track/${barTrack}` });
  const bar = el({}, {
    querySelector: (sel) => {
      if (sel.includes('footer-track-title') && sel.includes('/track/')) return barTrack ? link() : null;
      if (sel === '[data-test="play"], [data-test="pause"]') return media.paused ? playBtn : pauseBtn;
      if (sel === '[data-test="play"]') return media.paused ? playBtn : null;
      if (sel === '[data-test="pause"]') return media.paused ? null : pauseBtn;
      return null;
    },
  });
  const rowFor = (id) => el({ 'data-test-is-playing': 'false' }, {
    // pressing the song's row: TIDAL loads it and plays it from its beginning
    querySelector: (sel) => (sel === '[data-test="play-button"]' ? { click: () => { barTrack = id; Object.assign(media, { currentSrc: 'blob:x', readyState: 4, networkState: 2, _t: 0 }); media.play(); } } : null),
  });
  const document = {
    visibilityState: 'visible',
    hasFocus: () => true,
    querySelector: (sel) => {
      if (sel === '[data-test="footer-player"]') return bar;
      const m = /data-track-id="(\d+)"/.exec(sel);
      if (m) return rowFor(m[1]);
      return null;
    },
    querySelectorAll: (sel) => (sel === 'video, audio' ? [media] : []),
  };
  const store = new Map();
  const ctx = vm.createContext({
    document, navigator: { userActivation: { hasBeenActive: true } },
    window: { dispatchEvent() {} }, history: { pushState() {} }, location: { assign() {} },
    PopStateEvent: class {}, localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    setTimeout: (f, ms) => setTimeout(f, Math.min(ms, 5)), clearTimeout, setInterval: () => 0, clearInterval: () => {},
    chrome: {
      runtime: {
        id: 'x',
        sendMessage: (m) => { sent.push(m); return Promise.resolve(); },
        onMessage: { addListener: (f) => { onMessage = f; } },
      },
    },
  });
  ctx.window.__proto__ = ctx;
  vm.runInContext(playerSource('tidal.js'), ctx);
  vm.runInContext(playerSource('tidal-remote.js'), ctx);
  const send = (msg) => onMessage({ target: 'tidal-web', ...msg }, {}, () => {});
  const clock = (videoTime) => send({ cmd: 'clock', trackId: '7', videoTime, playing: true, offset: 0, scale: 1, sentAt: Date.now() });
  return { media, seeks, sent, send, clock, statuses: () => sent.filter((m) => m.type === 'tidal-web-status').map((m) => m.status) };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('TIDAL tab: starting a song', () => {
  test('starts it from its beginning, silent; jumps to the video\'s place once it plays, then fades in', async () => {
    const t = fakeTidal();
    t.send({ cmd: 'load', trackId: '7', at: 100 });
    await settle();
    assert.ok(t.statuses().includes('loaded'));
    assert.equal(t.media.paused, false);
    assert.equal(t.seeks.length, 0, 'no jump before it plays');
    assert.equal(t.media.currentTime, 0, 'from its beginning');
    t.clock(100);
    assert.ok(Math.abs(t.media.currentTime - 100) < 0.05, 'then to the video\'s place');
    assert.equal(t.seeks.at(-1).paused, false, 'only while it plays');
    assert.equal(t.media.volume, 0, 'silent until there');
    assert.ok(!t.statuses().includes('playing'));
    t.clock(100);
    assert.ok(t.statuses().includes('playing'), 'there: TIDAL\'s sound fades in');
  });

  test('a song already in TIDAL\'s player bar, paused: Play first, from where it is; never a jump before it plays', async () => {
    const t = fakeTidal();
    t.send({ cmd: 'load', trackId: '7', at: 0 });
    await settle();
    t.media.pause(); // e.g. paused by the Player between songs
    t.seeks.length = 0;
    t.clock(150);
    assert.equal(t.media.paused, false);
    assert.equal(t.seeks.filter((s) => s.paused).length, 0, 'no jump while paused');
    t.clock(150);
    assert.ok(Math.abs(t.media.currentTime - 150) < 0.05);
  });
});
