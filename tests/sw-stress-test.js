'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const engineCode = fs.readFileSync(path.join(ROOT, 'src/subtitleEngine.js'), 'utf8');
const translatorCode = fs.readFileSync(path.join(ROOT, 'src/translator.js'), 'utf8');
const bgCode = fs.readFileSync(path.join(ROOT, 'src/background.js'), 'utf8');

function createHarness(fetchImpl, tabSendMessageImpl) {
  const sessionStore = Object.create(null);
  const localStore = Object.create(null);
  const badges = {};
  const downloads = [];
  let messageListener = null;
  let removedListener = null;

  const chromeMock = {
    storage: {
      session: {
        get: async (keys) => {
          const out = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) if (k in sessionStore) out[k] = JSON.parse(JSON.stringify(sessionStore[k]));
          return out;
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) sessionStore[k] = JSON.parse(JSON.stringify(v));
        },
        remove: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete sessionStore[k];
        },
      },
      local: {
        get: async (keys) => {
          const out = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) if (k in localStore) out[k] = JSON.parse(JSON.stringify(localStore[k]));
          return out;
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) localStore[k] = JSON.parse(JSON.stringify(v));
        },
      },
    },
    action: {
      setBadgeText: async ({ tabId, text }) => { badges[tabId] = text; },
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
    },
    downloads: {
      download: async (opts) => {
        downloads.push(opts);
        return downloads.length;
      },
    },
    tabs: {
      get: async (id) => ({ id, url: 'https://play.max.com/video/watch/ep1' }),
      sendMessage: async (tabId, msg) => {
        if (tabSendMessageImpl) return tabSendMessageImpl(tabId, msg);
        return null;
      },
      onRemoved: { addListener: (fn) => { removedListener = fn; } },
      onUpdated: { addListener: () => {} },
    },
    scripting: { executeScript: async () => {} },
    webRequest: { onCompleted: { addListener: () => {} } },
    runtime: {
      onInstalled: { addListener: () => {} },
      onMessage: { addListener: (fn) => { messageListener = fn; } },
      sendMessage: async () => {},
    },
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    DOMException,
    URL,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Buffer,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    chrome: chromeMock,
    fetch: fetchImpl || (async () => ({ ok: false, status: 404, headers: { get: () => '' } })),
    importScripts: (...files) => {
      for (const file of files) {
        if (file === 'subtitleEngine.js') vm.runInContext(engineCode, ctx);
        if (file === 'translator.js') vm.runInContext(translatorCode, ctx);
      }
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(bgCode, ctx);

  function send(msg, tabId) {
    return new Promise((resolve) => {
      const handled = messageListener(msg, tabId !== undefined ? { tab: { id: tabId } } : {}, resolve);
      if (!handled) resolve(undefined);
    });
  }

  return { send, badges, downloads, sessionStore, onTabRemoved: (id) => removedListener && removedListener(id) };
}

function makeRes(body, ct, status = 200) {
  const bytes = Buffer.from(body, 'utf8');
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? (ct || '') : '') },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

