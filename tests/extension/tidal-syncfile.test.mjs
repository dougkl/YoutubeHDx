// Run: node --test tests/extension/tidal-syncfile.test.mjs
import { test, describe, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakePlayer, createYoutubePage, loadDefaults, loadPlayerBackground, loadTidal, runBridge } from './harness.mjs';

const T = loadTidal();
const track = (id, title, version, seconds, artists, mediaTags = ['LOSSLESS']) => ({ id, title, version, seconds, artists, mediaTags });

describe('lossless first', () => {
  test('Harvest Moon: the lossless 303 s copy wins over the lossy 305 s one for a 305 s video', () => {
    const v = T.yhdxSongParse('Neil Young - Harvest Moon [Official Music Video]', 'neilyoungchannel');
    const tracks = [track('306285259', 'Harvest Moon', null, 305, ['Neil Young'], []),
                    track('49651283', 'Harvest Moon', null, 303, ['Neil Young'], ['LOSSLESS'])];
    assert.equal(T.yhdxTidalPick(v, 305, tracks).id, '49651283');
  });
  test('among equal quality, the closest length still wins', () => {
    const v = T.yhdxSongParse('Neil Young - Harvest Moon', '');
    const tracks = [track('a', 'Harvest Moon', null, 303, ['Neil Young']), track('b', 'Harvest Moon', null, 304.6, ['Neil Young'])];
    assert.equal(T.yhdxTidalPick(v, 305, tracks).id, 'b');
  });
});

describe('where TIDAL should be', () => {
  test('offset and speed factor', () => {
    const k = { videoTime: 100, playing: true, sentAt: 0, rate: 1, offset: -8, scale: 0.999 };
    assert.ok(Math.abs(T.yhdxSyncTarget(k, 1000) - ((101 * 0.999) - 8)) < 1e-9);
    assert.ok(Math.abs(T.yhdxSyncRate(k) - 0.999) < 1e-12);
  });
  test('no speed factor: as before', () => {
    const k = { videoTime: 50, playing: false, sentAt: 0, rate: 1.25, offset: 2 };
    assert.equal(T.yhdxSyncTarget(k, 5000), 52);
    assert.equal(T.yhdxSyncRate(k), 1.25);
  });
  test('a long intro (California Girls style, 40 s) is fine', () => {
    const k = { videoTime: 60, playing: false, sentAt: 0, rate: 1, offset: -40.5, scale: 1 };
    assert.equal(T.yhdxSyncTarget(k, 0), 19.5);
  });
});

describe('the sync file', () => {
  const file = { format: 1, updated: '2026-11-28T03:00:00Z', videos: {
    n2MtEsrcTTs: { status: 'ok', tidal: 49651283, offset: -7.998, scale: 0.998999, quality: 'LOSSLESS' },
    cutsVideo01: { status: 'keep-youtube', reason: 'cuts' },
    badOffset01: { status: 'ok', tidal: 1, offset: 'x', scale: 1 },
    badScale001: { status: 'ok', tidal: 1, offset: 0, scale: 1.5 },
    noTrack0001: { status: 'ok', offset: 0, scale: 1 },
  } };
  test('an ok entry gives the track, offset, speed and a stamp', () => {
    const e = T.yhdxSyncEntry(file, 'n2MtEsrcTTs');
    assert.deepEqual({ ...e, stamp: undefined }, { status: 'ok', tidal: '49651283', offset: -7.998, scale: 0.998999, stamp: undefined });
    assert.equal(typeof e.stamp, 'string');
    assert.notEqual(e.stamp, T.yhdxSyncEntry({ ...file, videos: { n2MtEsrcTTs: { ...file.videos.n2MtEsrcTTs, offset: -7.9 } } }, 'n2MtEsrcTTs').stamp);
  });
  test('keep-youtube entries', () => {
    assert.deepEqual({ ...T.yhdxSyncEntry(file, 'cutsVideo01') }, { status: 'keep-youtube', reason: 'cuts' });
  });
  test('broken entries, unknown videos and broken files are ignored', () => {
    for (const id of ['badOffset01', 'badScale001', 'noTrack0001', 'notInFile01']) assert.equal(T.yhdxSyncEntry(file, id), null);
    assert.equal(T.yhdxSyncEntry(null, 'n2MtEsrcTTs'), null);
    assert.equal(T.yhdxSyncEntry({ format: 2, videos: file.videos }, 'n2MtEsrcTTs'), null);
  });
});

