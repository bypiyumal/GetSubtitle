/**
 * MaxSub MV3 Service Worker
 *
 * Zero mutable global state for persistent data (all tab state lives in chrome.storage.session).
 * Handles:
 * - Passive webRequest backup detection for .mpd / .m3u8 / .vtt / .ttml / .dfxp
 * - Manifest parsing & stable track deduplication per tab
 * - Badge count updates
 * - Resilient concurrent segment fetching (retries, backoff, cancellation, CORS page-fetch fallback)
 * - Clean SRT/VTT generation & chrome.downloads.download via UTF-8 base64 data URL
 */
importScripts('subtitleEngine.js', 'translator.js');

const Engine = globalThis.MaxSubEngine;
const Translator = globalThis.GetSubtitleTranslator;
const TAB_KEY_PREFIX = 'maxsub_tab_';
const DL_STATE_PREFIX = 'maxsub_dl_';
const SETTINGS_KEY = 'maxsub_settings_v1';

const DEFAULT_SETTINGS = {
  format: 'srt',
  offsetMs: 0,
  stripSdh: false,
  bom: false,
  translateTo: '',
};

const MAX_TRACKS_PER_TAB = 500;
const MAX_SEEN_MANIFESTS = 120;
const MAX_FAILED_URLS = 80;
const FAILED_URL_TTL_MS = 10000;
const SEGMENT_CONCURRENCY = 6;
const SEGMENT_RETRIES = 2;

// Ephemeral in-turn write serialization queues (never relied on as source of truth!)
const tabQueues = new Map();
const activeAborts = new Map();
const batchCancels = new Set();

function tabKey(tabId) {
  return `${TAB_KEY_PREFIX}${tabId}`;
}

function dlKey(tabId) {
  return `${DL_STATE_PREFIX}${tabId}`;
}

function normalizePageRoute(url) {
  try {
    const u = new URL(String(url || ''));
    const base = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
    if (/(?:^|\.)youtube\.com$/i.test(u.hostname) && u.searchParams.get('v')) {
      return `${base}?v=${u.searchParams.get('v')}`;
    }
    return base;
  } catch {
    return '';
  }
}

function runSerialized(tabId, fn) {
  const prev = tabQueues.get(tabId) || Promise.resolve();
  const next = prev.then(fn, fn);
  tabQueues.set(tabId, next);
  next.finally(() => {
    if (tabQueues.get(tabId) === next) tabQueues.delete(tabId);
  });
  return next;
}

function emptyTabState(pageUrl, provider) {
  const detected = provider && typeof provider === 'object' ? provider : Engine.detectProvider(pageUrl);
  return {
    pageUrl: pageUrl || '',
    route: normalizePageRoute(pageUrl),
    provider: detected && detected.name ? detected.name : '',
    title: '',
    tracks: [],
    seenManifests: [],
    failedUrls: [],
    updatedAt: Date.now(),
  };
}

async function getTabState(tabId) {
  const key = tabKey(tabId);
  try {
    const res = await chrome.storage.session.get(key);
    const st = res && res[key];
    if (st && Array.isArray(st.tracks)) {
      if (!Array.isArray(st.seenManifests)) st.seenManifests = [];
      if (!Array.isArray(st.failedUrls)) st.failedUrls = [];
      return st;
    }
  } catch {}
  return emptyTabState('');
}

async function saveTabState(tabId, state, notifyPopup) {
  state.updatedAt = Date.now();
  if (state.tracks.length > MAX_TRACKS_PER_TAB) {
    state.tracks = state.tracks.slice(-MAX_TRACKS_PER_TAB);
  }
  if (state.seenManifests.length > MAX_SEEN_MANIFESTS) {
    state.seenManifests = state.seenManifests.slice(-MAX_SEEN_MANIFESTS);
  }
  if (Array.isArray(state.failedUrls) && state.failedUrls.length > MAX_FAILED_URLS) {
    state.failedUrls = state.failedUrls.slice(-MAX_FAILED_URLS);
  }
  await chrome.storage.session.set({ [tabKey(tabId)]: state }).catch(() => {});
  await updateBadge(tabId, state.tracks.length);
  if (notifyPopup) {
    chrome.runtime.sendMessage({
      type: 'MAXSUB_STATE_UPDATED',
      tabId,
      state,
    }).catch(() => {});
  }
}

async function updateBadge(tabId, count) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  try {
    const text = count > 0 ? (count > 99 ? '99+' : String(count)) : '';
    await chrome.action.setBadgeText({ tabId, text });
    if (count > 0) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#161615' });
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ tabId, color: '#f4f3ef' });
      }
    }
  } catch {
    // Tab might already be closed
  }
}

const ISO3_NORM_MAP = {
  eng: 'en', spa: 'es', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de',
  por: 'pt', ita: 'it', nld: 'nl', dut: 'nl', swe: 'sv', nor: 'no',
  nob: 'nb', nno: 'nn', dan: 'da', fin: 'fi', isl: 'is', ice: 'is',
  pol: 'pl', ces: 'cs', cze: 'cs', slk: 'sk', slo: 'sk', hun: 'hu',
  ron: 'ro', rum: 'ro', bul: 'bg', hrv: 'hr', srp: 'sr', slv: 'sl',
  ukr: 'uk', rus: 'ru', ell: 'el', gre: 'el', tur: 'tr', heb: 'he',
  ara: 'ar', fas: 'fa', per: 'fa', hin: 'hi', ben: 'bn', tam: 'ta',
  tel: 'te', sin: 'si', tha: 'th', vie: 'vi', ind: 'id', msa: 'ms',
  may: 'ms', fil: 'fil', tgl: 'tl', jpn: 'ja', kor: 'ko', zho: 'zh',
  chi: 'zh', cmn: 'zh',
};

function normalizeTrackLangKey(raw) {
  const clean = String(raw || 'und').trim().replace(/_/g, '-').toLowerCase();
  if (!clean || clean === 'und') return 'und';
  const parts = clean.split('-');
  parts[0] = ISO3_NORM_MAP[parts[0]] || parts[0];
  return parts.join('-');
}

function trackVariantKey(t) {
  const lang = normalizeTrackLangKey(t.lang);
  if (lang === 'und') return `raw|${t.key}`;
  return [
    lang,
    t.isSdh ? 'sdh' : 'std',
    t.isForced ? 'forced' : 'full',
    t.isDescription ? 'desc' : 'norm',
  ].join('|');
}

