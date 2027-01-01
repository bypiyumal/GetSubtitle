/**
 * MaxSub Page Hook (MAIN world, passive read-only observer)
 *
 * Strictly observes unencrypted subtitle manifests (.mpd, .m3u8), subtitle files
 * (.vtt, .ttml, .ttml2, .dfxp, .srt, .ass, .ssa, timedtext/json3), playback
 * metadata JSON (Prime Video, Max, YouTube, Disney+, Netflix, generic APIs),
 * and SPA navigation. Never modifies, blocks, delays, or decrypts any request
 * or DRM resource.
 */
(function initMaxSubPageHook() {
  'use strict';

  const MARKER = '__maxSubPageHookInstalledV1';
  if (window[MARKER]) return;
  window[MARKER] = true;

  const MSG_SOURCE = 'MAXSUB_PAGE_HOOK_V1';
  const MAX_BODY_BYTES = 12 * 1024 * 1024; // 12 MB safety cap — never clone video/audio streams

  const INTERESTING_URL_RE =
    /\.(?:mpd|m3u8|vtt|webvtt|ttml2?|dfxp|srt|ass|ssa)(?:$|[?#])|\/api\/timedtext\b|\/playback\/v\d+\/playbackInfo|GetPlaybackResources|playbackResources|\/youtubei\/v\d+\/player|[?&](?:format|type|manifest|fmt)=(?:dash|mpd|hls|m3u8|vtt|webvtt|ttml2?|dfxp|srt|json3|srv3|ass|ssa)\b/i;

  const SKIP_URL_RE =
    /\.(?:mp4|m4s|m4a|m4v|ts|webm|mkv|aac|mp3|ogg|jpg|jpeg|png|webp|gif|svg|woff2?|css|js|ico)(?:$|[?#])|widevine|playready|fairplay|\/license|\/drm\/|doubleclick|googlesyndication|google-analytics|telemetry|beacon|metrics|sentry|datadog|segment\.io|amplitude/i;

  const INTERESTING_CT_RE = /dash\+xml|mpegurl|text\/vtt|ttml|dfxp/i;
  const JSON_CT_RE = /json/i;
  const JSON_URL_HINT_RE =
    /playback|manifest|media|asset|video|watch|episode|movie|stream|content|disco-api|timedtext|subtitle|caption|player|GetPlaybackResources|graphql|metadata/i;

  const SUB_JSON_KEY_RE = /"(?:subtitleUrls|forcedNarratives|captionTracks|textTracks|subtitlesList|timedTextTracks|manifestUrl)"|\.mpd|\.m3u8|\.vtt|\.ttml|\.dfxp|\.srt/i;

  function safePost(payload) {
    try {
      window.postMessage({ source: MSG_SOURCE, ...payload }, '*');
    } catch {
      // Never break host page
    }
  }

  function toAbsUrl(raw) {
    try {
      if (!raw) return '';
      const u = new URL(String(raw), location.href);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
    } catch {
      return '';
    }
  }

  function isNflxSubtitleCandidate(url, contentType) {
    const ct = String(contentType || '').toLowerCase();
    return /nflxvideo\.net/i.test(url) && (ct.includes('xml') || ct.includes('ttml') || ct.includes('dfxp') || ct.includes('vtt'));
  }

  function shouldInspect(url, contentType, contentLengthHeader) {
    if (!url || SKIP_URL_RE.test(url)) return false;
    const len = parseInt(contentLengthHeader || '0', 10);
    if (Number.isFinite(len) && len > MAX_BODY_BYTES) return false;
    if (INTERESTING_URL_RE.test(url)) return true;
    const ct = String(contentType || '');
    if (INTERESTING_CT_RE.test(ct)) return true;
    if (isNflxSubtitleCandidate(url, ct)) return true;
    if (/xml/i.test(ct) && /(?:sub|caption|timedtext|ttml|dfxp|transcript)/i.test(url)) return true;
    if ((JSON_CT_RE.test(ct) || /text\/plain/i.test(ct)) && JSON_URL_HINT_RE.test(url)) return true;
    return false;
  }

  function looksLikeSubtitleBody(text) {
    if (!text) return false;
    const head = text.slice(0, 700).replace(/^\uFEFF/, '').trimStart();
    return (
      /^#EXTM3U/i.test(head) ||
      (/^<\?xml|<MPD[\s>]/i.test(head) && /<MPD[\s>]/i.test(text.slice(0, 4000))) ||
      /<(?:[a-z0-9_-]+:)?tt[\s>]/i.test(head) ||
      /<transcript[\s>]|<timedtext[\s>]/i.test(head) ||
      /^\[Script Info\]/i.test(head) ||
      /^WEBVTT(?:\s|$|[-–—])/i.test(head) ||
      (/^\{/.test(head) && /"events"\s*:\s*\[/.test(head) && /"tStartMs"|"segs"/.test(head))
    );
  }

  function emitCaptured(url, contentType, body) {
    if (!body || typeof body !== 'string') return;
    if (body.length > MAX_BODY_BYTES) return;
    const isJson = JSON_CT_RE.test(contentType || '') || /playbackInfo|GetPlaybackResources|playbackResources|\/youtubei\/v\d+\/player/i.test(url);
    if (isJson) {
      // Skip unrelated JSON API responses quickly on generic websites
      const isYtJson3 = /"events"\s*:\s*\[/.test(body.slice(0, 2000)) && /"tStartMs"|"segs"/.test(body.slice(0, 4000));
      if (!isYtJson3 && !INTERESTING_URL_RE.test(url) && !SUB_JSON_KEY_RE.test(body)) return;
    } else if (!INTERESTING_URL_RE.test(url) && !looksLikeSubtitleBody(body)) {
      return;
    }
    safePost({
      kind: 'MAXSUB_NETWORK_CAPTURE',
      url,
      contentType: String(contentType || ''),
      body,
      pageUrl: location.href,
      isTopFrame: window === window.top,
      ts: Date.now(),
    });
  }

  // Passive window.fetch wrapper
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    const wrappedFetch = function maxSubFetch(input, init) {
      const reqUrl = toAbsUrl(typeof input === 'string' ? input : (input && input.url ? input.url : ''));
      const promise = origFetch.apply(this, arguments);

      try {
        if (reqUrl && !SKIP_URL_RE.test(reqUrl)) {
          promise.then(
            (res) => {
              try {
                if (!res || !res.ok || res.type === 'opaque') return;
                const finalUrl = toAbsUrl(res.url || reqUrl);
                const ct = res.headers ? res.headers.get('content-type') : '';
                const cl = res.headers ? res.headers.get('content-length') : '';
                if (!shouldInspect(finalUrl, ct, cl)) return;
                const clone = res.clone();
                clone.text().then(
                  (text) => emitCaptured(finalUrl, ct, text),
                  () => {}
                );
              } catch {
                // Ignore inspection errors
              }
            },
            () => {}
          );
        }
      } catch {
        // Never disrupt host fetch
      }

      return promise;
    };

    try {
      Object.defineProperty(wrappedFetch, 'name', { value: 'fetch' });
      window.fetch = wrappedFetch;
    } catch {
      window.fetch = wrappedFetch;
    }
  }

  // Passive XMLHttpRequest wrapper
  if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    const xhrUrls = new WeakMap();

    XMLHttpRequest.prototype.open = function maxSubXhrOpen(method, url) {
      try {
        xhrUrls.set(this, toAbsUrl(url));
      } catch {}
      return origOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function maxSubXhrSend() {
      try {
        const xhr = this;
        const openUrl = xhrUrls.get(xhr) || '';
        if (openUrl && !SKIP_URL_RE.test(openUrl)) {
          xhr.addEventListener('load', function onMaxSubLoad() {
            try {
              if (xhr.status < 200 || xhr.status >= 300) return;
              const finalUrl = toAbsUrl(xhr.responseURL || openUrl);
              const ct = xhr.getResponseHeader('content-type') || '';
              const cl = xhr.getResponseHeader('content-length') || '';
              if (!shouldInspect(finalUrl, ct, cl)) return;

              let text = '';
              const rType = xhr.responseType;
              if (!rType || rType === 'text') {
                text = xhr.responseText || '';
              } else if (rType === 'document' && xhr.response && xhr.response.documentElement) {
                text = new XMLSerializer().serializeToString(xhr.response);
              } else if (rType === 'arraybuffer' && xhr.response && xhr.response.byteLength > 0 && xhr.response.byteLength <= MAX_BODY_BYTES) {
                if (INTERESTING_URL_RE.test(finalUrl) || INTERESTING_CT_RE.test(ct) || isNflxSubtitleCandidate(finalUrl, ct)) {
                  text = new TextDecoder('utf-8').decode(new Uint8Array(xhr.response));
                }
              }

              if (text) emitCaptured(finalUrl, ct, text);
            } catch {
              // Never break host XHR
            }
          }, { once: true });
        }
      } catch {}
      return origSend.apply(this, arguments);
    };
  }

  // SPA navigation detection (keeps ?v= on YouTube so switching videos resets tracks cleanly)
  function normalizeRoute(href) {
    try {
      const u = new URL(href);
      const base = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
      if (/(?:^|\.)youtube\.com$/i.test(u.hostname) && u.searchParams.get('v')) {
        return `${base}?v=${u.searchParams.get('v')}`;
      }
      return base;
    } catch {
      return String(href || '');
    }
  }

  let lastRoute = normalizeRoute(location.href);
  function checkNav() {
    const nextRoute = normalizeRoute(location.href);
    if (nextRoute !== lastRoute) {
      lastRoute = nextRoute;
      safePost({ kind: 'MAXSUB_NAV_CHANGE', pageUrl: location.href, ts: Date.now() });
    }
  }

  for (const method of ['pushState', 'replaceState']) {
    const orig = history[method];
    if (typeof orig === 'function') {
      history[method] = function maxSubHistoryWrap() {
        const ret = orig.apply(this, arguments);
        setTimeout(checkNav, 0);
        return ret;
      };
    }
  }

  window.addEventListener('popstate', checkNav);
  window.addEventListener('hashchange', checkNav);
})();