async function main() {
  let passed = 0;
  let failed = 0;
  async function test(name, fn) {
    try {
      await fn();
      passed++;
    } catch (err) {
      failed++;
      console.error(`FAIL: ${name}\n  -> ${err.message}`);
    }
  }

  // Test 1: 20 simultaneous burst captures must lose ZERO tracks
  await test('Concurrent burst of 20 captures loses zero tracks', async () => {
    const h = createHarness();
    const calls = [];
    for (let i = 0; i < 20; i++) {
      calls.push(h.send({
        type: 'MAXSUB_CAPTURED_RESOURCE',
        url: `https://cdn.max.com/subs/lang_${i}.vtt`,
        contentType: 'text/vtt',
        format: 'vtt',
        body: `WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nLine A ${i}\n\n00:00:04.000 --> 00:00:06.000\nLine B ${i}\n\n00:00:07.000 --> 00:00:09.000\nLine C ${i}\n\n00:00:10.000 --> 00:00:12.000\nLine D ${i}\n\n00:00:13.000 --> 00:00:15.000\nLine E ${i}`,
        title: 'The Last of Us S01E01 | HBO Max',
        pageUrl: 'https://play.hbomax.com/video/watch/ep1',
      }, 42));
    }
    await Promise.all(calls);
    const st = await h.send({ type: 'MAXSUB_GET_STATE', tabId: 42 });
    assert.strictEqual(st.state.tracks.length, 20);
    assert.strictEqual(h.badges[42], '20');
    assert.strictEqual(st.state.title, 'The Last of Us S01E01');
  });

  // Test 2: SPA nav change resets stale episode tracks cleanly
  await test('SPA nav change resets stale tracks cleanly', async () => {
    const h = createHarness();
    await h.send({
      type: 'MAXSUB_CAPTURED_RESOURCE',
      url: 'https://cdn.max.com/subs/ep1.vtt',
      contentType: 'text/vtt',
      format: 'vtt',
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n1\n\n00:00:03.000 --> 00:00:04.000\n2\n\n00:00:05.000 --> 00:00:06.000\n3\n\n00:00:07.000 --> 00:00:08.000\n4\n\n00:00:09.000 --> 00:00:10.000\n5',
      title: 'Episode 1',
      pageUrl: 'https://play.max.com/video/watch/ep1',
    }, 7);
    await h.send({ type: 'MAXSUB_NAV_CHANGE', pageUrl: 'https://play.max.com/video/watch/ep2' }, 7);
    const st = await h.send({ type: 'MAXSUB_GET_STATE', tabId: 7 });
    assert.strictEqual(st.state.tracks.length, 0);
    assert.strictEqual(h.badges[7], '');
  });

  // Test 3: 60-segment HLS download with transient 500 retry + 1 dead segment + Sinhala UTF-8
  await test('60-seg HLS download retries HTTP 500, tolerates 1 dead segment, exports valid SRT', async () => {
    const hits = {};
    const playlist = '#EXTM3U\n' + Array.from({ length: 60 }, (_, i) => `#EXTINF:4.0,\nseg_${i}.vtt`).join('\n');
    const h = createHarness(async (url) => {
      hits[url] = (hits[url] || 0) + 1;
      if (url.endsWith('master.m3u8')) {
        return makeRes('#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,NAME="Sinhala",LANGUAGE="si",URI="si.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nv.m3u8', 'application/vnd.apple.mpegurl');
      }
      if (url.endsWith('si.m3u8')) return makeRes(playlist, 'application/vnd.apple.mpegurl');
      const m = /seg_(\d+)\.vtt$/.exec(url);
      const idx = m ? parseInt(m[1], 10) : -1;
      if (idx === 10 && hits[url] === 1) return makeRes('', 'text/plain', 500); // transient error -> must recover!
      if (idx === 55) return makeRes('', 'text/plain', 502); // permanent error -> skip cleanly!
      const s = idx * 4;
      const fmt = (sec) => `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}.000`;
      return makeRes(`WEBVTT\n\n${fmt(s)} --> ${fmt(s + 3)}\nසිංහල cue ${idx}\n`, 'text/vtt');
    });

    await h.send({
      type: 'MAXSUB_CAPTURED_RESOURCE',
      url: 'https://cdn.max.com/ep/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
      format: 'hls-master',
      body: '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,NAME="Sinhala",LANGUAGE="si",URI="si.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nv.m3u8',
      title: 'Dune: Part Two | Max',
      pageUrl: 'https://play.max.com/movie/dune',
    }, 9);

    const st = await h.send({ type: 'MAXSUB_GET_STATE', tabId: 9 });
    const dl = await h.send({
      type: 'MAXSUB_DOWNLOAD_TRACK',
      tabId: 9,
      trackKey: st.state.tracks[0].key,
      options: { format: 'srt', offsetMs: 500, stripSdh: false, bom: true },
    });

    assert.strictEqual(dl.ok, true);
    assert.strictEqual(dl.cueCount, 59); // 60 - 1 permanently failed (seg_10 recovered!)
    assert.strictEqual(dl.filename, 'Dune_Part_Two_si.srt');
    assert.ok(dl.warning.includes('1/60'));
    assert.strictEqual(h.downloads.length, 1);
    const b64 = h.downloads[0].url.split(',')[1];
    const srt = Buffer.from(b64, 'base64').toString('utf8');
    assert.strictEqual(srt.charCodeAt(0), 0xFEFF);
    assert.ok(srt.includes('00:00:00,500 --> 00:00:03,500')); // +500ms offset applied!
    assert.ok(srt.includes('සිංහල cue 10')); // retry succeeded!
  });

  // Test 4: SW CORS failure transparently falls back to page proxy fetch
  await test('CORS error on SW fetch falls back cleanly to in-page fetch proxy', async () => {
    const h = createHarness(
      async () => { throw new TypeError('Failed to fetch'); },
      async (_tabId, msg) => {
        if (msg.type === 'MAXSUB_PAGE_FETCH') {
          return { ok: true, contentType: 'text/vtt', text: 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nProxied cue!' };
        }
        return null;
      }
    );
    await h.send({
      type: 'MAXSUB_CAPTURED_RESOURCE',
      url: 'https://unknown-cdn.example.com/en.vtt',
      contentType: 'text/vtt',
      format: 'vtt',
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n1\n\n00:00:03.000 --> 00:00:04.000\n2\n\n00:00:05.000 --> 00:00:06.000\n3\n\n00:00:07.000 --> 00:00:08.000\n4\n\n00:00:09.000 --> 00:00:10.000\n5',
      title: 'Fallback Test',
      pageUrl: 'https://play.max.com/video/1',
    }, 5);
    const st = await h.send({ type: 'MAXSUB_GET_STATE', tabId: 5 });
    const res = await h.send({
      type: 'MAXSUB_PREVIEW_TRACK',
      tabId: 5,
      trackKey: st.state.tracks[0].key,
      options: { format: 'srt', includeContent: true },
    });
    assert.strictEqual(res.ok, true);
    assert.ok(res.content.includes('Proxied cue!'));
  });

  // Test 5: Encrypted HLS playlist is refused honestly
  await test('Encrypted HLS playlist refused cleanly without download', async () => {
    const h = createHarness(async () => makeRes('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:4,\nseg.vtt', 'application/vnd.apple.mpegurl'));
    await h.send({
      type: 'MAXSUB_CAPTURED_RESOURCE',
      url: 'https://cdn.max.com/enc/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
      format: 'hls-master',
      body: '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,NAME="EN",LANGUAGE="en",URI="enc.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nv.m3u8',
      title: 'Enc Test',
      pageUrl: 'https://play.max.com/video/enc',
    }, 6);
    const st = await h.send({ type: 'MAXSUB_GET_STATE', tabId: 6 });
    const dl = await h.send({ type: 'MAXSUB_DOWNLOAD_TRACK', tabId: 6, trackKey: st.state.tracks[0].key, options: {} });
    assert.strictEqual(dl.ok, false);
    assert.ok(/encrypted/i.test(dl.error));
    assert.strictEqual(h.downloads.length, 0);
  });

  // Test 6: Tab removal cleans up session storage
  await test('Tab close removes session state cleanly', async () => {
    const h = createHarness();
    await h.send({
      type: 'MAXSUB_CAPTURED_RESOURCE',
      url: 'https://cdn.max.com/subs/a.vtt',
      contentType: 'text/vtt',
      format: 'vtt',
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n1\n\n00:00:03.000 --> 00:00:04.000\n2\n\n00:00:05.000 --> 00:00:06.000\n3\n\n00:00:07.000 --> 00:00:08.000\n4\n\n00:00:09.000 --> 00:00:10.000\n5',
      title: 'T',
      pageUrl: 'https://play.max.com/video/t',
    }, 99);
    assert.ok('maxsub_tab_99' in h.sessionStore);
    await h.onTabRemoved(99);
    assert.ok(!('maxsub_tab_99' in h.sessionStore));
  });

  // Test 7: CDN mirror dedup collapses identical tracks & sorts longest main episode first
  await test('Mirror dedup collapses duplicate CDN tracks and sorts main episode first', async () => {
    const h = createHarness();
    const mpdShort = `<MPD><Period duration="PT2M"><AdaptationSet contentType="text" lang="en-US" mimeType="text/vtt">
      <Representation id="r1"><BaseURL>https://cdn1.max.com/recap_en.vtt</BaseURL></Representation>
    </AdaptationSet></Period></MPD>`;
    const mpdMain1 = `<MPD><Period duration="PT53M"><AdaptationSet contentType="text" lang="en-US" mimeType="text/vtt">
      <Representation id="r1"><BaseURL>https://cdn1.max.com/main_en.vtt</BaseURL></Representation>
    </AdaptationSet><AdaptationSet contentType="text" lang="en-US" mimeType="text/vtt"><Role value="caption"/>
      <Representation id="r2"><BaseURL>https://cdn1.max.com/main_en_sdh.vtt</BaseURL></Representation>
    </AdaptationSet></Period></MPD>`;
    const mpdMain2 = `<MPD><Period duration="PT53M"><AdaptationSet contentType="text" lang="en-US" mimeType="text/vtt">
      <Representation id="r1"><BaseURL>https://cdn2.max.com/main_en_mirror.vtt</BaseURL></Representation>
    </AdaptationSet></Period></MPD>`;

    await h.send({ type: 'MAXSUB_CAPTURED_RESOURCE', url: 'https://cdn1.max.com/s.mpd', contentType: 'application/dash+xml', format: 'mpd', body: mpdShort, title: '8:00 A.M.', pageUrl: 'https://play.max.com/video/1' }, 11);
    await h.send({ type: 'MAXSUB_CAPTURED_RESOURCE', url: 'https://cdn1.max.com/m1.mpd', contentType: 'application/dash+xml', format: 'mpd', body: mpdMain1, title: '8:00 A.M.', pageUrl: 'https://play.max.com/video/1' }, 11);
    await h.send({ type: 'MAXSUB_CAPTURED_RESOURCE', url: 'https://cdn2.max.com/m2.mpd', contentType: 'application/dash+xml', format: 'mpd', body: mpdMain2, title: '8:00 A.M.', pageUrl: 'https://play.max.com/video/1' }, 11);

    const st = await h.send({ type: 'MAXSUB_GET_STATE', tabId: 11 });
    assert.strictEqual(st.state.tracks.length, 3); // main std (deduped!), main SDH, 2m recap
    assert.strictEqual(st.state.tracks[0].periodDurationMs, 53 * 60000);
    assert.strictEqual(st.state.tracks[0].isSdh, false);
    assert.strictEqual(st.state.tracks[1].isSdh, true);
    assert.strictEqual(st.state.tracks[2].periodDurationMs, 2 * 60000);
  });

  // Test 8: Real HBO Max 5-Act Multi-Period MPD (24 langs x 5 acts = 120 AdaptationSets + bumper!)
  await test('HBO Max 5-act multi-period MPD (120 AdaptationSets + bumper) stitches full episode 00:00->00:51', async () => {
    const langs = ['en-US', 'si', 'es-419', 'pt-BR', 'fr', 'de', 'it', 'ja', 'ko', 'pl', 'cs', 'hu', 'ro', 'bg', 'hr', 'sr', 'sl', 'sk', 'da', 'fi', 'sv', 'no', 'nl', 'tr'];
    const actRanges = [
      { id: 'bumper', start: 'PT0S', dur: 'PT10S', skip: true },
      { id: 'act0', start: 'PT10S', dur: 'PT10M', startSec: 15, endSec: 590 },
      { id: 'act1', start: 'PT10M10S', dur: 'PT10M', startSec: 615, endSec: 1190 },
      { id: 'act2', start: 'PT20M10S', dur: 'PT10M30S', startSec: 1215, endSec: 1835 },
      { id: 'act3', start: 'PT30M40S', dur: 'PT12M', startSec: 1846, endSec: 2555 },
      { id: 'act4', start: 'PT42M40S', dur: 'PT8M50S', startSec: 2568, endSec: 3088 },
    ];
    const fmt = (sec) => `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}.000`;

    const periodsXml = actRanges.map((a, idx) => {
      const asXml = langs.map((lang) => (
        `<AdaptationSet contentType="text" lang="${lang}" mimeType="text/vtt">` +
        `<Representation id="${lang}_${idx}"><BaseURL>https://cdn.max.com/${a.id}_${lang}.vtt</BaseURL></Representation>` +
        `</AdaptationSet>`
      )).join('');
      return `<Period id="${a.id}" start="${a.start}" duration="${a.dur}">${asXml}</Period>`;
    }).join('');
    const mpd = `<MPD mediaPresentationDuration="PT51M30S">${periodsXml}</MPD>`;

    const h = createHarness(async (url) => {
      const m = /act(\d)_([a-z0-9-]+)\.vtt$/i.exec(url);
      if (!m) return makeRes('', 'text/plain', 404);
      const actIdx = parseInt(m[1], 10);
      const lang = m[2];
      const act = actRanges[actIdx + 1]; // skip bumper
      // Mix BOTH real HBO Max absolute timestamps (act 0, 1, 3, 4) AND period-relative timestamp (act 2)!
      const isRel = actIdx === 2;
      const tStart = isRel ? 5 : act.startSec;
      const tEnd = isRel ? 10 : act.startSec + 5;
      const label = lang === 'si' ? `සිංහල කොටස ${actIdx + 1}` : `Dialogue act ${actIdx + 1}`;
      return makeRes(`WEBVTT\n\n${fmt(tStart)} --> ${fmt(tEnd)}\n${label}\n`, 'text/vtt');
    });

    await h.send({
      type: 'MAXSUB_CAPTURED_RESOURCE',
      url: 'https://cdn.max.com/thepitt/s1e1.mpd',
      contentType: 'application/dash+xml',
      format: 'mpd',
      body: mpd,
      title: '8:00 A.M.',
      pageUrl: 'https://play.hbomax.com/video/watch/pitt-s1e1',
    }, 55);

    const st = await h.send({ type: 'MAXSUB_GET_STATE', tabId: 55 });
    // 120 AdaptationSets (5 acts x 24 langs) + 24 bumper sets MUST collapse to exactly 24 complete tracks!
    assert.strictEqual(st.state.tracks.length, 24);
    assert.strictEqual(h.badges[55], '24');
    // English pinned #1 with full 5-part ~51m duration!
    assert.strictEqual(st.state.tracks[0].lang, 'en-US');
    assert.strictEqual(st.state.tracks[0].partCount, 5);
    assert.ok(st.state.tracks[0].periodDurationMs >= 50 * 60000);

    // Download Sinhala full episode and verify ALL 5 acts stitched from 00:00:15 -> 00:42:48+!
    const siTrack = st.state.tracks.find((t) => t.lang === 'si');
    assert.ok(siTrack);
    const dl = await h.send({
      type: 'MAXSUB_DOWNLOAD_TRACK',
      tabId: 55,
      trackKey: siTrack.key,
      options: { format: 'srt', bom: false },
    });
    assert.strictEqual(dl.ok, true);
    assert.strictEqual(dl.cueCount, 5);
    const srt = Buffer.from(h.downloads[0].url.split(',')[1], 'base64').toString('utf8');
    assert.ok(srt.includes('00:00:15,000 --> 00:00:20,000'), 'Act 0 missing!');
    assert.ok(srt.includes('00:10:15,000 --> 00:10:20,000'), 'Act 1 missing!');
    assert.ok(srt.includes('00:20:05,000 --> 00:20:10,000'), 'Act 2 relative alignment failed!');
    assert.ok(srt.includes('00:30:46,000 --> 00:30:51,000'), 'Act 3 absolute timestamp shifted wrongly!');
    assert.ok(srt.includes('00:42:48,000 --> 00:42:53,000'), 'Act 4 missing!');
    assert.ok(srt.includes('සිංහල කොටස 1') && srt.includes('සිංහල කොටස 5'));
  });

  console.log(`\nSW INTEGRATION RESULT: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
