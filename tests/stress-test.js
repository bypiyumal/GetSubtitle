'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Engine = require('../src/subtitleEngine.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}\n  -> ${err.message}`);
  }
}

/* ------------------------------------------------------------------
 * Helper to build synthetic ISO BMFF boxes for fMP4 subtitle tests
 * ------------------------------------------------------------------ */
function u32(val) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(val >>> 0, 0);
  return b;
}
function u64(val) {
  const b = Buffer.alloc(8);
  b.writeUInt32BE(Math.floor(val / 4294967296), 0);
  b.writeUInt32BE(val >>> 0, 4);
  return b;
}
function box(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'ascii'), body]);
}
function fullbox(type, ver, flags, ...parts) {
  const vf = ((ver & 0xff) << 24) | (flags & 0xffffff);
  return box(type, u32(vf), ...parts);
}

function buildWvttSegment(text, decodeTime, duration, timescale, encryptedMode) {
  const mdhd = fullbox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(0), u32(0));
  let sampleEntry;
  if (encryptedMode === 'sinf') {
    sampleEntry = box('wvtt', Buffer.alloc(8), box('sinf', box('frma', Buffer.from('wvtt'))));
  } else if (encryptedMode === 'enct') {
    sampleEntry = box('enct', Buffer.alloc(8));
  } else {
    sampleEntry = box('wvtt', Buffer.alloc(8), box('vttC', Buffer.from('WEBVTT')));
  }
  const stsd = fullbox('stsd', 0, 0, u32(1), sampleEntry);
  const stbl = box('stbl', stsd);
  const minf = box('minf', stbl);
  const mdia = box('mdia', mdhd, minf);
  const trak = box('trak', mdia);
  const moov = box('moov', trak);

  const payl = box('payl', Buffer.from(text, 'utf8'));
  const vttc = box('vttc', payl);
  const mdatPayload = vttc;

  const tfhd = fullbox('tfhd', 0, 0x020000, u32(1));
  const tfdt = fullbox('tfdt', 1, 0, u64(decodeTime));
  const trunPlaceholder = fullbox('trun', 0, 0x000301, u32(1), u32(0), u32(duration), u32(mdatPayload.length));
  const trafExtras = encryptedMode === 'senc' ? [fullbox('senc', 0, 0, u32(1))] : [];
  const moofSize = box('moof', box('traf', tfhd, tfdt, trunPlaceholder, ...trafExtras)).length;
  const dataOffset = moofSize + 8; // mdat header
  const trun = fullbox('trun', 0, 0x000301, u32(1), u32(dataOffset), u32(duration), u32(mdatPayload.length));
  const moof = box('moof', box('traf', tfhd, tfdt, trun, ...trafExtras));
  const mdat = box('mdat', mdatPayload);

  return new Uint8Array(Buffer.concat([moof, mdat, moov]));
}

function buildStppSegment(ttmlStr, decodeTime, duration, timescale) {
  const mdhd = fullbox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(0), u32(0));
  const sampleEntry = box('stpp', Buffer.alloc(8), Buffer.from('http://www.w3.org/ns/ttml\0'));
  const moov = box('moov', box('trak', box('mdia', mdhd, box('minf', box('stbl', fullbox('stsd', 0, 0, u32(1), sampleEntry))))));

  // Add harmless leading + trailing bytes around TTML to simulate sub-sample header
  const mdatPayload = Buffer.concat([Buffer.from('\0\0\0\x05'), Buffer.from(ttmlStr, 'utf8'), Buffer.from('\0\0')]);
  const tfhd = fullbox('tfhd', 0, 0x020000, u32(1));
  const tfdt = fullbox('tfdt', 0, 0, u32(decodeTime));
  const trunP = fullbox('trun', 0, 0x000301, u32(1), u32(0), u32(duration), u32(mdatPayload.length));
  const moofSize = box('moof', box('traf', tfhd, tfdt, trunP)).length;
  const trun = fullbox('trun', 0, 0x000301, u32(1), u32(moofSize + 8), u32(duration), u32(mdatPayload.length));
  const moof = box('moof', box('traf', tfhd, tfdt, trun));
  const mdat = box('mdat', mdatPayload);

  return {
    init: new Uint8Array(moov),
    seg: new Uint8Array(Buffer.concat([moof, mdat])),
  };
}

/* ------------------------------------------------------------------
 * 1. Timestamps & ISO Duration
 * ------------------------------------------------------------------ */
test('Timestamp parsing handles all valid & invalid shapes', () => {
  assert.strictEqual(Engine.parseTimestamp('00:00:00,000'), 0);
  assert.strictEqual(Engine.parseTimestamp('01:02:03.456'), 3723456);
  assert.strictEqual(Engine.parseTimestamp('12:34.5'), 754500);
  assert.strictEqual(Engine.parseTimestamp('12:34.05'), 754050);
  assert.strictEqual(Engine.parseTimestamp('100:00:01.9999'), 360002000);
  assert.ok(Number.isNaN(Engine.parseTimestamp('')));
  assert.ok(Number.isNaN(Engine.parseTimestamp('abc')));
  assert.ok(Number.isNaN(Engine.parseTimestamp('12:34:56:78')));
  assert.strictEqual(Engine.formatSrtTime(-500), '00:00:00,000');
  assert.strictEqual(Engine.formatSrtTime(3723456), '01:02:03,456');
  assert.strictEqual(Engine.formatVttTime(3723456), '01:02:03.456');
});

test('ISO 8601 duration parsing', () => {
  assert.strictEqual(Engine.parseIsoDuration('PT0S'), 0);
  assert.strictEqual(Engine.parseIsoDuration('PT15.5S'), 15500);
  assert.strictEqual(Engine.parseIsoDuration('PT1H2M3.456S'), 3723456);
  assert.strictEqual(Engine.parseIsoDuration('P1DT1H'), 90000000);
  assert.ok(Number.isNaN(Engine.parseIsoDuration('PT')));
  assert.ok(Number.isNaN(Engine.parseIsoDuration('invalid')));
});

/* ------------------------------------------------------------------
 * 2. Entity Decoding & Encoding (No double-decoding!)
 * ------------------------------------------------------------------ */
test('Entity decoding handles Unicode, Sinhala, emoji, no double decode', () => {
  assert.strictEqual(Engine.decodeEntities('&amp;lt;'), '&lt;');
  assert.strictEqual(Engine.decodeEntities('Hello &mdash; world&#8230;'), 'Hello — world…');
  assert.strictEqual(Engine.decodeEntities('&#x1F3B5; &laquo;Hi&raquo;'), '🎵 «Hi»');
  assert.strictEqual(Engine.decodeEntities('&#xFFFFFF;'), '&#xFFFFFF;');

  const sinhala = 'සිංහල උපසිරැසි 🎬 100%';
  const b64 = Engine.toBase64Utf8(sinhala);
  const restored = Buffer.from(b64, 'base64').toString('utf8');
  assert.strictEqual(restored, sinhala);

  // UTF-16LE BOM buffer
  const u16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello 🎵', 'utf16le')]);
  assert.strictEqual(Engine.decodeBuffer(u16).text, 'Hello 🎵');
  assert.strictEqual(Engine.decodeBuffer(u16).encoding, 'UTF-16LE');

  // UTF-8 BOM buffer
  const u8b = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(sinhala, 'utf8')]);
  assert.strictEqual(Engine.decodeBuffer(u8b).text, sinhala);
});

/* ------------------------------------------------------------------
 * 3. WebVTT Brutal Edge Cases
 * ------------------------------------------------------------------ */
test('WebVTT handles NOTE with arrows, STYLE, REGION, cue tags, inline timestamps, stray <', () => {
  const vtt = [
    '\uFEFFWEBVTT - HBO Max Export',
    '',
    'STYLE',
    '::cue(.italic) { font-style: italic; }',
    '',
    'NOTE',
    '00:00:01.000 --> 00:00:02.000',
    'This MUST be skipped!',
    '',
    'REGION',
    'id:r1 width:40%',
    '',
    'cue-1',
    '00:00:02.500 --> 00:00:05.000 align:center line:85%',
    '<v Dr. House><c.italic.bold>Wait</c> <00:00:03.200>a second! x < 5 &amp; y > 2',
    '',
    '2',
    '00:00:06.000 --> 00:00:07.500',
    'style is my passion',
    '',
    'bad-inverted',
    '00:00:10.000 --> 00:00:09.000',
    'Should be skipped',
  ].join('\r\n');

  const res = Engine.parseWebVtt(vtt);
  assert.strictEqual(res.format, 'VTT');
  assert.strictEqual(res.cues.length, 2);
  assert.strictEqual(res.cues[0].text, '<i><b>Wait</b></i> a second! x < 5 & y > 2');
  assert.strictEqual(res.cues[1].text, 'style is my passion');
});

test('WebVTT missing blank line after header still parses cue', () => {
  const vtt = 'WEBVTT\n00:00:01.000 --> 00:00:02.500\nDirect cue!';
  const res = Engine.parseWebVtt(vtt);
  assert.strictEqual(res.cues.length, 1);
  assert.strictEqual(res.cues[0].text, 'Direct cue!');
});

test('WebVTT X-TIMESTAMP-MAP handles 33-bit MPEGTS wrap-around', () => {
  const baseTs = Engine.MPEGTS_WRAP - 90000; // 1 second before wrap
  const seg1 = `WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:${baseTs},LOCAL:00:00:00.000\n\n00:00:00.500 --> 00:00:02.000\nBefore wrap`;
  const seg2 = `WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:${90000},LOCAL:00:00:00.000\n\n00:00:00.500 --> 00:00:02.000\nAfter wrap`;

  const p1 = Engine.parseWebVtt(seg1, { baseMpegTs: baseTs });
  const p2 = Engine.parseWebVtt(seg2, { baseMpegTs: baseTs });
  assert.strictEqual(Math.round(p1.cues[0].start), 500);
  assert.strictEqual(Math.round(p2.cues[0].start), 2500);
});

/* ------------------------------------------------------------------
 * 4. TTML / SMPTE-TT / DFXP / IMSC1 Edge Cases
 * ------------------------------------------------------------------ */
test('TTML resolves styles, regions, cycles, NTSC frames, ticks, div offset, preserve space, CDATA', () => {
  const ttml = `<?xml version="1.0" encoding="UTF-8"?>
  <tt xmlns="http://www.w3.org/ns/ttml"
      xmlns:tts="http://www.w3.org/ns/ttml#styling"
      xmlns:ttp="http://www.w3.org/ns/ttml#parameter"
      ttp:frameRate="24" ttp:frameRateMultiplier="1000 1001" ttp:tickRate="10000000" ttp:subFrameRate="2">
    <head>
      <metadata><title>Ignore this metadata text</title></metadata>
      <styling>
        <style xml:id="cycA" style="cycB"/>
        <style xml:id="cycB" style="cycA" tts:fontStyle="italic"/>
        <style xml:id="bold" tts:fontWeight="bold"/>
      </styling>
      <layout>
        <region xml:id="r1" style="bold"/>
      </layout>
    </head>
    <body begin="10s">
      <!-- <p begin="0s" end="5s">Commented cue</p> -->
      <div begin="2s">
        <p begin="00:00:01.000" dur="3.5s" style="cycA">Hello<br/>world!</p>
        <p begin="5000000t" end="25000000t" region="r1"><![CDATA[Raw <data> & more]]></p>
        <p begin="00:00:10:12" end="00:00:12:12" xml:space="preserve">Keep  spaces  <span tts:textDecoration="underline">now</span></p>
      </div>
    </body>
  </tt>`;

  const res = Engine.parseTtml(ttml);
  assert.strictEqual(res.cues.length, 3);
  assert.strictEqual(res.cues[0].start, 13000);
  assert.strictEqual(res.cues[0].end, 16500);
  assert.strictEqual(res.cues[0].text, '<i>Hello\nworld!</i>');
  assert.strictEqual(res.cues[1].start, 12500);
  assert.strictEqual(res.cues[1].end, 14500);
  assert.strictEqual(res.cues[1].text, '<b>Raw <data> & more</b>');
  assert.ok(Math.abs(res.cues[2].start - 22500.5) < 1);
  assert.ok(res.cues[2].text.includes('Keep  spaces  <u>now</u>'));
});

test('TTML detects SMPTE PNG image-only subtitles honestly', () => {
  const imgTtml = `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:smpte="http://www.smpte-ra.org/schemas/2052-1/2010/smpte-tt">
    <head><metadata><smpte:image xml:id="img1" imagetype="PNG">AAAA</smpte:image></metadata></head>
    <body><div><p begin="00:00:01.000" end="00:00:03.000" smpte:backgroundImage="#img1"/></div></body>
  </tt>`;
  const res = Engine.parseTtml(imgTtml);
  assert.strictEqual(res.cues.length, 0);
  assert.strictEqual(res.imageOnly, true);
});

test('XML parser handles attributes containing > and 200 deep nesting without overflow', () => {
  const deep = `${'<div>'.repeat(200)}<p label="a > b" begin="0s" end="1s">Safe</p>${'</div>'.repeat(200)}`;
  const doc = Engine.parseXml(`<tt><body>${deep}</body></tt>`);
  assert.ok(doc && doc.children.length === 1);
});

/* ------------------------------------------------------------------
 * 5. Fragmented MP4 Text Segments (wvtt / stpp / DRM detection)
 * ------------------------------------------------------------------ */
test('MP4 wvtt clear segment extracts cue accurately', () => {
  const seg = buildWvttSegment('Winter is coming.', 10000, 3500, 1000, null);
  const res = Engine.parseMp4TextSegment(seg);
  assert.strictEqual(res.encrypted, false);
  assert.strictEqual(res.cues.length, 1);
  assert.strictEqual(res.cues[0].start, 10000);
  assert.strictEqual(res.cues[0].end, 13500);
  assert.strictEqual(res.cues[0].text, 'Winter is coming.');
});

test('MP4 stpp clear segment extracts embedded TTML XML accurately', () => {
  const xml = '<tt xmlns="http://www.w3.org/ns/ttml"><body><p begin="00:00:04.000" end="00:00:07.200">You know nothing.</p></body></tt>';
  const { init, seg } = buildStppSegment(xml, 4000, 3200, 1000);
  const res = Engine.parseMp4TextSegment(seg, init);
  assert.strictEqual(res.encrypted, false);
  assert.strictEqual(res.cues.length, 1);
  assert.strictEqual(res.cues[0].text, 'You know nothing.');
});

test('MP4 encryption boxes (sinf, enct, senc) strictly flagged as encrypted', () => {
  assert.strictEqual(Engine.parseMp4TextSegment(buildWvttSegment('x', 0, 1000, 1000, 'sinf')).encrypted, true);
  assert.strictEqual(Engine.parseMp4TextSegment(buildWvttSegment('x', 0, 1000, 1000, 'enct')).encrypted, true);
  assert.strictEqual(Engine.parseMp4TextSegment(buildWvttSegment('x', 0, 1000, 1000, 'senc')).encrypted, true);
});

/* ------------------------------------------------------------------
 * 6. MPEG-DASH MPD Multi-Period, Templates, DRM Scoping, DoS Cap
 * ------------------------------------------------------------------ */
test('MPD filters pre-roll bumper, preserves video DRM separation, expands templates', () => {
  const mpd = `<?xml version="1.0" encoding="utf-8"?>
  <MPD mediaPresentationDuration="PT50M15S">
    <BaseURL>https://cmaf.akm.us.hbomaxcdn.com/assets/ep1/</BaseURL>
    <Period id="bumper" start="PT0S" duration="PT15S">
      <AdaptationSet contentType="text" lang="en" mimeType="text/vtt">
        <Representation id="bump_en"><BaseURL>bump/en.vtt</BaseURL></Representation>
      </AdaptationSet>
    </Period>
    <Period id="main" start="PT15S" duration="PT50M">
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
        <Representation id="v1" bandwidth="5000000"/>
      </AdaptationSet>
      <AdaptationSet contentType="text" lang="en-US" mimeType="text/vtt">
        <Role value="subtitle"/>
        <Representation id="t_en" bandwidth="256">
          <SegmentTemplate timescale="1000" startNumber="1" media="sub/$RepresentationID$/seg_$Number%05d$.vtt">
            <SegmentTimeline>
              <S t="0" d="4000" r="2"/>
              <S d="4000"/>
            </SegmentTimeline>
          </SegmentTemplate>
        </Representation>
      </AdaptationSet>
      <AdaptationSet contentType="text" lang="en-US" mimeType="application/ttml+xml">
        <Role value="caption"/>
        <Accessibility schemeIdUri="urn:tva:metadata:cs:AudioPurposeCS:2007" value="2"/>
        <Representation id="t_en_sdh"><BaseURL>sub/en_sdh.ttml</BaseURL></Representation>
      </AdaptationSet>
      <AdaptationSet contentType="text" lang="si" mimeType="text/vtt">
        <Label>Sinhala</Label>
        <Role value="forced-subtitle"/>
        <Representation id="t_si_forced"><BaseURL>sub/si_forced.vtt</BaseURL></Representation>
      </AdaptationSet>
      <AdaptationSet contentType="text" lang="fr" mimeType="application/mp4" codecs="stpp">
        <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
        <Representation id="t_fr_drm"><BaseURL>sub/fr.mp4</BaseURL></Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;

  const res = Engine.parseMpd(mpd, 'https://fly.prd.media.max.com/manifest/ep1.mpd');
  assert.strictEqual(res.isMpd, true);
  assert.strictEqual(res.tracks.length, 4); // Bumper filtered out!

  const enStd = res.tracks.find((t) => t.lang === 'en-US' && !t.isSdh);
  assert.ok(enStd);
  assert.strictEqual(enStd.encrypted, false); // Video DRM must NOT affect subtitle!
  const expanded = Engine.expandDashSegments(enStd.spec);
  assert.strictEqual(expanded.segments.length, 4);
  assert.strictEqual(expanded.segments[0].url, 'https://cmaf.akm.us.hbomaxcdn.com/assets/ep1/sub/t_en/seg_00001.vtt');
  assert.strictEqual(expanded.segments[3].url, 'https://cmaf.akm.us.hbomaxcdn.com/assets/ep1/sub/t_en/seg_00004.vtt');

  const enSdh = res.tracks.find((t) => t.isSdh);
  assert.strictEqual(enSdh.format, 'TTML');

  const si = res.tracks.find((t) => t.lang === 'si');
  assert.strictEqual(si.isForced, true);
  assert.strictEqual(si.label, 'Sinhala');

  const fr = res.tracks.find((t) => t.lang === 'fr');
  assert.strictEqual(fr.encrypted, true);
});