function trackSemanticKey(t) {
  const lang = normalizeTrackLangKey(t.lang);
  if (lang === 'und') return `raw|${t.key}`;
  // Bucket duration to 15s so identical episode mirrors across CDNs/DASH+HLS collapse cleanly
  const durBucket = t.periodDurationMs > 0 ? Math.round(t.periodDurationMs / 15000) : 0;
  return `${trackVariantKey(t)}|${durBucket}`;
}

function trackQualityScore(t) {
  let score = 0;
  if (!t.encrypted) score += 100;
  if (t.spec && t.spec.mode === 'multiPeriod') score += 50 + Math.min(20, (t.partCount || 1) * 2);
  if (t.format === 'VTT') score += 22;
  else if (t.format === 'TTML') score += 20;
  else if (t.format === 'SRT') score += 18;
  else if (t.format === 'ASS') score += 18;
  else if (t.format === 'JSON3') score += 16;
  else if (t.format === 'XML') score += 14;
  if (t.source === 'DASH') score += 10;
  else if (t.source === 'HLS') score += 8;
  else if (t.source === 'FILE') score += 6;
  else if (t.source && t.source !== 'PLAYER') score += 5;
  if (t.cueCountHint) score += 2;
  return score;
}

function sortTracks(list) {
  return [...list].sort((a, b) => {
    // 1. Unencrypted before DRM
    if (Boolean(a.encrypted) !== Boolean(b.encrypted)) return a.encrypted ? 1 : -1;
    // 2. Longest period duration first (main episode above recaps/extras)
    const dA = Math.round((a.periodDurationMs || 0) / 15000);
    const dB = Math.round((b.periodDurationMs || 0) / 15000);
    if (dA !== dB) return dB - dA;
    // 3. Pin English at top
    const enA = /^en\b/i.test(a.lang || '');
    const enB = /^en\b/i.test(b.lang || '');
    if (enA !== enB) return enA ? -1 : 1;
    // 4. Full subtitles before Forced
    if (Boolean(a.isForced) !== Boolean(b.isForced)) return a.isForced ? 1 : -1;
    // 5. Standard before SDH
    if (Boolean(a.isSdh) !== Boolean(b.isSdh)) return a.isSdh ? 1 : -1;
    // 6. Alphabetical by display label
    return String(a.label || a.lang || '').localeCompare(String(b.label || b.lang || ''));
  });
}

function mergeTracks(existing, incoming) {
  const bySemantic = new Map();
  for (const t of existing) {
    if (t && t.key) bySemantic.set(trackSemanticKey(t), t);
  }
  let added = 0;
  for (const t of incoming) {
    if (!t || !t.key) continue;
    const sk = trackSemanticKey(t);
    if (!bySemantic.has(sk)) {
      bySemantic.set(sk, t);
      added++;
    } else {
      const prev = bySemantic.get(sk);
      if (trackQualityScore(t) > trackQualityScore(prev)) {
        bySemantic.set(sk, { ...prev, ...t });
      } else if ((prev.lang === 'und' && t.lang !== 'und') || (!prev.cueCountHint && t.cueCountHint)) {
        bySemantic.set(sk, { ...prev, ...t });
      }
    }
  }

  // Collapse 0-duration HLS/FILE mirrors when a full-duration DASH track for the exact same language variant exists
  const knownVariants = new Set();
  const knownUrls = new Set();
  const nonZeroByVariant = new Map();
  for (const t of bySemantic.values()) {
    const langNorm = normalizeTrackLangKey(t.lang);
    const vk = trackVariantKey(t);
    if (langNorm !== 'und') {
      knownVariants.add(vk);
      if (t.spec && t.spec.url) knownUrls.add(t.spec.url);
      if (t.periodDurationMs > 0) nonZeroByVariant.set(vk, true);
    }
  }

  const deduped = [];
  for (const t of bySemantic.values()) {
    const langNorm = normalizeTrackLangKey(t.lang);
    // Drop redundant 'und' track when the exact same URL already exists with a real language code
    if (langNorm === 'und' && t.spec && t.spec.url && knownUrls.has(t.spec.url)) continue;
    // Drop 0-duration duplicate mirror when full-duration DASH track for same lang+sdh+forced exists
    if (langNorm !== 'und' && !(t.periodDurationMs > 0) && nonZeroByVariant.has(trackVariantKey(t))) continue;
    deduped.push(t);
  }

  return { list: sortTracks(deduped), added };
}

function compactTrackTitle(raw) {
  const t = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!t || /^(?:max|hbo\s*max|netflix|prime\s*video|youtube|home|loading|watch)$/i.test(t)) return '';
  return t.replace(Engine.SITE_SUFFIX_RE, '').replace(/^Watch\s+/i, '').trim();
}

function isPlaybackUrl(url) {
  return Engine.isHttpUrl(url);
}

/* ------------------------------------------------------------------------
 * Resilient Fetching (Service Worker -> Page Proxy Fallback)
 * ---------------------------------------------------------------------- */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function fetchViaPage(tabId, url, opts) {
  if (!Number.isInteger(tabId) || tabId < 0) return null;
  try {
    const res = await chrome.tabs.sendMessage(tabId, {
      type: 'MAXSUB_PAGE_FETCH',
      url,
      range: opts.range || '',
      asBinary: Boolean(opts.asBinary),
      includeCredentials: Boolean(opts.includeCredentials),
    });
    if (!res || !res.ok) return null;
    if (opts.asBinary && res.base64) {
      return { contentType: res.contentType || '', bytes: base64ToUint8Array(res.base64) };
    }
    return { contentType: res.contentType || '', text: res.text || '' };
  } catch {
    return null;
  }
}

async function fetchResource(url, opts) {
  const options = opts || {};
  const signal = options.signal;
  const tabId = options.tabId;
  const retries = Number.isInteger(options.retries) ? options.retries : SEGMENT_RETRIES;

  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal && signal.aborted) {
      throw new DOMException('Download cancelled', 'AbortError');
    }
    try {
      const headers = {};
      if (options.range) headers.Range = `bytes=${options.range}`;
      const res = await fetch(url, {
        method: 'GET',
        credentials: options.includeCredentials ? 'include' : 'omit',
        headers,
        signal,
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          // Try in-page fetch (may carry session cookies/CORS headers allowed on page origin)
          const pageAttempt = await fetchViaPage(tabId, url, { ...options, includeCredentials: true });
          if (pageAttempt) return pageAttempt;
          throw new Error(`HTTP ${res.status}`);
        }
        throw new Error(`HTTP ${res.status}`);
      }
      const contentType = res.headers.get('content-type') || '';
      if (options.asBinary) {
        const buf = await res.arrayBuffer();
        return { contentType, bytes: new Uint8Array(buf) };
      }
      const buf = await res.arrayBuffer();
      const decoded = Engine.decodeBuffer(buf).text;
      return { contentType, text: decoded };
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      lastError = err;
      // Immediate fallback to page proxy if SW fetch hit host-permission / CORS block
      if (attempt === 0 && Number.isInteger(tabId) && tabId >= 0) {
        const pageRes = await fetchViaPage(tabId, url, { ...options, includeCredentials: false });
        if (pageRes) return pageRes;
      }
      if (attempt < retries) {
        await sleep(220 * (attempt + 1));
      }
    }
  }

  throw lastError || new Error('Failed to fetch resource.');
}