// ---------------------------------------------------------------- the page, the bridge and the service worker

const { YHDX_DEFAULTS } = loadDefaults();
const advance = (ms) => { for (let t = 0; t < ms; t += 50) mock.timers.tick(50); };
const TRACK = { id: '49651283', title: 'Harvest Moon', version: null, seconds: null, artists: ['Neil Young'] };
const audioMsgs = (page, cmd) => page.posted.filter((m) => m.__yhdx === 'tidal-audio' && (!cmd || m.cmd === cmd));
function watch(saved) {
  const page = createYoutubePage({ player: new FakePlayer({ tracks: [{ languageCode: 'en', kind: '', vss_id: '.en', displayName: 'English' }] }) });
  if (saved) page.savedPrefs.vid1 = saved;
  page.sendSettings({ ...structuredClone(YHDX_DEFAULTS), forceQuality: false });
  advance(600);
  return page;
}
const SYNC = { offset: -8, scale: 0.999, stamp: '49651283:-8:0.999' };

describe('page: the sync file measurement', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] }));
  afterEach(() => mock.timers.reset());

  test('applied: TIDAL starts at video time x speed + offset, and the clock carries the speed', () => {
    const page = watch();
    page.sendTidalMatch('vid1', TRACK, { sync: SYNC });
    assert.ok(Math.abs(audioMsgs(page, 'load')[0].at - (42 * 0.999 - 8)) < 1e-6);
    assert.equal(page.savedPrefs.vid1.audioOffset, -8);
    assert.equal(page.savedPrefs.vid1.audioScale, 0.999);
    assert.equal(page.savedPrefs.vid1.syncStamp, SYNC.stamp);
    page.sendAudioStatus('loaded', { trackId: TRACK.id });
    advance(500);
    assert.equal(audioMsgs(page, 'clock').at(-1).scale, 0.999);
  });

  test('your nudge after the measurement stays; a newer measurement replaces it', () => {
    const page = watch({ audioOffset: -7.5, audioScale: 0.999, syncStamp: SYNC.stamp });
    page.sendTidalMatch('vid1', TRACK, { sync: SYNC });
    assert.ok(Math.abs(audioMsgs(page, 'load')[0].at - (42 * 0.999 - 7.5)) < 1e-6);
    const page2 = watch({ audioOffset: -7.5, audioScale: 0.999, syncStamp: 'older' });
    page2.sendTidalMatch('vid1', TRACK, { sync: SYNC });
    assert.equal(page2.savedPrefs.vid1.audioOffset, -8);
  });

  test("keep YouTube's sound: nothing loads", () => {
    const page = watch();
    page.sendTidalMatch('vid1', null, { keepYoutube: true, reason: "sync file: keep YouTube's sound (cuts)" });
    assert.equal(audioMsgs(page, 'load').length, 0);
  });
});

describe('bridge: the sync file fields', () => {
  test('keeps the measured speed and stamp with the video, and hands the measurement to the page', async () => {
    const local = {};
    const posted = await runBridge({}, { local, reply: (m) => (m.type === 'tidal-match' ? { track: { id: '1' }, sync: { offset: -8, scale: 0.999, stamp: 's', evil: 1 } } : null) });
    await posted.receive({ __yhdx: 'prefs-save', videoId: 'vid1abcdefg', prefs: { audioOffset: -8, audioScale: 0.999, syncStamp: 's' } });
    assert.deepEqual(JSON.parse(JSON.stringify(local['prefs:vid1abcdefg'])), { audioOffset: -8, audioScale: 0.999, syncStamp: 's' });
    await posted.receive({ __yhdx: 'tidal-match-request', videoId: 'vid1', title: 'A - B', author: 'A', duration: 200 });
    assert.deepEqual({ ...posted.find((m) => m.__yhdx === 'tidal-match').sync }, { offset: -8, scale: 0.999, stamp: 's' });
  });
});