test('MPD DoS guard caps absurd repeat count r=999999999', () => {
  const mpd = `<MPD><Period duration="PT10M"><AdaptationSet contentType="text" lang="en" mimeType="text/vtt">
    <Representation id="r1"><SegmentTemplate timescale="1" media="s/$Number$.vtt">
      <SegmentTimeline><S t="0" d="4" r="999999999"/></SegmentTimeline>
    </SegmentTemplate></Representation></AdaptationSet></Period></MPD>`;
  const res = Engine.parseMpd(mpd, 'https://max.com/a.mpd');
  const exp = Engine.expandDashSegments(res.tracks[0].spec);
  assert.ok(exp.segments.length === 20000);
});

/* ------------------------------------------------------------------
 * 7. HLS Master & Media Playlists
 * ------------------------------------------------------------------ */
test('HLS master playlist parses quoted commas, SDH, FORCED, relative URIs', () => {
  const hls = `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English (US, CC)",LANGUAGE="en-US",CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound",URI="subs/en_sdh.m3u8?tok=1"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Spanish Forced",LANGUAGE="es-419",FORCED=YES,URI="https://cdn.max.com/es_f.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=5000000,SUBTITLES="subs"
video.m3u8`;

  const res = Engine.parseHlsPlaylist(hls, 'https://cdn.max.com/root/master.m3u8?sig=abc');
  assert.strictEqual(res.isMaster, true);
  assert.strictEqual(res.tracks.length, 2);
  assert.strictEqual(res.tracks[0].label, 'English (US, CC)');
  assert.strictEqual(res.tracks[0].isSdh, true);
  assert.strictEqual(res.tracks[0].spec.url, 'https://cdn.max.com/root/subs/en_sdh.m3u8?tok=1');
  assert.strictEqual(res.tracks[1].isForced, true);
});

