/* Journal - pure helpers (no DOM, no storage). Used by the app and by tests in Node. */
(function (root) {
  'use strict';

  // CSV parser (RFC 4180): quoted fields may hold commas, doubled quotes and line breaks.
  function parseCSV(text) {
    text = String(text || '');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
        } else {
          field += c;
        }
        continue;
      }
      if (c === '"') { inQuotes = true; continue; }
      if (c === ',') { row.push(field); field = ''; continue; }
      if (c === '\r') { if (text[i + 1] === '\n') continue; row.push(field); rows.push(row); row = []; field = ''; continue; }
      if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
      field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  function csvToObjects(text) {
    const rows = parseCSV(text).filter(r => !(r.length === 1 && r[0].trim() === ''));
    if (!rows.length) return [];
    const header = rows[0].map(h => h.trim());
    return rows.slice(1).map(r => {
      const o = {};
      header.forEach((h, idx) => { o[h] = r[idx] !== undefined ? r[idx] : ''; });
      return o;
    });
  }

  // Daybook writes local times like "2025-03-01-18:22". Also accepts "2025-03-01 18:22", ISO-like and date-only.
  function parseDaybookDate(s) {
    const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:[-T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*$/.exec(String(s || ''));
    if (!m) return null;
    const y = +m[1], mo = +m[2], d = +m[3];
    const hh = m[4] !== undefined ? +m[4] : 12;
    const mi = m[5] !== undefined ? +m[5] : 0;
    const se = m[6] !== undefined ? +m[6] : 0;
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mi > 59 || se > 59) return null;
    const dt = new Date(y, mo - 1, d, hh, mi, se);
    if (isNaN(dt.getTime()) || dt.getDate() !== d) return null;
    return dt.getTime();
  }

  function splitList(cell, seps) {
    return String(cell || '').split(seps).map(s => s.trim()).filter(Boolean);
  }
  const splitImageList = cell => splitList(cell, /[,;|\n]/);
  const splitTags = cell => splitList(String(cell || '').replace(/#/g, ','), /[,;|\n]/);

  // FNV-1a 32-bit: short stable fingerprint used to skip entries that were already imported.
  function hash(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  const normalizeText = t => String(t || '').replace(/\r\n?/g, '\n');

  function pick(obj, names) {
    const keys = Object.keys(obj);
    for (const n of names) {
      const k = keys.find(x => x.trim().toLowerCase() === n);
      if (k !== undefined) return obj[k];
    }
    return '';
  }

  // Daybook CSV rows -> entry drafts. Tags are read if a future export has a tags column.
  function daybookRowsToDrafts(objs) {
    const drafts = [];
    const problems = [];
    objs.forEach((o, idx) => {
      const dateStr = String(pick(o, ['date', 'datetime', 'created'])).trim();
      const ts = parseDaybookDate(dateStr);
      if (ts === null) { problems.push({ row: idx + 2, reason: 'date not recognised', value: dateStr }); return; }
      const title = normalizeText(pick(o, ['title', 'header'])).trim();
      const text = normalizeText(pick(o, ['text', 'note', 'body', 'content'])).replace(/\s+$/, '');
      const images = splitImageList(pick(o, ['images', 'image', 'photos', 'photo']));
      const tags = splitTags(pick(o, ['tags', 'tag', 'labels', 'label']));
      if (!title && !text && !images.length) { problems.push({ row: idx + 2, reason: 'empty row', value: dateStr }); return; }
      drafts.push({ ts, title, text, images, tags, importKey: 'daybook:' + dateStr + ':' + hash(title + '\u0000' + text) });
    });
    return { drafts, problems };
  }

  function uid() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  const pad = n => String(n).padStart(2, '0');

  function dayKey(ts) {
    const d = new Date(ts);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  // <input type="datetime-local"> uses local "YYYY-MM-DDTHH:MM".
  function tsToLocalInput(ts) {
    const d = new Date(ts);
    return dayKey(ts) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function localInputToTs(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(s || ''));
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
  }

  function formatDay(ts, now) {
    const today = dayKey(now === undefined ? Date.now() : now);
    const key = dayKey(ts);
    const y = new Date(now === undefined ? Date.now() : now);
    y.setDate(y.getDate() - 1);
    const opts = { weekday: 'long', day: 'numeric', month: 'long' };
    if (new Date(ts).getFullYear() !== new Date(now === undefined ? Date.now() : now).getFullYear()) opts.year = 'numeric';
    const label = new Date(ts).toLocaleDateString('en-GB', opts);
    if (key === today) return 'Today · ' + label;
    if (key === dayKey(y.getTime())) return 'Yesterday · ' + label;
    return label;
  }

  const formatTime = ts => new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

  // Writing direction by majority of letters, so a Hebrew line that starts with an English word still reads right to left.
  const RTL_LETTERS = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/g;
  const LTR_LETTERS = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]/g;
  function textDir(s) {
    const str = String(s || '');
    const r = (str.match(RTL_LETTERS) || []).length;
    const l = (str.match(LTR_LETTERS) || []).length;
    if (r === l) return 'auto';
    return r > l ? 'rtl' : 'ltr';
  }

  function formatLongDate(ts) {
    return new Date(ts).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) + ' · ' + formatTime(ts);
  }

  const api = {
    parseCSV, csvToObjects, parseDaybookDate, splitImageList, splitTags, hash, normalizeText,
    daybookRowsToDrafts, uid, dayKey, tsToLocalInput, localInputToTs, formatDay, formatTime, formatLongDate, textDir,
  };
  root.JournalCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