describe('service worker: the sync file', () => {
  const doc = { format: 1, updated: '2026-11-28T03:00:00Z', videos: {
    vid1abcdefg: { status: 'ok', tidal: 49651283, offset: -7.998, scale: 0.998999, tidalTitle: 'Neil Young - Harvest Moon' },
    vid2abcdefg: { status: 'keep-youtube', reason: 'cuts' } } };
  const fetchFn = (calls) => async (url) => {
    calls.push(url);
    if (url.startsWith('https://raw.githubusercontent.com/dougkl/YoutubeHDx/main/sync/tidal-sync.json')) return { ok: true, status: 200, json: async () => doc };
    if (url.includes('trackManifests')) return { ok: true, status: 200, json: async () => ({ data: { attributes: { trackPresentation: 'FULL' } } }) };
    return { ok: true, status: 200, json: async () => ({ data: [], included: [] }) };
  };
  const signedIn = (bg) => { bg.local.tidalAuth = { access: 'tok', refresh: 'r', expires: Date.now() + 3600e3 }; };

  test('a measured video: that track, offset and speed, without searching', async () => {
    const calls = [];
    const bg = loadPlayerBackground({ fetchFn: fetchFn(calls) }); signedIn(bg);
    const r = await bg.send({ type: 'tidal-match', videoId: 'vid1abcdefg', title: 'Neil Young - Harvest Moon', author: 'x', duration: 304 });
    assert.equal(r.track.id, '49651283');
    assert.deepEqual({ ...r.sync }, { offset: -7.998, scale: 0.998999, stamp: '49651283:-7.998:0.998999' });
    assert.ok(!calls.some((u) => u.includes('searchResults')));
  });

  test('keep-youtube: no track, says why', async () => {
    const bg = loadPlayerBackground({ fetchFn: fetchFn([]) }); signedIn(bg);
    const r = await bg.send({ type: 'tidal-match', videoId: 'vid2abcdefg', title: 'A - B', author: 'A', duration: 200 });
    assert.equal(r.track, null);
    assert.equal(r.keepYoutube, true);
  });

  test('a measured track your TIDAL tab could not play: normal matching instead', async () => {
    const calls = [];
    const bg = loadPlayerBackground({ fetchFn: fetchFn(calls) }); signedIn(bg);
    bg.local.tidalUnplayable = { 49651283: Date.now() };
    const r = await bg.send({ type: 'tidal-match', videoId: 'vid1abcdefg', title: 'Neil Young - Harvest Moon', author: 'x', duration: 304 });
    assert.equal(r.sync, undefined);
    assert.ok(calls.some((u) => u.includes('searchResults')));
  });

  test('GitHub unreachable and no saved copy: asked again after a while, not with every song', async () => {
    const calls = [];
    const bg = loadPlayerBackground({ fetchFn: async (url) => { calls.push(url); return { ok: false, status: 503, json: async () => ({}) }; } }); signedIn(bg);
    for (let i = 0; i < 3; i++) await bg.send({ type: 'tidal-match', videoId: 'vid9abcdefg', title: 'A - B', author: 'A', duration: 200 });
    assert.equal(calls.filter((u) => u.includes('raw.githubusercontent.com')).length, 1);
  });
});

// ---------------------------------------------------------------- edited videos: parts ("segments")