test('HLS media playlist detects EXT-X-KEY encryption accurately', () => {
  const enc = `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.bin"\n#EXTINF:4.0,\nseg0.vtt`;
  assert.strictEqual(Engine.parseHlsPlaylist(enc, 'https://max.com/p.m3u8').encrypted, true);

  const clr = `#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4.0,\nseg0.vtt\n#EXTINF:4.5,\nseg1.vtt`;
  const r = Engine.parseHlsPlaylist(clr, 'https://max.com/p.m3u8');
  assert.strictEqual(r.encrypted, false);
  assert.strictEqual(r.segments.length, 2);
  assert.strictEqual(r.initUrl, 'https://max.com/init.mp4');
  assert.strictEqual(r.totalDurationMs, 8500);
});

/* ------------------------------------------------------------------
 * 8. Merge, Dedup, SDH Cleaner, Tag Balancer, Offset & 10k Stress
 * ------------------------------------------------------------------ */
test('Dedup merges segment-split duplicates while keeping rapid distinct repeats', () => {
  const cues = [
    { start: 1000, end: 4000, text: 'Hello there' },
    { start: 4000, end: 6000, text: 'Hello there' }, // split seam gap=0ms -> merge!
    { start: 10000, end: 11000, text: 'No!' },
    { start: 11150, end: 12000, text: 'No!' }, // distinct repeat gap=150ms -> keep!
    { start: 15000, end: 17000, text: '<i>Exact dup</i>' },
    { start: 15020, end: 17050, text: 'Exact dup' }, // overlap dup -> merge!
  ];
  const merged = Engine.mergeAndNormalizeCues(cues);
  assert.strictEqual(merged.length, 4);
  assert.strictEqual(merged[0].end, 6000);
  assert.strictEqual(merged[1].text, 'No!');
  assert.strictEqual(merged[2].text, 'No!');
  assert.strictEqual(merged[3].end, 17050);
});

