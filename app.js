/* Journal - app logic. Notes, tags and photos live in IndexedDB on this device. */
(function () {
  'use strict';
  const C = window.JournalCore;
  const DB = window.JournalDB;
  const $ = (sel, el) => (el || document).querySelector(sel);
  const view = $('#view');

  const svg = (body, extra) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' + (extra || '') + '>' + body + '</svg>';
  const ICON = {
    tag: svg('<path d="M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/>'),
    import: svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M12 18v-6M9 15l3 3 3-3"/>'),
    download: svg('<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>'),
    restore: svg('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>'),
    close: svg('<path d="M18 6 6 18M6 6l12 12"/>'),
    closeSmall: svg('<path d="M17 7 7 17M7 7l10 10"/>', ' width="14" height="14"'),
    left: svg('<path d="m15 18-6-6 6-6"/>'),
    right: svg('<path d="m9 18 6-6-6-6"/>'),
    edit: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
    trash: svg('<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>'),
    mic: svg('<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v4M8 21h8"/>'),
  };

  // ---------- Voice typing (Chrome's speech recognition) ----------
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const VOICE_LANGS = [['he-IL', 'עברית'], ['en-US', 'English'], ['de-DE', 'Deutsch']];
  const VOICE_KEY = 'journal-voice-lang';
  function getVoiceLang() {
    try {
      const v = localStorage.getItem(VOICE_KEY);
      if (VOICE_LANGS.some(l => l[0] === v)) return v;
    } catch (e) { /* ignore */ }
    return 'he-IL';
  }
  function setVoiceLang(v) {
    try { localStorage.setItem(VOICE_KEY, v); } catch (e) { /* ignore */ }
  }
  let voice = null; // the running dictation session, if any
  function stopVoice() {
    if (!voice) return;
    const v = voice;
    voice = null;
    v.active = false;
    try { v.rec.abort(); } catch (e) { /* ignore */ }
    if (v.ui) v.ui(false);
  }

  // Tiny element builder.
  function h(tag, attrs) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        const v = attrs[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'html') el.innerHTML = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, v);
      }
    }
    for (let i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function append(el, kid) {
    if (kid === null || kid === undefined || kid === false) return;
    if (Array.isArray(kid)) { kid.forEach(k => append(el, k)); return; }
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  function iconBtn(icon, label, onClick, extraClass) {
    return h('button', { class: 'icon-btn' + (extraClass ? ' ' + extraClass : ''), type: 'button', 'aria-label': label, title: label, html: ICON[icon], onclick: onClick });
  }
  const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

  // ---------- State ----------
  const state = {
    entries: [],
    tags: [],
    filterTag: null, // tag id, '__untagged' or null
    query: '',
    searchOpen: false,
    listScroll: 0,
    editor: null,
  };
  let currentRoute = null;

  const tagMap = () => new Map(state.tags.map(t => [t.id, t]));
  const sortTags = () => state.tags.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const cleanTagName = name => String(name || '').trim().replace(/^#+/, '').replace(/\s+/g, ' ');
  const findTag = name => {
    const n = cleanTagName(name).toLowerCase();
    return state.tags.find(t => t.name.toLowerCase() === n);
  };
  function tagCounts() {
    const m = new Map();
    state.entries.forEach(e => (e.tags || []).forEach(id => m.set(id, (m.get(id) || 0) + 1)));
    return m;
  }
  async function ensureTag(name, preferredId) {
    const clean = cleanTagName(name);
    if (!clean) throw new Error('Empty tag name');
    const found = findTag(clean);
    if (found) return found;
    const id = preferredId && !state.tags.some(t => t.id === preferredId) ? preferredId : C.uid();
    const t = { id, name: clean, createdAt: Date.now() };
    await DB.write({ puts: [['tags', t]] });
    state.tags.push(t);
    sortTags();
    return t;
  }

  async function getMeta(key) {
    try { const r = await DB.get('meta', key); return r ? r.value : null; } catch (e) { return null; }
  }
  const setMeta = (key, value) => DB.write({ puts: [['meta', { key, value }]] });

  let persistAsked = false;
  function requestPersist() {
    if (persistAsked || !navigator.storage || !navigator.storage.persist) return;
    persistAsked = true;
    navigator.storage.persist().catch(() => {});
  }

  // ---------- Small UI pieces ----------
  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms || 2600);
  }

  // Dialog: resolves true / the typed text, or false when cancelled.
  function ask(opts) {
    const o = Object.assign({ message: '', ok: 'OK', cancel: 'Cancel', danger: false, input: null }, opts);
    return new Promise(resolve => {
      const field = o.input ? h('input', { type: 'text', placeholder: o.input.placeholder || '', dir: 'auto', autocomplete: 'off', 'aria-label': o.title }) : null;
      if (field) field.value = o.input.value || '';
      const okBtn = h('button', { class: 'btn ' + (o.danger ? 'danger' : 'primary'), type: 'submit' }, o.ok);
      const cancelBtn = o.cancel ? h('button', { class: 'btn', type: 'button' }, o.cancel) : null;
      const form = h('form', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': o.title },
        h('h3', null, o.title), o.message ? h('p', null, o.message) : null, field,
        h('div', { class: 'btn-row' }, cancelBtn, okBtn));
      const wrap = h('div', { class: 'modal-wrap' }, form);
      const done = val => { wrap.remove(); resolve(val); };
      form.addEventListener('submit', ev => { ev.preventDefault(); done(field ? field.value.trim() : true); });
      if (cancelBtn) cancelBtn.addEventListener('click', () => done(false));
      wrap.addEventListener('click', ev => { if (ev.target === wrap && cancelBtn) done(false); });
      document.body.append(wrap);
      setTimeout(() => (field || okBtn).focus(), 30);
    });
  }

  function progress(title) {
    const label = h('p', null, '');
    const fill = h('div', { class: 'bar-fill' });
    const wrap = h('div', { class: 'modal-wrap' },
      h('div', { class: 'modal', role: 'alertdialog', 'aria-busy': 'true', 'aria-label': title },
        h('h3', null, title), label, h('div', { class: 'bar-track' }, fill)));
    document.body.append(wrap);
    return {
      set(text, frac) {
        label.textContent = text;
        if (frac !== undefined) fill.style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + '%';
      },
      close() { wrap.remove(); },
    };
  }

  // ---------- Photos ----------
  const MAX_SIDE = 1600;
  const THUMB_SIDE = 360;
  const urlCache = new Map();

  async function photoURL(id, kind) {
    const key = id + (kind === 'full' ? ':f' : ':t');
    if (urlCache.has(key)) return urlCache.get(key);
    const rec = await DB.get('photos', id);
    if (!rec) return '';
    const url = URL.createObjectURL(kind === 'full' ? rec.blob : (rec.thumb || rec.blob));
    urlCache.set(key, url);
    return url;
  }
  function fillImg(img, id, kind) {
    photoURL(id, kind).then(u => { if (u) img.src = u; }).catch(() => {});
  }
  function revokePhoto(id) {
    [':f', ':t'].forEach(s => {
      const u = urlCache.get(id + s);
      if (u) { URL.revokeObjectURL(u); urlCache.delete(id + s); }
    });
  }
  function loadViaImg(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read this image')); };
      img.src = url;
    });
  }
  async function toJpeg(src, maxSide, quality) {
    const sw = src.width || src.naturalWidth;
    const sh = src.height || src.naturalHeight;
    const scale = Math.min(1, maxSide / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * scale));
    const hh = Math.max(1, Math.round(sh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = hh;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, hh);
    ctx.drawImage(src, 0, 0, w, hh);
    const blob = await new Promise((resolve, reject) =>
      canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Could not save this image'))), 'image/jpeg', quality));
    return { blob, w, h: hh };
  }
  // Shrinks a photo to at most 1600 px (plus a small thumbnail) so the journal stays light.
  async function makePhotoRecord(blob, entryId, name) {
    let src = null;
    try {
      try {
        src = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      } catch (e) {
        src = await loadViaImg(blob);
      }
      const full = await toJpeg(src, MAX_SIDE, 0.85);
      const thumb = await toJpeg(src, THUMB_SIDE, 0.78);
      return { id: C.uid(), entryId, blob: full.blob, thumb: thumb.blob, w: full.w, h: full.h, name: name || '' };
    } catch (e) {
      console.warn('Photo skipped', name, e);
      return null;
    } finally {
      if (src && src.close) src.close();
    }
  }

  // ---------- Navigation ----------
  // In-app history: every entry records how deep it is, so Back inside the app never leaves it by accident.
  const depth = () => (history.state && typeof history.state.depth === 'number' ? history.state.depth : 0);
  function go(hash) {
    history.pushState({ depth: depth() + 1 }, '', hash);
    route();
  }
  function replace(hash) {
    history.replaceState({ depth: depth() }, '', hash);
    route();
  }
  function goBack(fallback) {
    if (depth() > 0) history.back();
    else replace(fallback || '#/');
  }

  function setChrome(o) {
    const opts = Object.assign({ title: 'Journal', logo: false, back: false, notes: false, search: false, menu: false, filter: false, fab: false }, o);
    $('#viewTitle').textContent = opts.title;
    $('#logo').hidden = !opts.logo;
    $('#backBtn').hidden = !opts.back;
    $('#bar').classList.toggle('has-back', opts.back);
    $('#notesBtn').hidden = !opts.notes;
    $('#searchBtn').hidden = !opts.search;
    $('#menuBtn').hidden = !opts.menu;
    $('#searchRow').hidden = !(opts.search && state.searchOpen);
    $('#tagFilter').hidden = true;
    if (opts.filter) renderTagFilter();
    $('#fab').hidden = !opts.fab;
    document.title = opts.title === 'Journal' ? 'Journal' : opts.title + ' · Journal';
  }

  function closeOverlays() {
    document.querySelectorAll('.backdrop, .viewer').forEach(el => el.remove());
  }

  async function route() {
    const hash = location.hash.replace(/^#/, '') || '/';
    const parts = hash.split('/').filter(Boolean);
    const name = parts[0] || 'home';
    if (state.editor) {
      const ed = state.editor;
      const staying = ed.home ? (name === 'home' || (name === 'menu' && state.menuBase !== 'notes')) : (name === 'edit' && parts[1] === ed.id);
      if (!staying) await leaveEditor();
    }
    const onNotes = currentRoute === '/notes' || (currentRoute === '/menu' && state.menuBase === 'notes');
    if (onNotes && name !== 'notes' && name !== 'menu') state.listScroll = window.scrollY;
    closeOverlays();
    currentRoute = hash;
    switch (name) {
      case 'entry': return showDetail(parts[1]);
      case 'photo': return showViewer(parts[1], parseInt(parts[2], 10) || 0);
      case 'notes': return showList();
      case 'new': return replace('#/');
      case 'edit': return showEditor(parts[1]);
      case 'tags': return showTags();
      case 'menu':
        if (state.menuBase === 'notes') showList(); else showHome();
        return showMenu();
      default: return showHome();
    }
  }

  // ---------- List ----------
  function visibleEntries() {
    const q = state.query.trim().toLowerCase();
    const tm = tagMap();
    return state.entries.filter(e => {
      const tags = e.tags || [];
      if (state.filterTag === '__untagged' && tags.length) return false;
      if (state.filterTag && state.filterTag !== '__untagged' && !tags.includes(state.filterTag)) return false;
      if (q) {
        const hay = ((e.title || '') + '\n' + (e.text || '') + '\n' + tags.map(id => (tm.get(id) || {}).name || '').join(' ')).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).sort((a, b) => b.ts - a.ts);
  }

  function renderTagFilter() {
    const nav = $('#tagFilter');
    nav.replaceChildren();
    if (!state.entries.length || !state.tags.length) { nav.hidden = true; return; }
    nav.hidden = false;
    const counts = tagCounts();
    const chip = (label, value, n) => h('button', {
      class: 'chip' + (state.filterTag === value ? ' active' : ''), type: 'button', 'aria-pressed': String(state.filterTag === value),
      onclick: () => { state.filterTag = (value === null || state.filterTag === value) ? null : value; state.listScroll = 0; showList(); },
    }, label, h('span', { class: 'n' }, String(n)));
    nav.append(chip('All', null, state.entries.length));
    state.tags.forEach(t => nav.append(chip(t.name, t.id, counts.get(t.id) || 0)));
    const untagged = state.entries.filter(e => !(e.tags || []).length).length;
    if (untagged) nav.append(chip('Untagged', '__untagged', untagged));
    const active = nav.querySelector('.chip.active');
    if (active && active.scrollIntoView) active.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }

  function emptyState() {
    return h('div', { class: 'empty' },
      h('h2', null, 'No notes yet'),
      h('p', null, 'Tap + to write your first note, or bring in your old journal from Daybook.'),
      h('div', { class: 'btn-row', style: 'justify-content:center' },
        h('button', { class: 'btn primary', type: 'button', id: 'emptyImport', onclick: () => $('#importInput').click() }, 'Import from Daybook')));
  }

  function card(e, tm) {
    const tags = (e.tags || []).map(id => tm.get(id)).filter(Boolean);
    const open = () => { go('#/entry/' + e.id); };
    const preview = e.text ? (e.text.length > 600 ? e.text.slice(0, 600) + '…' : e.text) : '';
    const el = h('article', {
      class: 'card', role: 'button', tabindex: '0', 'data-id': e.id, dir: C.textDir((e.title || '') + ' ' + (e.text || '')),
      onclick: open, onkeydown: ev => { if (ev.key === 'Enter') open(); },
    },
      h('div', { class: 'card-meta' }, h('span', null, C.formatTime(e.ts)), tags.map(t => h('span', { class: 'tag', dir: 'auto' }, t.name))),
      e.title ? h('div', { class: 'card-title', dir: C.textDir(e.title) }, e.title) : null,
      preview ? h('div', { class: 'card-text', dir: C.textDir(preview) }, preview) : null);
    const ph = e.photos || [];
    if (ph.length) {
      const thumbs = h('div', { class: 'thumbs' });
      ph.slice(0, 4).forEach((pid, i) => {
        if (i === 3 && ph.length > 4) { thumbs.append(h('div', { class: 'more' }, '+' + (ph.length - 3))); return; }
        const img = h('img', { alt: '', loading: 'lazy', decoding: 'async' });
        fillImg(img, pid, 'thumb');
        thumbs.append(img);
      });
      el.append(thumbs);
    }
    return el;
  }

  function showList() {
    setChrome({ title: 'Notes', back: true, search: true, menu: true, filter: true, fab: true });
    view.replaceChildren();
    if (!state.entries.length) { view.append(emptyState()); return; }
    const items = visibleEntries();
    const tm = tagMap();
    if (state.filterTag || state.query.trim()) {
      let what = plural(items.length, 'note');
      if (state.filterTag === '__untagged') what += ' without tags';
      else if (state.filterTag && tm.get(state.filterTag)) what += ' tagged “' + tm.get(state.filterTag).name + '”';
      if (state.query.trim()) what += ' matching “' + state.query.trim() + '”';
      view.append(h('p', { class: 'summary' }, what));
    }
    if (!items.length) {
      view.append(h('div', { class: 'empty' }, h('p', null, 'No notes match.')));
      return;
    }
    const frag = document.createDocumentFragment();
    let lastDay = null;
    items.forEach(e => {
      const dk = C.dayKey(e.ts);
      if (dk !== lastDay) { frag.append(h('h2', { class: 'day' }, C.formatDay(e.ts))); lastDay = dk; }
      frag.append(card(e, tm));
    });
    view.append(frag);
    const y = state.listScroll || 0;
    requestAnimationFrame(() => window.scrollTo(0, y));
  }

  // ---------- Detail ----------
  function showDetail(id) {
    const e = state.entries.find(x => x.id === id);
    if (!e) { replace('#/notes'); return; }
    setChrome({ title: 'Note', back: true });
    const tm = tagMap();
    const tags = (e.tags || []).map(t => tm.get(t)).filter(Boolean);
    const photos = e.photos || [];
    const photoWrap = h('div', { class: 'detail-photos' });
    photos.forEach((pid, i) => {
      const img = h('img', { alt: 'Photo ' + (i + 1), decoding: 'async' });
      fillImg(img, pid, 'full');
      photoWrap.append(h('button', { type: 'button', 'aria-label': 'Open photo ' + (i + 1), onclick: () => { go('#/photo/' + e.id + '/' + i); } }, img));
    });
    // Each paragraph gets its own direction, so mixed Hebrew/English notes read naturally.
    const paras = h('div', { class: 'detail-text' });
    (e.text || '').split('\n').forEach(line => {
      if (!line.trim()) paras.append(h('div', { class: 'gap' }));
      else paras.append(h('p', { dir: C.textDir(line) }, line));
    });
    view.replaceChildren(h('article', { class: 'detail', dir: C.textDir((e.title || '') + ' ' + (e.text || '')) },
      h('div', { class: 'detail-date' }, C.formatLongDate(e.ts)),
      e.title ? h('h2', { dir: C.textDir(e.title) }, e.title) : null,
      tags.length ? h('div', { class: 'chips' }, tags.map(t => h('button', {
        class: 'chip selected', type: 'button',
        onclick: () => { state.filterTag = t.id; state.listScroll = 0; goBack('#/notes'); },
      }, t.name))) : null,
      e.text ? paras : null,
      photos.length ? photoWrap : null,
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn primary', type: 'button', id: 'editBtn', onclick: () => { go('#/edit/' + e.id); } }, 'Edit'),
        h('button', { class: 'btn danger', type: 'button', id: 'deleteBtn', onclick: () => deleteEntry(e) }, 'Delete'))));
    window.scrollTo(0, 0);
  }

  async function deleteEntry(e) {
    const n = (e.photos || []).length;
    const ok = await ask({
      title: 'Delete this note?',
      message: 'The note' + (n ? ' and its ' + plural(n, 'photo') : '') + ' will be removed from this phone. This can’t be undone.',
      ok: 'Delete', danger: true,
    });
    if (!ok) return;
    await DB.write({ dels: [['entries', e.id]].concat((e.photos || []).map(p => ['photos', p])) });
    state.entries = state.entries.filter(x => x.id !== e.id);
    (e.photos || []).forEach(revokePhoto);
    toast('Note deleted');
    goBack('#/notes');
  }

  function showViewer(entryId, idx) {
    const e = state.entries.find(x => x.id === entryId);
    if (!e || !(e.photos || []).length) { replace('#/notes'); return; }
    showDetail(entryId);
    const n = e.photos.length;
    const i = Math.max(0, Math.min(idx, n - 1));
    const img = h('img', { alt: 'Photo ' + (i + 1) + ' of ' + n });
    fillImg(img, e.photos[i], 'full');
    const goPhoto = j => replace('#/photo/' + e.id + '/' + j);
    const wrap = h('div', { class: 'viewer', role: 'dialog', 'aria-label': 'Photo' }, img,
      iconBtn('close', 'Close photo', () => goBack('#/entry/' + e.id), 'close'),
      i > 0 ? iconBtn('left', 'Previous photo', () => goPhoto(i - 1), 'prev') : null,
      i < n - 1 ? iconBtn('right', 'Next photo', () => goPhoto(i + 1), 'next') : null,
      n > 1 ? h('div', { class: 'count' }, (i + 1) + ' / ' + n) : null);
    let x0 = null;
    wrap.addEventListener('touchstart', ev => { x0 = ev.touches[0].clientX; }, { passive: true });
    wrap.addEventListener('touchend', ev => {
      if (x0 === null) return;
      const dx = ev.changedTouches[0].clientX - x0;
      x0 = null;
      if (dx < -50 && i < n - 1) goPhoto(i + 1);
      else if (dx > 50 && i > 0) goPhoto(i - 1);
    });
    document.body.append(wrap);
  }

  // ---------- Editor ----------
  const DRAFT_KEY = 'journal-draft';
  function saveDraft(ed) {
    if (!ed || !ed.fields || ed.saved || ed.discarded) return;
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({
        routeId: ed.routeId, date: ed.fields.date.value, title: ed.fields.title.value,
        text: ed.fields.text.value, tags: ed.tags, at: Date.now(),
      }));
    } catch (e) { /* storage full or blocked: drafts are a bonus */ }
  }
  function loadDraft(routeId) {
    try {
      const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
      return d && d.routeId === routeId ? d : null;
    } catch (e) { return null; }
  }
  function clearDraft(routeId) {
    try { if (loadDraft(routeId)) localStorage.removeItem(DRAFT_KEY); } catch (e) { /* ignore */ }
  }

  function editorSnapshot(ed) {
    const date = ed.home && !ed.dateTouched ? '' : ed.fields.date.value;
    return JSON.stringify([date, ed.fields.title.value, ed.fields.text.value, ed.tags, ed.photos, ed.added.length]);
  }
  const isDirty = ed => !!ed.fields && editorSnapshot(ed) !== ed.initial;

  // The text box grows with the note, so the page scrolls (not the box). Re-measuring must not make the
  // page jump, and the cursor must stay below the top bar and above the Save row and the keyboard.
  function autoGrow(t) {
    const y = window.scrollY;
    t.style.height = 'auto';
    t.style.height = Math.max(t.scrollHeight + 2, window.innerHeight * 0.42) + 'px';
    if (window.scrollY !== y) window.scrollTo(0, y);
  }

  const MIRROR_PROPS = ['boxSizing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth',
    'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderStyle', 'fontFamily', 'fontSize', 'fontWeight',
    'fontStyle', 'letterSpacing', 'lineHeight', 'textTransform', 'wordSpacing', 'textIndent', 'direction', 'tabSize'];
  let caretMirror = null;
  // Where the cursor line is on screen: lay the text up to the cursor out in a hidden copy of the box.
  function caretLine(t) {
    const cs = getComputedStyle(t);
    const m = caretMirror || (caretMirror = document.createElement('div'));
    MIRROR_PROPS.forEach(p => { m.style[p] = cs[p]; });
    Object.assign(m.style, { position: 'absolute', visibility: 'hidden', top: '0', left: '-9999px', height: 'auto',
      width: t.offsetWidth + 'px', whiteSpace: 'pre-wrap', overflowWrap: 'break-word' });
    m.textContent = t.value.slice(0, t.selectionEnd);
    const mark = document.createElement('span');
    mark.textContent = '\u200b';
    m.appendChild(mark);
    document.body.appendChild(m);
    const offset = mark.offsetTop;
    m.remove();
    const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.55;
    const top = t.getBoundingClientRect().top + offset - t.scrollTop;
    return { top, bottom: top + lineHeight };
  }

  function revealCaret(t) {
    if (!t || document.activeElement !== t || !t.isConnected) return;
    const c = caretLine(t);
    const vv = window.visualViewport;
    const vTop = vv ? vv.offsetTop : 0;
    const vBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
    const bar = $('#topbar');
    const topLimit = Math.max(vTop, bar ? bar.getBoundingClientRect().bottom : 0) + 8;
    let bottomLimit = vBottom - 12;
    const row = t.form && t.form.querySelector('.btn-row');
    if (row) {
      const rr = row.getBoundingClientRect();
      if (rr.top < vBottom && rr.top > topLimit) bottomLimit = Math.min(bottomLimit, rr.top - 10);
    }
    if (bottomLimit - topLimit < c.bottom - c.top) return;
    if (c.bottom > bottomLimit) window.scrollBy(0, Math.ceil(c.bottom - bottomLimit));
    else if (c.top < topLimit) window.scrollBy(0, Math.floor(c.top - topLimit));
  }

  // After the browser has scrolled on its own, check once more.
  let revealFrame = 0;
  function scheduleReveal(t) {
    revealCaret(t);
    cancelAnimationFrame(revealFrame);
    revealFrame = requestAnimationFrame(() => revealCaret(t));
  }

  function growAndReveal(t) {
    autoGrow(t);
    scheduleReveal(t);
  }

  // Start page: always a fresh note to write. A half-written note waits here while you look at other pages.
  function showHome() {
    setChrome({ title: 'Journal', logo: true, notes: true, menu: true });
    const c = state.composer;
    if (c && !c.ed.saved && !c.ed.discarded) {
      state.editor = c.ed;
      if (!c.ed.dateTouched) c.ed.fields.date.value = C.tsToLocalInput(Date.now());
      c.ed.refreshTags();
      view.replaceChildren(c.form);
      window.scrollTo(0, 0);
      requestAnimationFrame(() => autoGrow(c.ed.fields.text));
      return;
    }
    state.composer = null;
    showEditor(null, { home: true });
  }

  function showEditor(id, opts) {
    const home = !!(opts && opts.home);
    const existing = id ? state.entries.find(x => x.id === id) : null;
    if (id && !existing) { replace('#/notes'); return; }
    const ed = {
      home,
      routeId: id || 'new',
      id: existing ? existing.id : null,
      tags: existing ? (existing.tags || []).slice() : (state.filterTag && state.filterTag !== '__untagged' ? [state.filterTag] : []),
      photos: existing ? (existing.photos || []).slice() : [],
      removed: [],
      added: [],
      busy: 0,
      pending: Promise.resolve(),
      saved: false,
      discarded: false,
      saving: false,
    };
    state.editor = ed;
    if (!home) setChrome({ title: existing ? 'Edit note' : 'New note', back: true });

    const date = h('input', { type: 'datetime-local', id: 'edDate', required: true, 'aria-label': 'Date and time' });
    date.value = C.tsToLocalInput(existing ? existing.ts : Date.now());
    const title = h('input', { class: 'title-input', id: 'edTitle', type: 'text', placeholder: 'Title (optional)', dir: 'auto', autocomplete: 'off', enterkeyhint: 'next', 'aria-label': 'Title' });
    title.value = existing ? existing.title || '' : '';
    const text = h('textarea', { id: 'edText', placeholder: 'Write here…', dir: 'auto', 'aria-label': 'Note' });
    text.value = existing ? existing.text || '' : '';
    ed.fields = { date, title, text };

    // Tags: tap a tag to put it on the note (tap again to take it off); "+ New tag" makes a new one.
    const picker = h('div', { class: 'chips', id: 'edTags' });
    const tagInput = h('input', { class: 'tag-input', id: 'edTagInput', type: 'text', placeholder: 'New tag name', dir: 'auto', autocomplete: 'off', enterkeyhint: 'done', 'aria-label': 'New tag name' });
    const tagEntry = h('div', { class: 'tag-entry', hidden: true }, tagInput,
      h('button', { class: 'btn', type: 'button', id: 'edTagAdd', onclick: () => addTag(tagInput.value) }, 'Add'));
    function renderTagsUI() {
      picker.replaceChildren();
      state.tags.forEach(t => {
        const on = ed.tags.includes(t.id);
        picker.append(h('button', {
          class: 'chip' + (on ? ' active' : ''), type: 'button', dir: 'auto', 'aria-pressed': String(on),
          onclick: () => { ed.tags = on ? ed.tags.filter(x => x !== t.id) : ed.tags.concat(t.id); changed(); renderTagsUI(); },
        }, t.name));
      });
      picker.append(h('button', {
        class: 'chip create', type: 'button', id: 'edNewTag',
        onclick: () => { tagEntry.hidden = false; tagInput.focus(); },
      }, '+ New tag'));
    }
    ed.refreshTags = renderTagsUI;
    async function addTag(raw) {
      const name = cleanTagName(raw);
      if (!name) return;
      try {
        const t = await ensureTag(name);
        if (!ed.tags.includes(t.id)) ed.tags.push(t.id);
        tagInput.value = '';
        tagEntry.hidden = true;
        changed();
        renderTagsUI();
      } catch (e) { toast('Could not add tag: ' + (e.message || e)); }
    }
    tagInput.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') { ev.preventDefault(); addTag(tagInput.value); }
    });
    tagInput.addEventListener('input', () => {
      if (tagInput.value.includes(',')) {
        const parts = tagInput.value.split(',');
        tagInput.value = parts.pop();
        parts.forEach(p => addTag(p));
      }
    });

    // Photos
    const grid = h('div', { class: 'photo-grid', id: 'edPhotos' });
    const photoInput = h('input', { type: 'file', id: 'edPhotoInput', accept: 'image/*', multiple: true, hidden: true });
    function tile(img, onRemove, label) {
      return h('div', { class: 'ph' }, img, h('button', { class: 'rm', type: 'button', 'aria-label': label, html: ICON.closeSmall, onclick: onRemove }));
    }
    function renderPhotosUI() {
      grid.replaceChildren();
      ed.photos.forEach((pid, i) => {
        const img = h('img', { alt: '' });
        fillImg(img, pid, 'thumb');
        grid.append(tile(img, () => { ed.photos = ed.photos.filter(x => x !== pid); ed.removed.push(pid); changed(); renderPhotosUI(); }, 'Remove photo ' + (i + 1)));
      });
      ed.added.forEach(a => {
        grid.append(tile(h('img', { alt: '', src: a.url }), () => {
          ed.added = ed.added.filter(x => x !== a);
          URL.revokeObjectURL(a.url);
          changed();
          renderPhotosUI();
        }, 'Remove new photo'));
      });
      for (let i = 0; i < ed.busy; i++) grid.append(h('div', { class: 'ph' }, h('div', { class: 'hint', style: 'display:grid;place-items:center;height:100%' }, 'Adding…')));
    }
    photoInput.addEventListener('change', () => {
      const files = Array.from(photoInput.files || []);
      photoInput.value = '';
      if (!files.length) return;
      ed.busy += files.length;
      renderPhotosUI();
      ed.pending = ed.pending.then(async () => {
        for (const f of files) {
          const rec = await makePhotoRecord(f, null, f.name);
          ed.busy -= 1;
          if (rec) ed.added.push({ rec, url: URL.createObjectURL(rec.thumb) });
          else toast('Could not read ' + (f.name || 'a photo'));
          if (state.editor === ed) { changed(); renderPhotosUI(); }
        }
      });
    });

    function changed() {
      clearTimeout(ed.draftTimer);
      ed.draftTimer = setTimeout(() => saveDraft(ed), 600);
    }

    // Voice typing: speech goes in where the cursor was (or at the end).
    let caret = null;
    ['keyup', 'click', 'select', 'input'].forEach(evName => text.addEventListener(evName, () => { caret = text.selectionStart; }));
    const micLabel = h('span', null, 'Speak');
    const micBtn = h('button', { class: 'btn mic', type: 'button', id: 'edMic', 'aria-pressed': 'false', html: ICON.mic });
    micBtn.append(micLabel);
    const langBtn = h('button', { class: 'chip', type: 'button', id: 'edVoiceLang', title: 'Voice typing language' });
    const interim = h('div', { class: 'interim', id: 'edInterim', dir: 'auto' });
    const langName = () => (VOICE_LANGS.find(l => l[0] === getVoiceLang()) || VOICE_LANGS[0])[1];
    langBtn.textContent = langName();
    function insertSpoken(str) {
      const s = String(str || '').trim();
      if (!s) return;
      const pos = caret === null ? text.value.length : Math.min(caret, text.value.length);
      const before = text.value.slice(0, pos);
      const after = text.value.slice(pos);
      const piece = (before && !/\s$/.test(before) ? ' ' : '') + s + (after && !/^\s/.test(after) ? ' ' : '');
      text.value = before + piece + after;
      caret = (before + piece).length;
      if (document.activeElement === text) text.setSelectionRange(caret, caret);
      if (ed.syncDir) ed.syncDir();
      growAndReveal(text);
      changed();
    }
    function setListening(on) {
      micBtn.classList.toggle('listening', on);
      micBtn.setAttribute('aria-pressed', String(on));
      micLabel.textContent = on ? 'Stop' : 'Speak';
      if (!on) interim.textContent = '';
    }
    function startVoice() {
      if (!Recognition || voice) return;
      const session = { active: true, ui: setListening, rec: new Recognition() };
      const rec = session.rec;
      rec.lang = getVoiceLang();
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;
      rec.onresult = ev => {
        let pending = '';
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const r = ev.results[i];
          if (r.isFinal) insertSpoken(r[0].transcript);
          else pending += r[0].transcript;
        }
        interim.textContent = pending;
      };
      rec.onerror = ev => {
        if (ev.error === 'no-speech' || ev.error === 'aborted') return;
        session.active = false;
        if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') toast('Allow the microphone for Journal to type by voice', 4500);
        else if (ev.error === 'network') toast('Voice typing needs an internet connection', 4500);
        else if (ev.error === 'language-not-supported') toast('This language isn’t available for voice typing', 4500);
        else toast('Voice typing stopped (' + ev.error + ')', 3500);
      };
      rec.onend = () => {
        interim.textContent = '';
        // Keep listening until Stop is tapped: Chrome ends each session after a pause.
        if (session.active && voice === session && state.editor === ed) {
          try { rec.start(); return; } catch (e) { /* fall through and stop */ }
        }
        if (voice === session) { voice = null; setListening(false); }
      };
      voice = session;
      try {
        rec.start();
        setListening(true);
      } catch (e) {
        voice = null;
        setListening(false);
        toast('Voice typing couldn’t start');
      }
    }
    micBtn.addEventListener('click', () => { if (voice) stopVoice(); else startVoice(); });
    langBtn.addEventListener('click', () => {
      const i = VOICE_LANGS.findIndex(l => l[0] === getVoiceLang());
      setVoiceLang(VOICE_LANGS[(i + 1) % VOICE_LANGS.length][0]);
      langBtn.textContent = langName();
      if (voice) { stopVoice(); startVoice(); }
    });
    const voiceRow = Recognition
      ? h('div', { class: 'voice-row' }, micBtn, langBtn, interim)
      : h('p', { class: 'hint', style: 'margin:0' }, 'To type by voice, tap the microphone on your keyboard.');

    title.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); text.focus(); } });
    date.addEventListener('input', () => { ed.dateTouched = true; });
    [date, title, text].forEach(el => el.addEventListener('input', changed));
    text.addEventListener('input', () => growAndReveal(text));
    text.addEventListener('focus', () => scheduleReveal(text));
    // Hebrew notes are edited right to left (direction follows the note's main language).
    const syncDir = el => el.setAttribute('dir', C.textDir(el.value));
    [title, text].forEach(el => el.addEventListener('input', () => syncDir(el)));
    ed.syncDir = () => { syncDir(title); syncDir(text); };

    const form = h('form', { class: 'editor', id: 'editor', novalidate: true, onsubmit: ev => { ev.preventDefault(); commitEditor(); } },
      h('div', null, h('div', { class: 'field-label' }, 'Date & time'), date),
      h('section', null, h('div', { class: 'field-label' }, 'Tags'), picker, tagEntry),
      title,
      voiceRow,
      text,
      h('section', null,
        h('div', { class: 'field-label' }, 'Photos'),
        grid,
        h('button', { class: 'btn add-photo', type: 'button', id: 'edAddPhoto', onclick: () => photoInput.click() }, 'Add photos'),
        photoInput),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn', type: 'button', id: 'edCancel', onclick: cancelEditor }, home ? 'Clear' : 'Cancel'),
        h('button', { class: 'btn primary', type: 'submit', id: 'edSave' }, 'Save')));

    ed.initial = editorSnapshot(ed);
    const draft = loadDraft(ed.routeId);
    const draftHasContent = draft && ((draft.title || '').trim() || (draft.text || '').trim() || (draft.tags || []).length);
    if (draftHasContent && (!existing || draft.at > (existing.updatedAt || 0))) {
      if (draft.date) date.value = draft.date;
      title.value = draft.title || '';
      text.value = draft.text || '';
      const tm = tagMap();
      ed.tags = (draft.tags || []).filter(t => tm.has(t));
      setTimeout(() => toast('Unsaved text restored'), 300);
    }
    renderTagsUI();
    renderPhotosUI();
    ed.syncDir();
    if (home) state.composer = { ed, form };
    view.replaceChildren(form);
    window.scrollTo(0, 0);
    requestAnimationFrame(() => {
      autoGrow(text);
      if (!existing && !draftHasContent) text.focus({ preventScroll: true });
    });
  }

  async function saveEditor(ed) {
    await ed.pending;
    const prev = ed.id ? state.entries.find(x => x.id === ed.id) : null;
    const ts = ed.home && !ed.dateTouched ? Date.now() : (C.localInputToTs(ed.fields.date.value) || (prev ? prev.ts : Date.now()));
    const title = ed.fields.title.value.trim();
    const text = ed.fields.text.value.replace(/\s+$/, '');
    if (!title && !text.trim() && !ed.photos.length && !ed.added.length) return 'empty';
    const id = ed.id || C.uid();
    const now = Date.now();
    const added = ed.added.map(a => Object.assign({}, a.rec, { entryId: id }));
    const tm = tagMap();
    const entry = Object.assign({}, prev || {}, {
      id, ts, title, text,
      tags: ed.tags.filter(t => tm.has(t)),
      photos: ed.photos.concat(added.map(r => r.id)),
      createdAt: prev ? prev.createdAt : now,
      updatedAt: now,
      source: prev ? (prev.source || 'app') : 'app',
    });
    await DB.write({
      puts: [['entries', entry]].concat(added.map(r => ['photos', r])),
      dels: ed.removed.map(pid => ['photos', pid]),
    });
    ed.removed.forEach(revokePhoto);
    ed.added.forEach(a => URL.revokeObjectURL(a.url));
    const i = state.entries.findIndex(x => x.id === id);
    if (i >= 0) state.entries[i] = entry; else state.entries.push(entry);
    ed.saved = true;
    clearTimeout(ed.draftTimer);
    clearDraft(ed.routeId);
    requestPersist();
    return id;
  }

  async function commitEditor() {
    const ed = state.editor;
    if (!ed || ed.saving) return;
    stopVoice();
    ed.saving = true;
    try {
      const res = await saveEditor(ed);
      if (res === 'empty') { ed.saving = false; toast('Write something first'); return; }
      state.editor = null;
      toast('Saved');
      if (ed.home) { state.composer = null; showHome(); }
      else goBack('#/entry/' + res);
    } catch (e) {
      ed.saving = false;
      toast('Could not save: ' + (e.message || e), 5000);
    }
  }

  async function cancelEditor() {
    const ed = state.editor;
    stopVoice();
    if (ed && ed.home) {
      if (isDirty(ed)) {
        const ok = await ask({ title: 'Clear this note?', message: 'What you wrote here will be deleted.', ok: 'Clear', cancel: 'Keep it', danger: true });
        if (!ok) return;
      }
      ed.discarded = true;
      clearTimeout(ed.draftTimer);
      ed.added.forEach(a => URL.revokeObjectURL(a.url));
      clearDraft(ed.routeId);
      state.editor = null;
      state.composer = null;
      showHome();
      return;
    }
    if (ed && isDirty(ed)) {
      const ok = await ask({ title: 'Discard changes?', message: 'What you changed in this note will be lost.', ok: 'Discard', cancel: 'Keep editing', danger: true });
      if (!ok) return;
    }
    if (ed) {
      ed.discarded = true;
      clearTimeout(ed.draftTimer);
      ed.added.forEach(a => URL.revokeObjectURL(a.url));
      clearDraft(ed.routeId);
    }
    state.editor = null;
    goBack(ed && ed.id ? '#/entry/' + ed.id : '#/');
  }

  // Leaving the editor with the back button keeps what was written.
  async function leaveEditor() {
    const ed = state.editor;
    stopVoice();
    state.editor = null;
    if (!ed || ed.saved || ed.discarded) return;
    if (ed.home) {
      clearTimeout(ed.draftTimer);
      if (isDirty(ed)) saveDraft(ed);
      return;
    }
    if (!isDirty(ed)) {
      clearTimeout(ed.draftTimer);
      clearDraft(ed.routeId);
      ed.added.forEach(a => URL.revokeObjectURL(a.url));
      return;
    }
    try {
      const res = await saveEditor(ed);
      if (res !== 'empty') toast('Saved');
      else clearDraft(ed.routeId);
    } catch (e) {
      saveDraft(ed);
      toast('Could not save: ' + (e.message || e), 5000);
    }
  }

  // ---------- Tags page ----------
  function showTags() {
    setChrome({ title: 'Tags', back: true });
    const counts = tagCounts();
    const input = h('input', { class: 'tag-input', id: 'newTagInput', type: 'text', placeholder: 'New tag name', dir: 'auto', autocomplete: 'off', enterkeyhint: 'done', 'aria-label': 'New tag name' });
    const add = async () => {
      const name = cleanTagName(input.value);
      if (!name) return;
      const exists = findTag(name);
      if (exists) { toast('“' + exists.name + '” already exists'); return; }
      await ensureTag(name);
      toast('Tag “' + name + '” added');
      showTags();
      setTimeout(() => { const i = $('#newTagInput'); if (i) i.focus(); }, 30);
    };
    input.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); add(); } });
    const list = h('div', { id: 'tagList' });
    state.tags.forEach(t => {
      const n = counts.get(t.id) || 0;
      list.append(h('div', { class: 'tag-row' },
        h('button', { class: 'name', type: 'button', dir: 'auto', onclick: () => { state.filterTag = t.id; state.listScroll = 0; replace('#/notes'); } }, t.name),
        h('span', { class: 'count' }, plural(n, 'note')),
        iconBtn('edit', 'Rename ' + t.name, () => renameTag(t)),
        iconBtn('trash', 'Delete ' + t.name, () => deleteTag(t))));
    });
    view.replaceChildren(h('div', { style: 'padding-top:14px' },
      h('div', { class: 'tag-entry', style: 'margin-top:0' }, input, h('button', { class: 'btn primary', type: 'button', id: 'newTagAdd', onclick: add }, 'Add')),
      state.tags.length ? list : h('p', { class: 'hint', style: 'margin-top:16px' }, 'No tags yet. Create them here, or while writing a note.')));
    window.scrollTo(0, 0);
  }

  async function renameTag(t) {
    const name = await ask({ title: 'Rename tag', input: { value: t.name, placeholder: 'Tag name' }, ok: 'Rename' });
    if (!name) return;
    const clean = cleanTagName(name);
    if (!clean || clean === t.name) return;
    const other = findTag(clean);
    if (other && other.id !== t.id) {
      const ok = await ask({ title: 'Merge tags?', message: '“' + other.name + '” already exists. Move all notes tagged “' + t.name + '” to “' + other.name + '”?', ok: 'Merge' });
      if (!ok) return;
      const changedEntries = [];
      state.entries.forEach(e => {
        if ((e.tags || []).includes(t.id)) {
          const tags = e.tags.filter(x => x !== t.id);
          if (!tags.includes(other.id)) tags.push(other.id);
          changedEntries.push(Object.assign({}, e, { tags, updatedAt: Date.now() }));
        }
      });
      await DB.write({ puts: changedEntries.map(e => ['entries', e]), dels: [['tags', t.id]] });
      changedEntries.forEach(ne => { const i = state.entries.findIndex(x => x.id === ne.id); state.entries[i] = ne; });
      state.tags = state.tags.filter(x => x.id !== t.id);
      if (state.filterTag === t.id) state.filterTag = other.id;
      toast('Merged into “' + other.name + '”');
    } else {
      const nt = Object.assign({}, t, { name: clean });
      await DB.write({ puts: [['tags', nt]] });
      state.tags = state.tags.map(x => (x.id === t.id ? nt : x));
      sortTags();
      toast('Renamed to “' + clean + '”');
    }
    showTags();
  }

  async function deleteTag(t) {
    const n = tagCounts().get(t.id) || 0;
    const ok = await ask({
      title: 'Delete tag “' + t.name + '”?',
      message: n ? 'It will be removed from ' + plural(n, 'note') + '. The notes themselves stay.' : 'No notes use this tag.',
      ok: 'Delete', danger: true,
    });
    if (!ok) return;
    const changedEntries = state.entries.filter(e => (e.tags || []).includes(t.id))
      .map(e => Object.assign({}, e, { tags: e.tags.filter(x => x !== t.id), updatedAt: Date.now() }));
    await DB.write({ puts: changedEntries.map(e => ['entries', e]), dels: [['tags', t.id]] });
    changedEntries.forEach(ne => { const i = state.entries.findIndex(x => x.id === ne.id); state.entries[i] = ne; });
    state.tags = state.tags.filter(x => x.id !== t.id);
    if (state.filterTag === t.id) state.filterTag = null;
    toast('Tag deleted');
    showTags();
  }

  // ---------- Menu ----------
  async function showMenu() {
    const nPhotos = state.entries.reduce((n, e) => n + (e.photos || []).length, 0);
    const lastBackup = await getMeta('lastBackup');
    if (location.hash !== '#/menu') return;
    const close = () => goBack(state.menuBase === 'notes' ? '#/notes' : '#/');
    const item = (icon, label, id, fn) => {
      const b = h('button', { class: 'item', type: 'button', id, html: ICON[icon] });
      b.append(h('span', null, label));
      b.addEventListener('click', fn);
      return b;
    };
    const info = plural(state.entries.length, 'note') + ' · ' + plural(nPhotos, 'photo') + ' · stored only on this phone\n' +
      (lastBackup ? 'Last backup: ' + new Date(lastBackup).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : 'No backup yet');
    const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-label': 'Menu' },
      h('div', { class: 'grip' }),
      item('import', 'Import from Daybook', 'menuImport', () => { $('#importInput').click(); close(); }),
      item('tag', 'Manage tags', 'menuTags', () => { replace('#/tags'); }),
      item('download', 'Back up journal', 'menuBackup', () => { close(); backup(); }),
      item('restore', 'Restore from backup', 'menuRestore', () => { $('#restoreInput').click(); close(); }),
      h('div', { class: 'info', style: 'white-space:pre-line' }, info));
    const bd = h('div', { class: 'backdrop' }, sheet);
    bd.addEventListener('click', ev => { if (ev.target === bd) close(); });
    document.body.append(bd);
  }

  // ---------- Import from Daybook ----------
  async function importDaybook(file) {
    const p = progress('Importing from Daybook');
    try {
      p.set('Opening ' + file.name + '…', 0.02);
      let csvText;
      let zip = null;
      if (/\.csv$/i.test(file.name) || file.type === 'text/csv') {
        csvText = await file.text();
      } else {
        zip = await JSZip.loadAsync(file);
        const files = Object.values(zip.files).filter(f => !f.dir);
        const csvFile = files.find(f => /(^|\/)entries\.csv$/i.test(f.name)) || files.find(f => /\.csv$/i.test(f.name));
        if (!csvFile) {
          if (zip.file('journal.json')) throw new Error('This is a journal backup. Use “Restore from backup” in the menu instead.');
          throw new Error('There is no entries.csv in this zip, so it doesn’t look like a Daybook export.');
        }
        csvText = await csvFile.async('string');
      }
      const parsed = C.daybookRowsToDrafts(C.csvToObjects(csvText));
      const drafts = parsed.drafts;
      if (!drafts.length) throw new Error('No notes were found in this file.');
      const byName = new Map();
      if (zip) Object.values(zip.files).forEach(f => { if (!f.dir) byName.set(f.name.split('/').pop().toLowerCase(), f); });
      const known = new Map(state.entries.filter(e => e.importKey).map(e => [e.importKey, e]));
      let added = 0;
      let skipped = 0;
      let tagged = 0;
      let photos = 0;
      let missing = 0;
      for (let i = 0; i < drafts.length; i++) {
        const d = drafts[i];
        p.set('Note ' + (i + 1) + ' of ' + drafts.length, (i + 1) / drafts.length);
        const existing = known.get(d.importKey);
        if (existing) {
          // Already imported: keep the note, but add any tags the file brings.
          const ids = [];
          for (const name of d.tags) {
            if (cleanTagName(name)) ids.push((await ensureTag(name)).id);
          }
          const current = existing.tags || [];
          const merged = Array.from(new Set(current.concat(ids)));
          if (merged.length !== current.length) {
            const updated = Object.assign({}, existing, { tags: merged, updatedAt: Date.now() });
            await DB.write({ puts: [['entries', updated]] });
            const idx = state.entries.findIndex(x => x.id === existing.id);
            if (idx >= 0) state.entries[idx] = updated;
            known.set(d.importKey, updated);
            tagged++;
          } else {
            skipped++;
          }
          continue;
        }
        const id = C.uid();
        const tagIds = [];
        for (const name of d.tags) {
          if (cleanTagName(name)) tagIds.push((await ensureTag(name)).id);
        }
        const recs = [];
        for (const name of d.images) {
          const f = byName.get(name.split('/').pop().toLowerCase());
          if (!f) { missing++; continue; }
          const rec = await makePhotoRecord(await f.async('blob'), id, name);
          if (rec) recs.push(rec); else missing++;
        }
        const now = Date.now();
        const entry = {
          id, ts: d.ts, title: d.title, text: d.text, tags: Array.from(new Set(tagIds)), photos: recs.map(r => r.id),
          createdAt: now, updatedAt: now, source: 'daybook', importKey: d.importKey,
        };
        await DB.write({ puts: [['entries', entry]].concat(recs.map(r => ['photos', r])) });
        state.entries.push(entry);
        known.set(d.importKey, entry);
        added++;
        photos += recs.length;
      }
      p.close();
      requestPersist();
      state.filterTag = null;
      state.query = '';
      state.listScroll = 0;
      if (location.hash === '#/notes') showList();
      else go('#/notes');
      const lines = [];
      if (added || !tagged) lines.push(added ? 'Added ' + plural(added, 'note') + (photos ? ' with ' + plural(photos, 'photo') : '') + '.' : 'No new notes in this file.');
      if (tagged) lines.push('Added tags to ' + plural(tagged, 'note') + ' that were already in your journal.');
      if (skipped) lines.push(plural(skipped, 'note') + (skipped === 1 ? ' was' : ' were') + ' already in your journal, so ' + (skipped === 1 ? 'it was' : 'they were') + ' skipped.');
      if (missing) lines.push(plural(missing, 'photo') + ' couldn’t be found or read.');
      if (parsed.problems.length) lines.push(plural(parsed.problems.length, 'row') + ' couldn’t be read.');
      if (added && !drafts.some(d => d.tags.length)) lines.push('Daybook’s export doesn’t include tags, so these notes come in without tags. You can add tags to any note with Edit.');
      await ask({ title: added || tagged ? 'Import finished' : 'Nothing new', message: lines.join('\n'), cancel: null });
    } catch (e) {
      p.close();
      await ask({ title: 'Import didn’t work', message: e.message || String(e), cancel: null });
    }
  }

  // ---------- Backup & restore ----------
  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: name, style: 'display:none' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function backup() {
    const p = progress('Backing up');
    try {
      p.set('Collecting notes and photos…', 0.05);
      const photos = await DB.getAll('photos');
      const zip = new JSZip();
      const data = {
        app: 'journal', format: 1, exportedAt: new Date().toISOString(),
        tags: state.tags, entries: state.entries,
        photos: photos.map(ph => ({ id: ph.id, entryId: ph.entryId, w: ph.w, h: ph.h, name: ph.name })),
      };
      zip.file('journal.json', JSON.stringify(data, null, 1));
      photos.forEach(ph => {
        zip.file('photos/' + ph.id + '.jpg', ph.blob);
        if (ph.thumb) zip.file('photos/' + ph.id + '-thumb.jpg', ph.thumb);
      });
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' },
        meta => p.set('Packing… ' + Math.round(meta.percent) + '%', 0.1 + 0.9 * meta.percent / 100));
      const name = 'journal-backup-' + C.dayKey(Date.now()) + '.zip';
      downloadBlob(blob, name);
      await setMeta('lastBackup', Date.now());
      p.close();
      toast('Saved ' + name + ' to Downloads', 4000);
    } catch (e) {
      p.close();
      await ask({ title: 'Backup didn’t work', message: e.message || String(e), cancel: null });
    }
  }

  async function restore(file) {
    const p = progress('Restoring');
    try {
      p.set('Opening ' + file.name + '…', 0.02);
      const zip = await JSZip.loadAsync(file);
      const jf = zip.file('journal.json');
      if (!jf) {
        if (Object.keys(zip.files).some(n => /entries\.csv$/i.test(n))) throw new Error('This is a Daybook export. Use “Import from Daybook” in the menu instead.');
        throw new Error('This zip isn’t a journal backup.');
      }
      const data = JSON.parse(await jf.async('string'));
      if (!data || !Array.isArray(data.entries)) throw new Error('The backup file looks damaged.');
      const idMap = new Map();
      for (const t of data.tags || []) {
        const local = state.tags.find(x => x.id === t.id) || findTag(t.name) || await ensureTag(t.name, t.id);
        idMap.set(t.id, local.id);
      }
      const have = new Set(state.entries.map(e => e.id));
      const meta = new Map((data.photos || []).map(ph => [ph.id, ph]));
      const todo = data.entries.filter(e => e && e.id && !have.has(e.id));
      const skipped = data.entries.length - todo.length;
      let photos = 0;
      for (let i = 0; i < todo.length; i++) {
        const e = todo[i];
        p.set('Note ' + (i + 1) + ' of ' + todo.length, (i + 1) / todo.length);
        const puts = [];
        const photoIds = [];
        for (const pid of e.photos || []) {
          const f = zip.file('photos/' + pid + '.jpg');
          if (!f) continue;
          const blob = new Blob([await f.async('arraybuffer')], { type: 'image/jpeg' });
          const tf = zip.file('photos/' + pid + '-thumb.jpg');
          const thumb = tf ? new Blob([await tf.async('arraybuffer')], { type: 'image/jpeg' }) : blob;
          const m = meta.get(pid) || {};
          puts.push(['photos', { id: pid, entryId: e.id, blob, thumb, w: m.w || 0, h: m.h || 0, name: m.name || '' }]);
          photoIds.push(pid);
        }
        const entry = Object.assign({}, e, { tags: (e.tags || []).map(t => idMap.get(t)).filter(Boolean), photos: photoIds });
        puts.push(['entries', entry]);
        await DB.write({ puts });
        state.entries.push(entry);
        photos += photoIds.length;
      }
      p.close();
      requestPersist();
      state.listScroll = 0;
      if (location.hash === '#/notes') showList();
      else go('#/notes');
      const msg = (todo.length ? 'Restored ' + plural(todo.length, 'note') + (photos ? ' with ' + plural(photos, 'photo') : '') + '.' : 'Every note in this backup is already here.') +
        (skipped && todo.length ? '\n' + plural(skipped, 'note') + ' were already here.' : '');
      await ask({ title: 'Restore finished', message: msg, cancel: null });
    } catch (e) {
      p.close();
      await ask({ title: 'Restore didn’t work', message: e.message || String(e), cancel: null });
    }
  }

  // ---------- Wiring ----------
  function bind() {
    $('#backBtn').addEventListener('click', () => goBack('#/'));
    $('#notesBtn').addEventListener('click', () => go('#/notes'));
    $('#menuBtn').addEventListener('click', () => {
      state.menuBase = location.hash === '#/notes' ? 'notes' : 'home';
      go('#/menu');
    });
    $('#fab').addEventListener('click', () => goBack('#/'));
    $('#searchBtn').addEventListener('click', () => {
      state.searchOpen = !state.searchOpen;
      $('#searchRow').hidden = !state.searchOpen;
      const input = $('#searchInput');
      if (state.searchOpen) input.focus();
      else {
        input.value = '';
        if (state.query) { state.query = ''; state.listScroll = 0; showList(); }
      }
    });
    let searchTimer = null;
    $('#searchInput').addEventListener('input', ev => {
      clearTimeout(searchTimer);
      const value = ev.target.value;
      searchTimer = setTimeout(() => { state.query = value; state.listScroll = 0; showList(); }, 150);
    });
    $('#importInput').addEventListener('change', ev => {
      const f = ev.target.files && ev.target.files[0];
      ev.target.value = '';
      if (f) importDaybook(f);
    });
    $('#restoreInput').addEventListener('change', ev => {
      const f = ev.target.files && ev.target.files[0];
      ev.target.value = '';
      if (f) restore(f);
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) return;
      stopVoice();
      if (state.editor) saveDraft(state.editor);
    });
    window.addEventListener('pagehide', () => { if (state.editor) saveDraft(state.editor); });
    window.addEventListener('popstate', route);
    // Moving the cursor (arrows, taps) and the keyboard opening keep the cursor line in sight too.
    const editorText = () => (document.activeElement && document.activeElement.id === 'edText' ? document.activeElement : null);
    document.addEventListener('selectionchange', () => { const t = editorText(); if (t) scheduleReveal(t); });
    if (window.visualViewport) window.visualViewport.addEventListener('resize', () => { const t = editorText(); if (t) scheduleReveal(t); });
  }

  async function start() {
    try {
      const res = await Promise.all([DB.getAll('entries'), DB.getAll('tags')]);
      state.entries = res[0];
      state.tags = res[1];
      sortTags();
    } catch (e) {
      $('#fab').hidden = true;
      view.replaceChildren(h('div', { class: 'fatal' }, h('h2', null, 'The journal couldn’t open'), h('p', null, (e && e.message) || String(e))));
      return;
    }
    bind();
    if (depth() === 0) history.replaceState({ depth: 0 }, '', location.href);
    route();
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  start();
})();