describe('the sync file: an edited video in parts', () => {
  const SEGS = [[0, null, 1], [15.74, -6.391, 1.008351], [120, 14.5, 1]];
  const file = { format: 1, videos: {
    sisterChris: { status: 'segments', tidal: 615401, segments: SEGS },
    badSegments: { status: 'segments', tidal: 1, segments: [[10, 1, 1], [5, 2, 1]] },   // not in order
    allNull0001: { status: 'segments', tidal: 1, segments: [[0, null, 1]] },
  } };
  test('parts come through with a stamp that changes with them', () => {
    const e = T.yhdxSyncEntry(file, 'sisterChris');
    assert.equal(e.status, 'ok');
    assert.equal(e.tidal, '615401');
    assert.deepEqual(JSON.parse(JSON.stringify(e.segments)), SEGS);
    const e2 = T.yhdxSyncEntry({ format: 1, videos: { x: { status: 'segments', tidal: 615401, segments: [[0, null, 1], [15.75, -6.391, 1.008351]] } } }, 'x');
    assert.notEqual(e.stamp, e2.stamp);
  });
  test('parts out of order, or with nothing on TIDAL at all, are ignored', () => {
    assert.equal(T.yhdxSyncEntry(file, 'badSegments'), null);
    assert.equal(T.yhdxSyncEntry(file, 'allNull0001'), null);
  });
});

describe('page: an edited video in parts', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] }));
  afterEach(() => mock.timers.reset());
  const SEG_SYNC = { offset: 0, scale: 1, stamp: '615401:seg:abc', segments: [[0, null, 1], [15.74, -6.391, 1.008351], [120, 14.5, 1]] };

  test('each part of the video plays its place in TIDAL; a part TIDAL lacks keeps the video sound (target before 0)', () => {
    const page = watch();
    page.player.time = 42;
    page.sendTidalMatch('vid1', TRACK, { sync: SEG_SYNC });
    assert.ok(Math.abs(audioMsgs(page, 'load')[0].at - (42 * 1.008351 - 6.391)) < 1e-6);
    assert.deepEqual(JSON.parse(JSON.stringify(page.savedPrefs.vid1.audioSegments)), SEG_SYNC.segments);
    page.sendAudioStatus('loaded', { trackId: TRACK.id });
    advance(500);
    let k = audioMsgs(page, 'clock').at(-1);
    assert.ok(Math.abs(k.offset - -6.391) < 1e-9 && Math.abs(k.scale - 1.008351) < 1e-9);
    page.player.time = 130;
    advance(500);
    k = audioMsgs(page, 'clock').at(-1);
    assert.equal(k.offset, 14.5);
    page.player.time = 5;
    advance(500);
    k = audioMsgs(page, 'clock').at(-1);
    assert.ok(k.videoTime * k.scale + k.offset < 0, 'before 0: TIDAL waits, the video sound plays');
  });

  test('your nudge moves every part', () => {
    const page = watch({ audioSegments: SEG_SYNC.segments, audioOffset: 0.5, syncStamp: SEG_SYNC.stamp });
    page.player.time = 130;
    page.sendTidalMatch('vid1', TRACK, { sync: SEG_SYNC });
    page.sendAudioStatus('loaded', { trackId: TRACK.id });
    advance(500);
    assert.equal(audioMsgs(page, 'clock').at(-1).offset, 15);
  });
});

describe('bridge: parts', () => {
  test('kept with the video, and handed to the page; broken ones dropped', async () => {
    const local = {};
    const segs = [[0, null, 1], [15.74, -6.391, 1.008351]];
    const posted = await runBridge({}, { local, reply: (m) => (m.type === 'tidal-match' ? { track: { id: '1' }, sync: { offset: 0, scale: 1, stamp: 's', segments: segs } } : null) });
    await posted.receive({ __yhdx: 'prefs-save', videoId: 'vid1abcdefg', prefs: { audioSegments: segs, syncStamp: 's' } });
    assert.deepEqual(JSON.parse(JSON.stringify(local['prefs:vid1abcdefg'].audioSegments)), segs);
    await posted.receive({ __yhdx: 'prefs-save', videoId: 'vid2abcdefg', prefs: { audioSegments: [[5, 1, 1], [1, 1, 1]], syncStamp: 's' } });
    assert.equal(local['prefs:vid2abcdefg'].audioSegments, undefined);
    await posted.receive({ __yhdx: 'tidal-match-request', videoId: 'vid1', title: 'A - B', author: 'A', duration: 200 });
    assert.deepEqual(JSON.parse(JSON.stringify(posted.find((m) => m.__yhdx === 'tidal-match').sync.segments)), segs);
  });
});