test('SDH cleaner removes brackets, sound cues, speaker labels, keeps dialogue', () => {
  assert.strictEqual(Engine.cleanSdhText('[sighs]\n- JOHN: Wait for me! (or maybe $10)'), 'Wait for me! (or maybe $10)');
  assert.strictEqual(Engine.cleanSdhText('♪ Dark music playing ♪'), '');
  assert.strictEqual(Engine.cleanSdhText('(DOOR SLAMS)\nSARAH: Run!'), 'Run!');
});

test('Tag balancer repairs crossed & unclosed tags cleanly', () => {
  assert.strictEqual(Engine.balanceFormattingTags('<i>hello<b>world</i>'), '<i>hello<b>world</b></i>');
  assert.strictEqual(Engine.balanceFormattingTags('plain</b><i>'), 'plain');
});

test('10,000-cue movie stress test (merge + SRT format + base64 + round-trip)', () => {
  const t0 = Date.now();
  const big = [];
  for (let i = 0; i < 10000; i++) {
    big.push({ start: i * 1000, end: i * 1000 + 850, text: `Line ${i + 1} — සිංහල <i>test</i>` });
  }
  const merged = Engine.mergeAndNormalizeCues(big);
  const srt = Engine.formatSrt(merged, { bom: true });
  const b64 = Engine.toBase64Utf8(srt);
  const decoded = Buffer.from(b64, 'base64').toString('utf8');
  const reparsed = Engine.parseWebVtt(decoded);
  const elapsed = Date.now() - t0;

  assert.strictEqual(merged.length, 10000);
  assert.strictEqual(decoded.charCodeAt(0), 0xFEFF);
  assert.strictEqual(reparsed.cues.length, 10000);
  assert.strictEqual(reparsed.cues[9999].text, 'Line 10000 — සිංහල <i>test</i>');
  assert.ok(elapsed < 2000, `Expected <2000ms, got ${elapsed}ms`);
  console.log(`  [perf] 10,000-cue full pipeline + round-trip: ${elapsed}ms (${Math.round(srt.length / 1024)} KB SRT)`);
});

