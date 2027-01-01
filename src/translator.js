/**
 * GetSubtitle — Zero-API-Key Subtitle Translator
 *
 * Resilient multi-endpoint Google Translate engine (no API key required):
 * 1. Primary: translate.googleapis.com/translate_a/single?client=gtx (POST, credentials: omit)
 * 2. Backup:  clients5.google.com/translate_a/t?client=dict-chrome-ex (POST, credentials: omit)
 * 3. Fallback: translate.googleapis.com GET (for short payloads if POST is blocked)
 *
 * Guarantees:
 * - Translates cue text ONLY (timestamps & order are strictly preserved).
 * - Deduplicates identical lines to minimize requests and speed up movies.
 * - Binary split fallback if any batch drops/mangles a marker (zero alignment drift).
 * - Preserves outer inline formatting tags (<i>, <b>, <u>) and multi-line cues.
 * - Full AbortSignal cancellation + retries with exponential backoff.
 */
(function initGetSubtitleTranslator(root) {
  'use strict';

  const GTX_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
  const CLIENTS5_ENDPOINT = 'https://clients5.google.com/translate_a/t';
  const MAX_BATCH_CUES = 25;
  const MAX_BATCH_CHARS = 2400;
  const CONCURRENCY = 2;
  const RETRIES = 2;

  const MARKER_OPEN = '[[CG';
  const MARKER_CLOSE = ']]';
  const MARKER_SPLIT_RE = /\s*\[\s*\[\s*CG\s*(\d+)\s*\]\s*\]\s*/gi;

  const SUPPORTED_TARGETS = [
    { code: '', label: 'Off', keywords: 'off none disable original no' },
    { code: 'af', label: 'Afrikaans' },
    { code: 'sq', label: 'Albanian' },
    { code: 'am', label: 'Amharic' },
    { code: 'ar', label: 'Arabic', keywords: 'ara العربية' },
    { code: 'hy', label: 'Armenian' },
    { code: 'as', label: 'Assamese' },
    { code: 'ay', label: 'Aymara' },
    { code: 'az', label: 'Azerbaijani' },
    { code: 'bm', label: 'Bambara' },
    { code: 'eu', label: 'Basque' },
    { code: 'be', label: 'Belarusian' },
    { code: 'bn', label: 'Bengali', keywords: 'bangla ben বাংলা' },
    { code: 'bho', label: 'Bhojpuri' },
    { code: 'bs', label: 'Bosnian' },
    { code: 'bg', label: 'Bulgarian' },
    { code: 'ca', label: 'Catalan' },
    { code: 'ceb', label: 'Cebuano' },
    { code: 'ny', label: 'Chichewa' },
    { code: 'zh-CN', label: 'Chinese (Simplified)', keywords: 'zh zho chi mandarin 中文' },
    { code: 'zh-TW', label: 'Chinese (Traditional)', keywords: 'zh zho chi cantonese 繁體' },
    { code: 'co', label: 'Corsican' },
    { code: 'hr', label: 'Croatian' },
    { code: 'cs', label: 'Czech' },
    { code: 'da', label: 'Danish' },
    { code: 'dv', label: 'Dhivehi', keywords: 'maldivian' },
    { code: 'doi', label: 'Dogri' },
    { code: 'nl', label: 'Dutch', keywords: 'nld dut' },
    { code: 'en', label: 'English', keywords: 'eng us uk' },
    { code: 'eo', label: 'Esperanto' },
    { code: 'et', label: 'Estonian' },
    { code: 'ee', label: 'Ewe' },
    { code: 'tl', label: 'Filipino', keywords: 'tagalog fil' },
    { code: 'fi', label: 'Finnish' },
    { code: 'fr', label: 'French', keywords: 'fre fra francais français' },
    { code: 'fy', label: 'Frisian' },
    { code: 'gl', label: 'Galician' },
    { code: 'ka', label: 'Georgian' },
    { code: 'de', label: 'German', keywords: 'deu ger deutsch' },
    { code: 'el', label: 'Greek', keywords: 'ell gre' },
    { code: 'gn', label: 'Guarani' },
    { code: 'gu', label: 'Gujarati' },
    { code: 'ht', label: 'Haitian Creole' },
    { code: 'ha', label: 'Hausa' },
    { code: 'haw', label: 'Hawaiian' },
    { code: 'iw', label: 'Hebrew', keywords: 'he heb' },
    { code: 'hi', label: 'Hindi', keywords: 'hin हिन्दी' },
    { code: 'hmn', label: 'Hmong' },
    { code: 'hu', label: 'Hungarian' },
    { code: 'is', label: 'Icelandic' },
    { code: 'ig', label: 'Igbo' },
    { code: 'ilo', label: 'Ilocano' },
    { code: 'id', label: 'Indonesian', keywords: 'ind bahasa' },
    { code: 'ga', label: 'Irish' },
    { code: 'it', label: 'Italian', keywords: 'ita' },
    { code: 'ja', label: 'Japanese', keywords: 'jpn jap 日本語' },
    { code: 'jw', label: 'Javanese' },
    { code: 'kn', label: 'Kannada' },
    { code: 'kk', label: 'Kazakh' },
    { code: 'km', label: 'Khmer', keywords: 'cambodian' },
    { code: 'rw', label: 'Kinyarwanda' },
    { code: 'gom', label: 'Konkani' },
    { code: 'ko', label: 'Korean', keywords: 'kor 한국어' },
    { code: 'kri', label: 'Krio' },
    { code: 'ku', label: 'Kurdish (Kurmanji)' },
    { code: 'ckb', label: 'Kurdish (Sorani)' },
    { code: 'ky', label: 'Kyrgyz' },
    { code: 'lo', label: 'Lao' },
    { code: 'la', label: 'Latin' },
    { code: 'lv', label: 'Latvian' },
    { code: 'ln', label: 'Lingala' },
    { code: 'lt', label: 'Lithuanian' },
    { code: 'lg', label: 'Luganda' },
    { code: 'lb', label: 'Luxembourgish' },
    { code: 'mk', label: 'Macedonian' },
    { code: 'mai', label: 'Maithili' },
    { code: 'mg', label: 'Malagasy' },
    { code: 'ms', label: 'Malay', keywords: 'msa bahasa' },
    { code: 'ml', label: 'Malayalam', keywords: 'mal മലയാളം' },
    { code: 'mt', label: 'Maltese' },
    { code: 'mi', label: 'Maori' },
    { code: 'mr', label: 'Marathi' },
    { code: 'mni-Mtei', label: 'Meiteilon (Manipuri)' },
    { code: 'lus', label: 'Mizo' },
    { code: 'mn', label: 'Mongolian' },
    { code: 'my', label: 'Myanmar (Burmese)', keywords: 'burmese' },
    { code: 'ne', label: 'Nepali' },
    { code: 'no', label: 'Norwegian', keywords: 'nor nob' },
    { code: 'or', label: 'Odia (Oriya)' },
    { code: 'om', label: 'Oromo' },
    { code: 'ps', label: 'Pashto' },
    { code: 'fa', label: 'Persian', keywords: 'farsi per' },
    { code: 'pl', label: 'Polish', keywords: 'pol' },
    { code: 'pt', label: 'Portuguese', keywords: 'por brazil brasil' },
    { code: 'pa', label: 'Punjabi' },
    { code: 'qu', label: 'Quechua' },
    { code: 'ro', label: 'Romanian' },
    { code: 'ru', label: 'Russian', keywords: 'rus' },
    { code: 'sm', label: 'Samoan' },
    { code: 'sa', label: 'Sanskrit' },
    { code: 'gd', label: 'Scots Gaelic' },
    { code: 'nso', label: 'Sepedi' },
    { code: 'sr', label: 'Serbian' },
    { code: 'st', label: 'Sesotho' },
    { code: 'sn', label: 'Shona' },
    { code: 'sd', label: 'Sindhi' },
    { code: 'si', label: 'Sinhala', keywords: 'sin sinhalese සිංහල lk' },
    { code: 'sk', label: 'Slovak' },
    { code: 'sl', label: 'Slovenian' },
    { code: 'so', label: 'Somali' },
    { code: 'es', label: 'Spanish', keywords: 'esp spa espanol español' },
    { code: 'su', label: 'Sundanese' },
    { code: 'sw', label: 'Swahili' },
    { code: 'sv', label: 'Swedish', keywords: 'swe' },
    { code: 'tg', label: 'Tajik' },
    { code: 'ta', label: 'Tamil', keywords: 'tam தமிழ்' },
    { code: 'tt', label: 'Tatar' },
    { code: 'te', label: 'Telugu', keywords: 'tel తెలుగు' },
    { code: 'th', label: 'Thai', keywords: 'tha ไทย' },
    { code: 'ti', label: 'Tigrinya' },
    { code: 'ts', label: 'Tsonga' },
    { code: 'tr', label: 'Turkish', keywords: 'tur' },
    { code: 'tk', label: 'Turkmen' },
    { code: 'ak', label: 'Twi' },
    { code: 'uk', label: 'Ukrainian', keywords: 'ukr' },
    { code: 'ur', label: 'Urdu', keywords: 'urd اردو' },
    { code: 'ug', label: 'Uyghur' },
    { code: 'uz', label: 'Uzbek' },
    { code: 'vi', label: 'Vietnamese', keywords: 'vie' },
    { code: 'cy', label: 'Welsh' },
    { code: 'xh', label: 'Xhosa' },
    { code: 'yi', label: 'Yiddish' },
    { code: 'yo', label: 'Yoruba' },
    { code: 'zu', label: 'Zulu' },
  ];

  const POPULAR_TARGET_CODES = ['si', 'en', 'ta', 'hi', 'es', 'fr', 'de', 'ja', 'ko', 'zh-CN'];

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function normalizeTargetLang(raw) {
    const code = String(raw || '').trim();
    if (!code) return '';
    // Map legacy/standard aliases cleanly (he -> iw for Google Translate gtx)
    const lower = code.toLowerCase();
    const alias = lower === 'he' ? 'iw' : (lower === 'jv' ? 'jw' : (lower === 'fil' ? 'tl' : code));
    const match = SUPPORTED_TARGETS.find((t) => t.code.toLowerCase() === alias.toLowerCase());
    return match ? match.code : '';
  }

  function normalizeSourceLang(raw) {
    const s = String(raw || '').trim().replace(/_/g, '-');
    if (!s || s.toLowerCase() === 'und' || s.toLowerCase() === 'auto') return 'auto';
    if (/^zh-(?:hans|cn)/i.test(s)) return 'zh-CN';
    if (/^zh-(?:hant|tw|hk)/i.test(s)) return 'zh-TW';
    if (/^es-419/i.test(s)) return 'es';
    const base = s.split('-')[0].toLowerCase();
    return /^[a-z]{2,3}$/.test(base) ? base : 'auto';
  }

  // Only unambiguous acronyms — NEVER include "US" (would translate pronoun "us" as "United States"!),
  // "IT", "AM", "IN", "ON", "OR", "HE", "UP", "ID", or "UN".
  const KEEP_ACRONYMS = new Set([
    'TV', 'FBI', 'CIA', 'NSA', 'USA', 'UK', 'DNA',
    'VIP', 'NASA', 'DVD', 'CEO', 'SOS', 'ATM', 'GPS',
    'LED', 'PDF', 'SFX', 'DJ', 'HD', 'VR', 'MP3',
  ]);

  const INLINE_TAG_RE = /<\/?(?:i|b|u|s|em|strong|font|span|ruby|rt|v|lang|c(?:\.[^>\s]*)?)(?:\s+[^>]*)?>/gi;

  // Legacy CEA-608/708 SDH subtitles arrive in ALL CAPS, which hurts Google Translate quality
  // (e.g. "US" -> "United States", "I" tag -> "<මම>", short words like "HEH."/"AAH!"/"UP" skipped).
  function normalizeAllCapsForTranslation(text) {
    const s = String(text || '');
    const letters = s.match(/[A-Za-z]/g);
    if (!letters || letters.length < 2) return s;
    const upperCount = (s.match(/[A-Z]/g) || []).length;
    if (upperCount / letters.length < 0.78) return s;

    let out = s.toLowerCase();
    // Capitalize sentence starts, new lines, and speaker dashes
    out = out.replace(/(^|[.!?]\s+|\n\s*|^\s*-\s*|\n\s*-\s*)([a-z])/g, (_, pre, ch) => pre + ch.toUpperCase());
    // Keep English pronoun "I" and its contractions capitalized (never affect standalone "i" inside tags since tags are stripped!)
    out = out.replace(/\bi(?=(?:['’](?:m|ll|ve|d|s))?(?:\b|[^a-z]))/g, 'I');
    // Restore unambiguous short acronyms only
    out = out.replace(/\b([a-z]{2,4})\b/g, (word) => {
      const up = word.toUpperCase();
      return KEEP_ACRONYMS.has(up) ? up : word;
    });
    return out;
  }

  function unwrapOuterTag(text) {
    let s = String(text || '').trim();
    const tags = [];
    // Peel nested outer <i>, <b>, <u> wrappers (only when opening tag pairs with the FINAL closing tag!)
    while (true) {
      const m = /^<(i|b|u)>([\s\S]*)<\/\1>$/i.exec(s);
      if (!m) break;
      const tagName = m[1].toLowerCase();
      const candidateInner = m[2];
      const tokRe = new RegExp(`<(\\/?)${tagName}\\b[^>]*>`, 'gi');
      let depth = 1;
      let balancedOuter = true;
      let tm;
      while ((tm = tokRe.exec(candidateInner)) !== null) {
        depth += tm[1] === '/' ? -1 : 1;
        if (depth === 0) {
          balancedOuter = false; // closed before the end (e.g. "<i>One</i> and <i>two</i>")
          break;
        }
      }
      if (!balancedOuter || depth !== 1) break;
      tags.push(tagName);
      s = candidateInner.trim();
    }
    // Strip ALL remaining inline HTML/VTT/TTML tags so Google Translate NEVER sees <i> (no "<මම>" or "<I>"!)
    const stripped = s.replace(INLINE_TAG_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
    return { tag: tags.join(','), tags, inner: stripped };
  }

  function rewrapTag(tagOrTags, text) {
    const clean = String(text || '').trim();
    if (!clean) return '';
    const list = Array.isArray(tagOrTags)
      ? tagOrTags
      : (tagOrTags ? String(tagOrTags).split(',').filter(Boolean) : []);
    let out = clean;
    for (let i = list.length - 1; i >= 0; i--) {
      const t = list[i];
      out = `<${t}>${out}</${t}>`;
    }
    return out;
  }

  function cleanTranslatedLine(raw) {
    return String(raw || '')
      .replace(/\[\s*\[\s*CG\s*\d+\s*\]\s*\]/gi, '')
      .replace(/\r/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function extractTextFromGtxJson(data) {
    if (!Array.isArray(data) || !Array.isArray(data[0])) return '';
    let out = '';
    for (const seg of data[0]) {
      if (Array.isArray(seg) && typeof seg[0] === 'string') {
        out += seg[0];
      }
    }
    return out;
  }

  function extractTextFromClients5Json(data) {
    if (!Array.isArray(data) || data.length === 0) return '';
    const first = data[0];
    if (typeof first === 'string') return first;
    if (Array.isArray(first) && typeof first[0] === 'string') return first[0];
    return '';
  }

  async function tryGtxPost(fetchFn, text, sourceLang, targetLang, signal) {
    const params = new URLSearchParams({
      client: 'gtx',
      sl: sourceLang || 'auto',
      tl: targetLang,
      dt: 't',
    });
    const res = await fetchFn(`${GTX_ENDPOINT}?${params.toString()}`, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({ q: text }).toString(),
      signal,
    });
    if (!res || !res.ok) throw new Error(`GTX POST HTTP ${res ? res.status : 0}`);
    const json = await res.json();
    const out = extractTextFromGtxJson(json);
    if (!out) throw new Error('GTX POST empty response');
    return out;
  }

  async function tryClients5Post(fetchFn, text, sourceLang, targetLang, signal) {
    const params = new URLSearchParams({
      client: 'dict-chrome-ex',
      sl: sourceLang || 'auto',
      tl: targetLang,
    });
    const res = await fetchFn(`${CLIENTS5_ENDPOINT}?${params.toString()}`, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({ q: text }).toString(),
      signal,
    });
    if (!res || !res.ok) throw new Error(`Clients5 POST HTTP ${res ? res.status : 0}`);
    const json = await res.json();
    const out = extractTextFromClients5Json(json);
    if (!out) throw new Error('Clients5 POST empty response');
    return out;
  }

  async function tryGtxGet(fetchFn, text, sourceLang, targetLang, signal) {
    const params = new URLSearchParams({
      client: 'gtx',
      sl: sourceLang || 'auto',
      tl: targetLang,
      dt: 't',
      q: text,
    });
    const res = await fetchFn(`${GTX_ENDPOINT}?${params.toString()}`, {
      method: 'GET',
      credentials: 'omit',
      signal,
    });
    if (!res || !res.ok) throw new Error(`GTX GET HTTP ${res ? res.status : 0}`);
    const json = await res.json();
    const out = extractTextFromGtxJson(json);
    if (!out) throw new Error('GTX GET empty response');
    return out;
  }

  async function requestTranslate(text, sourceLang, targetLang, opts) {
    const fetchFn = (opts && opts.fetchFn) || globalThis.fetch;
    const signal = opts && opts.signal;
    if (typeof fetchFn !== 'function') {
      throw new Error('Fetch is not available.');
    }

    const attempts = [
      () => tryGtxPost(fetchFn, text, sourceLang, targetLang, signal),
      () => tryClients5Post(fetchFn, text, sourceLang, targetLang, signal),
    ];
    if (text.length <= 1400) {
      attempts.push(() => tryGtxGet(fetchFn, text, sourceLang, targetLang, signal));
    }

    let lastErr = null;
    for (let round = 0; round <= RETRIES; round++) {
      for (const run of attempts) {
        if (signal && signal.aborted) {
          throw new DOMException('Cancelled', 'AbortError');
        }
        try {
          return await run();
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          lastErr = err;
        }
      }
      if (round < RETRIES) {
        await sleep(500 * (round + 1));
      }
    }
    try { console.warn('[GetSubtitle][Translate]', lastErr); } catch {}
    throw lastErr || new Error('Translation failed.');
  }

  function parseMarkedOutput(translated, expectedCount) {
    const map = new Map();
    const parts = String(translated || '').split(MARKER_SPLIT_RE);
    if (parts.length < 3) return null;
    for (let i = 1; i + 1 < parts.length; i += 2) {
      const idx = parseInt(parts[i], 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= expectedCount) continue;
      map.set(idx, cleanTranslatedLine(parts[i + 1]));
    }
    if (map.size !== expectedCount) return null;
    const out = new Array(expectedCount);
    for (let i = 0; i < expectedCount; i++) {
      out[i] = map.get(i);
    }
    return out;
  }

  async function translateSlice(items, sourceLang, targetLang, opts) {
    const count = items.length;
    if (count === 0) return [];

    if (count === 1) {
      const raw = items[0];
      if (!raw) return [''];
      let translated = await requestTranslate(raw, sourceLang, targetLang, opts);
      // If source language tag was wrong and Google echoed the input unchanged, retry once with sl=auto
      if (cleanTranslatedLine(translated) === raw.trim() && sourceLang !== 'auto') {
        try {
          translated = await requestTranslate(raw, 'auto', targetLang, opts);
        } catch {}
      }
      return [cleanTranslatedLine(translated) || raw];
    }

    const payload = items
      .map((txt, idx) => `${MARKER_OPEN}${idx}${MARKER_CLOSE}\n${txt}`)
      .join('\n');

    const translated = await requestTranslate(payload, sourceLang, targetLang, opts);
    const parsed = parseMarkedOutput(translated, count);
    if (parsed) {
      return parsed.map((val, idx) => (val || items[idx]));
    }

    const mid = Math.ceil(count / 2);
    const left = await translateSlice(items.slice(0, mid), sourceLang, targetLang, opts);
    const right = await translateSlice(items.slice(mid), sourceLang, targetLang, opts);
    return left.concat(right);
  }

  function buildBatches(texts) {
    const batches = [];
    let current = [];
    let currentChars = 0;

    for (let i = 0; i < texts.length; i++) {
      const t = texts[i];
      const len = t.length + 14;
      if (current.length > 0 && (current.length >= MAX_BATCH_CUES || currentChars + len > MAX_BATCH_CHARS)) {
        batches.push(current);
        current = [];
        currentChars = 0;
      }
      current.push({ index: i, text: t });
      currentChars += len;
    }
    if (current.length > 0) batches.push(current);
    return batches;
  }

  async function translateCues(cues, targetLang, options) {
    const opts = options || {};
    const target = normalizeTargetLang(targetLang);
    if (!target || !Array.isArray(cues) || cues.length === 0) {
      return { cues, translated: false, targetLang: '', failedBatches: 0, totalBatches: 0 };
    }

    const sourceLang = normalizeSourceLang(opts.sourceLang);
    if (sourceLang !== 'auto' && sourceLang.toLowerCase() === target.toLowerCase()) {
      return { cues, translated: false, targetLang: target, failedBatches: 0, totalBatches: 0 };
    }
    const signal = opts.signal;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

    const unwrapped = cues.map((c) => unwrapOuterTag(c.text));
    const uniqueTexts = [];
    const uniqueIndexByText = new Map();
    const cueToUnique = new Array(cues.length);

    for (let i = 0; i < unwrapped.length; i++) {
      const inner = normalizeAllCapsForTranslation(unwrapped[i].inner.trim());
      if (!inner) {
        cueToUnique[i] = -1;
        continue;
      }
      if (!uniqueIndexByText.has(inner)) {
        uniqueIndexByText.set(inner, uniqueTexts.length);
        uniqueTexts.push(inner);
      }
      cueToUnique[i] = uniqueIndexByText.get(inner);
    }

    const translatedUnique = uniqueTexts.slice();
    const batches = buildBatches(uniqueTexts);
    const totalBatches = batches.length;
    let doneBatches = 0;
    let failedBatches = 0;

    if (onProgress) onProgress({ done: 0, total: totalBatches });

    let nextIdx = 0;
    async function worker() {
      while (true) {
        if (signal && signal.aborted) {
          throw new DOMException('Cancelled', 'AbortError');
        }
        const bIdx = nextIdx++;
        if (bIdx >= totalBatches) return;
        const batch = batches[bIdx];
        const items = batch.map((b) => b.text);
        try {
          const out = await translateSlice(items, sourceLang, target, opts);
          for (let j = 0; j < batch.length; j++) {
            translatedUnique[batch[j].index] = out[j] || batch[j].text;
          }
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          failedBatches++;
        }
        doneBatches++;
        if (onProgress) onProgress({ done: doneBatches, total: totalBatches });
      }
    }

    const lanes = [];
    const laneCount = Math.min(CONCURRENCY, Math.max(1, totalBatches));
    for (let i = 0; i < laneCount; i++) lanes.push(worker());
    await Promise.all(lanes);

    if (failedBatches === totalBatches && totalBatches > 0) {
      throw new Error('Translation failed. Check your connection and try again.');
    }

    const nextCues = cues.map((c, i) => {
      const uIdx = cueToUnique[i];
      if (uIdx < 0) return { ...c };
      const rebuilt = rewrapTag(unwrapped[i].tags || unwrapped[i].tag, translatedUnique[uIdx]);
      return { ...c, text: rebuilt || c.text };
    });

    return {
      cues: nextCues,
      translated: true,
      targetLang: target,
      failedBatches,
      totalBatches,
    };
  }

  const api = {
    SUPPORTED_TARGETS,
    POPULAR_TARGET_CODES,
    normalizeTargetLang,
    normalizeSourceLang,
    normalizeAllCapsForTranslation,
    unwrapOuterTag,
    rewrapTag,
    parseMarkedOutput,
    buildBatches,
    translateCues,
  };

  root.GetSubtitleTranslator = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