describe('page: your sync stays forever (until "Forget my sync")', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] }));
  afterEach(() => mock.timers.reset());
  const OTHER = { id: '99', title: 'Harvest Moon (Remaster)', version: null, seconds: 300, artists: ['Neil Young'] };

  function syncedByYou() {
    const page = watch();
    page.sendTidalMatch('vid1', TRACK, { sync: SYNC });
    page.sendAudioStatus('playing', { trackId: TRACK.id, quality: 'LOSSLESS' });
    page.syncButton().click();
    page.chooseMenu('TIDAL sound is late: play it 0.1 s earlier');
    return page;
  }

  test('a nudge locks the sync to the TIDAL version it was made for', () => {
    const page = syncedByYou();
    const pr = page.savedPrefs.vid1;
    assert.equal(pr.audioOffset, -7.9);
    assert.equal(pr.syncLock.id, TRACK.id);
  });

  test('a newer sync-file measurement does not touch it', () => {
    const page = watch(syncedByYou().savedPrefs.vid1);
    page.sendTidalMatch('vid1', TRACK, { sync: { offset: -7.6, scale: 1, stamp: '49651283:-7.6:1' } });
    assert.ok(Math.abs(audioMsgs(page, 'load')[0].at - (42 * 0.999 - 7.9)) < 1e-6);
    assert.equal(page.savedPrefs.vid1?.audioOffset ?? -7.9, -7.9);
  });

  test('another TIDAL version found later: your version still plays', () => {
    const page = watch(syncedByYou().savedPrefs.vid1);
    page.sendTidalMatch('vid1', OTHER);
    assert.equal(audioMsgs(page, 'load')[0].trackId, TRACK.id);
    const page2 = watch(syncedByYou().savedPrefs.vid1);
    page2.sendTidalMatch('vid1', null, { reason: 'not found' });
    assert.equal(audioMsgs(page2, 'load')[0].trackId, TRACK.id, 'even when TIDAL search finds nothing that day');
  });

  test('a sync from before this version (not what the sync file gave) is yours: kept and locked', () => {
    const page = watch({ audioOffset: -6.2, audioScale: 0.999, syncStamp: SYNC.stamp });
    page.sendTidalMatch('vid1', TRACK, { sync: { offset: -7.6, scale: 1, stamp: 'newer:-7.6:1' } });
    assert.equal(page.savedPrefs.vid1.audioOffset, -6.2);
    assert.equal(page.savedPrefs.vid1.syncLock.id, TRACK.id);
  });

  test('YouTube\'s sound and back to TIDAL keeps your sync', () => {
    const page = syncedByYou();
    page.syncButton().click();
    page.chooseMenu("Use YouTube's sound for this video");
    page.syncButton().click();
    page.chooseMenu("Use TIDAL's sound for this video");
    assert.equal(page.savedPrefs.vid1.audioOffset, -7.9);
  });

  test('Forget my sync (menu or Sync window): back to automatic', () => {
    const page = syncedByYou();
    page.syncButton().click();
    page.chooseMenu(page.menuItems().find((x) => x.startsWith('Forget my sync for this video')));
    assert.equal(page.savedPrefs.vid1.syncLock, undefined);
    assert.equal(page.savedPrefs.vid1.audioOffset, undefined);
    assert.match(page.toastText(), /forgotten/);
    page.sendTidalMatch('vid1', TRACK, { sync: SYNC });
    assert.equal(page.savedPrefs.vid1.audioOffset, -8, 'the measurement again');

    const page2 = syncedByYou();
    page2.inPlayer('yhdx-hq')[0].click();
    page2.fireMessage({ __yhdx: 'tidal-sync', cmd: 'forget' });
    assert.equal(page2.savedPrefs.vid1.syncLock, undefined);
  });

  test('cancel in the Sync window puts back the lock you had (none)', () => {
    const page = watch();
    page.sendTidalMatch('vid1', TRACK, { sync: SYNC });
    page.sendAudioStatus('playing', { trackId: TRACK.id, quality: 'LOSSLESS' });
    page.inPlayer('yhdx-hq')[0].click();
    page.fireMessage({ __yhdx: 'tidal-sync', cmd: 'nudge', delta: 1 });
    assert.ok(page.savedPrefs.vid1.syncLock);
    page.fireMessage({ __yhdx: 'tidal-sync', cmd: 'cancel' });
    assert.equal(page.savedPrefs.vid1.syncLock, undefined);
    assert.equal(page.savedPrefs.vid1.audioOffset, -8);
  });
});