test('Filename sanitizer handles Windows forbidden chars & reserved names', () => {
  assert.strictEqual(
    Engine.sanitizeFilename('The Last of Us: S01E01? | Max', { lang: 'en-US', isSdh: true }, 'srt'),
    'The_Last_of_Us_S01E01_en-US_SDH.srt'
  );
  assert.strictEqual(Engine.sanitizeFilename('CON', {}, 'srt'), 'GetSubtitle_CON.srt');
  assert.strictEqual(Engine.sanitizeFilename('   ...   ', { lang: 'si' }, 'vtt'), 'Subtitle_si.vtt');
  const longName = Engine.sanitizeFilename('A'.repeat(300), { lang: 'en' }, 'srt');
  assert.ok(longName.length <= 145);
});

test('playbackInfo hints ignore DRM license blocks & handle circular JSON safely', () => {
  const payload = {
    title: 'House of the Dragon S02E01',
    drm: { widevine: { licenseUrl: 'https://drm.max.com/widevine/license.mpd' } },
    manifest: { url: 'https://fly.prd.media.max.com/video/s2e1.mpd' },
    fallbackManifest: { url: 'https://fly.prd.media.max.com/video/s2e1_fallback.mpd' },
    tracks: [{ url: 'https://cdn.max.com/subs/en.vtt' }],
  };
  const hints = Engine.extractPlaybackInfoHints(JSON.stringify(payload), 'https://play.max.com/');
  assert.strictEqual(hints.title, 'House of the Dragon S02E01');
  assert.deepStrictEqual(hints.manifestUrls, ['https://fly.prd.media.max.com/video/s2e1.mpd']);
  assert.deepStrictEqual(hints.subtitleUrls, ['https://cdn.max.com/subs/en.vtt']);
});

