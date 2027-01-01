/**
 * MaxSub Subtitle Engine — Pure JavaScript (SW + Browser + Node compatible)
 *
 * Handles ONLY unencrypted subtitle formats & streaming manifests:
 * - MPEG-DASH (.mpd): multi-period, BaseURL, SegmentTimeline, SegmentTemplate, SegmentList
 * - HLS (.m3u8): master (#EXT-X-MEDIA TYPE=SUBTITLES) & media playlists
 * - WebVTT (.vtt / .webvtt): full cue parser + X-TIMESTAMP-MAP (33-bit MPEGTS wrap)
 * - TTML / SMPTE-TT / DFXP / IMSC1 (.ttml / .dfxp / .xml): styles, regions, ticks, NTSC frames
 * - Fragmented MP4 text tracks (wvtt / stpp): clear unencrypted payloads only
 *   (strictly flags sinf/enct/senc/tenc encrypted tracks — never attempts decryption)
 * - SRT (.srt) normalization, merging, dedup, SDH stripping, offset shift, tag balancing
 */
(function initMaxSubEngine(globalScope) {
  'use strict';

  const MPEGTS_FREQ = 90000;
  const MPEGTS_WRAP = 8589934592; // 2^33
  const MAX_XML_DEPTH = 128;

  const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    mdash: '—', ndash: '–', hellip: '…', lsquo: '‘', rsquo: '’',
    ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', sbquo: '‚', bdquo: '„',
    copy: '©', reg: '®', trade: '™', times: '×', divide: '÷', minus: '−',
    plusmn: '±', deg: '°', bull: '•', middot: '·', iexcl: '¡', iquest: '¿',
    euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶',
    hearts: '♥', diams: '♦', clubs: '♣', spades: '♠',
    frac12: '½', frac14: '¼', frac34: '¾',
    aacute: 'á', Aacute: 'Á', agrave: 'à', Agrave: 'À', acirc: 'â', Acirc: 'Â',
    atilde: 'ã', Atilde: 'Ã', auml: 'ä', Auml: 'Ä', aring: 'å', Aring: 'Å',
    aelig: 'æ', AElig: 'Æ', ccedil: 'ç', Ccedil: 'Ç',
    eacute: 'é', Eacute: 'É', egrave: 'è', Egrave: 'È', ecirc: 'ê', Ecirc: 'Ê', euml: 'ë', Euml: 'Ë',
    iacute: 'í', Iacute: 'Í', igrave: 'ì', Igrave: 'Ì', icirc: 'î', Icirc: 'Î', iuml: 'ï', Iuml: 'Ï',
    ntilde: 'ñ', Ntilde: 'Ñ',
    oacute: 'ó', Oacute: 'Ó', ograve: 'ò', Ograve: 'Ò', ocirc: 'ô', Ocirc: 'Ô',
    otilde: 'õ', Otilde: 'Õ', ouml: 'ö', Ouml: 'Ö', oslash: 'ø', Oslash: 'Ø',
    uacute: 'ú', Uacute: 'Ú', ugrave: 'ù', Ugrave: 'Ù', ucirc: 'û', Ucirc: 'Û', uuml: 'ü', Uuml: 'Ü',
    yacute: 'ý', Yacute: 'Ý', yuml: 'ÿ', szlig: 'ß', eth: 'ð', ETH: 'Ð', thorn: 'þ', THORN: 'Þ',
    oelig: 'œ', OElig: 'Œ', scaron: 'š', Scaron: 'Š',
    lrm: '\u200e', rlm: '\u200f', zwj: '\u200d', zwnj: '\u200c',
  };

  const LANG_FALLBACK = {
    en: 'English', 'en-us': 'English (US)', 'en-gb': 'English (UK)',
    es: 'Spanish', 'es-419': 'Spanish (Latin America)', 'es-es': 'Spanish (Spain)', 'es-mx': 'Spanish (Mexico)',
    pt: 'Portuguese', 'pt-br': 'Portuguese (Brazil)', 'pt-pt': 'Portuguese (Portugal)',
    fr: 'French', 'fr-fr': 'French (France)', 'fr-ca': 'French (Canada)',
    de: 'German', it: 'Italian', nl: 'Dutch', sv: 'Swedish', no: 'Norwegian', nb: 'Norwegian Bokmål',
    nn: 'Norwegian Nynorsk', da: 'Danish', fi: 'Finnish', is: 'Icelandic',
    pl: 'Polish', cs: 'Czech', sk: 'Slovak', hu: 'Hungarian', ro: 'Romanian', bg: 'Bulgarian',
    hr: 'Croatian', sr: 'Serbian', sl: 'Slovenian', uk: 'Ukrainian', ru: 'Russian',
    el: 'Greek', tr: 'Turkish', he: 'Hebrew', ar: 'Arabic', fa: 'Persian',
    hi: 'Hindi', bn: 'Bengali', ta: 'Tamil', te: 'Telugu', si: 'Sinhala', 'si-lk': 'Sinhala',
    th: 'Thai', vi: 'Vietnamese', id: 'Indonesian', ms: 'Malay', fil: 'Filipino', tl: 'Tagalog',
    ja: 'Japanese', ko: 'Korean',
    zh: 'Chinese', 'zh-hans': 'Chinese (Simplified)', 'zh-hant': 'Chinese (Traditional)',
    'zh-cn': 'Chinese (Simplified)', 'zh-tw': 'Chinese (Traditional)', 'zh-hk': 'Chinese (Hong Kong)',
    und: 'Unknown',
  };

  const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

  /* ------------------------------------------------------------------------
   * 1. Decoding, Encoding & Entity Utilities
   * ---------------------------------------------------------------------- */

  function decodeBuffer(buffer) {
    if (!buffer) return { text: '', encoding: 'UTF-8' };
    const bytes = buffer instanceof Uint8Array
      ? buffer
      : new Uint8Array(buffer instanceof ArrayBuffer ? buffer : buffer.buffer || buffer);

    if (bytes.length === 0) return { text: '', encoding: 'UTF-8' };

    if (bytes.length >= 2) {
      if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'UTF-16LE' };
      }
      if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'UTF-16BE' };
      }
    }
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'UTF-8 BOM' };
    }

    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'UTF-8' };
    } catch {
      try {
        return { text: new TextDecoder('windows-1252').decode(bytes), encoding: 'Windows-1252' };
      } catch {
        return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'UTF-8' };
      }
    }
  }

  function toBase64Utf8(str) {
    const bytes = new TextEncoder().encode(String(str || ''));
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  function decodeEntities(str) {
    if (!str || str.indexOf('&') === -1) return String(str || '');
    return String(str).replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (full, body) => {
      if (body[0] === '#') {
        const isHex = body[1] === 'x' || body[1] === 'X';
        const code = parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
        if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return full;
          }
        }
        return full;
      }
      if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body)) {
        return NAMED_ENTITIES[body];
      }
      const lower = body.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)) {
        return NAMED_ENTITIES[lower];
      }
      return full;
    });
  }

  function stripControlChars(str) {
    // Keep \n (0x0A) and \t (0x09); strip illegal C0 controls and lone null/bell chars
    return String(str || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  }

  function normalizeNewlines(str) {
    return String(str || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }

  function resolveUrl(rel, base) {
    const raw = String(rel || '').trim();
    if (!raw) return '';
    try {
      const resolved = base ? new URL(raw, base).href : new URL(raw).href;
      if (!/^https?:/i.test(resolved)) return '';
      return resolved;
    } catch {
      return '';
    }
  }

  function isHttpUrl(url) {
    try {
      const u = new URL(String(url || ''));
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  }

  /* ------------------------------------------------------------------------
   * 2. Timestamp & ISO Duration Helpers
   * ---------------------------------------------------------------------- */

  function parseTimestamp(raw) {
    if (raw === null || raw === undefined) return NaN;
    const clean = String(raw).trim().replace(',', '.');
    if (!clean) return NaN;

    const parts = clean.split(':');
    let hours = 0;
    let minutes = 0;
    let secPart = '0';

    if (parts.length === 3) {
      if (!/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return NaN;
      hours = parseInt(parts[0], 10);
      minutes = parseInt(parts[1], 10);
      secPart = parts[2];
    } else if (parts.length === 2) {
      if (!/^\d+$/.test(parts[0])) return NaN;
      minutes = parseInt(parts[0], 10);
      secPart = parts[1];
    } else {
      return NaN;
    }

    const secPieces = secPart.split('.');
    if (secPieces.length > 2 || !/^\d+$/.test(secPieces[0])) return NaN;
    const seconds = parseInt(secPieces[0], 10);
    let ms = 0;
    if (secPieces.length === 2) {
      if (!/^\d+$/.test(secPieces[1])) return NaN;
      const frac = secPieces[1];
      if (frac.length <= 3) {
        ms = parseInt(frac.padEnd(3, '0'), 10);
      } else {
        ms = Math.round(parseFloat('0.' + frac) * 1000);
      }
    }

    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds) || !Number.isFinite(ms)) {
      return NaN;
    }
    return ((hours * 3600 + minutes * 60 + seconds) * 1000) + ms;
  }

  function formatTimeBase(ms, sep) {
    const safe = Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0));
    const totalSec = Math.floor(safe / 1000);
    const milli = safe % 1000;
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    return (
      String(hours).padStart(2, '0') + ':' +
      String(minutes).padStart(2, '0') + ':' +
      String(seconds).padStart(2, '0') + sep +
      String(milli).padStart(3, '0')
    );
  }

  function formatSrtTime(ms) {
    return formatTimeBase(ms, ',');
  }

  function formatVttTime(ms) {
    return formatTimeBase(ms, '.');
  }

  function formatDurationLabel(ms) {
    const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function parseIsoDuration(raw) {
    if (!raw || typeof raw !== 'string') return NaN;
    const m = /^\s*P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?\s*$/i.exec(raw);
    if (!m) return NaN;
    const hasAny = m.slice(1).some((v) => v !== undefined);
    if (!hasAny) return NaN;
    const years = parseFloat(m[1] || '0');
    const months = parseFloat(m[2] || '0');
    const days = parseFloat(m[3] || '0');
    const hours = parseFloat(m[4] || '0');
    const mins = parseFloat(m[5] || '0');
    const secs = parseFloat(m[6] || '0');
    const totalSec = years * 365 * 86400 + months * 30 * 86400 + days * 86400 + hours * 3600 + mins * 60 + secs;
    return totalSec * 1000;
  }

  /* ------------------------------------------------------------------------
   * 3. Zero-Dependency Pure-JS XML Parser
   * ---------------------------------------------------------------------- */

  function localTagName(tag) {
    const idx = tag.indexOf(':');
    return idx === -1 ? tag : tag.slice(idx + 1);
  }

  function parseXmlAttributes(attrStr) {
    const attrs = Object.create(null);
    const len = attrStr.length;
    let i = 0;

    while (i < len) {
      while (i < len && /\s/.test(attrStr[i])) i++;
      if (i >= len) break;

      const nameStart = i;
      while (i < len && !/[\s=/>]/.test(attrStr[i])) i++;
      const name = attrStr.slice(nameStart, i);
      if (!name) {
        i++;
        continue;
      }

      while (i < len && /\s/.test(attrStr[i])) i++;
      if (attrStr[i] !== '=') {
        attrs[name] = '';
        continue;
      }
      i++; // skip '='
      while (i < len && /\s/.test(attrStr[i])) i++;

      let val = '';
      if (attrStr[i] === '"' || attrStr[i] === "'") {
        const quote = attrStr[i++];
        const valStart = i;
        while (i < len && attrStr[i] !== quote) i++;
        val = attrStr.slice(valStart, i);
        if (i < len) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s/>]/.test(attrStr[i])) i++;
        val = attrStr.slice(valStart, i);
      }

      attrs[name] = decodeEntities(val);
    }

    return attrs;
  }

  function getAttr(node, name) {
    if (!node || !node.attrs) return undefined;
    if (Object.prototype.hasOwnProperty.call(node.attrs, name)) return node.attrs[name];
    const targetLocal = localTagName(name);
    for (const k of Object.keys(node.attrs)) {
      if (localTagName(k) === targetLocal) return node.attrs[k];
    }
    return undefined;
  }

  function getAttrExact(node, name) {
    if (!node || !node.attrs) return undefined;
    return Object.prototype.hasOwnProperty.call(node.attrs, name) ? node.attrs[name] : undefined;
  }

  function parseXml(input) {
    const src = normalizeNewlines(input);
    const len = src.length;
    const root = { type: 'root', tag: '#root', local: '#root', attrs: Object.create(null), children: [] };
    const stack = [root];
    let i = 0;

    while (i < len) {
      const lt = src.indexOf('<', i);
      if (lt === -1) {
        if (i < len) {
          const text = decodeEntities(src.slice(i));
          stack[stack.length - 1].children.push({ type: 'text', text });
        }
        break;
      }

      if (lt > i) {
        const text = decodeEntities(src.slice(i, lt));
        stack[stack.length - 1].children.push({ type: 'text', text });
      }

      // Comment <!-- ... -->
      if (src.startsWith('<!--', lt)) {
        const end = src.indexOf('-->', lt + 4);
        i = end === -1 ? len : end + 3;
        continue;
      }

      // CDATA <![CDATA[ ... ]]>
      if (src.startsWith('<![CDATA[', lt)) {
        const end = src.indexOf(']]>', lt + 9);
        const cdata = src.slice(lt + 9, end === -1 ? len : end);
        stack[stack.length - 1].children.push({ type: 'text', text: cdata, cdata: true });
        i = end === -1 ? len : end + 3;
        continue;
      }

      // Processing instruction <? ... ?>
      if (src.startsWith('<?', lt)) {
        const end = src.indexOf('?>', lt + 2);
        i = end === -1 ? len : end + 2;
        continue;
      }

      // DOCTYPE / declaration <! ... >
      if (src.startsWith('<!', lt)) {
        let depth = 1;
        let j = lt + 2;
        while (j < len && depth > 0) {
          if (src[j] === '<') depth++;
          else if (src[j] === '>') depth--;
          j++;
        }
        i = j;
        continue;
      }

      // Closing tag </tag>
      if (src[lt + 1] === '/') {
        const gt = src.indexOf('>', lt + 2);
        if (gt === -1) break;
        const closeTag = src.slice(lt + 2, gt).trim();
        const closeLocal = localTagName(closeTag).toLowerCase();
        // Unwind to nearest matching open tag (handles minor malformed XML gracefully)
        for (let s = stack.length - 1; s >= 1; s--) {
          if (stack[s].tag === closeTag || stack[s].local.toLowerCase() === closeLocal) {
            stack.length = s;
            break;
          }
        }
        i = gt + 1;
        continue;
      }

      // Opening or self-closing tag (quote-aware '>' scan!)
      let j = lt + 1;
      let quote = '';
      while (j < len) {
        const ch = src[j];
        if (quote) {
          if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '>') {
          break;
        }
        j++;
      }
      if (j >= len) break;

      const rawTagBody = src.slice(lt + 1, j);
      const isSelfClosing = /\/\s*$/.test(rawTagBody);
      const trimmedBody = isSelfClosing ? rawTagBody.replace(/\/\s*$/, '') : rawTagBody;
      const spaceIdx = trimmedBody.search(/\s/);
      const tagName = spaceIdx === -1 ? trimmedBody.trim() : trimmedBody.slice(0, spaceIdx).trim();

      if (!tagName || !/^[A-Za-z_][\w.:-]*$/.test(tagName)) {
        // Treat stray '<' (like mathematical "x < 5") as literal text
        stack[stack.length - 1].children.push({ type: 'text', text: '<' });
        i = lt + 1;
        continue;
      }

      const attrStr = spaceIdx === -1 ? '' : trimmedBody.slice(spaceIdx + 1);
      const node = {
        type: 'el',
        tag: tagName,
        local: localTagName(tagName),
        attrs: parseXmlAttributes(attrStr),
        children: [],
      };

      stack[stack.length - 1].children.push(node);
      if (!isSelfClosing && stack.length < MAX_XML_DEPTH) {
        stack.push(node);
      }
      i = j + 1;
    }

    return root;
  }

  function findChildren(node, localName) {
    if (!node || !node.children) return [];
    const target = localName.toLowerCase();
    return node.children.filter((c) => c.type === 'el' && c.local.toLowerCase() === target);
  }

  function findChild(node, localName) {
    if (!node || !node.children) return null;
    const target = localName.toLowerCase();
    return node.children.find((c) => c.type === 'el' && c.local.toLowerCase() === target) || null;
  }

  function getTextContent(node) {
    if (!node || !node.children) return '';
    let out = '';
    for (const c of node.children) {
      if (c.type === 'text') out += c.text;
      else if (c.type === 'el') out += getTextContent(c);
    }
    return out;
  }

  /* ------------------------------------------------------------------------
   * 4. Format Tag Balancing & SDH Cleaning
   * ---------------------------------------------------------------------- */

  function balanceFormattingTags(rawText) {
    const tokenRe = /(<\/?(?:i|b|u)>)/gi;
    const parts = String(rawText || '').split(tokenRe);
    const openStack = [];
    const out = [];

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      if (i % 2 === 1) {
        const lower = part.toLowerCase();
        const isClose = lower[1] === '/';
        const tag = isClose ? lower[2] : lower[1];
        if (!isClose) {
          if (!openStack.includes(tag)) {
            openStack.push(tag);
            out.push(`<${tag}>`);
          }
        } else {
          const idx = openStack.lastIndexOf(tag);
          if (idx !== -1) {
            // Close nested tags cleanly, close target, re-open inner tags
            const reopen = [];
            while (openStack.length - 1 > idx) {
              const inner = openStack.pop();
              out.push(`</${inner}>`);
              reopen.unshift(inner);
            }
            openStack.pop();
            out.push(`</${tag}>`);
            for (const inner of reopen) {
              openStack.push(inner);
              out.push(`<${inner}>`);
            }
          }
        }
      } else {
        out.push(part);
      }
    }

    while (openStack.length > 0) {
      out.push(`</${openStack.pop()}>`);
    }

    // Remove empty formatting pairs like <i></i> or <i>   </i>
    let result = out.join('');
    let prev = '';
    while (prev !== result) {
      prev = result;
      result = result.replace(/<(i|b|u)>([\s]*)<\/\1>/gi, '$2');
    }
    return result;
  }

  function cleanSdhText(text) {
    const lines = String(text || '').split('\n');
    const kept = [];

    for (let rawLine of lines) {
      let line = rawLine;
      // Remove bracketed sound descriptions [sighs], [music playing], [DOOR SLAMS]
      line = line.replace(/\[[^\]]*\]/g, '');
      // Check standalone sound descriptor parentheses at line boundaries or typical ALL-CAPS/lowercase stage directions
      line = line.replace(/^\s*\([^)]{1,60}\)\s*$/g, '');
      line = line.replace(/\((?:sighs?|laughs?|chuckles?|gasps?|groans?|sobs?|crying|panting|screaming|whispering|music[^)]*|applause|cheering|coughing|coughs?|sneezes?|snorts?|sniffs?|grunts?|moans?|yells?|shouts?|scoffs?|screams?|murmurs?|mumbles?|hums?|singing|bell[^)]*|phone[^)]*|door[^)]*|gunshot[^)]*|explosion[^)]*|thunder|wind|rain|silence|indistinct[^)]*|inaudible|overlapping|speaking[^)]*|in [a-z ]+|on (?:tv|radio|phone|speaker)|[A-Z0-9 ,.!?'&-]{2,40})\)/gi, '');
      // Remove musical-note-only lines or lines wrapped in ♪ ... ♪ (lyrics/music cues)
      if (/^[♪♫♬\s<>ibu/.,!?-]+$/i.test(line) || /^\s*(?:<[^>]+>\s*)*[♪♫♬].*[♪♫♬](?:\s*<[^>]+>)*\s*$/i.test(line)) {
        continue;
      }
      // Remove leading ALL-CAPS or Title-Case speaker label like "VERNON:", "- SARAH:", "Aunt Petunia:"
      line = line.replace(
        /^([ \t]*-[ \t]*)?(?:[A-Z][A-Z0-9 .'"-]{1,22}|(?:[A-Z][a-z]+(?:[ \t]+[A-Z][a-z]+){0,2})):[ \t]+(?=[A-Za-z"'[(♪—-])/,
        (_, dash) => (dash ? '- ' : '')
      );
      line = line.replace(/[ \t]{2,}/g, ' ').trim();

      // Remove empty inline tags left behind after stripping brackets
      line = line.replace(/<(i|b|u)>\s*<\/\1>/gi, '').trim();
      // Drop lone leading hyphen if nothing remains after it
      if (/^[-–—]\s*$/.test(line)) continue;
      if (line) kept.push(line);
    }

    // If stripping left a single dangling "- dialogue" line, remove lone dash
    if (kept.length === 1) {
      kept[0] = kept[0].replace(/^[-–—]\s+/, '').trim();
    }

    return kept.join('\n').trim();
  }

  function sanitizeCueText(text) {
    const cleaned = stripControlChars(normalizeNewlines(text))
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/g, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return balanceFormattingTags(cleaned);
  }

  /* ------------------------------------------------------------------------
   * 5. WebVTT & SRT Parser
   * ---------------------------------------------------------------------- */

  const VTT_TIME_RE = /^\s*((?:\d{1,4}:)?\d{1,2}:\d{2}[,.]\d{1,6})\s*-->\s*((?:\d{1,4}:)?\d{1,2}:\d{2}[,.]\d{1,6})(?:\s+.*)?$/;
  const TIMESTAMP_MAP_RE = /X-TIMESTAMP-MAP\s*=\s*([^\n]+)/i;

  function parseXTimestampMap(text) {
    const m = TIMESTAMP_MAP_RE.exec(text);
    if (!m) return null;
    const body = m[1];
    const localM = /LOCAL\s*:\s*([0-9:.]+)/i.exec(body);
    const mpegM = /MPEGTS\s*:\s*(\d+)/i.exec(body);
    if (!localM || !mpegM) return null;
    const localMs = parseTimestamp(localM[1]);
    const mpegTs = Number(mpegM[1]);
    if (!Number.isFinite(localMs) || !Number.isFinite(mpegTs)) return null;
    return { localMs, mpegTs };
  }

  function mpegTsDeltaMs(currentTs, baseTs) {
    let diff = currentTs - baseTs;
    // Handle 33-bit 90kHz MPEGTS wrap-around (2^33 ticks ≈ 26.5 hours)
    const halfWrap = MPEGTS_WRAP / 2;
    if (diff < -halfWrap) diff += MPEGTS_WRAP;
    else if (diff > halfWrap) diff -= MPEGTS_WRAP;
    return (diff / MPEGTS_FREQ) * 1000;
  }

  function convertVttInlineTags(raw) {
    let s = String(raw || '');
    // Strip inline karaoke / word timestamps <00:00:01.000>
    s = s.replace(/<(?:\d{1,4}:)?\d{1,2}:\d{2}\.\d{1,6}>/g, '');
    // Handle <c.italic.bold>...</c> classes cleanly using tag stack
    const tokenRe = /(<\/?(?:i|b|u|c|v|lang|ruby|rt|font)(?:[.\s][^>]*)?>)/gi;
    const parts = s.split(tokenRe);
    const classStack = [];
    const out = [];

    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p) continue;
      if (i % 2 === 1) {
        const lower = p.toLowerCase();
        if (/^<(i|b|u)>$/.test(lower) || /^<\/(i|b|u)>$/.test(lower)) {
          out.push(lower);
        } else if (/^<c[.\s>]/i.test(p)) {
          const classes = [];
          const classMatch = /^<c\.([^\s>]+)/i.exec(p);
          if (classMatch) {
            const cls = classMatch[1].toLowerCase().split('.');
            if (cls.some((c) => c === 'italic' || c === 'i' || c === 'it')) classes.push('i');
            if (cls.some((c) => c === 'bold' || c === 'b' || c === 'strong')) classes.push('b');
            if (cls.some((c) => c === 'underline' || c === 'u')) classes.push('u');
          }
          classStack.push(classes);
          for (const t of classes) out.push(`<${t}>`);
        } else if (/^<\/c>$/i.test(p)) {
          const popped = classStack.pop() || [];
          for (let k = popped.length - 1; k >= 0; k--) out.push(`</${popped[k]}>`);
        }
        // Other WebVTT tags (<v>, <lang>, <font>, <ruby>, <rt>) are stripped cleanly
      } else {
        out.push(decodeEntities(p));
      }
    }

    while (classStack.length > 0) {
      const popped = classStack.pop() || [];
      for (let k = popped.length - 1; k >= 0; k--) out.push(`</${popped[k]}>`);
    }

    // Remove stray unknown tags (but keep <i>,<b>,<u>)
    return out.join('').replace(/<\/?(?!(?:i|b|u)\b)[a-z][a-z0-9-]*[^>]*>/gi, '');
  }

  function parseWebVtt(rawInput, options) {
    const opts = options || {};
    const normalized = normalizeNewlines(rawInput);
    if (!normalized.trim()) return { format: 'VTT', cues: [], timestampMap: null };

    const isVtt = /^\s*WEBVTT(?:\s|$|[-–—])/i.test(normalized);
    const tsMap = isVtt ? parseXTimestampMap(normalized) : null;

    let shiftMs = Number.isFinite(opts.offsetMs) ? opts.offsetMs : 0;
    if (tsMap && opts.baseMpegTs !== undefined && opts.baseMpegTs !== null && Number.isFinite(opts.baseMpegTs)) {
      shiftMs += mpegTsDeltaMs(tsMap.mpegTs, opts.baseMpegTs) - tsMap.localMs;
    }

    // Split into blank-line-separated blocks, carefully preserving multiline cues
    const blocks = normalized.split(/\n(?:[ \t]*\n)+/);
    const cues = [];

    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      const trimmed = block.trim();
      if (!trimmed) continue;

      if (isVtt && i === 0 && /^WEBVTT(?:\s|$|[-–—])/i.test(trimmed)) {
        // Sometimes malformed HLS VTT omits blank line after header; check if a cue arrow follows
        const hdrLines = trimmed.split('\n');
        const arrowIdx = hdrLines.findIndex((l) => VTT_TIME_RE.test(l));
        if (arrowIdx === -1) continue;
        // Parse embedded cue lines below header
        const m = VTT_TIME_RE.exec(hdrLines[arrowIdx]);
        if (m) {
          const start = parseTimestamp(m[1]) + shiftMs;
          const end = parseTimestamp(m[2]) + shiftMs;
          const text = sanitizeCueText(convertVttInlineTags(hdrLines.slice(arrowIdx + 1).join('\n')));
          if (Number.isFinite(start) && Number.isFinite(end) && end > start && text) {
            cues.push({ start, end, text });
          }
        }
        continue;
      }

      const lines = trimmed.split('\n');
      if (isVtt && /^(?:NOTE(?:\s|$)|STYLE(?:\s|$)|REGION(?:\s|$))/i.test(lines[0] || '')) {
        continue;
      }

      let timeLineIdx = -1;
      let match = null;
      for (let j = 0; j < Math.min(lines.length, 3); j++) {
        const m = VTT_TIME_RE.exec(lines[j]);
        if (m) {
          timeLineIdx = j;
          match = m;
          break;
        }
      }
      if (!match || timeLineIdx === -1) continue;

      const start = parseTimestamp(match[1]) + shiftMs;
      const end = parseTimestamp(match[2]) + shiftMs;
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

      const rawText = lines.slice(timeLineIdx + 1).join('\n');
      const text = sanitizeCueText(convertVttInlineTags(rawText));
      if (!text) continue;

      cues.push({ start, end, text });
    }

    return {
      format: isVtt ? 'VTT' : 'SRT',
      cues,
      timestampMap: tsMap,
    };
  }

  /* ------------------------------------------------------------------------
   * 6. TTML / SMPTE-TT / DFXP / IMSC1 Parser
   * ---------------------------------------------------------------------- */

  function parseTtmlTime(raw, ctx) {
    if (!raw || typeof raw !== 'string') return NaN;
    const s = raw.trim();
    if (!s) return NaN;

    // Offset time expression: 12.5s, 250ms, 1.5m, 1h, 120f, 5000000t
    const offM = /^(\d+(?:\.\d+)?)(h|m|s|ms|f|t)$/i.exec(s);
    if (offM) {
      const val = parseFloat(offM[1]);
      const unit = offM[2].toLowerCase();
      if (!Number.isFinite(val)) return NaN;
      switch (unit) {
        case 'h': return val * 3600000;
        case 'm': return val * 60000;
        case 's': return val * 1000;
        case 'ms': return val;
        case 'f': return (val / ctx.effectiveFrameRate) * 1000;
        case 't': return (val / ctx.tickRate) * 1000;
        default: return NaN;
      }
    }

    // Clock time with frames: HH:MM:SS:FF or HH:MM:SS:FF.SF
    const frameM = /^(\d{1,4}):(\d{1,2}):(\d{1,2}):(\d{1,3})(?:\.(\d+))?$/.exec(s);
    if (frameM) {
      const h = parseInt(frameM[1], 10);
      const m = parseInt(frameM[2], 10);
      const sec = parseInt(frameM[3], 10);
      const frames = parseInt(frameM[4], 10);
      const subFrames = frameM[5] ? parseInt(frameM[5], 10) : 0;
      const totalSec = h * 3600 + m * 60 + sec + (frames + subFrames / ctx.subFrameRate) / ctx.effectiveFrameRate;
      return totalSec * 1000;
    }

    // Standard clock time: HH:MM:SS.mmm
    return parseTimestamp(s);
  }

  function extractTtmlStyleProps(node) {
    const props = {};
    const fs = getAttr(node, 'fontStyle');
    if (fs !== undefined) props.italic = fs.toLowerCase() === 'italic' || fs.toLowerCase() === 'oblique';
    const fw = getAttr(node, 'fontWeight');
    if (fw !== undefined) props.bold = fw.toLowerCase() === 'bold' || parseInt(fw, 10) >= 600;
    const td = getAttr(node, 'textDecoration');
    if (td !== undefined) {
      const low = td.toLowerCase();
      if (low.includes('nounderline')) props.underline = false;
      else if (low.includes('underline')) props.underline = true;
    }
    return props;
  }

  function parseTtml(xmlText, options) {
    const opts = options || {};
    const doc = parseXml(xmlText);
    const tt = findChild(doc, 'tt');
    if (!tt) {
      return { format: 'TTML', cues: [], imageOnly: false };
    }

    // Frame rate & tick rate context
    const rawFr = parseFloat(getAttr(tt, 'frameRate') || '30');
    const frameRate = Number.isFinite(rawFr) && rawFr > 0 ? rawFr : 30;
    const mulAttr = getAttr(tt, 'frameRateMultiplier');
    let mul = 1;
    if (mulAttr) {
      const parts = mulAttr.trim().split(/\s+/);
      if (parts.length === 2) {
        const num = parseFloat(parts[0]);
        const den = parseFloat(parts[1]);
        if (Number.isFinite(num) && Number.isFinite(den) && den > 0) mul = num / den;
      }
    }
    const rawSub = parseFloat(getAttr(tt, 'subFrameRate') || '1');
    const subFrameRate = Number.isFinite(rawSub) && rawSub > 0 ? rawSub : 1;
    const rawTick = parseFloat(getAttr(tt, 'tickRate') || '1');
    const tickRate = Number.isFinite(rawTick) && rawTick > 0 ? rawTick : 1;
    const ctx = { effectiveFrameRate: frameRate * mul, subFrameRate, tickRate };

    // Collect <styling> and <layout> styles
    const styleDefs = Object.create(null);
    const regionDefs = Object.create(null);
    const head = findChild(tt, 'head');
    let hasSmpteImage = false;

    if (head) {
      const styling = findChild(head, 'styling');
      if (styling) {
        for (const st of findChildren(styling, 'style')) {
          const id = getAttr(st, 'id');
          if (id) {
            styleDefs[id] = {
              ref: getAttrExact(st, 'style') || '',
              props: extractTtmlStyleProps(st),
            };
          }
        }
      }
      const layout = findChild(head, 'layout');
      if (layout) {
        for (const rg of findChildren(layout, 'region')) {
          const id = getAttr(rg, 'id');
          if (id) {
            regionDefs[id] = {
              ref: getAttrExact(rg, 'style') || '',
              props: extractTtmlStyleProps(rg),
            };
          }
        }
      }
      const meta = findChild(head, 'metadata');
      if (meta && findChildren(meta, 'image').length > 0) {
        hasSmpteImage = true;
      }
    }

    function resolveStyleChain(styleIds, visited) {
      let result = {};
      if (!styleIds) return result;
      const seen = visited || new Set();
      for (const id of styleIds.trim().split(/\s+/)) {
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const def = styleDefs[id];
        if (!def) continue;
        if (def.ref) result = { ...result, ...resolveStyleChain(def.ref, seen) };
        result = { ...result, ...def.props };
      }
      return result;
    }

    function resolveNodeStyle(node, inherited) {
      let s = { ...inherited };
      const regId = getAttrExact(node, 'region');
      if (regId && regionDefs[regId]) {
        const reg = regionDefs[regId];
        s = { ...s, ...resolveStyleChain(reg.ref), ...reg.props };
      }
      const styleRef = getAttrExact(node, 'style');
      if (styleRef) {
        s = { ...s, ...resolveStyleChain(styleRef) };
      }
      s = { ...s, ...extractTtmlStyleProps(node) };
      return s;
    }

    const rootPreserve = (getAttr(tt, 'space') || '').toLowerCase() === 'preserve';
    const baseOffsetMs = Number.isFinite(opts.offsetMs) ? opts.offsetMs : 0;
    const cues = [];

    function renderNodeText(node, style, preserveSpace) {
      let out = '';
      const nodeSpace = getAttr(node, 'space');
      const localPreserve = nodeSpace ? nodeSpace.toLowerCase() === 'preserve' : preserveSpace;

      for (const child of node.children) {
        if (child.type === 'text') {
          const t = localPreserve
            ? child.text
            : child.text.replace(/[ \t\n]+/g, ' ');
          out += t;
        } else if (child.type === 'el') {
          const loc = child.local.toLowerCase();
          if (loc === 'br') {
            out += '\n';
          } else if (loc === 'metadata' || loc === 'set') {
            continue;
          } else if (loc === 'span') {
            const childStyle = resolveNodeStyle(child, style);
            let inner = renderNodeText(child, childStyle, localPreserve);
            if (inner) {
              if (childStyle.italic && !style.italic) inner = `<i>${inner}</i>`;
              if (childStyle.bold && !style.bold) inner = `<b>${inner}</b>`;
              if (childStyle.underline && !style.underline) inner = `<u>${inner}</u>`;
              out += inner;
            }
          } else {
            out += renderNodeText(child, style, localPreserve);
          }
        }
      }

      return out;
    }

    function walkTimeContainer(node, parentOffsetMs, parentEndMs, inheritedStyle, preserveSpace) {
      const nodeSpace = getAttr(node, 'space');
      const localPreserve = nodeSpace ? nodeSpace.toLowerCase() === 'preserve' : preserveSpace;
      const nodeStyle = resolveNodeStyle(node, inheritedStyle);
      const loc = node.local.toLowerCase();

      if (loc === 'metadata' || loc === 'head' || loc === 'styling' || loc === 'layout') return;

      const beginAttr = getAttrExact(node, 'begin');
      const endAttr = getAttrExact(node, 'end');
      const durAttr = getAttrExact(node, 'dur');

      const relBegin = beginAttr !== undefined ? parseTtmlTime(beginAttr, ctx) : NaN;
      const relEnd = endAttr !== undefined ? parseTtmlTime(endAttr, ctx) : NaN;
      const relDur = durAttr !== undefined ? parseTtmlTime(durAttr, ctx) : NaN;

      const absBegin = Number.isFinite(relBegin) ? parentOffsetMs + relBegin : parentOffsetMs;
      let absEnd = Number.isFinite(relEnd)
        ? parentOffsetMs + relEnd
        : (Number.isFinite(relDur) ? absBegin + relDur : parentEndMs);

      if (loc === 'p') {
        if (getAttr(node, 'backgroundImage')) hasSmpteImage = true;
        // Skip <p> only if it literally has no timing at all
        if (!Number.isFinite(relBegin) && !Number.isFinite(relEnd) && !Number.isFinite(relDur) && !Number.isFinite(parentEndMs)) {
          return;
        }
        const finalStart = absBegin + baseOffsetMs;
        const finalEnd = absEnd + baseOffsetMs;
        if (!Number.isFinite(finalStart) || !Number.isFinite(finalEnd) || finalEnd <= finalStart) {
          return;
        }

        let text = renderNodeText(node, nodeStyle, localPreserve);
        if (!localPreserve) {
          text = text
            .split('\n')
            .map((line) => line.replace(/[ \t]+/g, ' ').trim())
            .join('\n')
            .trim();
        }
        if (nodeStyle.italic && text) text = `<i>${text}</i>`;
        if (nodeStyle.bold && text) text = `<b>${text}</b>`;
        if (nodeStyle.underline && text) text = `<u>${text}</u>`;

        text = sanitizeCueText(text);
        if (text) {
          cues.push({ start: finalStart, end: finalEnd, text });
        }
        return;
      }

      for (const child of node.children) {
        if (child.type === 'el') {
          walkTimeContainer(child, absBegin, absEnd, nodeStyle, localPreserve);
        }
      }
    }

    const body = findChild(tt, 'body');
    if (body) {
      walkTimeContainer(body, 0, NaN, { italic: false, bold: false, underline: false }, rootPreserve);
    }

    return {
      format: 'TTML',
      cues,
      imageOnly: cues.length === 0 && hasSmpteImage,
    };
  }

  /* ------------------------------------------------------------------------
   * 7. Fragmented MP4 Text Track Parser (Unencrypted wvtt & stpp ONLY)
   * ---------------------------------------------------------------------- */

  function readAscii(bytes, offset, len) {
    let s = '';
    for (let i = 0; i < len && offset + i < bytes.length; i++) {
      s += String.fromCharCode(bytes[offset + i]);
    }
    return s;
  }

  function readUint64(dv, offset) {
    const hi = dv.getUint32(offset, false);
    const lo = dv.getUint32(offset + 4, false);
    return hi * 4294967296 + lo;
  }

  function parseBoxes(bytes, dv, start, end) {
    const boxes = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = dv.getUint32(pos, false);
      const type = readAscii(bytes, pos + 4, 4);
      let headerSize = 8;

      if (size === 1) {
        if (pos + 16 > end) break;
        size = readUint64(dv, pos + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }

      if (size < headerSize || pos + size > end) break;
      boxes.push({
        type,
        start: pos,
        dataStart: pos + headerSize,
        end: pos + size,
      });
      pos += size;
    }
    return boxes;
  }

  function findBox(boxes, type) {
    return boxes.find((b) => b.type === type) || null;
  }

  function inspectMp4Init(initBytes) {
    const dv = new DataView(initBytes.buffer, initBytes.byteOffset, initBytes.byteLength);
    const top = parseBoxes(initBytes, dv, 0, initBytes.length);
    const moov = findBox(top, 'moov');
    const info = { timescale: 1000, codec: '', encrypted: false, defaultSampleDuration: 0 };
    if (!moov) return info;

    const moovKids = parseBoxes(initBytes, dv, moov.dataStart, moov.end);
    for (const box of moovKids) {
      if (box.type === 'pssh') {
        // Note: track-level sinf/enct/senc/tenc decides whether text track itself is encrypted
        continue;
      }
      if (box.type === 'mvex') {
        const mvexKids = parseBoxes(initBytes, dv, box.dataStart, box.end);
        const trex = findBox(mvexKids, 'trex');
        if (trex && trex.dataStart + 20 <= trex.end) {
          info.defaultSampleDuration = dv.getUint32(trex.dataStart + 12, false);
        }
      }
      if (box.type === 'trak') {
        const trakKids = parseBoxes(initBytes, dv, box.dataStart, box.end);
        const mdia = findBox(trakKids, 'mdia');
        if (!mdia) continue;
        const mdiaKids = parseBoxes(initBytes, dv, mdia.dataStart, mdia.end);
        const mdhd = findBox(mdiaKids, 'mdhd');
        if (mdhd && mdhd.dataStart + 20 <= mdhd.end) {
          const ver = initBytes[mdhd.dataStart];
          if (ver === 1 && mdhd.dataStart + 24 <= mdhd.end) {
            info.timescale = dv.getUint32(mdhd.dataStart + 20, false) || 1000;
          } else {
            info.timescale = dv.getUint32(mdhd.dataStart + 12, false) || 1000;
          }
        }
        const minf = findBox(mdiaKids, 'minf');
        if (!minf) continue;
        const minfKids = parseBoxes(initBytes, dv, minf.dataStart, minf.end);
        const stbl = findBox(minfKids, 'stbl');
        if (!stbl) continue;
        const stblKids = parseBoxes(initBytes, dv, stbl.dataStart, stbl.end);
        const stsd = findBox(stblKids, 'stsd');
        if (stsd && stsd.dataStart + 8 <= stsd.end) {
          const entries = parseBoxes(initBytes, dv, stsd.dataStart + 8, stsd.end);
          for (const entry of entries) {
            if (entry.type === 'enct' || entry.type === 'encv' || entry.type === 'enca') {
              info.encrypted = true;
            }
            if (entry.type === 'wvtt' || entry.type === 'stpp') {
              info.codec = entry.type;
              // Check inside sample entry for sinf/schm encryption box
              const entryOffset = entry.type === 'wvtt' || entry.type === 'stpp' ? entry.dataStart + 8 : entry.dataStart;
              const sub = parseBoxes(initBytes, dv, entryOffset, entry.end);
              if (findBox(sub, 'sinf')) {
                info.encrypted = true;
              }
            }
          }
        }
      }
    }
    return info;
  }

  function parseMp4TextSegment(segmentBuffer, initInfoOrBuffer, options) {
    const opts = options || {};
    const bytes = segmentBuffer instanceof Uint8Array
      ? segmentBuffer
      : new Uint8Array(segmentBuffer);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    let initInfo = { timescale: 1000, codec: '', encrypted: false, defaultSampleDuration: 0 };
    if (initInfoOrBuffer instanceof Uint8Array || initInfoOrBuffer instanceof ArrayBuffer) {
      const initBytes = initInfoOrBuffer instanceof Uint8Array ? initInfoOrBuffer : new Uint8Array(initInfoOrBuffer);
      initInfo = inspectMp4Init(initBytes);
    } else if (initInfoOrBuffer && typeof initInfoOrBuffer === 'object') {
      initInfo = { ...initInfo, ...initInfoOrBuffer };
    }

    // Check inline moov inside segment itself
    const top = parseBoxes(bytes, dv, 0, bytes.length);
    if (findBox(top, 'moov')) {
      const inlineInit = inspectMp4Init(bytes);
      initInfo = {
        timescale: inlineInit.timescale || initInfo.timescale,
        codec: inlineInit.codec || initInfo.codec,
        encrypted: initInfo.encrypted || inlineInit.encrypted,
        defaultSampleDuration: inlineInit.defaultSampleDuration || initInfo.defaultSampleDuration,
      };
    }

    if (initInfo.encrypted) {
      return { format: 'MP4', cues: [], encrypted: true, initInfo };
    }

    const offsetMs = Number.isFinite(opts.offsetMs) ? opts.offsetMs : 0;
    const cues = [];
    const timescale = initInfo.timescale || 1000;

    for (let i = 0; i < top.length; i++) {
      const box = top[i];
      if (box.type !== 'moof') continue;

      const mdat = top.slice(i + 1).find((b) => b.type === 'mdat');
      if (!mdat) continue;

      const moofKids = parseBoxes(bytes, dv, box.dataStart, box.end);
      const traf = findBox(moofKids, 'traf');
      if (!traf) continue;
      const trafKids = parseBoxes(bytes, dv, traf.dataStart, traf.end);

      // Strictly detect encryption boxes inside fragment
      if (findBox(trafKids, 'senc') || findBox(trafKids, 'saiz') || findBox(trafKids, 'saio')) {
        return { format: 'MP4', cues: [], encrypted: true, initInfo };
      }

      const tfhd = findBox(trafKids, 'tfhd');
      let defaultDur = initInfo.defaultSampleDuration || 0;
      let defaultSize = 0;
      let baseDataOffset = box.start;

      if (tfhd && tfhd.dataStart + 8 <= tfhd.end) {
        const flags = ((bytes[tfhd.dataStart + 1] << 16) | (bytes[tfhd.dataStart + 2] << 8) | bytes[tfhd.dataStart + 3]);
        let cursor = tfhd.dataStart + 8;
        if ((flags & 0x000001) && cursor + 8 <= tfhd.end) {
          baseDataOffset = readUint64(dv, cursor);
          cursor += 8;
        }
        if ((flags & 0x000002) && cursor + 4 <= tfhd.end) cursor += 4;
        if ((flags & 0x000008) && cursor + 4 <= tfhd.end) {
          defaultDur = dv.getUint32(cursor, false);
          cursor += 4;
        }
        if ((flags & 0x000010) && cursor + 4 <= tfhd.end) {
          defaultSize = dv.getUint32(cursor, false);
          cursor += 4;
        }
      }

      const tfdt = findBox(trafKids, 'tfdt');
      let baseDecodeTime = 0;
      if (tfdt && tfdt.dataStart + 8 <= tfdt.end) {
        const ver = bytes[tfdt.dataStart];
        if (ver === 1 && tfdt.dataStart + 12 <= tfdt.end) {
          baseDecodeTime = readUint64(dv, tfdt.dataStart + 4);
        } else {
          baseDecodeTime = dv.getUint32(tfdt.dataStart + 4, false);
        }
      }

      const trun = findBox(trafKids, 'trun');
      const samples = [];
      let sampleDataCursor = mdat.dataStart;

      if (trun && trun.dataStart + 8 <= trun.end) {
        const ver = bytes[trun.dataStart];
        const flags = ((bytes[trun.dataStart + 1] << 16) | (bytes[trun.dataStart + 2] << 8) | bytes[trun.dataStart + 3]);
        const count = dv.getUint32(trun.dataStart + 4, false);
        let cursor = trun.dataStart + 8;

        if ((flags & 0x000001) && cursor + 4 <= trun.end) {
          const dataOffset = dv.getInt32(cursor, false);
          sampleDataCursor = baseDataOffset + dataOffset;
          if (sampleDataCursor < mdat.dataStart || sampleDataCursor > mdat.end) {
            sampleDataCursor = mdat.dataStart;
          }
          cursor += 4;
        }
        if ((flags & 0x000004) && cursor + 4 <= trun.end) cursor += 4;

        let runningTime = baseDecodeTime;
        for (let s = 0; s < count; s++) {
          let dur = defaultDur;
          let size = defaultSize;
          let cto = 0;
          if ((flags & 0x000100) && cursor + 4 <= trun.end) { dur = dv.getUint32(cursor, false); cursor += 4; }
          if ((flags & 0x000200) && cursor + 4 <= trun.end) { size = dv.getUint32(cursor, false); cursor += 4; }
          if ((flags & 0x000400) && cursor + 4 <= trun.end) { cursor += 4; }
          if ((flags & 0x000800) && cursor + 4 <= trun.end) {
            cto = ver === 0 ? dv.getUint32(cursor, false) : dv.getInt32(cursor, false);
            cursor += 4;
          }
          if (size > 0 && sampleDataCursor + size <= mdat.end) {
            samples.push({
              startMs: ((runningTime + cto) / timescale) * 1000,
              endMs: ((runningTime + cto + dur) / timescale) * 1000,
              startByte: sampleDataCursor,
              endByte: sampleDataCursor + size,
            });
            sampleDataCursor += size;
          }
          runningTime += dur;
        }
      }

      // If no trun sample entries were listed, treat whole mdat as one payload
      if (samples.length === 0 && mdat.end > mdat.dataStart) {
        samples.push({
          startMs: (baseDecodeTime / timescale) * 1000,
          endMs: NaN,
          startByte: mdat.dataStart,
          endByte: mdat.end,
        });
      }

      for (const sample of samples) {
        const payload = bytes.subarray(sample.startByte, sample.endByte);
        if (payload.length === 0) continue;

        // Detect WVTT cue boxes (vttc / vtte)
        const payloadDv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const subBoxes = parseBoxes(payload, payloadDv, 0, payload.length);
        const hasVttc = initInfo.codec === 'wvtt' || subBoxes.some((b) => b.type === 'vttc' || b.type === 'vtte');

        if (hasVttc) {
          for (const sb of subBoxes) {
            if (sb.type !== 'vttc') continue;
            const cueKids = parseBoxes(payload, payloadDv, sb.dataStart, sb.end);
            const payl = findBox(cueKids, 'payl');
            if (!payl) continue;
            const rawCue = decodeBuffer(payload.subarray(payl.dataStart, payl.end)).text;
            const text = sanitizeCueText(convertVttInlineTags(rawCue));
            if (text && Number.isFinite(sample.startMs) && Number.isFinite(sample.endMs) && sample.endMs > sample.startMs) {
              cues.push({
                start: sample.startMs + offsetMs,
                end: sample.endMs + offsetMs,
                text,
              });
            }
          }
          continue;
        }

        // Detect plain UTF-8 / UTF-16 TTML XML inside mdat (stpp)
        const decoded = decodeBuffer(payload).text;
        const ttStart = decoded.search(/<(?:[a-z0-9_-]+:)?tt[\s>]/i);
        if (ttStart !== -1) {
          const ttSlice = decoded.slice(ttStart);
          const ttEndMatch = /<\/(?:[a-z0-9_-]+:)?tt\s*>/i.exec(ttSlice);
          const cleanXml = ttEndMatch ? ttSlice.slice(0, ttEndMatch.index + ttEndMatch[0].length) : ttSlice;
          const parsed = parseTtml(cleanXml, { offsetMs });
          for (const c of parsed.cues) cues.push(c);
        } else if (/^\s*WEBVTT(?:\s|$)/i.test(decoded)) {
          const parsed = parseWebVtt(decoded, { offsetMs });
          for (const c of parsed.cues) cues.push(c);
        }
      }
    }

    return { format: initInfo.codec || 'MP4', cues, encrypted: false, initInfo };
  }

  /* ------------------------------------------------------------------------
   * 8. MPEG-DASH MPD Parser & Segment Template Expander
   * ---------------------------------------------------------------------- */

  function isTextAdaptationSet(asNode) {
    const contentType = (getAttr(asNode, 'contentType') || '').toLowerCase();
    const mimeType = (getAttr(asNode, 'mimeType') || '').toLowerCase();
    const codecs = (getAttr(asNode, 'codecs') || '').toLowerCase();

    if (contentType === 'text') return true;
    if (mimeType.startsWith('text/')) return true;
    if (mimeType.includes('ttml') || mimeType.includes('dfxp') || mimeType.includes('vtt') || mimeType.includes('srt')) return true;
    if (codecs.includes('wvtt') || codecs.includes('stpp') || codecs.includes('ttml') || codecs.includes('c608') || codecs.includes('c708')) return true;

    const roles = findChildren(asNode, 'Role').map((r) => (getAttr(r, 'value') || '').toLowerCase());
    if (roles.some((r) => r === 'subtitle' || r === 'caption' || r === 'forced-subtitle' || r.includes('subtitle'))) return true;

    const reps = findChildren(asNode, 'Representation');
    for (const rep of reps) {
      const rm = (getAttr(rep, 'mimeType') || '').toLowerCase();
      const rc = (getAttr(rep, 'codecs') || '').toLowerCase();
      if (rm.startsWith('text/') || rm.includes('ttml') || rm.includes('vtt') || rm.includes('dfxp') || rm.includes('srt') || rc.includes('wvtt') || rc.includes('stpp') || rc.includes('ttml')) {
        return true;
      }
      const bu = findChild(rep, 'BaseURL');
      const buText = bu ? getTextContent(bu).trim().toLowerCase().split('?')[0] : '';
      if (/\.(?:vtt|webvtt|ttml2?|dfxp|srt)$/.test(buText)) return true;
    }
    return false;
  }

  function detectSubtitleFormatFromMeta(mimeType, codecs, sampleUrl) {
    const m = (mimeType || '').toLowerCase();
    const c = (codecs || '').toLowerCase();
    const u = (sampleUrl || '').toLowerCase().split('?')[0];
    if (m.includes('vtt') || c.includes('wvtt') || u.endsWith('.vtt') || u.endsWith('.webvtt')) return 'VTT';
    if (m.includes('ttml') || m.includes('dfxp') || c.includes('stpp') || c.includes('ttml') || u.endsWith('.ttml') || u.endsWith('.dfxp') || u.endsWith('.xml')) return 'TTML';
    if (u.endsWith('.srt')) return 'SRT';
    if (m.includes('mp4') || u.endsWith('.m4s') || u.endsWith('.mp4')) return 'MP4';
    return 'TEXT';
  }

  function extractBaseUrl(node, fallbackBase) {
    const baseNode = findChild(node, 'BaseURL');
    if (!baseNode) return fallbackBase || '';
    const raw = getTextContent(baseNode).trim();
    if (!raw) return fallbackBase || '';
    return resolveUrl(raw, fallbackBase) || fallbackBase || '';
  }

  function parseSegmentTemplateSpec(templateNode, baseUrl, repId, bandwidth, periodStartMs, periodDurationMs) {
    const media = getAttrExact(templateNode, 'media') || '';
    const initialization = getAttrExact(templateNode, 'initialization') || '';
    const timescale = parseFloat(getAttrExact(templateNode, 'timescale') || '1') || 1;
    const startNumber = parseInt(getAttrExact(templateNode, 'startNumber') || '1', 10);
    const presentationTimeOffset = parseFloat(getAttrExact(templateNode, 'presentationTimeOffset') || '0') || 0;
    const duration = parseFloat(getAttrExact(templateNode, 'duration') || '0') || 0;

    const timelineNode = findChild(templateNode, 'SegmentTimeline');
    if (timelineNode) {
      const timeline = [];
      let prevEnd = 0;
      for (const s of findChildren(timelineNode, 'S')) {
        const tAttr = getAttrExact(s, 't');
        const dAttr = getAttrExact(s, 'd');
        const rAttr = getAttrExact(s, 'r');
        const d = parseFloat(dAttr || '0');
        if (!Number.isFinite(d) || d <= 0) continue;
        const t = tAttr !== undefined ? parseFloat(tAttr) : prevEnd;
        const r = rAttr !== undefined ? parseInt(rAttr, 10) : 0;
        if (!Number.isFinite(t)) continue;
        timeline.push([t, d, Number.isFinite(r) ? r : 0]);
        if (r >= 0) prevEnd = t + d * (r + 1);
      }
      if (timeline.length > 0 && media) {
        return {
          mode: 'segmentTemplateTimeline',
          baseUrl,
          media,
          initialization,
          timescale,
          startNumber: Number.isFinite(startNumber) ? startNumber : 1,
          presentationTimeOffset,
          representationId: repId || '',
          bandwidth: bandwidth || '',
          timeline,
          periodStartMs,
          periodDurationMs,
        };
      }
    }

    if (duration > 0 && media) {
      return {
        mode: 'segmentTemplateDuration',
        baseUrl,
        media,
        initialization,
        timescale,
        startNumber: Number.isFinite(startNumber) ? startNumber : 1,
        presentationTimeOffset,
        duration,
        representationId: repId || '',
        bandwidth: bandwidth || '',
        periodStartMs,
        periodDurationMs,
      };
    }

    return null;
  }

  function applyDashTemplate(tpl, vars) {
    return String(tpl || '').replace(/\$(?:(\$)|([A-Za-z]+)(?:%0(\d+)d)?)\$/g, (match, escaped, name, width) => {
      if (escaped) return '$';
      const val = vars[name];
      if (val === undefined || val === null) return match;
      if (width) return String(Math.floor(Number(val))).padStart(parseInt(width, 10), '0');
      return String(val);
    });
  }

  function expandDashSegments(spec) {
    const vars = {
      RepresentationID: spec.representationId || '',
      Bandwidth: spec.bandwidth || '',
    };
    const initUrl = spec.initialization
      ? resolveUrl(applyDashTemplate(spec.initialization, vars), spec.baseUrl)
      : '';
    const segments = [];
    const timescale = spec.timescale || 1;
    const pto = spec.presentationTimeOffset || 0;
    const pStart = Number.isFinite(spec.periodStartMs) ? spec.periodStartMs : 0;

    if (spec.mode === 'segmentTemplateTimeline' && Array.isArray(spec.timeline)) {
      let num = Number.isFinite(spec.startNumber) ? spec.startNumber : 1;
      for (const [tStart, d, rRaw] of spec.timeline) {
        let count = rRaw >= 0 ? rRaw + 1 : 1;
        if (rRaw < 0 && Number.isFinite(spec.periodDurationMs) && spec.periodDurationMs > 0) {
          const remainingTicks = ((spec.periodDurationMs / 1000) * timescale) - (tStart - pto);
          count = Math.max(1, Math.min(20000, Math.ceil(remainingTicks / d)));
        }
        // Guard against absurdly malformed repeat counts
        count = Math.min(count, 20000);
        for (let k = 0; k < count; k++) {
          const t = tStart + k * d;
          const url = resolveUrl(applyDashTemplate(spec.media, { ...vars, Number: num, Time: t }), spec.baseUrl);
          if (url) {
            segments.push({
              url,
              startMs: pStart + ((t - pto) / timescale) * 1000,
              durationMs: (d / timescale) * 1000,
            });
          }
          num++;
          if (segments.length >= 20000) break;
        }
        if (segments.length >= 20000) break;
      }
      return { initUrl, segments };
    }

    if (spec.mode === 'segmentTemplateDuration' && spec.duration > 0) {
      const durMs = (spec.duration / timescale) * 1000;
      const totalMs = Number.isFinite(spec.periodDurationMs) && spec.periodDurationMs > 0 ? spec.periodDurationMs : 0;
      const totalSegs = totalMs > 0 ? Math.min(20000, Math.ceil(totalMs / durMs)) : 0;
      const startNum = Number.isFinite(spec.startNumber) ? spec.startNumber : 1;
      for (let k = 0; k < totalSegs; k++) {
        const num = startNum + k;
        const t = k * spec.duration;
        const url = resolveUrl(applyDashTemplate(spec.media, { ...vars, Number: num, Time: t }), spec.baseUrl);
        if (url) {
          segments.push({ url, startMs: pStart + k * durMs, durationMs: durMs });
        }
      }
      return { initUrl, segments };
    }

    return { initUrl, segments };
  }

  function parseMpd(xmlText, manifestUrl) {
    const doc = parseXml(xmlText);
    const mpd = findChild(doc, 'MPD');
    if (!mpd) return { isMpd: false, tracks: [], periods: [] };

    const mpdBase = extractBaseUrl(mpd, manifestUrl);
    const mpdDurationMs = parseIsoDuration(getAttrExact(mpd, 'mediaPresentationDuration'));
    const periodNodes = findChildren(mpd, 'Period');

    const periods = [];
    let runningStartMs = 0;
    for (let pIdx = 0; pIdx < periodNodes.length; pIdx++) {
      const pNode = periodNodes[pIdx];
      const startAttr = parseIsoDuration(getAttrExact(pNode, 'start'));
      const durAttr = parseIsoDuration(getAttrExact(pNode, 'duration'));
      const pStart = Number.isFinite(startAttr) ? startAttr : runningStartMs;
      let pDur = Number.isFinite(durAttr) ? durAttr : NaN;
      if (!Number.isFinite(pDur) && pIdx === periodNodes.length - 1 && Number.isFinite(mpdDurationMs)) {
        pDur = Math.max(0, mpdDurationMs - pStart);
      }
      if (!Number.isFinite(pDur) && pIdx < periodNodes.length - 1) {
        const nextStart = parseIsoDuration(getAttrExact(periodNodes[pIdx + 1], 'start'));
        if (Number.isFinite(nextStart) && nextStart > pStart) {
          pDur = nextStart - pStart;
        }
      }
      periods.push({
        index: pIdx,
        id: getAttrExact(pNode, 'id') || `period-${pIdx}`,
        startMs: pStart,
        durationMs: pDur,
        node: pNode,
      });
      if (Number.isFinite(pDur)) runningStartMs = pStart + pDur;
    }

    // Identify main feature periods (filter out short bumper/pre-roll ad periods when a longer feature exists)
    const AD_PERIOD_ID_RE = /(?:^|[_-])(?:ad|ads|advert|bumper|ident|preroll|midroll|postroll|promo|slate|sponsor|interstitial)(?:$|[_-])/i;
    const maxPeriodDur = periods.reduce((m, p) => (Number.isFinite(p.durationMs) && p.durationMs > m ? p.durationMs : m), 0);
    const hasFeaturePeriod = maxPeriodDur >= 180000; // >= 3 minutes

    const contentPeriodIds = new Set();
    const contentStartByPeriod = new Map();
    let contentRunningMs = 0;

    for (const p of periods) {
      const idLooksLikeAd = AD_PERIOD_ID_RE.test(String(p.id || ''));
      const durTooTiny = hasFeaturePeriod && Number.isFinite(p.durationMs) && p.durationMs > 0 && p.durationMs <= 35000 && p.durationMs < maxPeriodDur * 0.2;
      const isAdOrBumper = hasFeaturePeriod && (idLooksLikeAd || durTooTiny);
      if (!isAdOrBumper) {
        contentPeriodIds.add(p.index);
        contentStartByPeriod.set(p.index, contentRunningMs);
        if (Number.isFinite(p.durationMs) && p.durationMs > 0) {
          contentRunningMs += p.durationMs;
        }
      }
    }

    const perPeriodTracks = [];
    for (const p of periods) {
      const isAdOrBumper = hasFeaturePeriod && !contentPeriodIds.has(p.index);
      const periodBase = extractBaseUrl(p.node, mpdBase);

      for (const asNode of findChildren(p.node, 'AdaptationSet')) {
        if (!isTextAdaptationSet(asNode)) continue;

        const asBase = extractBaseUrl(asNode, periodBase);
        const asLangRaw = getAttr(asNode, 'lang') || getAttr(asNode, 'xml:lang') || '';
        const asMime = getAttr(asNode, 'mimeType') || '';
        const asCodecs = getAttr(asNode, 'codecs') || '';
        const asTemplate = findChild(asNode, 'SegmentTemplate');
        const asList = findChild(asNode, 'SegmentList');
        const labelNode = findChild(asNode, 'Label');
        const customLabel = labelNode ? getTextContent(labelNode).trim() : '';

        const roles = findChildren(asNode, 'Role').map((r) => (getAttr(r, 'value') || '').toLowerCase());
        const access = findChildren(asNode, 'Accessibility').map((a) => (getAttr(a, 'value') || '').toLowerCase());
        const isForcedBase = roles.some((r) => r.includes('forced')) || /forced/i.test(customLabel);
        const isSdhBase = roles.some((r) => r === 'caption') || access.some((a) => a === '1' || a === '2' || a.includes('caption') || a.includes('sdh') || a.includes('hearing')) || /\b(sdh|cc|hoh)\b/i.test(customLabel);
        const isDescription = roles.some((r) => r.includes('description'));
        const asProtected = findChildren(asNode, 'ContentProtection').length > 0;

        const reps = findChildren(asNode, 'Representation');
        if (reps.length === 0) continue;

        let chosen = null;
        let chosenScore = -1;

        for (const candidateRep of reps) {
          const candId = getAttrExact(candidateRep, 'id') || '';
          const candBw = getAttrExact(candidateRep, 'bandwidth') || '';
          const candBase = extractBaseUrl(candidateRep, asBase);
          const candMime = getAttr(candidateRep, 'mimeType') || asMime;
          const candCodecs = getAttr(candidateRep, 'codecs') || asCodecs;
          const candProtected = asProtected || findChildren(candidateRep, 'ContentProtection').length > 0;
          const candTemplate = findChild(candidateRep, 'SegmentTemplate') || asTemplate;
          const candList = findChild(candidateRep, 'SegmentList') || asList;

          let candSpec = null;
          if (candTemplate) {
            candSpec = parseSegmentTemplateSpec(candTemplate, candBase, candId, candBw, p.startMs, p.durationMs);
          } else if (candList) {
            const initNode = findChild(candList, 'Initialization');
            const initUrl = initNode ? resolveUrl(getAttrExact(initNode, 'sourceURL') || '', candBase) : '';
            const segNodes = findChildren(candList, 'SegmentURL');
            const segs = segNodes
              .map((sn) => ({
                url: resolveUrl(getAttrExact(sn, 'media') || '', candBase),
                range: getAttrExact(sn, 'mediaRange') || '',
              }))
              .filter((s) => s.url);
            if (segs.length > 0) {
              candSpec = { mode: 'segmentList', baseUrl: candBase, initUrl, segments: segs, periodStartMs: p.startMs, periodDurationMs: p.durationMs };
            }
          }

          if (!candSpec && candBase && candBase !== manifestUrl) {
            candSpec = { mode: 'single', url: candBase, periodStartMs: p.startMs, periodDurationMs: p.durationMs };
          }
          if (!candSpec) continue;

          const candSample = candSpec.url || candSpec.media || (candSpec.segments && candSpec.segments[0] && candSpec.segments[0].url) || '';
          const candFmt = detectSubtitleFormatFromMeta(candMime, candCodecs, candSample);
          const candEncrypted = candProtected && /mp4/i.test(candMime);

          let score = 0;
          if (!candEncrypted) score += 100;
          if (candFmt === 'VTT') score += 30;
          else if (candFmt === 'TTML') score += 26;
          else if (candFmt === 'SRT') score += 22;
          else if (candFmt === 'TEXT') score += 12;
          else if (candFmt === 'MP4') score += 8;
          if (!/im1i|png|image/i.test(candCodecs)) score += 20;

          if (score > chosenScore) {
            chosenScore = score;
            const repLangRaw = getAttr(candidateRep, 'lang') || getAttr(candidateRep, 'xml:lang') || '';
            chosen = {
              repId: candId,
              repMime: candMime,
              repLang: repLangRaw,
              repProtected: candEncrypted,
              trackSpec: candSpec,
              sampleForFmt: candSample,
              format: candFmt,
            };
          }
        }

        if (!chosen) continue;
        const { repId, repLang, repProtected, trackSpec, sampleForFmt, format } = chosen;
        const rawLangCandidate = asLangRaw || repLang || '';
        const resolvedLang = (rawLangCandidate && rawLangCandidate.toLowerCase() !== 'und')
          ? rawLangCandidate.replace(/_/g, '-')
          : inferLanguageFromUrl(sampleForFmt);
        const asLang = resolvedLang || 'und';
        const isForced = isForcedBase || /(?:^|[_/.-])forced(?:$|[_/.-])/i.test(sampleForFmt);
        const isSdh = isSdhBase || /(?:^|[_/.-])(?:sdh|cc|hoh)(?:$|[_/.-])/i.test(sampleForFmt);

        perPeriodTracks.push({
          key: `dash|${manifestUrl}|${p.index}|${asLang}|${isSdh ? 'sdh' : ''}${isForced ? 'f' : ''}|${repId || sampleForFmt}`,
          source: 'DASH',
          manifestUrl,
          lang: asLang,
          label: customLabel || resolveLanguageName(asLang),
          format,
          isSdh,
          isForced,
          isDescription,
          encrypted: repProtected,
          periodIndex: p.index,
          periodCount: periods.length,
          partCount: 1,
          periodStartMs: p.startMs,
          contentStartMs: contentStartByPeriod.has(p.index) ? contentStartByPeriod.get(p.index) : p.startMs,
          periodDurationMs: Number.isFinite(p.durationMs) ? p.durationMs : 0,
          isAdOrBumper,
          spec: trackSpec,
        });
      }
    }

    // Filter out bumper/ad periods if main feature periods exist
    const hasNonBumper = perPeriodTracks.some((t) => !t.isAdOrBumper);
    const activeTracks = hasNonBumper ? perPeriodTracks.filter((t) => !t.isAdOrBumper) : perPeriodTracks;

    // Stitch multi-period acts/chapters (standard HBO Max / Max SSAI DASH!) into ONE full-episode track per language
    const grouped = new Map();
    for (const t of activeTracks) {
      const langNorm = String(t.lang || 'und').trim().toLowerCase();
      const gKey = langNorm && langNorm !== 'und'
        ? `${langNorm}|${t.isSdh ? 'sdh' : 'std'}|${t.isForced ? 'forced' : 'full'}|${t.isDescription ? 'desc' : 'norm'}`
        : `single|${t.key}`;

      if (!grouped.has(gKey)) grouped.set(gKey, new Map());
      const byPeriod = grouped.get(gKey);
      const prev = byPeriod.get(t.periodIndex);
      // Never duplicate same period; prefer unencrypted & VTT/TTML if multiple reps exist in one period
      if (!prev || (prev.encrypted && !t.encrypted) || (prev.format === 'MP4' && t.format !== 'MP4')) {
        byPeriod.set(t.periodIndex, t);
      }
    }

    const mergedTracks = [];
    for (const [gKey, byPeriod] of grouped.entries()) {
      const partsList = [...byPeriod.values()].sort((a, b) => (a.periodIndex - b.periodIndex));
      if (partsList.length === 1) {
        mergedTracks.push(partsList[0]);
        continue;
      }

      const first = partsList[0];
      const totalDurMs = partsList.reduce((sum, pt) => sum + (pt.periodDurationMs || 0), 0);
      const anyEncrypted = partsList.every((pt) => pt.encrypted);
      const bestFormat = partsList.find((pt) => pt.format === 'VTT')
        ? 'VTT'
        : (partsList.find((pt) => pt.format === 'TTML') ? 'TTML' : first.format);

      mergedTracks.push({
        ...first,
        key: `dash|${manifestUrl}|merged|${gKey}`,
        format: bestFormat,
        encrypted: anyEncrypted,
        periodIndex: 0,
        periodCount: periods.length,
        partCount: partsList.length,
        periodStartMs: first.periodStartMs,
        contentStartMs: 0,
        periodDurationMs: totalDurMs || (Number.isFinite(mpdDurationMs) ? mpdDurationMs : 0),
        spec: {
          mode: 'multiPeriod',
          parts: partsList
            .filter((pt) => !pt.encrypted)
            .map((pt) => ({
              periodIndex: pt.periodIndex,
              periodStartMs: pt.periodStartMs,
              contentStartMs: pt.contentStartMs,
              periodDurationMs: pt.periodDurationMs,
              format: pt.format,
              spec: pt.spec,
            })),
        },
      });
    }

    return {
      isMpd: true,
      manifestUrl,
      durationMs: Number.isFinite(mpdDurationMs) ? mpdDurationMs : contentRunningMs || maxPeriodDur,
      periods: periods.map((p) => ({ index: p.index, id: p.id, startMs: p.startMs, durationMs: Number.isFinite(p.durationMs) ? p.durationMs : 0 })),
      tracks: mergedTracks,
    };
  }

  /* ------------------------------------------------------------------------
   * 9. HLS Master & Media Playlist Parser
   * ---------------------------------------------------------------------- */

  function parseHlsAttrList(raw) {
    const attrs = Object.create(null);
    let i = 0;
    const len = raw.length;
    while (i < len) {
      while (i < len && (raw[i] === ',' || /\s/.test(raw[i]))) i++;
      const keyStart = i;
      while (i < len && raw[i] !== '=' && raw[i] !== ',') i++;
      const key = raw.slice(keyStart, i).trim().toUpperCase();
      if (!key || raw[i] !== '=') {
        while (i < len && raw[i] !== ',') i++;
        continue;
      }
      i++; // skip '='
      let val = '';
      if (raw[i] === '"') {
        i++;
        const vStart = i;
        while (i < len && raw[i] !== '"') i++;
        val = raw.slice(vStart, i);
        if (raw[i] === '"') i++;
      } else {
        const vStart = i;
        while (i < len && raw[i] !== ',') i++;
        val = raw.slice(vStart, i).trim();
      }
      attrs[key] = val;
    }
    return attrs;
  }

  function parseHlsPlaylist(rawText, playlistUrl) {
    const text = normalizeNewlines(rawText);
    if (!/^\s*#EXTM3U/i.test(text)) {
      return { isHls: false, isMaster: false, isMedia: false, tracks: [], segments: [] };
    }

    const lines = text.split('\n');
    const isMaster = lines.some((l) => /^#EXT-X-(?:STREAM-INF|MEDIA):/i.test(l.trim()));

    if (isMaster) {
      const tracks = [];
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!/^#EXT-X-MEDIA:/i.test(line)) continue;
        const attrs = parseHlsAttrList(line.slice(line.indexOf(':') + 1));
        if ((attrs.TYPE || '').toUpperCase() !== 'SUBTITLES') continue;
        if (!attrs.URI) continue;

        const uri = resolveUrl(attrs.URI, playlistUrl);
        if (!uri) continue;

        const rawHlsLang = (attrs.LANGUAGE || '').trim().replace(/_/g, '-');
        const lang = (rawHlsLang && rawHlsLang.toLowerCase() !== 'und') ? rawHlsLang : inferLanguageFromUrl(uri);
        const name = attrs.NAME || resolveLanguageName(lang);
        const chars = (attrs.CHARACTERISTICS || '').toLowerCase();
        const isForced = (attrs.FORCED || '').toUpperCase() === 'YES' || /forced/i.test(name) || /(?:^|[_/.-])forced(?:$|[_/.-])/i.test(uri);
        const isSdh = chars.includes('describes-music-and-sound') || chars.includes('transcribes-spoken-dialog') || /\b(sdh|cc|hoh)\b/i.test(name) || /(?:^|[_/.-])(?:sdh|cc|hoh)(?:$|[_/.-])/i.test(uri);

        tracks.push({
          key: `hls|${uri}`,
          source: 'HLS',
          manifestUrl: playlistUrl,
          lang,
          label: name,
          format: detectSubtitleFormatFromMeta('', '', uri) === 'TEXT' ? 'VTT' : detectSubtitleFormatFromMeta('', '', uri),
          isSdh,
          isForced,
          isDescription: false,
          encrypted: false,
          periodIndex: 0,
          periodCount: 1,
          periodStartMs: 0,
          periodDurationMs: 0,
          isAdOrBumper: false,
          spec: { mode: 'hlsMedia', url: uri },
        });
      }
      return { isHls: true, isMaster: true, isMedia: false, tracks, segments: [] };
    }

    // Media playlist
    let initUrl = '';
    let pendingDurMs = 0;
    let totalMs = 0;
    let encrypted = false;
    let discontinuityCount = 0;
    const segments = [];

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (/^#EXT-X-KEY:/i.test(line)) {
        const attrs = parseHlsAttrList(line.slice(line.indexOf(':') + 1));
        if (attrs.METHOD && attrs.METHOD.toUpperCase() !== 'NONE') {
          encrypted = true;
        }
        continue;
      }

      if (/^#EXT-X-MAP:/i.test(line)) {
        const attrs = parseHlsAttrList(line.slice(line.indexOf(':') + 1));
        if (attrs.URI) initUrl = resolveUrl(attrs.URI, playlistUrl);
        continue;
      }

      if (/^#EXT-X-DISCONTINUITY$/i.test(line)) {
        discontinuityCount++;
        continue;
      }

      if (/^#EXTINF:/i.test(line)) {
        const durStr = line.slice(line.indexOf(':') + 1).split(',')[0];
        const sec = parseFloat(durStr);
        pendingDurMs = Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
        continue;
      }

      if (line.startsWith('#')) continue;

      const segUrl = resolveUrl(line, playlistUrl);
      if (segUrl) {
        segments.push({
          url: segUrl,
          startMs: totalMs,
          durationMs: pendingDurMs,
          discontinuity: discontinuityCount,
        });
        totalMs += pendingDurMs;
        pendingDurMs = 0;
      }
    }

    return {
      isHls: true,
      isMaster: false,
      isMedia: true,
      initUrl,
      encrypted,
      totalDurationMs: totalMs,
      segments,
    };
  }

  /* ------------------------------------------------------------------------
   * 10. Cue Merging, Deduplication & SRT/VTT Serialization
   * ---------------------------------------------------------------------- */

  function normalizeTextForDedup(text) {
    return String(text || '')
      .replace(/<\/?(?:i|b|u)>/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  /**
   * Align cues from one Period of a multi-period DASH manifest.
   * HBO Max / Max typically emit absolute episode timestamps inside each Period's VTT/TTML
   * (e.g. Period 3 starts at 00:30:46), whereas standard DASH can emit period-relative timestamps
   * starting at 00:00:00. This function handles BOTH accurately without double-shifting.
   */
  function alignPeriodPartCues(cues, part) {
    if (!cues || cues.length === 0 || !part) return cues || [];
    const pStart = Number.isFinite(part.periodStartMs) ? part.periodStartMs : 0;
    const cStart = Number.isFinite(part.contentStartMs) ? part.contentStartMs : pStart;
    const pDur = Number.isFinite(part.periodDurationMs) ? part.periodDurationMs : 0;
    if (cStart < 5000) return cues;

    let minStart = Infinity;
    let maxEnd = -Infinity;
    for (const c of cues) {
      if (c.start < minStart) minStart = c.start;
      if (c.end > maxEnd) maxEnd = c.end;
    }

    // Already absolute episode timestamps (extends beyond this single period's duration, or starts near periodStartMs)
    if ((pDur > 0 && maxEnd > pDur + 15000) || (pStart > 0 && minStart >= pStart - 5000)) {
      return cues;
    }

    // Period-relative timestamps -> shift into full episode timeline
    return cues.map((c) => ({ ...c, start: c.start + cStart, end: c.end + cStart }));
  }

  function mergeAndNormalizeCues(cueList, options) {
    const opts = options || {};
    const offsetMs = Number.isFinite(opts.offsetMs) ? opts.offsetMs : 0;
    const stripSdh = Boolean(opts.stripSdh);

    const cleaned = [];
    for (const rawCue of (cueList || [])) {
      if (!rawCue) continue;
      let start = Number(rawCue.start) + offsetMs;
      let end = Number(rawCue.end) + offsetMs;
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;

      if (end <= 0) continue;
      if (start < 0) start = 0;
      if (end <= start) end = start + 1;

      let text = sanitizeCueText(rawCue.text);
      if (stripSdh) text = sanitizeCueText(cleanSdhText(text));
      if (!text) continue;

      cleaned.push({
        start: Math.round(start),
        end: Math.round(end),
        text,
        norm: normalizeTextForDedup(text),
      });
    }

    cleaned.sort((a, b) => (a.start - b.start) || (a.end - b.end));

    // Deduplicate overlapping identical cues & stitch segment-split identical cues
    const merged = [];
    for (const cue of cleaned) {
      let handled = false;
      // Check against last few cues (handles simultaneous overlapping lines cleanly)
      for (let k = merged.length - 1; k >= Math.max(0, merged.length - 6); k--) {
        const prev = merged[k];
        if (prev.norm !== cue.norm) continue;
        // Exact/near duplicate or contiguous segment-boundary split (gap <= 40ms)
        if (cue.start <= prev.end + 40 && Math.abs(cue.start - prev.start) <= 150) {
          prev.end = Math.max(prev.end, cue.end);
          handled = true;
          break;
        }
        if (cue.start >= prev.start && cue.start <= prev.end + 40) {
          prev.end = Math.max(prev.end, cue.end);
          handled = true;
          break;
        }
      }
      if (!handled) {
        merged.push(cue);
      }
    }

    // Merge cues with identical/nearly-identical timestamps (CEA-608 / positioned WebVTT split blocks)
    const collapsed = [];
    for (const cue of merged) {
      const last = collapsed.length > 0 ? collapsed[collapsed.length - 1] : null;
      if (last && Math.abs(last.start - cue.start) <= 80 && Math.abs(last.end - cue.end) <= 80) {
        const existingLines = new Set(last.text.split('\n').map((l) => normalizeTextForDedup(l)));
        const addLines = cue.text.split('\n').filter((l) => !existingLines.has(normalizeTextForDedup(l)));
        if (addLines.length > 0) {
          last.text = `${last.text}\n${addLines.join('\n')}`;
          last.end = Math.max(last.end, cue.end);
          last.norm = normalizeTextForDedup(last.text);
        }
        continue;
      }
      collapsed.push(cue);
    }

    return collapsed.map(({ start, end, text }) => ({ start, end, text }));
  }

  function formatSrt(cues, options) {
    const opts = options || {};
    const eol = opts.eol === '\n' ? '\n' : '\r\n';
    const bom = opts.bom ? '\uFEFF' : '';
    const lines = [];

    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      const text = c.text.replace(/\n/g, eol);
      lines.push(`${i + 1}${eol}${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}${eol}${text}`);
    }

    return bom + (lines.length > 0 ? lines.join(eol + eol) + eol : '');
  }

  function formatVtt(cues, options) {
    const opts = options || {};
    const eol = opts.eol === '\n' ? '\n' : '\r\n';
    const bom = opts.bom ? '\uFEFF' : '';
    const body = cues.map((c) => `${formatVttTime(c.start)} --> ${formatVttTime(c.end)}${eol}${c.text.replace(/\n/g, eol)}`);
    return `${bom}WEBVTT${eol}${eol}${body.length > 0 ? body.join(eol + eol) + eol : ''}`;
  }

  /* ------------------------------------------------------------------------
   * 11. Universal Provider Detection, Additional Parsers & Helpers
   * ---------------------------------------------------------------------- */

  const SITE_SUFFIX_RE = /\s*[|•—–-]\s*(?:Watch\s+(?:on\s+)?)?(?:Netflix|Prime\s*Video|Amazon\s*Prime(?:\s*Video)?|Amazon|HBO\s*Max|Max|Disney\+|Disney\s*Plus|Hulu|Apple\s*TV\+?|YouTube|Crunchyroll|Paramount\+|Peacock|Vimeo|Twitch)\s*$/i;

  function detectProvider(url) {
    try {
      const h = new URL(String(url || '')).hostname.toLowerCase();
      if (/(?:^|\.)(?:netflix\.com|nflxvideo\.net|nflxso\.net)$/.test(h)) return { id: 'netflix', name: 'Netflix' };
      if (/(?:^|\.)(?:primevideo\.com|amazon\.[a-z.]+|aiv-cdn\.net|pv-cdn\.net|atv-ps\.amazon\.com)$/.test(h)) return { id: 'prime', name: 'Prime Video' };
      if (/(?:^|\.)(?:hbomax|max|hbomaxcdn)\.com$/.test(h)) return { id: 'max', name: 'Max' };
      if (/(?:^|\.)(?:disneyplus\.com|bamgrid\.com|hotstar\.com)$/.test(h)) return { id: 'disney', name: 'Disney+' };
      if (/(?:^|\.)(?:hulu\.com|huluim\.com)$/.test(h)) return { id: 'hulu', name: 'Hulu' };
      if (/(?:^|\.)(?:tv\.apple\.com)$/.test(h)) return { id: 'appletv', name: 'Apple TV+' };
      if (/(?:^|\.)(?:youtube\.com|youtu\.be|youtube-nocookie\.com|googlevideo\.com)$/.test(h)) return { id: 'youtube', name: 'YouTube' };
      if (/(?:^|\.)(?:crunchyroll\.com|vrv\.co)$/.test(h)) return { id: 'crunchyroll', name: 'Crunchyroll' };
      if (/(?:^|\.)(?:paramountplus\.com)$/.test(h)) return { id: 'paramount', name: 'Paramount+' };
      if (/(?:^|\.)(?:peacocktv\.com)$/.test(h)) return { id: 'peacock', name: 'Peacock' };
      if (/(?:^|\.)(?:vimeo\.com|vimeocdn\.com)$/.test(h)) return { id: 'vimeo', name: 'Vimeo' };
      if (/(?:^|\.)(?:twitch\.tv|ttvnw\.net)$/.test(h)) return { id: 'twitch', name: 'Twitch' };
    } catch {
      // ignore invalid URL
    }
    return { id: 'generic', name: '' };
  }

  function parseYouTubeJson3(input) {
    let obj;
    try {
      obj = typeof input === 'string' ? JSON.parse(input) : input;
    } catch {
      return { cues: [], imageOnly: false };
    }
    const events = obj && Array.isArray(obj.events) ? obj.events : [];
    const cues = [];
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || !Array.isArray(ev.segs)) continue;
      const start = Number(ev.tStartMs);
      if (!Number.isFinite(start) || start < 0) continue;
      let dur = Number(ev.dDurationMs);
      if (!Number.isFinite(dur) || dur <= 0) {
        const nextEv = events[i + 1];
        dur = (nextEv && Number.isFinite(Number(nextEv.tStartMs)) && Number(nextEv.tStartMs) > start)
          ? Math.min(8000, Number(nextEv.tStartMs) - start)
          : 2500;
      }
      const text = ev.segs
        .map((s) => (s && typeof s.utf8 === 'string' ? s.utf8 : ''))
        .join('')
        .replace(/\r/g, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      if (!text) continue;
      cues.push({ start, end: start + dur, text });
    }
    return { cues, imageOnly: false };
  }

  function parseTimedTextXml(xmlText) {
    const raw = normalizeNewlines(xmlText);
    const cues = [];
    // Format A: YouTube legacy XML (<transcript><text start="1.23" dur="2.5">...</text></transcript>)
    const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let m;
    while ((m = textRe.exec(raw)) !== null) {
      const attrs = m[1] || '';
      const sm = /\bstart=["']([^"']+)["']/i.exec(attrs);
      const dm = /\bdur=["']([^"']+)["']/i.exec(attrs);
      const start = sm ? parseFloat(sm[1]) * 1000 : NaN;
      const dur = dm ? parseFloat(dm[1]) * 1000 : 2500;
      const text = decodeEntities(m[2].replace(/<[^>]+>/g, '')).trim();
      if (Number.isFinite(start) && start >= 0 && text) {
        cues.push({ start, end: start + (Number.isFinite(dur) && dur > 0 ? dur : 2500), text });
      }
    }
    if (cues.length > 0) return { cues, imageOnly: false };

    // Format B: YouTube srv3 (<timedtext format="3"><body><p t="1230" d="2500">...</p></body></timedtext>)
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    while ((m = pRe.exec(raw)) !== null) {
      const attrs = m[1] || '';
      const tm = /\bt=["']([^"']+)["']/i.exec(attrs);
      const dm = /\bd=["']([^"']+)["']/i.exec(attrs);
      const start = tm ? parseFloat(tm[1]) : NaN;
      const dur = dm ? parseFloat(dm[1]) : 2500;
      const text = decodeEntities(m[2].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim();
      if (Number.isFinite(start) && start >= 0 && text) {
        cues.push({ start, end: start + (Number.isFinite(dur) && dur > 0 ? dur : 2500), text });
      }
    }
    return { cues, imageOnly: false };
  }

  function parseAssTime(raw) {
    const m = /^\s*(\d+):(\d{2}):(\d{2})[.,](\d{1,3})\s*$/.exec(String(raw || ''));
    if (!m) return NaN;
    const h = parseInt(m[1], 10);
    const mi = parseInt(m[2], 10);
    const s = parseInt(m[3], 10);
    const fracStr = m[4];
    const ms = fracStr.length === 1 ? parseInt(fracStr, 10) * 100
      : fracStr.length === 2 ? parseInt(fracStr, 10) * 10
        : parseInt(fracStr, 10);
    return ((h * 3600 + mi * 60 + s) * 1000) + ms;
  }

  function parseAssSsa(rawInput) {
    const lines = normalizeNewlines(rawInput).split('\n');
    const cues = [];
    let inEvents = false;
    let startIdx = 1;
    let endIdx = 2;
    let textIdx = 9;
    let fieldCount = 10;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^\[(.+)\]$/.test(trimmed)) {
        inEvents = /^\[events\]$/i.test(trimmed);
        continue;
      }
      if (!inEvents && /^Format:/i.test(trimmed)) continue;
      if (inEvents && /^Format:/i.test(trimmed)) {
        const cols = trimmed.slice(7).split(',').map((c) => c.trim().toLowerCase());
        const si = cols.indexOf('start');
        const ei = cols.indexOf('end');
        const ti = cols.indexOf('text');
        if (si >= 0) startIdx = si;
        if (ei >= 0) endIdx = ei;
        if (ti >= 0) textIdx = ti;
        fieldCount = cols.length;
        continue;
      }
      if (/^Dialogue:/i.test(trimmed)) {
        const rest = trimmed.slice(9).trimStart();
        const parts = [];
        let cursor = 0;
        for (let f = 0; f < fieldCount - 1; f++) {
          const comma = rest.indexOf(',', cursor);
          if (comma < 0) break;
          parts.push(rest.slice(cursor, comma));
          cursor = comma + 1;
        }
        parts.push(rest.slice(cursor));
        const start = parseAssTime(parts[startIdx]);
        const end = parseAssTime(parts[endIdx]);
        const rawText = parts[textIdx] || '';
        const text = rawText
          .replace(/\{[^}]*\}/g, '')
          .replace(/\\[Nn]/g, '\n')
          .replace(/\\h/g, ' ')
          .replace(/[ \t]+\n/g, '\n')
          .trim();
        if (Number.isFinite(start) && Number.isFinite(end) && end > start && text) {
          cues.push({ start, end, text });
        }
      }
    }
    return { cues, imageOnly: false };
  }

  function detectFormat(url, contentType, textSample) {
    const fullUrl = String(url || '').toLowerCase();
    const u = fullUrl.split('?')[0].split('#')[0];
    const ct = String(contentType || '').toLowerCase();
    const head = String(textSample || '').slice(0, 1400).replace(/^\uFEFF/, '').trimStart();

    if (/^#EXTM3U/i.test(head)) {
      return /#EXT-X-(?:STREAM-INF|MEDIA):/i.test(textSample || '') ? 'hls-master' : 'hls-media';
    }
    if (/^<\?xml|<MPD[\s>]/i.test(head) && /<MPD[\s>]/i.test(textSample || '')) {
      return 'mpd';
    }
    if (/^\{/.test(head) && /"events"\s*:\s*\[/.test(textSample || '') && /"tStartMs"|"segs"/.test(textSample || '')) {
      return 'json3';
    }
    if (/(?:^|\n)\s*<(?:[a-z0-9_-]+:)?tt[\s>]/i.test(head) || ct.includes('ttml') || ct.includes('dfxp')) {
      return 'ttml';
    }
    if (/<transcript[\s>]|<timedtext[\s>]/i.test(head)) {
      return 'timedtext-xml';
    }
    if (/^\[Script Info\]/i.test(head) || (/^Dialogue:\s*\d+/im.test(head) && /\d+:\d{2}:\d{2}\.\d{2}/.test(head))) {
      return 'ass';
    }
    if (/^WEBVTT(?:\s|$|[-–—])/i.test(head) || ct.includes('text/vtt')) {
      return 'vtt';
    }
    if (/^\d+\s*\r?\n\s*\d{1,2}:\d{2}:\d{2},\d{3}\s*-->/i.test(head) || u.endsWith('.srt')) {
      return 'srt';
    }

    if (u.endsWith('.mpd') || ct.includes('dash+xml') || /[?&](?:format|type|manifest)=(?:dash|mpd)\b/i.test(fullUrl)) return 'mpd';
    if (u.endsWith('.m3u8') || ct.includes('mpegurl') || /[?&](?:format|type|manifest)=(?:hls|m3u8)\b/i.test(fullUrl)) return 'hls';
    if (u.endsWith('.vtt') || u.endsWith('.webvtt') || /[?&](?:format|type|fmt)=(?:vtt|webvtt)\b/i.test(fullUrl)) return 'vtt';
    if (u.endsWith('.ttml') || u.endsWith('.ttml2') || u.endsWith('.dfxp') || /[?&](?:format|type|fmt)=(?:ttml|ttml2|dfxp)\b/i.test(fullUrl)) return 'ttml';
    if (u.endsWith('.ass') || u.endsWith('.ssa') || /[?&](?:format|type|fmt)=(?:ass|ssa)\b/i.test(fullUrl)) return 'ass';
    if (/\/api\/timedtext\b/i.test(fullUrl)) {
      if (/[?&]fmt=json3\b/i.test(fullUrl)) return 'json3';
      return 'timedtext-xml';
    }
    if ((u.endsWith('.m4s') || u.endsWith('.mp4')) && /(?:wvtt|stpp|sub|text|caption)/i.test(url || '')) return 'mp4-text';
    if (/\/playback\/v\d+\/playbackInfo|GetPlaybackResources|playbackResources|\/youtubei\/v\d+\/player/i.test(url || '')) return 'playback-info';

    return 'unknown';
  }

  function normalizeSubFormatLabel(rawFmt, rawUrl) {
    const f = String(rawFmt || '').toLowerCase();
    const u = String(rawUrl || '').toLowerCase();
    if (f.includes('ttml') || f.includes('dfxp') || f.includes('imsc') || /\.(?:ttml2?|dfxp)(?:$|[?#])/.test(u)) return 'TTML';
    if (f.includes('srt') || /\.srt(?:$|[?#])/.test(u)) return 'SRT';
    if (f.includes('ass') || f.includes('ssa') || /\.(?:ass|ssa)(?:$|[?#])/.test(u)) return 'ASS';
    if (f.includes('json3') || /[?&]fmt=json3\b/.test(u)) return 'JSON3';
    if (f.includes('srv3') || /\/api\/timedtext\b/.test(u)) return 'XML';
    return 'VTT';
  }

  function extractStructuredSubtitleTracks(obj, baseUrl, sourceLabel) {
    const tracks = [];
    const seen = new Set();
    const visited = new Set();
    let scanned = 0;

    function pushTrack(rawUrl, meta) {
      const url = resolveUrl(rawUrl, baseUrl);
      if (!url || !isHttpUrl(url)) return;
      if (/widevine|playready|fairplay|license|drm|ckc|cert/i.test(url)) return;
      if (seen.has(url)) return;
      seen.add(url);

      const rawType = String(meta.type || meta.kind || meta.role || meta.subType || '').toLowerCase();
      const rawName = String(meta.displayName || meta.name || meta.label || '').trim();
      const rawLang = String(meta.languageCode || meta.language || meta.lang || meta.srclang || '').trim() || inferLanguageFromUrl(url);
      const isForced = Boolean(meta.isForced) || /forced|narrative/i.test(rawType) || /\bforced\b/i.test(rawName);
      const isSdh = Boolean(meta.isSdh) || /\b(sdh|cc|hoh|caption|closed.?caption)\b/i.test(rawType) || /\b(sdh|cc|hearing impaired|descriptive)\b/i.test(rawName);
      const fmt = normalizeSubFormatLabel(meta.format, url);
      const label = rawName || resolveLanguageName(rawLang);

      tracks.push({
        key: `json|${url}`,
        source: sourceLabel || 'API',
        manifestUrl: baseUrl || url,
        lang: rawLang || 'und',
        label,
        format: fmt,
        isSdh,
        isForced,
        isDescription: /description/i.test(rawType),
        encrypted: Boolean(meta.encrypted),
        periodIndex: 0,
        periodCount: 1,
        periodStartMs: 0,
        periodDurationMs: 0,
        isAdOrBumper: false,
        spec: { mode: 'single', url },
      });
    }

    function walk(node, keyName) {
      if (!node || typeof node !== 'object' || scanned > 20000 || visited.has(node)) return;
      visited.add(node);
      scanned++;

      if (Array.isArray(node)) {
        const lowerKey = String(keyName || '').toLowerCase();
        const isSubListKey = /^(?:subtitleurls|forcednarratives|captiontracks|subtitles|captions|texttracks|subtitleslist|timedtexttracks)$/.test(lowerKey);
        if (isSubListKey) {
          for (const item of node) {
            if (!item || typeof item !== 'object') continue;
            // YouTube captionTracks shape: { baseUrl, languageCode, name: { simpleText | runs }, kind }
            if (typeof item.baseUrl === 'string' && /timedtext/i.test(item.baseUrl)) {
              const ytName = item.name && typeof item.name.simpleText === 'string'
                ? item.name.simpleText
                : (item.name && Array.isArray(item.name.runs) ? item.name.runs.map((r) => r.text || '').join('') : '');
              const hasFmt = /[?&]fmt=/i.test(item.baseUrl);
              const targetUrl = hasFmt ? item.baseUrl : `${item.baseUrl}${item.baseUrl.includes('?') ? '&' : '?'}fmt=json3`;
              pushTrack(targetUrl, {
                languageCode: item.languageCode,
                displayName: ytName || resolveLanguageName(item.languageCode),
                kind: item.kind === 'asr' ? 'auto' : 'subtitles',
                format: 'json3',
              });
              continue;
            }
            // Prime Video & generic API subtitle object shape
            const itemUrl = item.url || item.src || item.file || item.uri || '';
            if (typeof itemUrl === 'string' && /^https?:\/\//i.test(itemUrl)) {
              const fmtStr = String(item.format || item.mimeType || item.type || '').toLowerCase();
              if (/png|image|smpte.?tt.?png/i.test(fmtStr)) continue;
              const isForcedKey = lowerKey === 'forcednarratives';
              pushTrack(itemUrl, {
                languageCode: item.languageCode || item.lang || item.language || item.srclang || '',
                displayName: item.displayName || item.label || item.name || '',
                type: item.type || item.kind || item.role || item.subType || '',
                format: fmtStr,
                isForced: isForcedKey,
                isSdh: Boolean(item.isSdh || item.sdh),
              });
            }
          }
        }
        for (const item of node) walk(item, keyName);
        return;
      }

      for (const k of Object.keys(node)) {
        if (/^(?:drm|protection|license|keys|widevine|playready|fairplay)$/i.test(k)) continue;
        walk(node[k], k);
      }
    }

    walk(obj, '');
    return tracks;
  }

  function extractPlaybackInfoHints(jsonText, baseUrl) {
    const hints = { title: '', subtitleUrls: [], manifestUrls: [], tracks: [] };
    if (!jsonText) return hints;
    let obj;
    try {
      obj = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
    } catch {
      return hints;
    }

    const provider = detectProvider(baseUrl);
    const sourceLabel = provider.id !== 'generic' ? provider.name.toUpperCase().replace(/\s+/g, '') : 'API';
    hints.tracks = extractStructuredSubtitleTracks(obj, baseUrl, sourceLabel);

    const visited = new Set();
    let scanned = 0;

    function walk(node, keyName) {
      if (!node || scanned > 20000) return;
      scanned++;
      if (typeof node === 'string') {
        const s = node.trim();
        if (!hints.title && /^(?:title|name|episodeName|showTitle|movieTitle)$/i.test(keyName || '') && s.length > 0 && s.length < 140 && !/^https?:/i.test(s)) {
          hints.title = s;
        }
        if (/^https?:\/\//i.test(s)) {
          // Never touch DRM license URLs
          if (/widevine|playready|fairplay|license|drm|ckc|cert/i.test(s)) return;
          const lowerFull = s.toLowerCase();
          const lowerPath = lowerFull.split('?')[0].split('#')[0];
          if (
            lowerPath.endsWith('.mpd') ||
            lowerPath.endsWith('.m3u8') ||
            /[?&](?:format|type|manifest)=(?:dash|mpd|hls|m3u8)\b/i.test(lowerFull)
          ) {
            if (!/fallback/i.test(s)) hints.manifestUrls.push(s);
          } else if (
            lowerPath.endsWith('.vtt') ||
            lowerPath.endsWith('.webvtt') ||
            lowerPath.endsWith('.ttml') ||
            lowerPath.endsWith('.ttml2') ||
            lowerPath.endsWith('.dfxp') ||
            lowerPath.endsWith('.srt') ||
            lowerPath.endsWith('.ass') ||
            lowerPath.endsWith('.ssa') ||
            /\/api\/timedtext\b/i.test(lowerFull) ||
            /[?&](?:format|type|fmt)=(?:vtt|webvtt|ttml|ttml2|dfxp|srt|json3|srv3|ass|ssa)\b/i.test(lowerFull)
          ) {
            hints.subtitleUrls.push(s);
          }
        }
        return;
      }
      if (typeof node !== 'object' || visited.has(node)) return;
      visited.add(node);

      if (Array.isArray(node)) {
        for (const item of node) walk(item, keyName);
      } else {
        for (const k of Object.keys(node)) {
          // Skip DRM blocks entirely
          if (/^(?:drm|protection|license|keys|widevine|playready|fairplay)$/i.test(k)) continue;
          walk(node[k], k);
        }
      }
    }

    walk(obj, '');
    const structuredUrls = new Set(hints.tracks.map((t) => t.spec && t.spec.url).filter(Boolean));
    hints.manifestUrls = [...new Set(hints.manifestUrls.map((u) => resolveUrl(u, baseUrl)).filter(Boolean))];
    hints.subtitleUrls = [...new Set(hints.subtitleUrls.map((u) => resolveUrl(u, baseUrl)).filter((u) => u && !structuredUrls.has(u)))];
    return hints;
  }

  function resolveLanguageName(rawTag) {
    const clean = String(rawTag || '').trim().replace(/_/g, '-');
    if (!clean || clean.toLowerCase() === 'und') return 'Unknown';
    const lower = clean.toLowerCase();

    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      try {
        const dn = new Intl.DisplayNames(['en'], { type: 'language' });
        const resolved = dn.of(clean);
        if (resolved && resolved.toLowerCase() !== lower) return resolved;
      } catch {
        // fall through to lookup table
      }
    }

    if (LANG_FALLBACK[lower]) return LANG_FALLBACK[lower];
    const base = lower.split('-')[0];
    if (LANG_FALLBACK[base]) return `${LANG_FALLBACK[base]} (${clean.toUpperCase()})`;
    return clean.toUpperCase();
  }

  function sanitizeFilename(title, track, format) {
    const ext = format === 'vtt' ? 'vtt' : 'srt';
    let base = String(title || 'Subtitle')
      // Strip generic streaming site suffixes BEFORE stripping '|' / '-' delimiters
      .replace(SITE_SUFFIX_RE, '')
      // Strip ASCII/Unicode control, bidi, and zero-width invisible characters
      .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF]/g, ' ')
      // Strip quotes/apostrophes cleanly without breaking words ("Sorcerer's" -> "Sorcerers")
      .replace(/['’‘`]/g, '')
      // Replace Windows/POSIX forbidden path chars, colons, ellipses, and unsafe punctuation
      .replace(/[<>:"/\\|?*…~;,%#=+&@!$^*(){}[\]]/g, ' ')
      // Eliminate path-traversal dot sequences ("..." or "..") rejected by Chrome downloads API
      .replace(/\.{2,}/g, ' ')
      // Keep only letters, numbers, spaces, hyphens, underscores, and single dots
      .replace(/[^\p{L}\p{N} _.-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[._\s-]+|[._\s-]+$/g, '')
      .trim();

    if (!base) base = 'Subtitle';
    // Cap base length BEFORE appending language/flags so suffixes are never truncated
    base = base.replace(/\s+/g, '_').replace(/_+/g, '_');
    if (base.length > 96) base = base.slice(0, 96).replace(/[._-]+$/g, '');
    if (!base || WINDOWS_RESERVED_RE.test(base)) base = `GetSubtitle_${base || 'track'}`;

    const parts = [base];
    const lang = track && track.lang ? String(track.lang).replace(/[^A-Za-z0-9-]/g, '') : '';
    if (lang && lang.toLowerCase() !== 'und') parts.push(lang);
    if (track && track.isSdh) parts.push('SDH');
    else if (track && track.isForced) parts.push('Forced');

    let name = parts
      .join('_')
      .replace(/\.{2,}/g, '.')
      .replace(/_+/g, '_')
      .replace(/^[._-]+|[._-]+$/g, '');
    if (name.length > 140) name = name.slice(0, 140).replace(/[._-]+$/g, '');
    if (!name || WINDOWS_RESERVED_RE.test(name)) name = `GetSubtitle_${name || 'track'}`;
    return `${name}.${ext}`;
  }

  function inferLanguageFromUrl(url) {
    const ISO3_MAP = {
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
    const ignore = new Set([
      'hd', 'sd', 'uh', 'vtt', 'srt', 'web', 'hls', 'mpd', 'sub', 'cap',
      'txt', 'xml', 'tv', 'us', 'uk', 'av', 'sdh', 'cc', 'vod', 'seg',
      'drm', 'aac', 'mp4', 'm4s', 'm4a', 'key', 'out', 'all', 'raw', 'ext',
    ]);
    try {
      const u = new URL(url);
      const qLang = u.searchParams.get('lang') || u.searchParams.get('language') || u.searchParams.get('locale');
      if (qLang && /^[a-z]{2,3}(?:[-_][a-z0-9]{2,4})?$/i.test(qLang)) {
        const cleanQ = qLang.replace(/_/g, '-');
        const lowerQ = cleanQ.toLowerCase();
        if (ISO3_MAP[lowerQ]) return ISO3_MAP[lowerQ];
        const parts = lowerQ.split('-');
        if (parts.length === 2) {
          const [b, r] = parts;
          const base = ISO3_MAP[b] || b;
          const reg = r.length === 4 ? (r[0].toUpperCase() + r.slice(1)) : r.toUpperCase();
          return `${base}-${reg}`;
        }
        return lowerQ;
      }

      const path = u.pathname;
      // 1. Check regional/script tags case-insensitively (en-us, pt-br, es-419, zh-hans, etc.)
      const reReg = /(?:^|[_/.-])([a-z]{2}[_-](?:[a-z]{2}|419|hans|hant))(?=[_/.-]|$)/ig;
      let mr;
      while ((mr = reReg.exec(path)) !== null) {
        const tag = mr[1].replace(/_/g, '-').toLowerCase();
        const base = tag.split('-')[0];
        if (!ignore.has(base) && (LANG_FALLBACK[tag] || LANG_FALLBACK[base])) {
          const [b, r] = tag.split('-');
          const normR = r === 'hans' ? 'Hans' : (r === 'hant' ? 'Hant' : r.toUpperCase());
          return `${b}-${normR}`;
        }
      }

      // 2. Check 3-letter ISO-639-2 codes (eng, spa, sin, tam, jpn, etc.)
      const re3 = /(?:^|[_/.-])([a-z]{3})(?=[_/.-]|$)/ig;
      let m3;
      while ((m3 = re3.exec(path)) !== null) {
        const code = m3[1].toLowerCase();
        if (!ignore.has(code) && ISO3_MAP[code]) return ISO3_MAP[code];
      }

      // 3. Check 2-letter ISO-639-1 codes
      const re2 = /(?:^|[_/.-])([a-z]{2})(?=[_/.-]|$)/ig;
      let m2;
      while ((m2 = re2.exec(path)) !== null) {
        const code = m2[1].toLowerCase();
        if (!ignore.has(code) && LANG_FALLBACK[code]) return code;
      }
    } catch {
      // ignore invalid URL
    }
    return 'und';
  }

  function parseAnySubtitle(input, contentType, options) {
    const isBinary = input instanceof ArrayBuffer || input instanceof Uint8Array;
    if (isBinary) {
      const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
      // Check if binary starts with MP4 box header (ftyp / moof / styp / moov)
      if (bytes.length >= 8) {
        const boxType = readAscii(bytes, 4, 4);
        if (boxType === 'ftyp' || boxType === 'styp' || boxType === 'moof' || boxType === 'moov' || boxType === 'emsg') {
          return parseMp4TextSegment(bytes, options && options.initBuffer, options);
        }
      }
      const { text } = decodeBuffer(bytes);
      return parseAnySubtitle(text, contentType, options);
    }

    const fmt = detectFormat('', contentType, input);
    if (fmt === 'ttml') return parseTtml(input, options);
    if (fmt === 'json3') return parseYouTubeJson3(input);
    if (fmt === 'timedtext-xml') return parseTimedTextXml(input);
    if (fmt === 'ass') return parseAssSsa(input);
    return parseWebVtt(input, options);
  }

  const api = {
    MPEGTS_FREQ,
    MPEGTS_WRAP,
    SITE_SUFFIX_RE,
    detectProvider,
    decodeBuffer,
    toBase64Utf8,
    decodeEntities,
    stripControlChars,
    resolveUrl,
    isHttpUrl,
    parseTimestamp,
    formatSrtTime,
    formatVttTime,
    formatDurationLabel,
    parseIsoDuration,
    parseXml,
    parseWebVtt,
    parseTtml,
    parseYouTubeJson3,
    parseTimedTextXml,
    parseAssSsa,
    parseMp4TextSegment,
    inspectMp4Init,
    parseMpd,
    expandDashSegments,
    parseHlsPlaylist,
    parseHlsAttrList,
    balanceFormattingTags,
    cleanSdhText,
    alignPeriodPartCues,
    mergeAndNormalizeCues,
    formatSrt,
    formatVtt,
    detectFormat,
    extractStructuredSubtitleTracks,
    extractPlaybackInfoHints,
    resolveLanguageName,
    sanitizeFilename,
    inferLanguageFromUrl,
    parseAnySubtitle,
    parseXTimestampMap,
    mpegTsDeltaMs,
  };

  globalScope.MaxSubEngine = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
