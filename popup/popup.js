(function initGetSubtitlePopup() {
  'use strict';

  const Engine = globalThis.MaxSubEngine;
  const Translator = globalThis.GetSubtitleTranslator;
  const SETTINGS_KEY = 'maxsub_settings_v1';

  const DEFAULT_SETTINGS = {
    format: 'srt',
    offsetMs: 0,
    stripSdh: false,
    bom: false,
    translateTo: '',
  };

  // Single source of truth from src/translator.js (all Google Translate languages)
  const TRANSLATE_LANGS = (Translator && Array.isArray(Translator.SUPPORTED_TARGETS))
    ? Translator.SUPPORTED_TARGETS
    : [{ code: '', label: 'Off', keywords: 'off none' }];
  const POPULAR_CODES = (Translator && Array.isArray(Translator.POPULAR_TARGET_CODES))
    ? Translator.POPULAR_TARGET_CODES
    : ['si', 'en', 'ta', 'hi'];

  const LANG_ALIASES = {
    en: 'english eng us uk',
    si: 'sinhala sin sinhalese සිංහල',
    ta: 'tamil tam தமிழ்',
    hi: 'hindi hin हिन्दी',
    es: 'spanish esp spa espanol español',
    fr: 'french fre fra francais français',
    de: 'german deu ger deutsch',
    pt: 'portuguese por brazil brasil',
    it: 'italian ita',
    ja: 'japanese jpn jap 日本語',
    ko: 'korean kor 한국어',
    zh: 'chinese zho chi cmn mandarin cantonese 中文',
    ar: 'arabic ara العربية',
    ru: 'russian rus',
    nl: 'dutch nld dut',
    tr: 'turkish tur',
    pl: 'polish pol',
    th: 'thai tha',
    vi: 'vietnamese vie',
    id: 'indonesian ind',
    ms: 'malay msa',
    sv: 'swedish swe',
    no: 'norwegian nor nob',
    da: 'danish dan',
    fi: 'finnish fin',
  };

  let settings = { ...DEFAULT_SETTINGS };
  let activeTabId = -1;
  let isSupportedSite = false;
  let tracks = [];
  let mediaTitle = '';
  let providerName = '';
  let selectedKey = '';
  let searchQuery = '';
  let trQuery = '';
  let trPopoverOpen = false;
  let isWorking = false;
  let isScanning = false;
  let lastDlState = null;
  let optionsOpen = false;
  let previewOpen = false;
  let copyTimer = 0;

  const el = {
    shell: document.getElementById('shell'),
    btnRescan: document.getElementById('btn-rescan'),
    searchWrap: document.getElementById('search-wrap'),
    inpSearch: document.getElementById('inp-search'),
    btnSearchClear: document.getElementById('btn-search-clear'),
    error: document.getElementById('error'),
    cardTop: document.getElementById('card-top'),
    mediaTitle: document.getElementById('media-title'),
    trackCount: document.getElementById('track-count'),
    trackList: document.getElementById('track-list'),
    emptyState: document.getElementById('empty-state'),
    emptyTitle: document.getElementById('empty-title'),
    emptyHint: document.getElementById('empty-hint'),
    translateBar: document.getElementById('translate-bar'),
    btnTranslate: document.getElementById('btn-translate'),
    translateCurrent: document.getElementById('translate-current'),
    trPopover: document.getElementById('tr-popover'),
    inpTrSearch: document.getElementById('inp-tr-search'),
    btnTrClose: document.getElementById('btn-tr-close'),
    trList: document.getElementById('tr-list'),
    btnDownload: document.getElementById('btn-download'),
    ctaProgress: document.getElementById('cta-progress'),
    ctaIcon: document.getElementById('cta-icon'),
    ctaLabel: document.getElementById('cta-label'),
    btnCopy: document.getElementById('btn-copy'),
    copyIcon: document.getElementById('copy-icon'),
    formatBtns: document.querySelectorAll('.seg-btn'),
    btnOptions: document.getElementById('btn-options'),
    optionsDrawer: document.getElementById('options-drawer'),
    btnMinus: document.getElementById('btn-minus'),
    btnPlus: document.getElementById('btn-plus'),
    inpOffset: document.getElementById('inp-offset'),
    chkStripSdh: document.getElementById('chk-strip-sdh'),
    chkBom: document.getElementById('chk-bom'),
    btnPreview: document.getElementById('btn-preview'),
    btnSaveAll: document.getElementById('btn-save-all'),
    btnClear: document.getElementById('btn-clear'),
    btnReset: document.getElementById('btn-reset'),
    previewPane: document.getElementById('preview-pane'),
    previewMeta: document.getElementById('preview-meta'),
    previewBody: document.getElementById('preview-body'),
  };

  const DOWNLOAD_ICON_PATH = 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3';
  const CHECK_ICON_PATH = 'M20 6L9 17l-5-5';
  const STOP_ICON_PATH = 'M6 6h12v12H6z';

  function setError(msg, isWarning) {
    el.error.textContent = msg || '';
    el.error.classList.toggle('is-warning', Boolean(msg && isWarning));
  }

  function formatOffsetDisplay(ms) {
    const sec = (ms || 0) / 1000;
    const digits = ms % 10 ? 3 : ms % 100 ? 2 : 1;
    return sec.toFixed(digits);
  }

  function isSupportedUrl(url) {
    return /^https?:\/\//i.test(String(url || ''));
  }

  function getTranslateLabel(code) {
    const found = TRANSLATE_LANGS.find((l) => l.code === code);
    return found ? found.label : 'Off';
  }

  function getTrackSearchText(t) {
    const baseLang = String(t.lang || '').toLowerCase().split('-')[0];
    const alias = LANG_ALIASES[baseLang] || '';
    return `${t.label || ''} ${t.lang || ''} ${alias} ${t.isSdh ? 'sdh cc' : ''} ${t.isForced ? 'forced' : ''}`.toLowerCase();
  }

  function getVisibleTracks() {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return tracks;
    const tokens = q.split(/\s+/).filter(Boolean);
    return tracks.filter((t) => {
      const hay = getTrackSearchText(t);
      return tokens.every((tok) => hay.includes(tok));
    });
  }

  function getSelectedTrack() {
    return tracks.find((t) => t.key === selectedKey) || null;
  }

  function pickDefaultTrack(list) {
    if (!list || list.length === 0) return '';
    const unenc = list.filter((t) => !t.encrypted);
    const pool = unenc.length > 0 ? unenc : list;
    const enStd = pool.find((t) => /^en\b/i.test(t.lang) && !t.isForced && !t.isSdh);
    if (enStd) return enStd.key;
    const enAny = pool.find((t) => /^en\b/i.test(t.lang) && !t.isForced);
    if (enAny) return enAny.key;
    return pool[0].key;
  }

  function setCtaIcon(pathD) {
    const path = el.ctaIcon.querySelector('path');
    if (path) path.setAttribute('d', pathD);
  }

  function ensureSelectedVisible() {
    const active = el.trackList.querySelector('.track-item.is-selected');
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' });
    }
  }

  function makeCheckSvg() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'check-icon');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', CHECK_ICON_PATH);
    svg.appendChild(path);
    return svg;
  }

  function createTrItem(item) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tr-item';
    btn.setAttribute('role', 'option');
    const isSelected = (settings.translateTo || '') === item.code;
    btn.classList.toggle('is-selected', isSelected);
    btn.setAttribute('aria-selected', String(isSelected));
    btn.dataset.code = item.code;

    const label = document.createElement('span');
    label.textContent = item.label;
    btn.appendChild(label);

    if (isSelected) {
      const chk = document.createElement('span');
      chk.className = 'tr-item-check';
      chk.textContent = '✓';
      btn.appendChild(chk);
    } else if (item.code) {
      const codeEl = document.createElement('span');
      codeEl.className = 'tr-item-code';
      codeEl.textContent = item.code;
      btn.appendChild(codeEl);
    }
    return btn;
  }

  function addTrSectionLabel(frag, text) {
    const lbl = document.createElement('div');
    lbl.className = 'tr-section-label';
    lbl.textContent = text;
    frag.appendChild(lbl);
  }

  function renderTranslateList() {
    const q = trQuery.trim().toLowerCase();
    el.trList.textContent = '';

    const frag = document.createDocumentFragment();
    if (q) {
      const tokens = q.split(/\s+/).filter(Boolean);
      const filtered = TRANSLATE_LANGS.filter((l) => {
        const hay = `${l.label} ${l.code} ${l.keywords || ''}`.toLowerCase();
        return tokens.every((tok) => hay.includes(tok));
      });
      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tr-empty';
        empty.textContent = 'No match';
        el.trList.appendChild(empty);
        return;
      }
      for (const item of filtered) frag.appendChild(createTrItem(item));
      el.trList.appendChild(frag);
      return;
    }

    // Default clean grouped view: Off -> Popular -> All languages (A-Z)
    const offItem = TRANSLATE_LANGS.find((l) => l.code === '');
    if (offItem) frag.appendChild(createTrItem(offItem));

    const popularSet = new Set(POPULAR_CODES);
    const popularItems = POPULAR_CODES
      .map((c) => TRANSLATE_LANGS.find((l) => l.code === c))
      .filter(Boolean);
    if (popularItems.length > 0) {
      addTrSectionLabel(frag, 'Popular');
      for (const item of popularItems) frag.appendChild(createTrItem(item));
    }

    const rest = TRANSLATE_LANGS.filter((l) => l.code && !popularSet.has(l.code));
    if (rest.length > 0) {
      addTrSectionLabel(frag, `All languages (${rest.length})`);
      for (const item of rest) frag.appendChild(createTrItem(item));
    }
    el.trList.appendChild(frag);
  }

  function setTrPopoverOpen(open) {
    trPopoverOpen = Boolean(open);
    el.btnTranslate.setAttribute('aria-expanded', String(trPopoverOpen));
    el.trPopover.classList.toggle('is-hidden', !trPopoverOpen);
    if (trPopoverOpen) {
      trQuery = '';
      el.inpTrSearch.value = '';
      renderTranslateList();
      setTimeout(() => el.inpTrSearch.focus(), 20);
    }
  }

  function renderTracks() {
    const visible = getVisibleTracks();
    const unencVisible = visible.filter((t) => !t.encrypted);
    const isFiltered = searchQuery.trim().length > 0;

    el.searchWrap.classList.toggle('is-hidden', tracks.length <= 2);
    el.btnSearchClear.classList.toggle('is-hidden', !isFiltered);

    const metaLine = providerName && mediaTitle
      ? `${providerName} · ${mediaTitle}`
      : (mediaTitle || providerName || '');
    el.cardTop.classList.toggle('is-hidden', tracks.length === 0);
    el.mediaTitle.textContent = tracks.length > 0 ? (metaLine || 'Subtitles') : '';
    el.mediaTitle.title = tracks.length > 0 ? metaLine : '';
    el.trackCount.textContent = tracks.length > 0
      ? (isFiltered ? `${visible.length} / ${tracks.length}` : `${tracks.length}`)
      : '';

    el.btnClear.classList.toggle('is-hidden', tracks.length === 0 || isWorking);
    el.btnPreview.classList.toggle('is-hidden', !getSelectedTrack() || isWorking);
    el.btnSaveAll.classList.toggle('is-hidden', isWorking || unencVisible.length < 2);
    if (unencVisible.length >= 2) {
      el.btnSaveAll.textContent = isFiltered ? `Save ${unencVisible.length}` : 'Save all';
    }

    const hasTracks = tracks.length > 0;
    el.emptyState.classList.toggle('is-hidden', hasTracks && visible.length > 0);
    if (!hasTracks) {
      if (!isSupportedSite) {
        el.emptyTitle.textContent = 'Open a video page';
        el.emptyHint.textContent = 'Play a video and refresh.';
      } else {
        el.emptyTitle.textContent = isScanning ? 'Looking for subtitles…' : 'No subtitles found';
        el.emptyHint.textContent = 'Play a video and refresh.';
      }
    } else if (visible.length === 0) {
      el.emptyTitle.textContent = 'No match';
      el.emptyHint.textContent = 'Try another language name or code.';
    }

    el.trackList.textContent = '';
    const frag = document.createDocumentFragment();

    for (const t of visible) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'track-item';
      btn.setAttribute('role', 'option');
      const isSelected = t.key === selectedKey;
      btn.classList.toggle('is-selected', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
      btn.dataset.key = t.key;

      const left = document.createElement('span');
      left.className = 'track-left';

      const name = document.createElement('span');
      name.className = 'track-name';
      name.textContent = t.label || Engine.resolveLanguageName(t.lang);
      name.title = name.textContent;
      left.appendChild(name);

      if (t.isSdh) {
        const sdh = document.createElement('span');
        sdh.className = 'tag';
        sdh.textContent = 'SDH';
        left.appendChild(sdh);
      }
      if (t.isForced) {
        const forced = document.createElement('span');
        forced.className = 'tag is-forced';
        forced.textContent = 'Forced';
        left.appendChild(forced);
      }
      if (t.encrypted) {
        const enc = document.createElement('span');
        enc.className = 'tag is-encrypted';
        enc.textContent = 'DRM';
        left.appendChild(enc);
      }

      const meta = document.createElement('span');
      meta.className = 'track-meta';
      meta.appendChild(makeCheckSvg());

      btn.appendChild(left);
      btn.appendChild(meta);
      frag.appendChild(btn);
    }

    el.trackList.appendChild(frag);
  }

  function render() {
    const sel = getSelectedTrack();
    const fmtLabel = settings.format.toUpperCase();
    const trCode = settings.translateTo ? settings.translateTo.toUpperCase() : '';
    const ctaBaseLabel = trCode ? `Download ${fmtLabel} · ${trCode}` : `Download ${fmtLabel}`;

    el.shell.classList.toggle('is-options-open', optionsOpen);
    el.shell.classList.toggle('is-preview-open', optionsOpen && previewOpen && Boolean(sel));
    el.btnRescan.classList.toggle('is-spinning', isScanning);

    // Inline Translate trigger
    el.translateCurrent.textContent = getTranslateLabel(settings.translateTo || '');
    el.btnTranslate.classList.toggle('is-active', Boolean(settings.translateTo));

    el.btnDownload.classList.remove('is-working', 'is-done');
    if (isWorking) {
      el.btnDownload.disabled = false;
      el.btnDownload.classList.add('is-working');
      const pct = lastDlState && lastDlState.total > 0
        ? Math.min(100, Math.round((lastDlState.done / lastDlState.total) * 100))
        : 12;
      el.ctaProgress.style.setProperty('--progress', `${pct}%`);
      setCtaIcon(STOP_ICON_PATH);
      el.ctaLabel.textContent = (lastDlState && lastDlState.phase) ? `${lastDlState.phase}` : 'Saving…';
      el.btnCopy.disabled = true;
    } else if (lastDlState && lastDlState.status === 'done' && lastDlState.batch) {
      el.btnDownload.disabled = false;
      el.btnDownload.classList.add('is-done');
      el.ctaProgress.style.setProperty('--progress', '0%');
      setCtaIcon(CHECK_ICON_PATH);
      el.ctaLabel.textContent = `Saved ${lastDlState.saved}/${lastDlState.total} files`;
      el.btnCopy.disabled = !sel || sel.encrypted;
    } else if (lastDlState && lastDlState.status === 'done' && lastDlState.trackKey === selectedKey) {
      el.btnDownload.disabled = false;
      el.btnDownload.classList.add('is-done');
      el.ctaProgress.style.setProperty('--progress', '0%');
      setCtaIcon(CHECK_ICON_PATH);
      el.ctaLabel.textContent = lastDlState.translated && lastDlState.translateTo
        ? `Saved ${fmtLabel} · ${lastDlState.translateTo.toUpperCase()}`
        : `Saved ${fmtLabel}`;
      el.btnCopy.disabled = false;
    } else if (!sel) {
      el.btnDownload.disabled = true;
      el.ctaProgress.style.setProperty('--progress', '0%');
      setCtaIcon(DOWNLOAD_ICON_PATH);
      el.ctaLabel.textContent = ctaBaseLabel;
      el.btnCopy.disabled = true;
    } else if (sel.encrypted) {
      el.btnDownload.disabled = true;
      el.ctaProgress.style.setProperty('--progress', '0%');
      setCtaIcon(DOWNLOAD_ICON_PATH);
      el.ctaLabel.textContent = 'DRM-protected';
      el.btnCopy.disabled = true;
    } else {
      el.btnDownload.disabled = false;
      el.ctaProgress.style.setProperty('--progress', '0%');
      setCtaIcon(DOWNLOAD_ICON_PATH);
      el.ctaLabel.textContent = ctaBaseLabel;
      el.btnCopy.disabled = false;
    }

    el.formatBtns.forEach((b) => {
      const active = b.dataset.format === settings.format;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', String(active));
    });

    if (document.activeElement !== el.inpOffset) {
      el.inpOffset.value = formatOffsetDisplay(settings.offsetMs);
    }
    el.chkStripSdh.checked = Boolean(settings.stripSdh);
    el.chkBom.checked = Boolean(settings.bom);

    el.btnOptions.setAttribute('aria-expanded', String(optionsOpen));
    el.optionsDrawer.classList.toggle('is-hidden', !optionsOpen);
    el.previewPane.classList.toggle('is-hidden', !previewOpen || !sel);
    el.btnPreview.textContent = previewOpen ? 'Hide preview' : 'Preview';

    renderTracks();
  }

  function applyState(state) {
    if (!state) return;
    tracks = Array.isArray(state.tracks) ? state.tracks : [];
    mediaTitle = state.title || '';
    providerName = state.provider || '';
    if (!selectedKey || !tracks.some((t) => t.key === selectedKey)) {
      selectedKey = pickDefaultTrack(tracks);
    }
  }

  async function saveSettings() {
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings }).catch(() => {});
  }

  async function loadTabState() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) {
        activeTabId = -1;
        isSupportedSite = false;
        tracks = [];
        render();
        return;
      }

      activeTabId = tab.id;
      isSupportedSite = isSupportedUrl(tab.url || '');

      const res = await chrome.runtime.sendMessage({ type: 'MAXSUB_GET_STATE', tabId: activeTabId }).catch(() => null);
      if (res && res.ok && res.state) {
        applyState(res.state);
        lastDlState = res.downloadState || null;
        isWorking = Boolean(lastDlState && lastDlState.status === 'working');
      }
    } catch {
      setError('Could not inspect this tab.');
    }
    render();
  }

  async function rescanTab() {
    if (activeTabId < 0 || !isSupportedSite) {
      render();
      return;
    }
    setError('');
    isScanning = true;
    render();
    try {
      const res = await chrome.runtime.sendMessage({ type: 'MAXSUB_RESCAN_TAB', tabId: activeTabId }).catch(() => null);
      if (res && res.ok && res.state) {
        applyState(res.state);
      }
    } catch {
      setError('Could not refresh. Try reloading the page.');
    } finally {
      isScanning = false;
      render();
    }
  }

  async function clearTracks() {
    if (activeTabId < 0 || isWorking) return;
    setError('');
    previewOpen = false;
    searchQuery = '';
    el.inpSearch.value = '';
    await chrome.runtime.sendMessage({ type: 'MAXSUB_CLEAR_TAB', tabId: activeTabId }).catch(() => {});
    tracks = [];
    selectedKey = '';
    lastDlState = null;
    render();
  }

  async function triggerDownload() {
    if (activeTabId < 0) return;

    if (isWorking) {
      await chrome.runtime.sendMessage({ type: 'MAXSUB_CANCEL_DOWNLOAD', tabId: activeTabId }).catch(() => {});
      isWorking = false;
      lastDlState = null;
      render();
      return;
    }

    const sel = getSelectedTrack();
    if (!sel || sel.encrypted) return;

    setTrPopoverOpen(false);
    setError('');
    isWorking = true;
    lastDlState = { status: 'working', trackKey: sel.key, phase: 'Preparing…', done: 0, total: 1 };
    render();

    const res = await chrome.runtime.sendMessage({
      type: 'MAXSUB_DOWNLOAD_TRACK',
      tabId: activeTabId,
      trackKey: sel.key,
      options: { ...settings },
    }).catch((err) => ({ ok: false, error: err && err.message ? err.message : 'Download failed.' }));

    isWorking = false;
    if (res && res.ok) {
      lastDlState = res;
      if (res.warning) {
        setError(`Saved with notice: ${res.warning.trim()}`, true);
      }
      if (previewOpen && Array.isArray(res.previewCues)) {
        renderPreview(res.previewCues, res.cueCount, res.durationMs);
      }
    } else if (res && res.cancelled) {
      lastDlState = null;
    } else {
      lastDlState = null;
      setError((res && res.error) || 'Failed to save subtitles.');
    }
    render();
  }

  async function triggerBatchDownload() {
    if (activeTabId < 0 || isWorking) return;
    const targets = getVisibleTracks().filter((t) => !t.encrypted);
    if (targets.length === 0) return;

    setTrPopoverOpen(false);
    setError('');
    isWorking = true;
    lastDlState = { status: 'working', phase: `Saving 1/${targets.length}…`, done: 0, total: targets.length };
    render();

    const res = await chrome.runtime.sendMessage({
      type: 'MAXSUB_DOWNLOAD_BATCH',
      tabId: activeTabId,
      trackKeys: targets.map((t) => t.key),
      options: { ...settings },
    }).catch((err) => ({ ok: false, error: err && err.message ? err.message : 'Save failed.' }));

    isWorking = false;
    if (res && res.cancelled) {
      lastDlState = null;
    } else if (res && res.ok) {
      lastDlState = res;
      if (res.failed > 0) {
        setError(`${res.failed} of ${res.total} tracks could not be saved.`, true);
      }
    } else {
      lastDlState = null;
      setError((res && res.error) || 'Could not save subtitle tracks.');
    }
    render();
  }

  async function copyToClipboard() {
    const sel = getSelectedTrack();
    if (activeTabId < 0 || !sel || sel.encrypted || isWorking) return;

    setTrPopoverOpen(false);
    setError('');
    isWorking = true;
    lastDlState = { status: 'working', trackKey: sel.key, phase: 'Copying…', done: 0, total: 1 };
    render();

    const res = await chrome.runtime.sendMessage({
      type: 'MAXSUB_PREVIEW_TRACK',
      tabId: activeTabId,
      trackKey: sel.key,
      options: { ...settings, includeContent: true },
    }).catch(() => ({ ok: false, error: 'Could not prepare subtitles.' }));

    isWorking = false;
    if (!res || !res.ok || !res.content) {
      lastDlState = null;
      setError((res && res.error) || 'Could not copy subtitles.');
      render();
      return;
    }

    try {
      await navigator.clipboard.writeText(res.content);
      clearTimeout(copyTimer);
      el.btnCopy.classList.add('is-copied');
      const path = el.copyIcon.querySelector('path');
      const rect = el.copyIcon.querySelector('rect');
      if (rect) rect.classList.add('is-hidden');
      if (path) path.setAttribute('d', CHECK_ICON_PATH);

      copyTimer = setTimeout(() => {
        el.btnCopy.classList.remove('is-copied');
        if (rect) rect.classList.remove('is-hidden');
        if (path) path.setAttribute('d', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1');
      }, 1500);
    } catch {
      setError('Clipboard permission denied.');
    }

    lastDlState = null;
    render();
  }

  function renderPreview(previewCues, cueCount, durationMs) {
    el.previewMeta.textContent = `${cueCount.toLocaleString()} cues · ${Engine.formatDurationLabel(durationMs)}`;
    const snippet = settings.format === 'vtt'
      ? Engine.formatVtt(previewCues, { eol: '\n' })
      : Engine.formatSrt(previewCues, { eol: '\n' });
    el.previewBody.textContent = snippet.trim();
  }

  async function togglePreview() {
    if (previewOpen) {
      previewOpen = false;
      render();
      return;
    }
    const sel = getSelectedTrack();
    if (activeTabId < 0 || !sel || sel.encrypted || isWorking) return;

    setTrPopoverOpen(false);
    setError('');
    previewOpen = true;
    el.previewMeta.textContent = 'Loading…';
    el.previewBody.textContent = '';
    render();

    const res = await chrome.runtime.sendMessage({
      type: 'MAXSUB_PREVIEW_TRACK',
      tabId: activeTabId,
      trackKey: sel.key,
      options: { ...settings, includeContent: false },
    }).catch(() => null);

    if (selectedKey !== sel.key || !previewOpen) return;

    if (res && res.ok && Array.isArray(res.previewCues)) {
      renderPreview(res.previewCues, res.cueCount, res.durationMs);
    } else {
      previewOpen = false;
      setError((res && res.error) || 'Could not preview this track.');
    }
    render();
  }

  function moveSelection(delta) {
    const visible = getVisibleTracks();
    if (visible.length === 0) return;
    const idx = visible.findIndex((t) => t.key === selectedKey);
    const nextIdx = idx < 0 ? 0 : (idx + delta + visible.length) % visible.length;
    selectedKey = visible[nextIdx].key;
    previewOpen = false;
    if (lastDlState && lastDlState.status === 'done' && lastDlState.trackKey !== selectedKey) {
      lastDlState = null;
    }
    render();
    ensureSelectedVisible();
  }

  function setOffsetMs(nextMs) {
    settings.offsetMs = Math.max(-600000, Math.min(600000, Math.round(nextMs)));
    if (lastDlState && lastDlState.status === 'done') lastDlState = null;
    void saveSettings();
    render();
  }

  function commitOffsetInput() {
    const raw = el.inpOffset.value.trim().replace(/s$/i, '').replace(',', '.');
    const val = raw ? Number(raw) : NaN;
    if (Number.isFinite(val)) setOffsetMs(val * 1000);
    else render();
  }

  // Events
  el.btnRescan.addEventListener('click', () => void rescanTab());
  el.btnDownload.addEventListener('click', () => void triggerDownload());
  el.btnCopy.addEventListener('click', () => void copyToClipboard());
  el.btnPreview.addEventListener('click', () => void togglePreview());
  el.btnSaveAll.addEventListener('click', () => void triggerBatchDownload());
  el.btnClear.addEventListener('click', () => void clearTracks());

  el.btnTranslate.addEventListener('click', (e) => {
    e.stopPropagation();
    setTrPopoverOpen(!trPopoverOpen);
  });

  el.btnTrClose.addEventListener('click', () => setTrPopoverOpen(false));

  el.inpTrSearch.addEventListener('input', () => {
    trQuery = el.inpTrSearch.value;
    renderTranslateList();
  });

  el.inpTrSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = el.trList.querySelector('.tr-item');
      if (first) {
        e.preventDefault();
        first.click();
      }
    }
  });

  el.trList.addEventListener('click', (e) => {
    const item = e.target.closest('.tr-item');
    if (!item || item.dataset.code === undefined) return;
    settings.translateTo = item.dataset.code;
    previewOpen = false;
    if (lastDlState && lastDlState.status === 'done') lastDlState = null;
    void saveSettings();
    setTrPopoverOpen(false);
    render();
  });

  document.addEventListener('click', (e) => {
    if (trPopoverOpen && !el.translateBar.contains(e.target)) {
      setTrPopoverOpen(false);
    }
  });

  el.btnOptions.addEventListener('click', () => {
    setTrPopoverOpen(false);
    optionsOpen = !optionsOpen;
    render();
  });

  el.trackList.addEventListener('click', (e) => {
    const item = e.target.closest('.track-item');
    if (!item || !item.dataset.key) return;
    selectedKey = item.dataset.key;
    previewOpen = false;
    setError('');
    if (lastDlState && lastDlState.status === 'done' && lastDlState.trackKey !== selectedKey) {
      lastDlState = null;
    }
    render();
  });

  el.inpSearch.addEventListener('input', () => {
    searchQuery = el.inpSearch.value;
    renderTracks();
  });

  el.btnSearchClear.addEventListener('click', () => {
    searchQuery = '';
    el.inpSearch.value = '';
    el.inpSearch.focus();
    renderTracks();
  });

  el.formatBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      settings.format = btn.dataset.format === 'vtt' ? 'vtt' : 'srt';
      if (lastDlState && lastDlState.status === 'done') lastDlState = null;
      void saveSettings();
      render();
    });
  });

  el.btnMinus.addEventListener('click', () => setOffsetMs(settings.offsetMs - 500));
  el.btnPlus.addEventListener('click', () => setOffsetMs(settings.offsetMs + 500));
  el.inpOffset.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.inpOffset.blur(); });
  el.inpOffset.addEventListener('blur', commitOffsetInput);

  el.chkStripSdh.addEventListener('change', () => {
    settings.stripSdh = el.chkStripSdh.checked;
    if (lastDlState && lastDlState.status === 'done') lastDlState = null;
    void saveSettings();
    render();
  });

  el.chkBom.addEventListener('change', () => {
    settings.bom = el.chkBom.checked;
    if (lastDlState && lastDlState.status === 'done') lastDlState = null;
    void saveSettings();
    render();
  });

  el.btnReset.addEventListener('click', () => {
    settings = { ...DEFAULT_SETTINGS };
    if (lastDlState && lastDlState.status === 'done') lastDlState = null;
    void saveSettings();
    render();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && trPopoverOpen) {
      e.preventDefault();
      setTrPopoverOpen(false);
      return;
    }
    const tag = document.activeElement && document.activeElement.tagName;
    const typing = tag === 'INPUT' || tag === 'TEXTAREA';
    if (trPopoverOpen) return;
    if (e.key === 'ArrowDown' && (!typing || document.activeElement === el.inpSearch)) {
      e.preventDefault();
      moveSelection(1);
    } else if (e.key === 'ArrowUp' && (!typing || document.activeElement === el.inpSearch)) {
      e.preventDefault();
      moveSelection(-1);
    } else if (e.key === 'Enter' && document.activeElement !== el.btnDownload && (!typing || document.activeElement === el.inpSearch)) {
      const target = document.activeElement;
      if (!target || target === document.body || target === el.inpSearch || target.classList.contains('track-item')) {
        e.preventDefault();
        void triggerDownload();
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'MAXSUB_DL_PROGRESS' && msg.tabId === activeTabId) {
      lastDlState = msg;
      isWorking = msg.status === 'working';
      render();
    } else if (msg.type === 'MAXSUB_STATE_UPDATED' && msg.tabId === activeTabId && msg.state) {
      applyState(msg.state);
      render();
    }
  });

  async function init() {
    const stored = await chrome.storage.local.get(SETTINGS_KEY).catch(() => ({}));
    if (stored && stored[SETTINGS_KEY]) {
      settings = { ...DEFAULT_SETTINGS, ...stored[SETTINGS_KEY] };
    }
    await loadTabState();
    if (isSupportedSite && tracks.length === 0) {
      await rescanTab();
    }
  }

  void init();
})();