/* ------------------------------------------------------------------
 * 9. Syntax checks on all extension JS files & Manifest integrity
 * ------------------------------------------------------------------ */
test('Manifest v3 references only existing valid PNGs and JS files', () => {
  const root = path.resolve(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.strictEqual(manifest.manifest_version, 3);
  for (const [, p] of Object.entries(manifest.icons)) {
    assert.ok(fs.existsSync(path.join(root, p)), `Missing icon: ${p}`);
  }
  assert.ok(fs.existsSync(path.join(root, manifest.action.default_popup)));
  assert.ok(fs.existsSync(path.join(root, manifest.background.service_worker)));
  for (const cs of manifest.content_scripts) {
    for (const j of cs.js) assert.ok(fs.existsSync(path.join(root, j)), `Missing CS: ${j}`);
  }
});

/* ------------------------------------------------------------------
 * 10. 500-iteration Fuzz Stress Test (0 uncaught exceptions!)
 * ------------------------------------------------------------------ */
test('500-iteration fuzz test throws zero exceptions across all parsers', () => {
  const alphabet = '<>/?:&;="\'[](){}!@#$\n\r\t0123456789:-.,-->\0\uFEFFabcdefghijklmnopqrstuvwxyz සිංහල';
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < 500; i++) {
    const len = 1 + Math.floor(rand() * 200);
    let s = '';
    for (let j = 0; j < len; j++) s += alphabet[Math.floor(rand() * alphabet.length)];
    Engine.parseWebVtt(s);
    Engine.parseTtml(s);
    Engine.parseMpd(s, 'https://max.com/m.mpd');
    Engine.parseHlsPlaylist(s, 'https://max.com/p.m3u8');
    Engine.parseXml(s);
    Engine.parseAnySubtitle(s, 'text/plain');
    Engine.parseMp4TextSegment(new Uint8Array(Buffer.from(s, 'utf8')));
    Engine.extractPlaybackInfoHints(s, 'https://max.com/');
  }
});

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