describe('bridge: your sync lock', () => {
  test('kept with the video; junk dropped', async () => {
    const local = {};
    const posted = await runBridge({}, { local });
    await posted.receive({ __yhdx: 'prefs-save', videoId: 'vid1abcdefg', prefs: { audioOffset: -7.9, syncLock: { id: '49651283', title: 'Maria', artist: 'Blondie', seconds: 290, via: 'api', evil: 1 } } });
    assert.equal(JSON.stringify(local['prefs:vid1abcdefg'].syncLock), JSON.stringify({ id: '49651283', title: 'Maria', artist: 'Blondie', seconds: 290, via: 'api' }));
    await posted.receive({ __yhdx: 'prefs-save', videoId: 'vid2abcdefg', prefs: { syncLock: { id: 'x<script>' } } });
    assert.equal(local['prefs:vid2abcdefg']?.syncLock, undefined);
  });
});

describe('page: lyrics follow TIDAL\'s sync', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] }));
  afterEach(() => mock.timers.reset());
  // video 42 s = TIDAL 42 x 0.999 - 8 = 33.96 s
  const CUES = [{ start: 33, end: 35, text: 'tidal line' }, { start: 41, end: 43, text: 'video line' }];
  const shown = (page) => { advance(250); const w = page.lyricsWindow(); return w && w.style.display !== 'none' ? w.children[0].textContent : ''; };

  test('YouTube\'s sound: the video\'s time; TIDAL\'s sound: TIDAL\'s position, and a TIDAL nudge moves the lyrics too', () => {
    const page = watch();
    page.sendLyrics('vid1', CUES, { id: 'l1', source: 'LRCLIB' });
    assert.equal(shown(page), 'video line');
    page.sendTidalMatch('vid1', TRACK, { sync: SYNC });
    page.sendAudioStatus('playing', { trackId: TRACK.id, quality: 'LOSSLESS' });
    assert.equal(shown(page), 'tidal line');
    page.syncButton().click();
    page.chooseMenu('TIDAL sound is late: play it 0.1 s earlier'); // -7.9: TIDAL 34.06
    assert.equal(shown(page), 'tidal line');
    for (let i = 0; i < 10; i++) { page.syncButton().click(); page.chooseMenu('TIDAL sound is late: play it 0.1 s earlier'); } // TIDAL 35.06
    assert.equal(shown(page), '', 'the lyrics moved with your TIDAL sync');
  });

  test('the lyrics nudge while TIDAL plays is kept apart from the one for YouTube\'s sound', () => {
    const page = watch({ offset: 2 });
    page.sendLyrics('vid1', CUES, { id: 'l1', source: 'LRCLIB' });
    page.sendTidalMatch('vid1', TRACK, { sync: SYNC });
    page.sendAudioStatus('playing', { trackId: TRACK.id, quality: 'LOSSLESS' });
    assert.equal(shown(page), 'tidal line', 'the video-sound nudge is not used with TIDAL');
    page.syncButton().click();
    page.chooseMenu('Show lyrics 0.5 s later');
    assert.equal(page.savedPrefs.vid1.tidalLyricsOffset, 0.5);
    assert.equal(page.savedPrefs.vid1.offset, 2);
  });
});
