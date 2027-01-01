/**
 * MaxSub Content Script (ISOLATED world)
 *
 * Universal passive bridge for Netflix, Prime Video, Max, YouTube, Disney+,
 * Hulu, Apple TV+, Crunchyroll, and any HTML5/Shaka/dash.js/hls.js player.
 * Extracts clean title metadata, observes dynamic <video> textTracks, forwards
 * structured JSON & manifest discoveries to the MV3 service worker, and
 * provides a CORS-safe in-page fetch proxy when needed.
 */
(function initMaxSubContent() {
  'use strict';

  const MARKER = '__maxSubContentInstalledV1';
  if (window[MARKER]) return;
  window[MARKER] = true;

  const Engine = globalThis.MaxSubEngine;
  const MSG_SOURCE = 'MAXSUB_PAGE_HOOK_V1';
  const MAX_PROXY_BYTES = 16 * 1024 * 1024;
  const isTopFrame = window === window.top;

  let cachedTitle = '';
  const watchedVideos = new WeakSet();
  let trackReportTimer = 0;

  function sendToBg(message) {
    try {
      return chrome.runtime.sendMessage(message).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  }

  function stripSiteSuffix(raw) {
    const s = String(raw || '').trim().replace(/\s+/g, ' ');
    if (!s) return '';
    return s
      .replace(Engine.SITE_SUFFIX_RE, '')
      .replace(/^Watch\s+/i, '')
      .trim();
  }

  function extractBestTitle() {
    if (cachedTitle) return cachedTitle;

    // Platform-specific clean player selectors (Netflix, Prime Video, YouTube, Max, Disney+, Apple TV+, generic)
    const pairSelectors = [
      // Netflix
      ['[data-uia="video-title"] h4', '[data-uia="video-title"] span'],
      // Prime Video
      ['.atvwebplayersdk-title-text', '.atvwebplayersdk-subtitle-text'],
      // Max / HBO Max
      ['[data-testid="player-ux-asset-title"]', '[data-testid="player-ux-asset-subtitle"]'],
      // Disney+
      ['.title-field', '.subtitle-field'],
    ];

    for (const [primarySel, secondarySel] of pairSelectors) {
      const pNode = document.querySelector(primarySel);
      if (!pNode) continue;
      const parts = [];
      const pTxt = stripSiteSuffix(pNode.textContent);
      if (pTxt && pTxt.length >= 2 && pTxt.length <= 120) parts.push(pTxt);
      const sNode = document.querySelector(secondarySel);
      if (sNode) {
        const sTxt = stripSiteSuffix(sNode.textContent);
        if (sTxt && sTxt.length >= 2 && sTxt.length <= 120 && !parts.includes(sTxt)) parts.push(sTxt);
      }
      if (parts.length > 0) return parts.join(' - ');
    }

    const singleSelectors = [
      '[data-uia="video-title"]',
      'h1.ytd-watch-metadata yt-formatted-string',
      'ytd-video-primary-info-renderer h1',
      '[data-testid="video-title"]',
      'h1[data-testid]',
      'h1',
    ];

    for (const sel of singleSelectors) {
      const node = document.querySelector(sel);
      if (!node) continue;
      const txt = stripSiteSuffix(node.textContent);
      if (txt && txt.length >= 2 && txt.length <= 140 && !/^(?:max|hbo\s*max|netflix|prime\s*video|youtube|home|series|movies|loading)$/i.test(txt)) {
        return txt;
      }
    }

    const ogTitle = stripSiteSuffix(document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '');
    if (ogTitle && !/^(?:max|hbo\s*max|netflix|prime\s*video|youtube|home|loading)$/i.test(ogTitle)) {
      return ogTitle;
    }

    const docTitle = stripSiteSuffix(document.title || '');
    if (docTitle && !/^(?:max|hbo\s*max|netflix|prime\s*video|youtube|home|loading)$/i.test(docTitle)) {
      return docTitle;
    }

    return '';
  }

  function scanVideoTextTracks() {
    const tracks = [];
    const videos = document.querySelectorAll('video');
    let vidIdx = 0;

    for (const video of videos) {
      const domTracks = video.querySelectorAll('track[src]');
      for (const dt of domTracks) {
        const src = Engine.resolveUrl(dt.getAttribute('src'), location.href);
        if (!src) continue;
        const kind = (dt.getAttribute('kind') || 'subtitles').toLowerCase();
        if (kind !== 'subtitles' && kind !== 'captions' && kind !== 'forced') continue;
        const lang = dt.getAttribute('srclang') || Engine.inferLanguageFromUrl(src) || 'und';
        const label = dt.getAttribute('label') || Engine.resolveLanguageName(lang);
        const det = Engine.detectFormat(src, '', '');
        tracks.push({
          key: `dom|${src}`,
          source: 'DOM',
          manifestUrl: location.href,
          lang,
          label,
          format: det === 'ttml' ? 'TTML' : (det === 'srt' ? 'SRT' : (det === 'ass' ? 'ASS' : 'VTT')),
          isSdh: kind === 'captions' || /\b(sdh|cc|hoh)\b/i.test(label),
          isForced: kind === 'forced' || /forced/i.test(label),
          isDescription: false,
          encrypted: false,
          periodIndex: 0,
          periodCount: 1,
          periodStartMs: 0,
          periodDurationMs: 0,
          isAdOrBumper: false,
          spec: { mode: 'single', url: src },
        });
      }

      const list = video.textTracks;
      if (list && list.length > 0) {
        for (let i = 0; i < list.length; i++) {
          const tt = list[i];
          if (tt.kind !== 'subtitles' && tt.kind !== 'captions') continue;
          const cues = tt.cues;
          if (!cues || cues.length === 0) continue;
          const lang = tt.language || 'und';
          const label = tt.label || Engine.resolveLanguageName(lang);
          tracks.push({
            key: `memtrack|${vidIdx}|${i}|${lang}|${label}`,
            source: 'PLAYER',
            manifestUrl: location.href,
            lang,
            label,
            format: 'VTT',
            isSdh: tt.kind === 'captions' || /\b(sdh|cc|hoh)\b/i.test(label),
            isForced: /forced/i.test(label),
            isDescription: false,
            encrypted: false,
            periodIndex: 0,
            periodCount: 1,
            periodStartMs: 0,
            periodDurationMs: 0,
            isAdOrBumper: false,
            cueCountHint: cues.length,
            spec: { mode: 'memoryTrack', videoIndex: vidIdx, trackIndex: i },
          });
        }
      }
      vidIdx++;
    }

    return tracks;
  }

  function scheduleTrackReport() {
    clearTimeout(trackReportTimer);
    trackReportTimer = setTimeout(() => {
      const domTracks = scanVideoTextTracks();
      if (domTracks.length === 0) return;
      void sendToBg({
        type: 'MAXSUB_BOOT_REPORT',
        pageUrl: location.href,
        isTopFrame,
        provider: Engine.detectProvider(location.href),
        title: extractBestTitle(),
        perfUrls: [],
        domTracks,
      });
    }, 600);
  }

  function attachVideoObservers() {
    const videos = document.querySelectorAll('video');
    for (const video of videos) {
      if (watchedVideos.has(video)) continue;
      watchedVideos.add(video);
      try {
        if (video.textTracks && typeof video.textTracks.addEventListener === 'function') {
          video.textTracks.addEventListener('addtrack', scheduleTrackReport);
        }
        video.addEventListener('loadedmetadata', scheduleTrackReport, { passive: true });
      } catch {}
    }
  }

  function extractMemoryTrackCues(videoIndex, trackIndex) {
    const videos = document.querySelectorAll('video');
    const video = videos[videoIndex];
    if (!video || !video.textTracks || !video.textTracks[trackIndex]) return [];
    const tt = video.textTracks[trackIndex];
    const cues = tt.cues;
    if (!cues) return [];
    const out = [];
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      const start = Number(c.startTime) * 1000;
      const end = Number(c.endTime) * 1000;
      const text = typeof c.text === 'string' ? c.text : '';
      if (Number.isFinite(start) && Number.isFinite(end) && end > start && text.trim()) {
        out.push({ start, end, text });
      }
    }
    return out;
  }

  function scanPerformanceResources() {
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return [];
    const entries = performance.getEntriesByType('resource') || [];
    const manifests = [];
    const subs = [];
    const manifestRe = /\.(?:mpd|m3u8)(?:$|[?#])|[?&](?:format|type|manifest)=(?:dash|mpd|hls|m3u8)\b/i;
    const subRe = /\.(?:vtt|webvtt|ttml2?|dfxp|srt|ass|ssa)(?:$|[?#])|\/api\/timedtext\b|[?&](?:format|type|fmt)=(?:vtt|webvtt|ttml2?|dfxp|srt|json3|srv3|ass|ssa)\b/i;
    const chunkRe = /(?:seg|frag|chunk|part|_\d{3,5})\.(?:vtt|webvtt|ttml2?|dfxp)(?:$|[?#])/i;
    for (const e of entries) {
      const name = e && e.name ? String(e.name) : '';
      if (!name || !Engine.isHttpUrl(name)) continue;
      if (/widevine|playready|fairplay|license|fallback|doubleclick|google-analytics|telemetry/i.test(name)) continue;
      if (manifestRe.test(name)) manifests.push(name);
      else if (subRe.test(name) && !chunkRe.test(name)) subs.push(name);
    }
    return [...new Set([...manifests.slice(-30), ...subs.slice(-90)])];
  }

  // Receive passive captures from MAIN world pageHook
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.source !== MSG_SOURCE) return;

    if (data.kind === 'MAXSUB_NAV_CHANGE') {
      if (isTopFrame) {
        cachedTitle = '';
        void sendToBg({
          type: 'MAXSUB_NAV_CHANGE',
          pageUrl: String(data.pageUrl || location.href),
          provider: Engine.detectProvider(location.href),
        });
      }
      setTimeout(attachVideoObservers, 500);
      return;
    }

    if (data.kind === 'MAXSUB_NETWORK_CAPTURE') {
      const url = String(data.url || '');
      const body = String(data.body || '');
      if (!Engine.isHttpUrl(url) || !body) return;

      const contentType = String(data.contentType || '');
      const fmt = Engine.detectFormat(url, contentType, body);

      if (fmt === 'json3') {
        void sendToBg({
          type: 'MAXSUB_CAPTURED_RESOURCE',
          url,
          contentType,
          format: 'json3',
          body,
          title: extractBestTitle(),
          pageUrl: location.href,
          provider: Engine.detectProvider(location.href),
          isTopFrame: typeof data.isTopFrame === 'boolean' ? data.isTopFrame : isTopFrame,
        });
        return;
      }

      if (fmt === 'playback-info' || ((/json/i.test(contentType) || /^\s*\{/.test(body.slice(0, 20))) && body.length > 20)) {
        const hints = Engine.extractPlaybackInfoHints(body, url);
        if (hints.title) cachedTitle = hints.title;
        if (
          hints.title ||
          hints.manifestUrls.length > 0 ||
          hints.subtitleUrls.length > 0 ||
          (hints.tracks && hints.tracks.length > 0)
        ) {
          void sendToBg({
            type: 'MAXSUB_PLAYBACK_HINTS',
            pageUrl: location.href,
            provider: Engine.detectProvider(location.href),
            title: hints.title || extractBestTitle(),
            manifestUrls: hints.manifestUrls.slice(0, 24),
            subtitleUrls: hints.subtitleUrls.slice(0, 120),
            tracks: (hints.tracks || []).slice(0, 200),
          });
        }
        return;
      }

      if (
        fmt === 'mpd' ||
        fmt === 'hls-master' ||
        fmt === 'hls-media' ||
        fmt === 'vtt' ||
        fmt === 'ttml' ||
        fmt === 'srt' ||
        fmt === 'timedtext-xml' ||
        fmt === 'ass'
      ) {
        void sendToBg({
          type: 'MAXSUB_CAPTURED_RESOURCE',
          url,
          contentType,
          format: fmt,
          body,
          title: extractBestTitle(),
          pageUrl: location.href,
          provider: Engine.detectProvider(location.href),
          isTopFrame: typeof data.isTopFrame === 'boolean' ? data.isTopFrame : isTopFrame,
        });
      }
    }
  });

  // Handle requests from Popup / Service Worker
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;

    if (message.type === 'MAXSUB_SCAN_PAGE') {
      (async () => {
        attachVideoObservers();
        const title = extractBestTitle();
        const domTracks = scanVideoTextTracks();
        const perfUrls = scanPerformanceResources();
        const hasVideo = document.querySelectorAll('video').length > 0;
        sendResponse({
          ok: true,
          isTopFrame,
          pageUrl: location.href,
          provider: Engine.detectProvider(location.href),
          title,
          hasVideo,
          domTracks,
          perfUrls,
        });
      })();
      return true;
    }

    if (message.type === 'MAXSUB_GET_MEMORY_TRACK') {
      try {
        const cues = extractMemoryTrackCues(Number(message.videoIndex) || 0, Number(message.trackIndex) || 0);
        sendResponse({ ok: true, cues });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : 'Failed to read player track.' });
      }
      return true;
    }

    if (message.type === 'MAXSUB_PAGE_FETCH') {
      (async () => {
        const targetUrl = String(message.url || '');
        if (!Engine.isHttpUrl(targetUrl)) {
          sendResponse({ ok: false, error: 'Invalid URL.' });
          return;
        }
        const headers = {};
        if (message.range) headers.Range = `bytes=${message.range}`;
        try {
          const res = await fetch(targetUrl, {
            method: 'GET',
            credentials: message.includeCredentials ? 'include' : 'omit',
            headers,
          });
          if (!res.ok) {
            sendResponse({ ok: false, status: res.status, error: `HTTP ${res.status}` });
            return;
          }
          const ct = res.headers.get('content-type') || '';
          const buf = await res.arrayBuffer();
          if (buf.byteLength > MAX_PROXY_BYTES) {
            sendResponse({ ok: false, error: 'Response too large.' });
            return;
          }
          if (message.asBinary) {
            const bytes = new Uint8Array(buf);
            const CHUNK = 0x8000;
            const parts = [];
            for (let i = 0; i < bytes.length; i += CHUNK) {
              parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
            }
            sendResponse({ ok: true, contentType: ct, base64: btoa(parts.join('')) });
          } else {
            const decoded = Engine.decodeBuffer(buf).text;
            sendResponse({ ok: true, contentType: ct, text: decoded });
          }
        } catch (err) {
          sendResponse({ ok: false, error: err && err.message ? err.message : 'Fetch failed.' });
        }
      })();
      return true;
    }

    return false;
  });

  const reportBoot = () => {
    attachVideoObservers();
    const perfUrls = scanPerformanceResources();
    const domTracks = scanVideoTextTracks();
    const title = extractBestTitle();
    const provider = Engine.detectProvider(location.href);
    // Only send boot report on pages that actually have media/subtitles or are a known streaming service
    if (perfUrls.length > 0 || domTracks.length > 0 || (isTopFrame && provider.id !== 'generic')) {
      void sendToBg({
        type: 'MAXSUB_BOOT_REPORT',
        pageUrl: location.href,
        isTopFrame,
        provider,
        title,
        perfUrls,
        domTracks,
      });
    }
  };

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(reportBoot, 400);
  } else {
    window.addEventListener('DOMContentLoaded', () => setTimeout(reportBoot, 500), { once: true });
  }

  // Watch lightly for dynamically mounted <video> players on SPAs (debounced & addedNodes-only)
  try {
    let observeTimer = 0;
    const scheduleObserve = () => {
      if (observeTimer) return;
      observeTimer = setTimeout(() => {
        observeTimer = 0;
        attachVideoObservers();
      }, 400);
    };
    const mo = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (!m.addedNodes || m.addedNodes.length === 0) continue;
        for (const node of m.addedNodes) {
          if (!node || node.nodeType !== 1) continue;
          if (node.tagName === 'VIDEO' || (node.firstElementChild && node.querySelector('video'))) {
            scheduleObserve();
            return;
          }
        }
      }
    });
    if (document.documentElement) {
      mo.observe(document.documentElement, { childList: true, subtree: true });
    }
  } catch {}
})();