async function runPool(items, concurrency, worker, signal) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function lane() {
    while (true) {
      if (signal && signal.aborted) {
        throw new DOMException('Download cancelled', 'AbortError');
      }
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = [];
  const count = Math.min(concurrency, items.length);
  for (let i = 0; i < count; i++) workers.push(lane());
  await Promise.all(workers);
  return results;
}

/* ------------------------------------------------------------------------
 * Ingestion of Manifests & Subtitle URLs
 * ---------------------------------------------------------------------- */

function tracksFromCapturedBody(url, contentType, format, body) {
  if (format === 'mpd') {
    const parsed = Engine.parseMpd(body, url);
    return parsed.isMpd ? parsed.tracks : [];
  }

  if (format === 'hls-master') {
    const parsed = Engine.parseHlsPlaylist(body, url);
    return parsed.isMaster ? parsed.tracks : [];
  }

  if (format === 'hls-media') {
    const parsed = Engine.parseHlsPlaylist(body, url);
    if (!parsed.isMedia || parsed.segments.length === 0) return [];
    const sampleUrl = parsed.segments[0].url || '';
    const isSubMedia =
      /\.(?:vtt|webvtt|ttml|dfxp|xml)(?:$|[?#])/i.test(sampleUrl) ||
      /(?:sub|caption|text|ttml|vtt|subtitle)/i.test(url);
    if (!isSubMedia) return [];
    const lang = Engine.inferLanguageFromUrl(url);
    return [{
      key: `hls|${url}`,
      source: 'HLS',
      manifestUrl: url,
      lang,
      label: Engine.resolveLanguageName(lang),
      format: Engine.detectFormat(sampleUrl, '', '') === 'ttml' ? 'TTML' : 'VTT',
      isSdh: /\b(sdh|cc|hoh)\b/i.test(url),
      isForced: /forced/i.test(url),
      isDescription: false,
      encrypted: Boolean(parsed.encrypted),
      periodIndex: 0,
      periodCount: 1,
      periodStartMs: 0,
      periodDurationMs: parsed.totalDurationMs || 0,
      isAdOrBumper: false,
      spec: { mode: 'hlsMedia', url },
    }];
  }

  if (format === 'vtt' || format === 'ttml' || format === 'srt' || format === 'json3' || format === 'timedtext-xml' || format === 'ass') {
    const parsed =
      format === 'ttml' ? Engine.parseTtml(body)
        : format === 'json3' ? Engine.parseYouTubeJson3(body)
          : format === 'timedtext-xml' ? Engine.parseTimedTextXml(body)
            : format === 'ass' ? Engine.parseAssSsa(body)
              : Engine.parseWebVtt(body);
    if (!parsed.cues || parsed.cues.length === 0) return [];
    const isTinySegment = /(?:seg|frag|chunk|part|_\d{3,5}\.(?:vtt|ttml))/i.test(url) && parsed.cues.length <= 4;
    if (isTinySegment) return [];
    const lang = Engine.inferLanguageFromUrl(url);
    const fmtLabel = format === 'timedtext-xml' ? 'XML' : format.toUpperCase();
    return [{
      key: `direct|${url}`,
      source: 'FILE',
      manifestUrl: url,
      lang,
      label: Engine.resolveLanguageName(lang),
      format: fmtLabel,
      isSdh: /\b(sdh|cc|hoh)\b/i.test(url),
      isForced: /forced/i.test(url),
      isDescription: false,
      encrypted: false,
      periodIndex: 0,
      periodCount: 1,
      periodStartMs: 0,
      periodDurationMs: 0,
      isAdOrBumper: false,
      cueCountHint: parsed.cues.length,
      spec: { mode: 'single', url },
    }];
  }

  return [];
}

async function ingestCapturedResource(tabId, msg) {
  const incoming = tracksFromCapturedBody(msg.url, msg.contentType, msg.format, msg.body);
  const cleanTitle = compactTrackTitle(msg.title);

  await runSerialized(tabId, async () => {
    const state = await getTabState(tabId);
    const nextRoute = normalizePageRoute(msg.pageUrl);
    // Only top-frame route transitions should reset tab state (iframes must never wipe parent tracks)
    if (msg.isTopFrame !== false && nextRoute && state.route && nextRoute !== state.route && isPlaybackUrl(msg.pageUrl)) {
      Object.assign(state, emptyTabState(msg.pageUrl));
    }
    if ((!state.pageUrl || msg.isTopFrame !== false) && msg.pageUrl) {
      if (!state.pageUrl) {
        state.pageUrl = msg.pageUrl;
        state.route = nextRoute;
      }
    }
    let changed = false;
    if (msg.provider && msg.provider.name && !state.provider) {
      state.provider = msg.provider.name;
      changed = true;
    }
    if (cleanTitle && !state.title) {
      state.title = cleanTitle;
      changed = true;
    }
    if (msg.format === 'mpd' || msg.format === 'hls-master') {
      if (!state.seenManifests.includes(msg.url)) state.seenManifests.push(msg.url);
    }
    if (incoming.length > 0) {
      const merged = mergeTracks(state.tracks, incoming);
      if (merged.added > 0 || merged.list.length !== state.tracks.length) changed = true;
      state.tracks = merged.list;
    }
    await saveTabState(tabId, state, changed);
  });
}

function isRecentlyFailed(failedUrls, url, hasNoTracks) {
  if (!Array.isArray(failedUrls) || failedUrls.length === 0) return false;
  // Never stay stuck on early boot failures when tab has zero tracks yet
  if (hasNoTracks) return false;
  const now = Date.now();
  return failedUrls.some((entry) => {
    if (typeof entry === 'string') return entry === url;
    return entry && entry.url === url && (now - (entry.ts || 0)) < FAILED_URL_TTL_MS;
  });
}

async function probeAndIngestUrl(tabId, url) {
  if (!Engine.isHttpUrl(url)) return 0;
  if (/widevine|playready|fairplay|license|fallback/i.test(url)) return 0;

  const stateBefore = await getTabState(tabId);
  if (stateBefore.seenManifests.includes(url)) return 0;
  if (isRecentlyFailed(stateBefore.failedUrls, url, stateBefore.tracks.length === 0)) return 0;

  try {
    const res = await fetchResource(url, { tabId, retries: 1 });
    const fmt = Engine.detectFormat(url, res.contentType, res.text);
    if (fmt === 'unknown' || fmt === 'playback-info') return 0;
    const tracks = tracksFromCapturedBody(url, res.contentType, fmt, res.text);
    await runSerialized(tabId, async () => {
      const state = await getTabState(tabId);
      if (!state.seenManifests.includes(url)) state.seenManifests.push(url);
      let changed = false;
      if (tracks.length > 0) {
        const merged = mergeTracks(state.tracks, tracks);
        if (merged.added > 0 || merged.list.length !== state.tracks.length) changed = true;
        state.tracks = merged.list;
      }
      await saveTabState(tabId, state, changed);
    });
    return tracks.length;
  } catch {
    await runSerialized(tabId, async () => {
      const state = await getTabState(tabId);
      const now = Date.now();
      const kept = (Array.isArray(state.failedUrls) ? state.failedUrls : [])
        .filter((e) => e && typeof e === 'object' && e.url !== url && (now - (e.ts || 0)) < FAILED_URL_TTL_MS);
      kept.push({ url, ts: now });
      state.failedUrls = kept;
      await saveTabState(tabId, state, false);
    });
    return 0;
  }
}

async function probeUrlBatch(tabId, urls, concurrency = 5) {
  const unique = [...new Set((urls || []).filter((u) => Engine.isHttpUrl(u)))];
  if (unique.length === 0) return;
  await runPool(unique, concurrency, (u) => probeAndIngestUrl(tabId, u));
}

/* ------------------------------------------------------------------------
 * Track Subtitle Fetching & Assembly -> SRT / VTT
 * ---------------------------------------------------------------------- */

async function setDownloadState(tabId, state) {
  await chrome.storage.session.set({ [dlKey(tabId)]: { ...state, updatedAt: Date.now() } }).catch(() => {});
  chrome.runtime.sendMessage({ type: 'MAXSUB_DL_PROGRESS', tabId, ...state }).catch(() => {});
}

async function fetchSingleSpecCues(tabId, spec, formatHint, onProgress, signal) {
  if (!spec) throw new Error('Track descriptor is missing.');

  // Case 1: HTML5 in-memory video.textTracks
  if (spec.mode === 'memoryTrack') {
    onProgress({ phase: 'Reading player subtitles…', done: 0, total: 1 });
    const res = await chrome.tabs.sendMessage(tabId, {
      type: 'MAXSUB_GET_MEMORY_TRACK',
      videoIndex: spec.videoIndex,
      trackIndex: spec.trackIndex,
    }).catch(() => null);
    if (!res || !res.ok || !Array.isArray(res.cues)) {
      throw new Error('Could not read subtitles from video player. Try playing the video briefly.');
    }
    return { cues: res.cues, imageOnly: false, failedSegments: 0, totalSegments: 1 };
  }

  // Case 2: Single complete file (.vtt, .ttml, .dfxp, .srt)
  if (spec.mode === 'single') {
    onProgress({ phase: 'Downloading subtitle file…', done: 0, total: 1 });
    const isLikelyMp4 = /\.(?:mp4|m4s)(?:$|[?#])/i.test(spec.url);
    const res = await fetchResource(spec.url, { tabId, asBinary: isLikelyMp4, signal });
    const parsed = Engine.parseAnySubtitle(isLikelyMp4 ? res.bytes : res.text, res.contentType);
    if (parsed.encrypted) {
      throw new Error('This subtitle track is DRM-protected and cannot be downloaded.');
    }
    onProgress({ phase: 'Processing cues…', done: 1, total: 1 });
    return { cues: parsed.cues || [], imageOnly: Boolean(parsed.imageOnly), failedSegments: 0, totalSegments: 1 };
  }

  // Case 3: HLS Media Playlist or DASH Segmented Spec
  let segments = [];
  let initUrl = '';
  let isMp4Segments = formatHint === 'MP4';

  if (spec.mode === 'hlsMedia') {
    onProgress({ phase: 'Loading subtitle playlist…', done: 0, total: 1 });
    const res = await fetchResource(spec.url, { tabId, signal });
    const media = Engine.parseHlsPlaylist(res.text, spec.url);
    if (!media.isMedia) throw new Error('Invalid HLS subtitle playlist.');
    if (media.encrypted) {
      throw new Error('This subtitle playlist is encrypted and cannot be downloaded.');
    }
    segments = media.segments || [];
    initUrl = media.initUrl || '';
    if (segments.length > 0 && /\.(?:mp4|m4s)(?:$|[?#])/i.test(segments[0].url)) {
      isMp4Segments = true;
    }
  } else if (spec.mode === 'segmentList') {
    segments = spec.segments || [];
    initUrl = spec.initUrl || '';
    if (segments.length > 0 && /\.(?:mp4|m4s)(?:$|[?#])/i.test(segments[0].url)) {
      isMp4Segments = true;
    }
  } else if (spec.mode === 'segmentTemplateTimeline' || spec.mode === 'segmentTemplateDuration') {
    const expanded = Engine.expandDashSegments(spec);
    segments = expanded.segments || [];
    initUrl = expanded.initUrl || '';
    if (segments.length > 0 && /\.(?:mp4|m4s)(?:$|[?#])/i.test(segments[0].url)) {
      isMp4Segments = true;
    }
  } else {
    throw new Error('Unsupported subtitle track mode.');
  }

  if (segments.length === 0) {
    throw new Error('No subtitle segments found in manifest.');
  }

  let initBytes = null;
  let initInfo = null;
  if (initUrl && isMp4Segments) {
    const initRes = await fetchResource(initUrl, { tabId, asBinary: true, signal });
    initBytes = initRes.bytes;
    initInfo = Engine.inspectMp4Init(initBytes);
    if (initInfo.encrypted) {
      throw new Error('This subtitle track is DRM-protected and cannot be downloaded.');
    }
  }

  const total = segments.length;
  let done = 0;
  let failed = 0;
  let imageOnly = false;
  let encryptedDetected = false;
  let firstMpegTs = null;
  let firstDiscontinuity = segments[0].discontinuity || 0;
  let lastProgressAt = 0;

  const reportProgress = (force) => {
    const now = Date.now();
    if (!force && now - lastProgressAt < 90 && done < total) return;
    lastProgressAt = now;
    onProgress({ phase: `Fetching ${done}/${total} segments…`, done, total });
  };
  reportProgress(true);

  const rawResults = await runPool(
    segments,
    SEGMENT_CONCURRENCY,
    async (seg, idx) => {
      try {
        const res = await fetchResource(seg.url, {
          tabId,
          range: seg.range || '',
          asBinary: isMp4Segments,
          signal,
        });
        done++;
        reportProgress(false);
        return { ok: true, idx, seg, res };
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        done++;
        failed++;
        reportProgress(false);
        return { ok: false, idx, seg, err };
      }
    },
    signal
  );

  const succeeded = rawResults.filter((r) => r && r.ok);
  if (succeeded.length === 0) {
    throw new Error('Failed to fetch subtitle segments from CDN. Refresh the page and play the video again.');
  }

  const allCues = [];
  for (const item of succeeded) {
    const { seg, res } = item;
    if (isMp4Segments) {
      const parsed = Engine.parseMp4TextSegment(res.bytes, initInfo || initBytes, {});
      if (parsed.encrypted) {
        encryptedDetected = true;
        break;
      }
      if (parsed.cues) {
        for (const c of parsed.cues) allCues.push(c);
      }
      continue;
    }

    const fmt = Engine.detectFormat(seg.url, res.contentType, res.text);
    if (fmt === 'ttml') {
      const parsed = Engine.parseTtml(res.text, {});
      if (parsed.imageOnly) imageOnly = true;
      for (const c of parsed.cues) allCues.push(c);
    } else {
      const preliminary = Engine.parseWebVtt(res.text, {});
      if (preliminary.timestampMap && firstMpegTs === null) {
        firstMpegTs = preliminary.timestampMap.mpegTs;
        firstDiscontinuity = seg.discontinuity || 0;
      }
      if (preliminary.timestampMap && firstMpegTs !== null && (seg.discontinuity || 0) === firstDiscontinuity) {
        const mapped = Engine.parseWebVtt(res.text, { baseMpegTs: firstMpegTs });
        for (const c of mapped.cues) allCues.push(c);
      } else {
        for (const c of preliminary.cues) allCues.push(c);
      }
    }
  }

  if (encryptedDetected) {
    throw new Error('This subtitle track is DRM-protected and cannot be downloaded.');
  }

  return {
    cues: allCues,
    imageOnly: allCues.length === 0 && imageOnly,
    failedSegments: failed,
    totalSegments: total,
  };
}

async function fetchTrackCues(tabId, track, onProgress, signal) {
  const spec = track && track.spec;
  if (!spec) throw new Error('Track descriptor is missing.');

  if (track.encrypted) {
    throw new Error('This subtitle track is DRM-protected and cannot be downloaded.');
  }

  // Multi-period stitched track (HBO Max / Max ad-break & act-split MPD manifests!)
  if (spec.mode === 'multiPeriod') {
    const parts = Array.isArray(spec.parts) ? spec.parts : [];
    if (parts.length === 0) throw new Error('No subtitle parts found in manifest.');

    const totalParts = parts.length;
    let doneParts = 0;
    let failedParts = 0;
    let totalSegments = 0;
    let failedSegments = 0;
    let allImageOnly = true;

    onProgress({ phase: `Fetching part 1/${totalParts}…`, done: 0, total: totalParts });

    const partResults = await runPool(
      parts,
      3,
      async (part, idx) => {
        try {
          const res = await fetchSingleSpecCues(
            tabId,
            part.spec,
            part.format || track.format,
            () => {},
            signal
          );
          doneParts++;
          onProgress({ phase: `Fetching part ${doneParts}/${totalParts}…`, done: doneParts, total: totalParts });
          return { ok: true, idx, part, res };
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          doneParts++;
          failedParts++;
          onProgress({ phase: `Fetching part ${doneParts}/${totalParts}…`, done: doneParts, total: totalParts });
          return { ok: false, idx, part, err };
        }
      },
      signal
    );

    const succeeded = partResults.filter((r) => r && r.ok);
    if (succeeded.length === 0) {
      throw new Error('Failed to fetch subtitle parts from CDN. Refresh the page and play the video again.');
    }

    const combined = [];
    for (const item of succeeded) {
      totalSegments += item.res.totalSegments || 1;
      failedSegments += item.res.failedSegments || 0;
      if (!item.res.imageOnly) allImageOnly = false;
      const aligned = Engine.alignPeriodPartCues(item.res.cues || [], item.part);
      for (const c of aligned) combined.push(c);
    }

    return {
      cues: combined,
      imageOnly: combined.length === 0 && allImageOnly,
      failedSegments: failedSegments + failedParts,
      totalSegments: totalSegments + failedParts,
      partCount: totalParts,
    };
  }

  return fetchSingleSpecCues(tabId, spec, track.format, onProgress, signal);
}

async function handleBuildSubtitle(tabId, trackKey, options, shouldDownload, batchInfo) {
  // Abort any in-flight job on this tab
  const prevCtrl = activeAborts.get(tabId);
  if (prevCtrl) prevCtrl.abort();

  const controller = new AbortController();
  activeAborts.set(tabId, controller);

  const opts = { ...DEFAULT_SETTINGS, ...(options || {}) };
  const state = await getTabState(tabId);
  const track = state.tracks.find((t) => t.key === trackKey);
  if (!track) {
    activeAborts.delete(tabId);
    return { ok: false, error: 'Selected subtitle track is no longer available. Click Rescan.' };
  }

  const batchPrefix = batchInfo ? `[${batchInfo.index + 1}/${batchInfo.total}] ` : '';

  try {
    await setDownloadState(tabId, {
      status: 'working',
      trackKey,
      phase: batchInfo ? `Saving ${batchInfo.index + 1}/${batchInfo.total}…` : 'Starting…',
      done: batchInfo ? batchInfo.index : 0,
      total: batchInfo ? batchInfo.total : 1,
    });

    const fetched = await fetchTrackCues(
      tabId,
      track,
      (prog) => {
        const done = batchInfo ? batchInfo.index + (prog.total > 0 ? (prog.done / prog.total) : 0) : prog.done;
        const total = batchInfo ? batchInfo.total : prog.total;
        void setDownloadState(tabId, {
          status: 'working',
          trackKey,
          phase: `${batchPrefix}${prog.phase || 'Fetching…'}`,
          done,
          total,
        });
      },
      controller.signal
    );

    if (fetched.imageOnly) {
      throw new Error('This track contains image-based subtitles (SMPTE PNG), not text cues.');
    }

    let cues = Engine.mergeAndNormalizeCues(fetched.cues, {
      offsetMs: Number(opts.offsetMs) || 0,
      stripSdh: Boolean(opts.stripSdh),
    });

    if (cues.length === 0) {
      throw new Error('No readable text cues found in this track.');
    }

    const translateTarget = Translator && Translator.normalizeTargetLang(opts.translateTo);
    let translateWarning = '';
    let didTranslate = false;
    if (translateTarget) {
      const trRes = await Translator.translateCues(cues, translateTarget, {
        sourceLang: track.lang,
        signal: controller.signal,
        onProgress: (tp) => {
          const done = batchInfo ? batchInfo.index + (tp.total > 0 ? tp.done / tp.total : 0) : tp.done;
          const total = batchInfo ? batchInfo.total : Math.max(1, tp.total);
          void setDownloadState(tabId, {
            status: 'working',
            trackKey,
            phase: `${batchPrefix}Translating ${tp.done}/${tp.total}…`,
            done,
            total,
          });
        },
      });
      cues = trRes.cues;
      didTranslate = Boolean(trRes.translated);
      if (trRes.failedBatches > 0) {
        translateWarning = ` (${trRes.failedBatches}/${trRes.totalBatches} parts untranslated)`;
      }
    }

    const format = opts.format === 'vtt' ? 'vtt' : 'srt';
    const content = format === 'vtt'
      ? Engine.formatVtt(cues, { bom: Boolean(opts.bom) })
      : Engine.formatSrt(cues, { bom: Boolean(opts.bom) });
    const fileTrack = translateTarget ? { ...track, lang: translateTarget } : track;
    const filename = Engine.sanitizeFilename(state.title || 'Subtitle', fileTrack, format);
    const durationMs = cues[cues.length - 1].end;

    if (shouldDownload) {
      const b64 = Engine.toBase64Utf8(content);
      const mime = format === 'vtt' ? 'text/vtt' : 'application/x-subrip';
      const dataUrl = `data:${mime};charset=utf-8;base64,${b64}`;
      let usedFilename = filename;
      let downloadId;
      try {
        downloadId = await chrome.downloads.download({
          url: dataUrl,
          filename: usedFilename,
          conflictAction: 'uniquify',
          saveAs: false,
        });
      } catch (dlErr) {
        const msg = dlErr && dlErr.message ? String(dlErr.message) : '';
        if (!/invalid filename/i.test(msg)) throw dlErr;
        // Guaranteed-safe ASCII fallback so exotic page titles never break downloads
        const safeLang = String((fileTrack && fileTrack.lang) || 'sub').replace(/[^A-Za-z0-9-]/g, '') || 'sub';
        usedFilename = `subtitle_${safeLang}.${format}`;
        downloadId = await chrome.downloads.download({
          url: dataUrl,
          filename: usedFilename,
          conflictAction: 'uniquify',
          saveAs: false,
        });
      }

      const warningParts = [];
      if (fetched.failedSegments > 0) {
        warningParts.push(`(${fetched.failedSegments}/${fetched.totalSegments} segments skipped)`);
      }
      if (translateWarning) warningParts.push(translateWarning.trim());
      const warning = warningParts.length > 0 ? ` ${warningParts.join(' ')}` : '';

      const doneInfo = {
        status: batchInfo ? 'working' : 'done',
        trackKey,
        filename: usedFilename,
        cueCount: cues.length,
        durationMs,
        downloadId,
        warning,
        translated: didTranslate,
        translateTo: didTranslate ? translateTarget : '',
        done: batchInfo ? batchInfo.index + 1 : 1,
        total: batchInfo ? batchInfo.total : 1,
        phase: batchInfo
          ? `Saved ${batchInfo.index + 1}/${batchInfo.total}…`
          : `Saved ${cues.length.toLocaleString()} cues${warning}`,
      };
      await setDownloadState(tabId, doneInfo);
      return {
        ok: true,
        ...doneInfo,
        previewCues: cues.slice(0, 5),
      };
    }

    const readyInfo = {
      status: 'ready',
      trackKey,
      filename,
      cueCount: cues.length,
      durationMs,
      phase: `Ready (${cues.length.toLocaleString()} cues)`,
    };
    await setDownloadState(tabId, readyInfo);
    return {
      ok: true,
      ...readyInfo,
      content: opts.includeContent ? content : undefined,
      previewCues: cues.slice(0, 8),
    };
  } catch (err) {
    const cancelled = err && err.name === 'AbortError';
    const message = cancelled
      ? 'Cancelled'
      : (err && err.message ? err.message : 'Subtitle download failed.');
    await setDownloadState(tabId, {
      status: cancelled ? 'idle' : (batchInfo ? 'working' : 'error'),
      trackKey,
      error: message,
      phase: batchInfo && !cancelled ? `${batchPrefix}Skipped` : message,
    });
    return { ok: false, cancelled, error: message };
  } finally {
    if (activeAborts.get(tabId) === controller) activeAborts.delete(tabId);
  }
}

/* ------------------------------------------------------------------------
 * Top-Level Synchronous Event Registration (Required for MV3)
 * ---------------------------------------------------------------------- */

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    await chrome.storage.local.set({ [SETTINGS_KEY]: DEFAULT_SETTINGS }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const ctrl = activeAborts.get(tabId);
  if (ctrl) {
    ctrl.abort();
    activeAborts.delete(tabId);
  }
  await chrome.storage.session.remove([tabKey(tabId), dlKey(tabId)]).catch(() => {});
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    const prev = await getTabState(tabId);
    const nextRoute = normalizePageRoute(changeInfo.url);
    if (prev.route && nextRoute && prev.route !== nextRoute) {
      await runSerialized(tabId, async () => {
        await saveTabState(tabId, emptyTabState(changeInfo.url));
        await chrome.storage.session.remove(dlKey(tabId)).catch(() => {});
      });
    }
  }
  if (changeInfo.status === 'complete' && tab && tab.url) {
    const st = await getTabState(tabId);
    await updateBadge(tabId, st.tracks.length);
  }
});

// Passive webRequest backup sniffer for all streaming services & CDNs
chrome.webRequest.onCompleted.addListener(
  (details) => {
    try {
      if (!details || details.tabId < 0 || details.statusCode < 200 || details.statusCode >= 300) return;
      const url = details.url || '';
      if (/widevine|playready|fairplay|license|fallback|doubleclick|google-analytics|telemetry/i.test(url)) return;
      const isManifest = /\.(?:mpd|m3u8)(?:$|[?#])|[?&](?:format|type|manifest)=(?:dash|mpd|hls|m3u8)\b/i.test(url);
      const isStandaloneSub =
        /(?:\.(?:vtt|webvtt|ttml2?|dfxp|srt|ass|ssa)(?:$|[?#])|\/api\/timedtext\b|[?&](?:format|type|fmt)=(?:vtt|webvtt|ttml2?|dfxp|srt|json3|srv3|ass|ssa)\b)/i.test(url) &&
        !/(?:seg|frag|chunk|part|_\d{3,5})\.(?:vtt|webvtt|ttml2?|dfxp)(?:$|[?#])/i.test(url);
      if (!isManifest && !isStandaloneSub) return;
      void (async () => {
        try {
          const tab = await chrome.tabs.get(details.tabId);
          if (!tab || !tab.url || !isPlaybackUrl(tab.url)) return;
          await probeAndIngestUrl(details.tabId, url);
        } catch {}
      })();
    } catch {}
  },
  {
    urls: ['https://*/*', 'http://*/*'],
    types: ['xmlhttprequest', 'media', 'other'],
  }
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  const senderTabId = sender && sender.tab ? sender.tab.id : -1;

  if (message.type === 'MAXSUB_NAV_CHANGE' && senderTabId >= 0) {
    (async () => {
      await runSerialized(senderTabId, async () => {
        await saveTabState(senderTabId, emptyTabState(message.pageUrl || ''));
        await chrome.storage.session.remove(dlKey(senderTabId)).catch(() => {});
      });
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'MAXSUB_CAPTURED_RESOURCE' && senderTabId >= 0) {
    (async () => {
      await ingestCapturedResource(senderTabId, message);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'MAXSUB_PLAYBACK_HINTS' && senderTabId >= 0) {
    (async () => {
      const cleanTitle = compactTrackTitle(message.title);
      const incomingTracks = Array.isArray(message.tracks) ? message.tracks : [];
      if (cleanTitle || incomingTracks.length > 0 || (message.provider && message.provider.name)) {
        await runSerialized(senderTabId, async () => {
          const st = await getTabState(senderTabId);
          let changed = false;
          if (message.provider && message.provider.name && !st.provider) {
            st.provider = message.provider.name;
            changed = true;
          }
          if (cleanTitle && !st.title) {
            st.title = cleanTitle;
            changed = true;
          }
          if (incomingTracks.length > 0) {
            const merged = mergeTracks(st.tracks, incomingTracks);
            if (merged.added > 0 || merged.list.length !== st.tracks.length) changed = true;
            st.tracks = merged.list;
          }
          await saveTabState(senderTabId, st, changed);
        });
      }
      await probeUrlBatch(senderTabId, (message.manifestUrls || []).slice(0, 24), 4);
      await probeUrlBatch(senderTabId, (message.subtitleUrls || []).slice(0, 120), 6);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'MAXSUB_BOOT_REPORT' && senderTabId >= 0) {
    (async () => {
      const cleanTitle = compactTrackTitle(message.title);
      if (cleanTitle || (message.domTracks && message.domTracks.length > 0) || (message.provider && message.provider.name)) {
        await runSerialized(senderTabId, async () => {
          const st = await getTabState(senderTabId);
          if (!st.pageUrl && message.pageUrl && message.isTopFrame !== false) {
            st.pageUrl = message.pageUrl;
            st.route = normalizePageRoute(message.pageUrl);
          }
          if (message.provider && message.provider.name && !st.provider) st.provider = message.provider.name;
          if (cleanTitle && !st.title) st.title = cleanTitle;
          if (Array.isArray(message.domTracks) && message.domTracks.length > 0) {
            st.tracks = mergeTracks(st.tracks, message.domTracks).list;
          }
          await saveTabState(senderTabId, st, true);
        });
      }
      await probeUrlBatch(senderTabId, (message.perfUrls || []).slice(0, 80), 5);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'MAXSUB_GET_STATE') {
    (async () => {
      const tabId = Number(message.tabId);
      const state = await getTabState(tabId);
      const dlRes = await chrome.storage.session.get(dlKey(tabId)).catch(() => ({}));
      sendResponse({ ok: true, state, downloadState: dlRes[dlKey(tabId)] || null });
    })();
    return true;
  }

  if (message.type === 'MAXSUB_RESCAN_TAB') {
    (async () => {
      const tabId = Number(message.tabId);
      if (!Number.isInteger(tabId) || tabId < 0) {
        sendResponse({ ok: false, error: 'No active tab.' });
        return;
      }

      // Clear transient failed URL cache on manual rescan so newly refreshed tokens can succeed
      await runSerialized(tabId, async () => {
        const st = await getTabState(tabId);
        st.failedUrls = [];
        await saveTabState(tabId, st, false);
      });

      const collectedUrls = [];
      const collectedDomTracks = [];
      let bestTitle = '';
      let pageUrl = '';
      let hasVideo = false;

      // Scan ALL frames (handles video players embedded in iframes too!)
      let scannedAllFrames = false;
      try {
        if (chrome.scripting && chrome.scripting.executeScript) {
          const results = await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            func: () => {
              const manifests = [];
              const subs = [];
              const mRe = /\.(?:mpd|m3u8)(?:$|[?#])|[?&](?:format|type|manifest)=(?:dash|mpd|hls|m3u8)\b/i;
              const sRe = /\.(?:vtt|webvtt|ttml2?|dfxp|srt|ass|ssa)(?:$|[?#])|\/api\/timedtext\b|[?&](?:format|type|fmt)=(?:vtt|webvtt|ttml2?|dfxp|srt|json3|srv3|ass|ssa)\b/i;
              const chunkRe = /(?:seg|frag|chunk|part|_\d{3,5})\.(?:vtt|webvtt|ttml2?|dfxp)(?:$|[?#])/i;
              try {
                const entries = performance.getEntriesByType('resource') || [];
                for (const e of entries) {
                  const n = e && e.name ? String(e.name) : '';
                  if (!/^https?:\/\//i.test(n) || /widevine|playready|fairplay|license|fallback|doubleclick|google-analytics|telemetry/i.test(n)) continue;
                  if (mRe.test(n)) manifests.push(n);
                  else if (sRe.test(n) && !chunkRe.test(n)) subs.push(n);
                }
              } catch {}
              const titleEl = document.querySelector('[data-uia="video-title"], .atvwebplayersdk-title-text, [data-testid="player-ux-asset-title"], h1.ytd-watch-metadata, [data-testid="video-title"], h1');
              const subEl = document.querySelector('.atvwebplayersdk-subtitle-text, [data-testid="player-ux-asset-subtitle"]');
              const tParts = [];
              if (titleEl && titleEl.textContent.trim()) tParts.push(titleEl.textContent.trim());
              if (subEl && subEl.textContent.trim()) tParts.push(subEl.textContent.trim());
              const rawTitle = tParts.join(' - ') || document.querySelector('meta[property="og:title"]')?.getAttribute('content') || document.title || '';
              return {
                isTopFrame: window === window.top,
                pageUrl: location.href,
                hasVideo: document.querySelectorAll('video').length > 0,
                title: rawTitle,
                perfUrls: [...new Set([...manifests.slice(-30), ...subs.slice(-90)])],
              };
            },
          });
          if (Array.isArray(results) && results.length > 0) {
            scannedAllFrames = true;
            for (const entry of results) {
              const r = entry && entry.result;
              if (!r) continue;
              if (r.hasVideo) hasVideo = true;
              if (r.isTopFrame && r.pageUrl) pageUrl = r.pageUrl;
              if (r.title && (!bestTitle || r.isTopFrame)) bestTitle = r.title;
              if (Array.isArray(r.perfUrls)) collectedUrls.push(...r.perfUrls);
            }
          }
        }
      } catch {}

      // Also ask content script for DOM / in-memory TextTrack fallbacks (injecting if tab predates install)
      let scanRes = null;
      try {
        scanRes = await chrome.tabs.sendMessage(tabId, { type: 'MAXSUB_SCAN_PAGE' });
      } catch {
        try {
          await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            world: 'MAIN',
            files: ['src/pageHook.js'],
          });
          await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            files: ['src/subtitleEngine.js', 'src/content.js'],
          });
          scanRes = await chrome.tabs.sendMessage(tabId, { type: 'MAXSUB_SCAN_PAGE' });
        } catch {}
      }

      if (scanRes && scanRes.ok) {
        if (scanRes.hasVideo) hasVideo = true;
        if (!pageUrl && scanRes.pageUrl) pageUrl = scanRes.pageUrl;
        if (!bestTitle && scanRes.title) bestTitle = scanRes.title;
        if (Array.isArray(scanRes.domTracks)) collectedDomTracks.push(...scanRes.domTracks);
        if (!scannedAllFrames && Array.isArray(scanRes.perfUrls)) collectedUrls.push(...scanRes.perfUrls);
      }

      await runSerialized(tabId, async () => {
        const st = await getTabState(tabId);
        const cleanTitle = compactTrackTitle(bestTitle);
        if (cleanTitle && (hasVideo || collectedUrls.length > 0 || collectedDomTracks.length > 0 || st.tracks.length > 0)) {
          st.title = cleanTitle;
        }
        if (!st.pageUrl && pageUrl) {
          st.pageUrl = pageUrl;
          st.route = normalizePageRoute(pageUrl);
        }
        if (collectedDomTracks.length > 0) {
          st.tracks = mergeTracks(st.tracks, collectedDomTracks).list;
        }
        await saveTabState(tabId, st, true);
      });

      await probeUrlBatch(tabId, collectedUrls.slice(0, 120), 6);

      const finalState = await getTabState(tabId);
      sendResponse({ ok: true, state: finalState, hasVideo });
    })();
    return true;
  }

  if (message.type === 'MAXSUB_CLEAR_TAB') {
    (async () => {
      const tabId = Number(message.tabId);
      await runSerialized(tabId, async () => {
        const prev = await getTabState(tabId);
        await saveTabState(tabId, { ...emptyTabState(prev.pageUrl), title: prev.title });
        await chrome.storage.session.remove(dlKey(tabId)).catch(() => {});
      });
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'MAXSUB_DOWNLOAD_TRACK' || message.type === 'MAXSUB_PREVIEW_TRACK') {
    (async () => {
      const tabId = Number(message.tabId);
      const shouldDownload = message.type === 'MAXSUB_DOWNLOAD_TRACK';
      const result = await handleBuildSubtitle(tabId, message.trackKey, message.options, shouldDownload);
      sendResponse(result);
    })();
    return true;
  }

  if (message.type === 'MAXSUB_DOWNLOAD_BATCH') {
    (async () => {
      const tabId = Number(message.tabId);
      const keys = Array.isArray(message.trackKeys) ? message.trackKeys : [];
      const opts = { ...DEFAULT_SETTINGS, ...(message.options || {}) };
      if (keys.length === 0) {
        sendResponse({ ok: false, error: 'No tracks selected.' });
        return;
      }
      batchCancels.delete(tabId);
      let saved = 0;
      let failed = 0;
      let cancelled = false;
      for (let i = 0; i < keys.length; i++) {
        if (batchCancels.has(tabId)) {
          cancelled = true;
          break;
        }
        const res = await handleBuildSubtitle(tabId, keys[i], opts, true, { index: i, total: keys.length });
        if ((res && res.cancelled) || batchCancels.has(tabId)) {
          cancelled = true;
          break;
        }
        if (res && res.ok) saved++;
        else failed++;
      }
      batchCancels.delete(tabId);
      const summary = {
        ok: saved > 0,
        batch: true,
        cancelled,
        saved,
        failed,
        total: keys.length,
        status: cancelled ? 'idle' : (saved > 0 ? 'done' : 'error'),
        phase: cancelled ? 'Cancelled' : `Saved ${saved}/${keys.length} files`,
      };
      await setDownloadState(tabId, summary);
      sendResponse(summary);
    })();
    return true;
  }

  if (message.type === 'MAXSUB_CANCEL_DOWNLOAD') {
    const tabId = Number(message.tabId);
    batchCancels.add(tabId);
    const ctrl = activeAborts.get(tabId);
    if (ctrl) ctrl.abort();
    sendResponse({ ok: true });
    return true;
  }

  return false;
});
