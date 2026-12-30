'use strict';
/* Album Picker — offline photo culling app. All data stays on this device (IndexedDB). */

// ---------- tiny DOM helper ----------
const $ = (s, r = document) => r.querySelector(s);
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2).toLowerCase(), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) {
    if (c == null || c === false) continue;
    e.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return e;
}
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const byTime = (a, b) => a.takenAt - b.takenAt || (a.name < b.name ? -1 : 1);
const plural = (n, w, ws) => `${n} ${n === 1 ? w : (ws || w + 's')}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Reliable tap for touch screens. After a swipe, Chrome on Android can swallow the next tap's
// "click" (it treats it as stopping the swipe). So on touch we act when the finger lifts off the
// button; mouse and keyboard still use the normal click. Each tap runs the action once.
function tap(fn) {
  let down = null, firedAt = 0;
  return {
    onpointerdown: e => { down = { id: e.pointerId, x: e.clientX, y: e.clientY }; },
    onpointerup: e => {
      if (!down || e.pointerId !== down.id) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 12;
      down = null;
      if (moved || e.pointerType === 'mouse' || e.currentTarget.disabled) return;
      firedAt = Date.now(); fn(e);
    },
    onpointercancel: () => { down = null; },
    // stop Chrome's own late click, so it can't land on whatever is underneath after the action
    ontouchend: e => { if (Date.now() - firedAt < 800 && e.cancelable) e.preventDefault(); },
    onclick: e => { if (Date.now() - firedAt < 800) return; fn(e); },
  };
}

// ---------- storage ----------
let dbp;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('albumpicker', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('projects', { keyPath: 'id' });
      d.createObjectStore('photos', { keyPath: 'id' }).createIndex('project', 'projectId');
      d.createObjectStore('blobs');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = t => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error); });
async function get(store, key) { return req((await db()).transaction(store).objectStore(store).get(key)); }
async function getAll(store, index, key) {
  const s = (await db()).transaction(store).objectStore(store);
  return req(index ? s.index(index).getAll(key) : s.getAll());
}
async function put(store, val) { const t = (await db()).transaction(store, 'readwrite'); t.objectStore(store).put(val); return done(t); }
async function savePhotos(list) {
  if (!list.length) return;
  const t = (await db()).transaction('photos', 'readwrite');
  const s = t.objectStore('photos'); list.forEach(p => s.put(p));
  return done(t);
}

// ---------- app state ----------
const S = { project: null, photos: [], pendingFiles: null };
async function openProject(id) {
  if (S.project && S.project.id === id) return true;
  S.project = await get('projects', id);
  if (!S.project) return false;
  S.photos = await getAll('photos', 'project', id);
  clearUrls();
  return true;
}
function counts(list = S.photos) {
  const c = { new: 0, keep: 0, maybe: 0, skip: 0 };
  for (const p of list) c[p.status]++;
  return c;
}
function firstDay() {
  let m = Infinity; for (const p of S.photos) if (p.takenAt < m) m = p.takenAt;
  const d = new Date(m === Infinity ? Date.now() : m); d.setHours(0, 0, 0, 0); return d.getTime();
}
function dayOf(t, d0) {
  const d = new Date(t); d.setHours(0, 0, 0, 0);
  const n = Math.round((d - d0) / 864e5) + 1;
  return { n, date: new Date(t).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) };
}
const timeOf = t => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

// delete the stored image data of skipped photos (the record stays, so re-adding them is recognised)
async function purgeSkipped() {
  const gone = S.photos.filter(p => p.status === 'skip' && !p.purged);
  if (!gone.length) return;
  const t = (await db()).transaction(['photos', 'blobs'], 'readwrite');
  for (const p of gone) {
    p.purged = true;
    t.objectStore('blobs').delete('f:' + p.id);
    t.objectStore('blobs').delete('t:' + p.id);
    t.objectStore('photos').put(p);
  }
  await done(t);
}

// ---------- image urls ----------
const thumbUrls = new Map(), fullUrls = new Map();
function clearUrls() {
  for (const u of thumbUrls.values()) if (u) URL.revokeObjectURL(u);
  for (const u of fullUrls.values()) URL.revokeObjectURL(u);
  thumbUrls.clear(); fullUrls.clear();
}
async function thumbUrl(id) {
  if (thumbUrls.has(id)) return thumbUrls.get(id);
  const b = await get('blobs', 't:' + id);
  const u = b ? URL.createObjectURL(b) : '';
  thumbUrls.set(id, u); return u;
}
async function fullUrl(id) {
  if (fullUrls.has(id)) { const u = fullUrls.get(id); fullUrls.delete(id); fullUrls.set(id, u); return u; }
  const b = await get('blobs', 'f:' + id);
  if (!b) return thumbUrl(id);
  const u = URL.createObjectURL(b);
  fullUrls.set(id, u);
  while (fullUrls.size > 10) { const [k, v] = fullUrls.entries().next().value; URL.revokeObjectURL(v); fullUrls.delete(k); }
  return u;
}
function thumbImg(id) { const i = h('img', { alt: '', decoding: 'async' }); thumbUrl(id).then(u => { if (u) i.src = u; }); return i; }

// ---------- reading photos: date, thumbnail, fingerprint ----------
function exifDate(buf) {
  try {
    const v = new DataView(buf);
    if (v.getUint16(0) !== 0xFFD8) return null;
    let o = 2;
    while (o + 4 < v.byteLength) {
      const m = v.getUint16(o);
      if ((m & 0xFF00) !== 0xFF00) return null;
      if (m === 0xFFDA) return null;
      const len = v.getUint16(o + 2);
      if (m === 0xFFE1 && v.getUint32(o + 4) === 0x45786966) return tiffDate(v, o + 10);
      o += 2 + len;
    }
  } catch (e) { /* unreadable header */ }
  return null;
}
function tiffDate(v, t) {
  const le = v.getUint16(t) === 0x4949;
  const u16 = p => v.getUint16(p, le), u32 = p => v.getUint32(p, le);
  const ifd = off => {
    const n = u16(t + off), tags = {};
    for (let i = 0; i < n; i++) { const e = t + off + 2 + i * 12; tags[u16(e)] = { count: u32(e + 4), at: e + 8 }; }
    return tags;
  };
  const str = tg => {
    if (!tg) return null;
    const p = tg.count > 4 ? t + u32(tg.at) : tg.at;
    let s = ''; for (let i = 0; i < Math.min(tg.count, 19); i++) s += String.fromCharCode(v.getUint8(p + i));
    return s;
  };
  const i0 = ifd(u32(t + 4));
  let s = null;
  if (i0[0x8769]) { const ex = ifd(u32(i0[0x8769].at)); s = str(ex[0x9003]) || str(ex[0x9004]); }
  s = s || str(i0[0x0132]);
  const m = s && s.match(/(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  if (!m || m[1] === '0000') return null;
  const d = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return isNaN(d) ? null : d;
}
// open a photo at small size (uses far less memory on big 50+ megapixel photos), with two fallbacks
async function decodeSmall(f) {
  try { return { src: await createImageBitmap(f, { resizeWidth: 640, resizeQuality: 'medium', imageOrientation: 'from-image' }) }; }
  catch (e1) {
    try { return { src: await createImageBitmap(f) }; }
    catch (e2) {
      const u = URL.createObjectURL(f), im = new Image();
      im.src = u;
      try { await im.decode(); } catch (e3) { URL.revokeObjectURL(u); throw e1; }
      return { src: im, url: u };
    }
  }
}
function isHeic(head) {
  const b = new Uint8Array(head.slice(4, 12)); const brand = String.fromCharCode(...b);
  return /^ftyp(heic|heix|hevc|hevx|heim|heis|mif1|msf1)/.test(brand);
}
function dataUrlToBlob(u) {
  const i = u.indexOf(','), bin = atob(u.slice(i + 1)), out = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) out[k] = bin.charCodeAt(k);
  return new Blob([out], { type: u.slice(5, u.indexOf(';')) });
}
async function processFile(f) {
  const head = await f.slice(0, 262144).arrayBuffer();
  if (isHeic(head) || /\.(heic|heif)$/i.test(f.name) || /hei[cf]/i.test(f.type)) { const e = new Error('HEIC photo'); e.reason = 'heic'; throw e; }
  const taken = exifDate(head) || f.lastModified || Date.now();
  const dec = await decodeSmall(f);
  const W = dec.src.naturalWidth || dec.src.width, H = dec.src.naturalHeight || dec.src.height, sc = Math.min(1, 480 / Math.max(W, H));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(W * sc)); c.height = Math.max(1, Math.round(H * sc));
  const x = c.getContext('2d'); x.imageSmoothingQuality = 'high';
  x.drawImage(dec.src, 0, 0, c.width, c.height);
  dec.src.close && dec.src.close(); if (dec.url) URL.revokeObjectURL(dec.url);
  // make the thumbnail JPEG right away. (canvas.toBlob waits for the browser's idle time, which on Android
  // can stall until the screen is touched.)
  const thumb = dataUrlToBlob(c.toDataURL('image/jpeg', 0.82));
  // fingerprint (difference hash): shrink to 9x8 grey, compare neighbours
  const m = document.createElement('canvas'); m.width = 36; m.height = 32;
  const mx = m.getContext('2d'); mx.imageSmoothingQuality = 'high'; mx.drawImage(c, 0, 0, 36, 32);
  const hc = document.createElement('canvas'); hc.width = 9; hc.height = 8;
  const hx = hc.getContext('2d', { willReadFrequently: true }); hx.imageSmoothingQuality = 'high'; hx.drawImage(m, 0, 0, 9, 8);
  const d = hx.getImageData(0, 0, 9, 8).data;
  const g = i => d[i] * .299 + d[i + 1] * .587 + d[i + 2] * .114;
  let h1 = 0, h2 = 0, bit = 0;
  for (let y = 0; y < 8; y++) for (let xx = 0; xx < 8; xx++, bit++) {
    const i = (y * 9 + xx) * 4;
    if (g(i) < g(i + 4)) { if (bit < 32) h1 |= 1 << bit; else h2 |= 1 << (bit - 32); }
  }
  return { taken, thumb, h1: h1 >>> 0, h2: h2 >>> 0, w: W, h: H };
}

async function importFiles(files, opts, onProgress) {
  const p = S.project;
  p.batches = (p.batches || 0) + 1; await put('projects', p);
  const batch = p.batches;
  let failed = 0, added = 0, firstError = '', firstIsHeic = false;
  const reasons = { heic: 0, storage: 0, access: 0, decode: 0 };
  let lock = null; try { lock = await navigator.wakeLock?.request('screen'); } catch (e) { /* optional */ }
  // keep the page redrawing while we work, so Chrome on Android never parks a step until the screen is touched
  let beat = true; const tick = () => { if (beat) { document.body.style.setProperty('--beat', Math.random()); requestAnimationFrame(tick); } }; requestAnimationFrame(tick);
  for (let i = 0; i < files.length; i++) {
    onProgress(i, files.length);
    const f = files[i];
    try {
      const info = await processFile(f);
      const data = new Blob([await f.arrayBuffer()], { type: f.type || 'image/jpeg' }); // exact copy of the original bytes
      const key = f.name + '|' + f.size;
      const old = S.photos.find(x => x.key === key && x.status === 'skip'); // skipped before: bring it back
      const id = old ? old.id : uid();
      const fields = {
        id, projectId: p.id, key: f.name + '|' + f.size, name: f.name, type: f.type || 'image/jpeg', size: f.size,
        takenAt: info.taken, batch, status: 'new', simDone: false, compare: !!opts.compare, group: !!opts.group,
        h1: info.h1, h2: info.h2, w: info.w, h: info.h, addedAt: Date.now(), shared: false, purged: false,
      };
      const rec = old ? Object.assign(old, fields) : fields;
      const t = (await db()).transaction(['photos', 'blobs'], 'readwrite');
      t.objectStore('photos').put(rec);
      t.objectStore('blobs').put(data, 'f:' + id);
      t.objectStore('blobs').put(info.thumb, 't:' + id);
      await done(t);
      if (!old) S.photos.push(rec);
      added++;
    } catch (e) {
      console.warn('could not read', f.name, e);
      failed++;
      const why = e.reason || (e.name === 'QuotaExceededError' || /quota/i.test(e.message || '') ? 'storage'
        : e.name === 'NotReadableError' || e.name === 'NotFoundError' || e.name === 'SecurityError' ? 'access' : 'decode');
      reasons[why]++;
      const detail = `${e.name || 'Error'}: ${e.message || e} (${f.type || 'no type'}, ${(f.size / 1e6).toFixed(1)} MB)`;
      if (!firstError || (why !== 'heic' && firstIsHeic)) { firstError = detail; firstIsHeic = why === 'heic'; }
    }
  }
  onProgress(files.length, files.length);
  beat = false;
  try { lock && lock.release(); } catch (e) { /* ignore */ }
  if (!added) { p.batches--; await put('projects', p); }
  return { added, failed, reasons, firstError };
}

// ---------- album folder (.zip) ----------
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
async function makeZip(files, onProgress) {
  const parts = [], central = [], used = new Set(), enc = new TextEncoder();
  let offset = 0;
  for (let i = 0; i < files.length; i++) {
    onProgress(i, files.length);
    const f = files[i];
    let name = f.name.replace(/[\\/:*?"<>|]/g, '_') || `photo-${i + 1}.jpg`;
    if (used.has(name.toLowerCase())) { // two phones can both have IMG_0001.jpg
      const dot = name.lastIndexOf('.'), base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
      let n = 2; while (used.has(`${base}-${n}${ext}`.toLowerCase())) n++;
      name = `${base}-${n}${ext}`;
    }
    used.add(name.toLowerCase());
    const data = new Uint8Array(await f.arrayBuffer());
    const crc = crc32(data), nb = enc.encode(name), len = data.length;
    const d = new Date(f.lastModified || Date.now());
    const dt = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF;
    const dd = ((Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(10, dt, true); lh.setUint16(12, dd, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, len, true); lh.setUint32(22, len, true); lh.setUint16(26, nb.length, true);
    parts.push(lh.buffer, nb, f);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint16(12, dt, true); ch.setUint16(14, dd, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, len, true); ch.setUint32(24, len, true); ch.setUint16(28, nb.length, true); ch.setUint32(42, offset, true);
    central.push(ch.buffer, nb);
    offset += 30 + nb.length + len;
    if (offset > 0xF0000000) throw new Error('The album is too big for one folder file (over 4 GB).');
  }
  onProgress(files.length, files.length);
  const cdSize = central.reduce((n, b) => n + b.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

// ---------- similar photos ----------
function popcnt(n) { n = n - ((n >>> 1) & 0x55555555); n = (n & 0x33333333) + ((n >>> 2) & 0x33333333); return (((n + (n >>> 4)) & 0x0F0F0F0F) * 0x01010101) >>> 24; }
const ham = (a, b) => popcnt((a.h1 ^ b.h1) >>> 0) + popcnt((a.h2 ^ b.h2) >>> 0);
function isSimilar(a, b) {
  const d = ham(a, b), dt = Math.abs(a.takenAt - b.takenAt);
  return (dt <= 180e3 && d <= 14) || (dt <= 864e5 && d <= 8);
}
const pendingCands = () => S.photos.filter(p => (p.status === 'keep' || p.status === 'maybe') && !p.simDone);
function computeGroups() {
  const nw = pendingCands();
  const album = S.photos.filter(p => p.status === 'keep' && p.simDone);
  return clusterSimilar(nw, album);
}
// groups of similar shots among the photos still waiting for the quick pass (plus album photos they match),
// so the quick pass can show each group when it reaches it. Returns photo id -> its group.
function quickGroups(queue) {
  const nw = queue.filter(p => !p.simDone), ids = new Set(nw.map(p => p.id));
  const album = S.photos.filter(p => p.status === 'keep' && p.simDone && !ids.has(p.id));
  const map = new Map();
  for (const g of clusterSimilar(nw, album)) for (const p of g) if (ids.has(p.id)) map.set(p.id, g);
  return map;
}
function clusterSimilar(nw, album) {
  const all = nw.concat(album), par = all.map((_, i) => i);
  const find = i => { while (par[i] !== i) { par[i] = par[par[i]]; i = par[i]; } return i; };
  const join = (a, b) => { a = find(a); b = find(b); if (a !== b) par[a] = b; };
  for (let i = 0; i < nw.length; i++) {
    for (let j = i + 1; j < nw.length; j++) if (nw[i].group && nw[j].group && isSimilar(nw[i], nw[j])) join(i, j);
    if (nw[i].compare) for (let k = 0; k < album.length; k++) if (isSimilar(nw[i], album[k])) join(i, nw.length + k);
  }
  const m = new Map();
  all.forEach((p, i) => { const r = find(i); if (!m.has(r)) m.set(r, []); m.get(r).push(p); });
  return [...m.values()].filter(g => g.length > 1 && g.some(p => !p.simDone))
    .map(g => g.sort(byTime)).sort((a, b) => a[0].takenAt - b[0].takenAt);
}
// once a batch is fully swiped and no groups are left, settle the rest so they count as "in the album"
async function settleIfNoGroups() {
  if (counts().new > 0 || computeGroups().length) return;
  const pc = pendingCands(); pc.forEach(p => { p.simDone = true }); await savePhotos(pc);
}

// ---------- UI helpers ----------
function toast(msg, ms = 2600) {
  const t = h('div', { class: 'toast', role: 'status' }, msg);
  document.body.append(t); setTimeout(() => t.remove(), ms);
}
function sheet(title, body, buttons) {
  return new Promise(res => {
    const close = v => { m.remove(); res(v); };
    const m = h('div', { class: 'modal', onclick: e => { if (e.target === m) close(null); } },
      h('div', { class: 'sheet', role: 'dialog', 'aria-label': title }, h('h3', {}, title), body || null,
        buttons.map(b => h('button', { class: 'btn ' + (b.cls || ''), onclick: () => close(b.value) }, b.label))));
    document.body.append(m);
    const inp = m.querySelector('input'); if (inp) setTimeout(() => inp.focus(), 50);
  });
}
function busy(text) {
  const bar = h('div'); const label = h('b', {}, text); const sub = h('div', { class: 'center' }, '');
  const el = h('div', { class: 'busy' }, label, h('div', { class: 'bar big' }, bar), sub);
  document.body.append(el);
  return { set(i, n, msg) { bar.style.width = (n ? i / n * 100 : 0) + '%'; sub.textContent = msg || `${i} of ${n}`; }, close() { el.remove(); } };
}
const back = (label = 'Back') => h('button', { class: 'round', 'aria-label': label, onclick: () => history.back() }, '‹');

// ---------- router ----------
let current = null;
function go(name, params = {}, replace = false) {
  const st = { name, params };
  if (replace) history.replaceState(st, ''); else history.pushState(st, '');
  render(st);
}
let ignorePop = false;
window.addEventListener('popstate', e => {
  if (ignorePop) { ignorePop = false; return; }
  if (V) { closeViewer(true); return; }
  render(e.state || { name: 'home', params: {} });
});
async function render(st) {
  current = st;
  const root = $('#app');
  const scr = h('div', { class: 'screen' });
  try { await (screens[st.name] || screens.home)(scr, st.params || {}); }
  catch (e) { console.error(e); scr.replaceChildren(h('div', { class: 'empty' }, h('p', {}, 'Something went wrong.'), h('p', { class: 'muted' }, String(e.message || e)), h('button', { class: 'btn', onclick: () => go('home', {}, true) }, 'Home'))); }
  if (current !== st) return;
  root.replaceChildren(scr);
  window.scrollTo(0, 0);
}

// ---------- file picking ----------
const picker = $('#filepick');
let pickFor = null;
function pickPhotos(projectId) { pickFor = projectId; picker.value = ''; picker.click(); }
picker.addEventListener('change', () => {
  const files = [...picker.files].filter(f => !f.type || f.type.startsWith('image/'));
  if (!files.length || !pickFor) return;
  S.pendingFiles = files; S.pendingNote = '';
  go('add', { id: pickFor });
});

// a whole album downloaded from Google Photos ("Download all") arrives as one zip: read the photos straight out of it
const zipPicker = h('input', { type: 'file', accept: '.zip,application/zip,application/x-zip-compressed', hidden: true });
document.body.append(zipPicker);
function pickZip(projectId) { pickFor = projectId; zipPicker.value = ''; zipPicker.click(); }
zipPicker.addEventListener('change', async () => {
  const zip = zipPicker.files[0];
  if (!zip || !pickFor) return;
  const b = busy('Opening the zip file');
  try {
    const r = await readZipPhotos(zip, (i, n) => b.set(i, n, `${i} of ${n} files`));
    b.close();
    if (!r.files.length) { toast(r.videos ? 'That zip only has videos in it.' : 'No photos found in that zip file.', 4000); return; }
    S.pendingFiles = r.files;
    S.pendingNote = [r.videos ? `${plural(r.videos, 'video')} in the zip ${r.videos === 1 ? 'was' : 'were'} left out.` : '',
      r.other ? `${plural(r.other, 'other file')} left out.` : ''].filter(Boolean).join(' ');
    go('add', { id: pickFor });
  } catch (e) { b.close(); console.warn(e); toast(e.message || 'Couldn’t open that zip file.', 5000); }
});
const IMG_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', bmp: 'image/bmp' };
const VIDEO_EXT = ['mp4', 'mov', 'm4v', '3gp', 'webm', 'mkv', 'avi', 'mts'];
async function readZipPhotos(zip, onProgress) {
  const tailLen = Math.min(zip.size, 65557 + 20);
  const tail = new DataView(await zip.slice(zip.size - tailLen).arrayBuffer());
  let e = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('That doesn’t look like a zip file.');
  let count = tail.getUint16(e + 10, true), cdSize = tail.getUint32(e + 12, true), cdOff = tail.getUint32(e + 16, true);
  if (count === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) { // very large zip (zip64)
    const loc = e - 20;
    if (loc < 0 || tail.getUint32(loc, true) !== 0x07064b50) throw new Error('This zip format isn’t supported.');
    const at = Number(tail.getBigUint64(loc + 8, true));
    const z = new DataView(await zip.slice(at, at + 56).arrayBuffer());
    count = Number(z.getBigUint64(32, true)); cdSize = Number(z.getBigUint64(40, true)); cdOff = Number(z.getBigUint64(48, true));
  }
  const cd = new DataView(await zip.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const dec = new TextDecoder(), entries = [];
  for (let n = 0, p = 0; n < count && p + 46 <= cd.byteLength; n++) {
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const method = cd.getUint16(p + 10, true), time = cd.getUint16(p + 12, true), date = cd.getUint16(p + 14, true);
    let comp = cd.getUint32(p + 20, true), size = cd.getUint32(p + 24, true), off = cd.getUint32(p + 42, true);
    const nl = cd.getUint16(p + 28, true), xl = cd.getUint16(p + 30, true), cl = cd.getUint16(p + 32, true);
    const name = dec.decode(new Uint8Array(cd.buffer, p + 46, nl));
    for (let q = p + 46 + nl, end = q + xl; q + 4 <= end;) { // zip64 sizes and offsets
      const id = cd.getUint16(q, true), len = cd.getUint16(q + 2, true);
      if (id === 1) { let r = q + 4; if (size === 0xFFFFFFFF) { size = Number(cd.getBigUint64(r, true)); r += 8; } if (comp === 0xFFFFFFFF) { comp = Number(cd.getBigUint64(r, true)); r += 8; } if (off === 0xFFFFFFFF) off = Number(cd.getBigUint64(r, true)); }
      q += 4 + len;
    }
    p += 46 + nl + xl + cl;
    entries.push({ name, method, comp, size, off, time, date });
  }
  const files = []; let videos = 0, other = 0;
  for (let k = 0; k < entries.length; k++) {
    onProgress(k, entries.length);
    const en = entries[k], base = en.name.split('/').pop();
    if (!base || en.name.endsWith('/') || base.startsWith('._') || en.name.includes('__MACOSX')) continue;
    const ext = (base.includes('.') ? base.split('.').pop() : '').toLowerCase();
    if (VIDEO_EXT.includes(ext)) { videos++; continue; }
    if (!IMG_TYPES[ext]) { if (!/\.(json|html|txt)$/i.test(base)) other++; continue; }
    const lh = new DataView(await zip.slice(en.off, en.off + 30).arrayBuffer());
    if (lh.getUint32(0, true) !== 0x04034b50) { other++; continue; }
    const start = en.off + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
    let blob = zip.slice(start, start + en.comp);   // stored: no copying, the photo's own bytes
    if (en.method === 8) blob = await new Response(blob.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
    else if (en.method !== 0) { other++; continue; }
    const d = new Date(1980 + (en.date >> 9), ((en.date >> 5) & 15) - 1, en.date & 31, en.time >> 11, (en.time >> 5) & 63, (en.time & 31) * 2);
    files.push(new File([blob], base, { type: IMG_TYPES[ext], lastModified: isNaN(d) ? Date.now() : d.getTime() }));
  }
  onProgress(entries.length, entries.length);
  return { files, videos, other };
}

// ---------- screens ----------
const screens = {};

screens.home = async (root) => {
  const projects = (await getAll('projects')).sort((a, b) => b.created - a.created);
  root.append(h('div', { class: 'top' }, h('h1', {}, 'My albums'), h('button', { class: 'pill', onclick: newProject }, '+ New project')));
  if (!projects.length) {
    root.append(h('div', { class: 'empty' },
      h('h2', {}, 'Pick the best photos, fast'),
      h('p', { class: 'muted' }, 'Make a project for a trip, add photos from your gallery, then swipe through them. Everything stays on this phone and works offline.'),
      h('button', { class: 'btn primary', onclick: newProject }, 'Create your first project')));
  }
  for (const p of projects) {
    const photos = await getAll('photos', 'project', p.id);
    const c = counts(photos);
    const keep = photos.filter(x => x.status === 'keep').sort(byTime);
    const show = (keep.length ? keep : photos.filter(x => x.status !== 'skip')).slice(0, 3);
    const unshared = keep.filter(x => !x.shared).length;
    root.append(h('button', { class: 'card tap', onclick: () => go('project', { id: p.id }) },
      h('div', { class: 'strip' }, show.map(x => thumbImg(x.id)), Array(3 - show.length).fill(0).map(() => h('div'))),
      h('div', {}, h('div', { style: 'font-size:20px;font-weight:600' }, p.name),
        h('div', { class: 'sub', style: 'margin-top:4px' }, `${plural(photos.length - c.skip, 'photo')} · ${c.keep} in album` + (c.new ? ` · ${c.new} to review` : ''))),
      unshared ? h('div', {}, h('span', { class: 'chip' }, p.sharedAt ? `${unshared} not shared yet` : 'Not shared yet')) : null));
  }
  if (navigator.storage?.estimate) {
    const e = await navigator.storage.estimate();
    if (e.usage > 5e6) root.append(h('div', { class: 'center', style: 'margin-top:auto' }, `Using ${(e.usage / 1e9).toFixed(2)} GB of phone storage`));
  }
};

async function newProject() {
  const month = new Date().toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const inp = h('input', { type: 'text', value: '', placeholder: `e.g. Holiday ${month}`, 'aria-label': 'Project name', maxlength: 60 });
  const ok = await sheet('New project', inp, [{ label: 'Create', cls: 'primary', value: true }, { label: 'Cancel', cls: 'ghost small', value: false }]);
  if (!ok) return;
  const name = inp.value.trim() || `Holiday ${month}`;
  const p = { id: uid(), name, created: Date.now(), batches: 0 };
  await put('projects', p);
  try { await navigator.storage?.persist?.(); } catch (e) { /* optional */ }
  go('project', { id: p.id });
}

screens.project = async (root, { id }) => {
  if (!(await openProject(id))) { go('home', {}, true); return; }
  await purgeSkipped();
  await settleIfNoGroups();
  const p = S.project, c = counts(), groups = computeGroups().length;
  const keep = S.photos.filter(x => x.status === 'keep').sort(byTime);
  const unshared = keep.filter(x => !x.shared).length;
  const show = (keep.length ? keep : S.photos.filter(x => x.status !== 'skip').sort(byTime)).slice(0, 3);

  let primary;
  if (c.new) primary = { label: `Review ${plural(c.new, 'new photo')}`, fn: () => go('swipe', { id }) };
  else if (groups) primary = { label: `Compare ${plural(groups, 'group')} of similar shots`, fn: () => go('similar', { id }) };
  else if (c.maybe) primary = { label: `Maybe round · ${c.maybe}`, fn: () => go('maybe', { id }) };
  else if (keep.length) primary = { label: unshared ? 'Final check & share' : 'View album', fn: () => go('final', { id }) };
  else primary = { label: 'Add photos', fn: () => pickPhotos(id) };

  root.append(h('div', { class: 'top' }, back(), h('div', { class: 'muted', style: 'font-size:13px' }, 'Project'), h('div', { class: 'spacer' })));
  const strip = h('div', { class: 'strip' }, show.map(x => thumbImg(x.id)), Array(3 - show.length).fill(0).map(() => h('div')));
  root.append(h('div', { class: 'card' },
    keep.length ? h('button', { class: 'stripbtn', 'aria-label': `See all ${keep.length} photos in the album`, onclick: () => go('final', { id }) },
      strip, h('span', { class: 'striphint' }, `See album (${keep.length}) ›`)) : strip,
    h('div', {}, h('div', { style: 'font-size:22px;font-weight:700' }, p.name),
      h('div', { class: 'sub', style: 'margin-top:4px' }, `${plural(S.photos.length - c.skip, 'photo')} · ${plural(p.batches || 0, 'batch', 'batches')} · works offline`)),
    h('div', { class: 'stats' },
      h('div', {}, h('b', { style: 'color:var(--accent)' }, c.keep), 'in album'),
      h('div', {}, h('b', { style: 'color:var(--maybe)' }, c.maybe), 'maybe'),
      h('div', {}, h('b', {}, c.new), 'new')),
    h('button', { class: 'btn primary', onclick: primary.fn }, primary.label),
    primary.label !== 'Add photos' ? h('button', { class: 'btn ghost small', onclick: () => pickPhotos(id) }, 'Add photos') : null,
    h('button', { class: 'link', style: 'margin-top:-6px', onclick: () => pickZip(id) }, 'Add a downloaded album (.zip)')));

  const step = (n, title, info, isDone, fn) => h('button', { class: 'step', onclick: fn, disabled: !fn },
    h('div', { class: 'dot' + (isDone ? ' done' : '') }, isDone ? '✓' : n), h('div', { style: 'flex:1' }, title), h('div', { class: 'n' }, info));
  root.append(h('div', { class: 'label' }, 'Rounds'));
  root.append(h('div', {},
    step(1, 'Quick pass', c.new ? `${c.new} new` : (S.photos.length ? 'done' : '—'), !c.new && S.photos.length, c.new ? () => go('swipe', { id }) : null),
    step(2, 'Similar shots', groups ? plural(groups, 'group') : (S.photos.length ? 'none waiting' : '—'), !groups && !c.new && S.photos.length, groups ? () => go('similar', { id }) : null),
    step(3, 'Maybe round', c.maybe ? `${c.maybe}` : (S.photos.length ? 'none' : '—'), !c.maybe && !c.new && S.photos.length, c.maybe ? () => go('maybe', { id }) : null),
    step(4, 'Final check & share', keep.length ? (unshared ? `${unshared} not shared` : 'all shared') : '—', keep.length && !unshared, keep.length ? () => go('final', { id }) : null)));
  root.append(h('div', { style: 'margin-top:auto;display:flex;justify-content:space-between' },
    h('button', { class: 'link', onclick: renameProject }, 'Rename'),
    h('button', { class: 'link danger', onclick: deleteProject }, 'Delete project')));
};

async function renameProject() {
  const inp = h('input', { type: 'text', value: S.project.name, 'aria-label': 'Project name', maxlength: 60 });
  if (!(await sheet('Rename project', inp, [{ label: 'Save', cls: 'primary', value: true }, { label: 'Cancel', cls: 'ghost small', value: false }]))) return;
  S.project.name = inp.value.trim() || S.project.name; await put('projects', S.project); render(current);
}
async function deleteProject() {
  const c = counts();
  const ok = await sheet(`Delete “${S.project.name}”?`,
    h('p', { class: 'muted', style: 'margin:0' }, `This removes the project and its ${plural(S.photos.length - c.skip, 'photo')} from this app. Your originals in the phone's gallery and in Google Photos are not touched.`),
    [{ label: 'Delete', cls: 'primary', value: true }, { label: 'Cancel', cls: 'ghost small', value: false }]);
  if (!ok) return;
  const t = (await db()).transaction(['projects', 'photos', 'blobs'], 'readwrite');
  for (const p of S.photos) { t.objectStore('photos').delete(p.id); t.objectStore('blobs').delete('f:' + p.id); t.objectStore('blobs').delete('t:' + p.id); }
  t.objectStore('projects').delete(S.project.id);
  await done(t);
  S.project = null; S.photos = []; clearUrls();
  go('home', {}, true);
}

screens.add = async (root, { id }) => {
  if (!(await openProject(id))) { go('home', {}, true); return; }
  const files = S.pendingFiles || [];
  if (!files.length) { go('project', { id }, true); return; }
  // only photos that are in the album, maybes, or still waiting for the quick pass count as duplicates;
  // previously skipped photos may be added again
  const have = new Set(S.photos.filter(p => p.status !== 'skip').map(p => p.key));
  const skippedBefore = new Set(S.photos.filter(p => p.status === 'skip').map(p => p.key));
  const seen = new Set(), fresh = [];
  let dup = 0, again = 0;
  for (const f of files) {
    const k = f.name + '|' + f.size;
    if (have.has(k) || seen.has(k)) { dup++; continue; }
    seen.add(k); fresh.push(f);
    if (skippedBefore.has(k)) again++;
  }
  const albumCount = counts().keep;

  root.append(h('div', { class: 'top' }, back(), h('div', { class: 'muted', style: 'font-size:13px' }, S.project.name), h('div', { class: 'spacer' })));
  root.append(h('div', {}, h('h2', {}, `Add ${plural(files.length, 'photo')}`),
    h('div', { class: 'sub' }, [
      dup ? `${dup} ${dup === 1 ? 'is' : 'are'} already in the album, a maybe, or waiting for review, and will be left out.` : '',
      again ? `${again} ${again === 1 ? 'was' : 'were'} skipped before and will come back for review.` : '',
      S.pendingNote || '',
    ].filter(Boolean).join(' ') || 'None of these are in the project yet.')));
  if (!fresh.length) {
    root.append(h('div', { class: 'sticky' }, h('button', { class: 'btn primary', onclick: () => history.back() }, 'Back to project')));
    return;
  }
  const urls = fresh.slice(0, 9).map(f => URL.createObjectURL(f));
  root.append(h('div', { class: 'grid4', style: 'grid-template-columns:repeat(5,minmax(0,1fr))' },
    urls.map(u => h('div', { class: 'tile' }, h('img', { src: u, alt: '' }))),
    fresh.length > 9 ? h('div', { class: 'tile', style: 'display:flex;align-items:center;justify-content:center;color:var(--muted)' }, `+${fresh.length - 9}`) : null));
  const cmp = h('input', { type: 'checkbox', checked: albumCount > 0 });
  const grp = h('input', { type: 'checkbox', checked: true });
  root.append(h('label', { class: 'opt' }, cmp, h('div', {}, h('b', {}, 'Compare with photos already in the album'),
    h('small', {}, albumCount ? `New photos that look like ${albumCount === 1 ? 'your keeper' : `one of your ${albumCount} keepers`} show up next to it, so you can pick the best. Handy for a second phone's photos.` : 'Nothing in the album yet, so there is nothing to compare with this time.'))));
  root.append(h('label', { class: 'opt' }, grp, h('div', {}, h('b', {}, 'Group similar shots'),
    h('small', {}, 'Bursts and near-duplicates are shown side by side after the quick pass.'))));
  root.append(h('div', { class: 'sticky' }, h('button', {
    class: 'btn primary', onclick: async () => {
      const b = busy('Preparing photos');
      const r = await importFiles(fresh, { compare: cmp.checked, group: grp.checked }, (i, n) => b.set(i, n, `${i} of ${n} · keep the app open`));
      b.close(); urls.forEach(u => URL.revokeObjectURL(u)); S.pendingFiles = null;
      if (r.failed) await explainFailures(r);
      go(r.added ? 'swipe' : 'project', { id }, true);
    }
  }, `Start reviewing ${plural(fresh.length, 'new photo')}`)));
};

async function explainFailures(r) {
  const R = r.reasons, li = t => h('li', { style: 'margin-bottom:8px' }, t), items = [];
  if (R.heic) items.push(li(`${plural(R.heic, 'photo is', 'photos are')} in HEIC format, which Chrome on Android can't open. On Samsung phones you can switch new photos to JPEG: Camera → Settings → Advanced picture options → High efficiency pictures: off.`));
  if (R.storage) items.push(li(`The app ran out of storage for ${R.storage === 1 ? 'one photo' : R.storage + ' photos'}. Free up space on the phone, or delete a finished project in the app, then add them again.`));
  if (R.access) items.push(li(`The phone wouldn't let the app read ${R.access === 1 ? 'one photo' : R.access + ' photos'}. If they only live in Google Photos' cloud, save them to the phone first, then add them again.`));
  if (R.decode) items.push(li(`${R.decode === 1 ? 'One photo' : R.decode + ' photos'} couldn't be opened.`));
  await sheet(r.added ? `${plural(r.failed, 'photo')} left out` : 'No photos could be added', h('div', { style: 'font-size:14px;line-height:1.45' },
    r.added ? h('p', { class: 'muted', style: 'margin:0 0 10px' }, `${plural(r.added, 'photo')} added fine.`) : null,
    h('ul', { style: 'margin:0;padding-left:20px' }, items),
    h('p', { class: 'muted', style: 'margin:10px 0 0;font-size:12px;word-break:break-word' }, `Details to send to Claude if this keeps happening: ${r.firstError}`)),
    [{ label: 'OK', cls: 'primary', value: true }]);
}

screens.swipe = async (root, { id }) => {
  if (!(await openProject(id))) { go('home', {}, true); return; }
  const queue = S.photos.filter(p => p.status === 'new').sort(byTime);
  if (!queue.length) { go('project', { id }, true); return; }
  root.className = 'swipe';
  const total = queue.length, undo = [], d0 = firstDay();
  const inQueue = new Set(queue.map(p => p.id));
  const groupOf = quickGroups(queue), handled = new Set();
  let i = 0, busyAnim = false, inGroup = false, cur = null; // cur: what the top card shows
  const title = h('b'), sub = h('span', { class: 'muted', style: 'font-size:13px' });
  const barIn = h('div', { style: 'width:0' });
  // two stacked cards: the one you're deciding on, and the next one already waiting underneath.
  // A card shows one photo, or a whole group of similar shots as a grid.
  const mkCard = () => {
    const img = h('img', { alt: '', decoding: 'async' }), grid = h('div', { class: 'cgrid', style: 'display:none' });
    const tag = h('div', { class: 'tag' }), rtag = h('div', { class: 'tag r' }, 'Tap to zoom'), stamp = h('div', { class: 'stamp' });
    return { el: h('div', { class: 'cardimg' }, img, grid, tag, rtag, stamp), img, grid, tag, rtag, stamp, key: null, q: '' };
  };
  let card = mkCard(), under = mkCard();
  const stage = h('div', { class: 'stage' }, under.el, card.el);
  const UNDER = 'scale(.94)';
  const undoBtn = h('button', { class: 'round', 'aria-label': 'Undo', ...tap(doUndo), disabled: true }, '↶');
  root.append(
    h('div', { class: 'head' }, h('div', { class: 'top' }, back(), h('div', { class: 'title' }, title, sub), undoBtn), h('div', { class: 'bar' }, barIn)),
    stage,
    h('div', { class: 'center', style: 'padding:12px 20px 4px' }, 'Swipe → keep · ← skip · ↑ maybe'),
    h('div', { class: 'actions' },
      h('button', { class: 'act', ...tap(() => decide('skip')) }, h('div', { class: 'c' }, '✕'), 'Skip'),
      h('button', { class: 'act maybe', ...tap(() => decide('maybe')) }, h('div', { class: 'c' }, '?'), 'Maybe'),
      h('button', { class: 'act keep', ...tap(() => decide('keep')) }, h('div', { class: 'c' }, '♥'), 'Keep')));
  const swipeEls = [...root.children];

  const nextOpen = from => { let j = from; while (j < total && queue[j].status !== 'new') j++; return j; };
  // what comes up at queue position j: a whole group of similar shots, or one photo
  function itemAt(j) {
    j = nextOpen(j);
    if (j >= total) return null;
    const p = queue[j], g = groupOf.get(p.id);
    if (g && !handled.has(g)) {
      const members = g.filter(q => inQueue.has(q.id) ? q.status === 'new' : q.status === 'keep');
      if (members.length > 1 && members.some(q => inQueue.has(q.id))) return { j, p, g, members, key: 'g:' + members.map(q => q.id).join(',') };
    }
    return { j, p, key: p.id };
  }
  function itemAfter(it) { // the next card after `it` (passing over the rest of its group)
    if (!it) return null;
    if (!it.g) return itemAt(it.j + 1);
    const ids = new Set(it.members.map(q => q.id));
    let j = it.j + 1;
    while (j < total && (queue[j].status !== 'new' || ids.has(queue[j].id))) j++;
    return itemAt(j);
  }
  // put an item on card c: a photo (small version at once, sharp one after) or a grid of similar shots
  async function fill(c, it) {
    if (!it) { c.key = null; c.img.removeAttribute('src'); c.grid.replaceChildren(); c.el.style.visibility = 'hidden'; return; }
    c.el.style.visibility = '';
    if (it.g) {
      c.tag.textContent = `${it.members.length} similar shots · ${timeOf(it.members[0].takenAt)}`;
      c.rtag.textContent = 'Tap to compare';
      if (c.key === it.key) return;
      c.key = it.key; c.img.removeAttribute('src'); c.img.style.display = 'none'; c.grid.style.display = '';
      const shown = it.members.slice(0, 9), cols = shown.length <= 4 ? 2 : 3;
      c.grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
      c.grid.style.gridTemplateRows = `repeat(${Math.ceil(shown.length / cols)}, minmax(0, 1fr))`;
      c.grid.replaceChildren(...shown.map((q, k) => {
        const cell = h('div', { class: 'cg' + (inQueue.has(q.id) ? '' : ' inalbum') }, thumbImg(q.id));
        if (k === 8 && it.members.length > 9) cell.append(h('div', { class: 'cgmore' }, `+${it.members.length - 8}`));
        const rest = shown.length % cols;   // last photo stretches over an otherwise empty corner
        if (rest && k === shown.length - 1) cell.style.gridColumn = `span ${cols - rest + 1}`;
        return cell;
      }));
      return;
    }
    const p = it.p;
    c.tag.textContent = `Batch ${p.batch} · ${timeOf(p.takenAt)}`; c.rtag.textContent = 'Tap to zoom';
    c.grid.style.display = 'none'; c.img.style.display = '';
    if (c.key === p.id) return;
    c.key = p.id; c.q = ''; c.img.removeAttribute('src');
    const t = await thumbUrl(p.id); if (c.key === p.id && c.q !== 'full') { c.img.src = t; c.q = 'thumb'; }
    const u = await fullUrl(p.id); if (c.key === p.id) { c.img.src = u; c.q = 'full'; }
  }
  function show() {
    cur = itemAt(i);
    if (!cur) { i = total; return finish(); }
    i = cur.j;
    const d = dayOf(cur.p.takenAt, d0);
    title.textContent = `Day ${d.n} · ${d.date}`;
    sub.textContent = `${i + 1} of ${total} new` + (cur.g ? ` · ${cur.members.length} similar` : '');
    barIn.style.width = (i / total * 100) + '%';
    undoBtn.disabled = !undo.length;
    card.el.style.zIndex = 2; under.el.style.zIndex = 1;
    card.el.classList.remove('under'); under.el.classList.add('under');
    card.el.style.transition = under.el.style.transition = 'none';
    card.el.style.transform = ''; card.el.style.opacity = '1';
    under.el.style.transform = UNDER; under.el.style.opacity = '1';
    setStamp(card, null); setStamp(under, null);
    fill(card, cur); fill(under, itemAfter(cur));
  }
  // tapping a group card: the side-by-side page to pick the one(s) to keep right away
  function showGroup(it) {
    inGroup = true;
    root.className = 'screen';
    groupView(root, it.members, {
      counter: `${it.j + 1} of ${total} new · similar shots`,
      onBack: backToSwipe,
      onKeep: async sel => {
        undo.push({ group: it.g, items: it.members.map(q => ({ p: q, prev: q.status, prevSim: q.simDone })) });
        for (const q of it.members) { q.status = sel.has(q.id) ? 'keep' : 'skip'; q.simDone = true; }
        await savePhotos(it.members); handled.add(it.g); backToSwipe();
      },
    });
  }
  function backToSwipe() {
    inGroup = false; root.className = 'swipe'; root.replaceChildren(...swipeEls);
    show(); setTimeout(() => root.focus(), 50);
  }
  const STAMP = { keep: ['KEEP', 'var(--accent)'], skip: ['SKIP', '#fff'], maybe: ['MAYBE', 'var(--maybe)'] };
  function setStamp(c, kind, o) {
    if (!kind) { c.stamp.style.opacity = 0; return; }
    c.stamp.textContent = STAMP[kind][0]; c.stamp.style.color = c.stamp.style.borderColor = STAMP[kind][1]; c.stamp.style.opacity = o;
  }
  async function decide(status, fromGesture) {
    if (busyAnim || !cur) return;
    busyAnim = true;
    if (cur.g) {
      // a whole group at once. Kept groups wait for the similar-shots round, where you pick the best;
      // maybes go to the maybe round one by one; skipped ones are gone.
      const fresh = cur.members.filter(q => inQueue.has(q.id));
      undo.push({ group: cur.g, items: fresh.map(q => ({ p: q, prev: q.status, prevSim: q.simDone })) });
      for (const q of fresh) { q.status = status; q.simDone = status !== 'keep'; }
      handled.add(cur.g);
      savePhotos(fresh);
    } else {
      const p = cur.p;
      undo.push({ p, prev: p.status });
      p.status = status;
      savePhotos([p]);
    }
    const dx = status === 'keep' ? 1 : status === 'skip' ? -1 : 0;
    if (!fromGesture) setStamp(card, status, 1);
    card.el.style.transition = 'transform .22s ease-in, opacity .22s';
    card.el.style.transform = dx ? `translate(${dx * 120}%, 0) rotate(${dx * 12}deg)` : 'translate(0,-120%)';
    card.el.style.opacity = '0';
    under.el.classList.remove('under');                  // the next card comes forward
    under.el.style.transition = 'transform .22s ease-out';
    under.el.style.transform = '';
    await sleep(220);
    [card, under] = [under, card];
    show();
    busyAnim = false;
  }
  async function doUndo() {
    if (!undo.length || busyAnim) return;
    const u = undo.pop();
    if (u.group) {                         // undo a whole group: it comes back as a group
      u.items.forEach(x => { x.p.status = x.prev; x.p.simDone = x.prevSim; });
      await savePhotos(u.items.map(x => x.p));
      handled.delete(u.group);
      i = Math.min(...u.items.filter(x => inQueue.has(x.p.id)).map(x => queue.indexOf(x.p)));
      show(); return;
    }
    u.p.status = u.prev; await savePhotos([u.p]);
    i = queue.indexOf(u.p); show();
  }
  function finish() {
    const c = counts(queue), waiting = computeGroups().length;
    root.replaceChildren(h('div', { class: 'screen' },
      h('div', { class: 'top' }, back(), h('div'), h('div', { class: 'spacer' })),
      h('div', { class: 'empty' }, h('h2', {}, 'Quick pass done'),
        h('p', { class: 'muted' }, `${c.keep} kept · ${c.maybe} maybe · ${c.skip} skipped`),
        waiting ? h('p', { class: 'muted' }, `${plural(waiting, 'group')} of similar shots ${waiting === 1 ? 'is' : 'are'} waiting for you to pick the best.`) : null),
      h('div', { class: 'sticky' },
        waiting ? h('button', { class: 'btn primary', onclick: () => go('similar', { id }, true) }, `Pick from similar shots (${waiting})`) : null,
        h('button', { class: 'btn ' + (waiting ? 'ghost small' : 'primary'), onclick: () => go('project', { id }, true) }, waiting ? 'Later · back to project' : 'Continue'))));
    root.className = 'screen';
  }
  // gestures
  let sx = 0, sy = 0, dx = 0, dy = 0, down = false, moved = false, pid = null;
  stage.addEventListener('pointerdown', e => { if (busyAnim) return; down = true; moved = false; pid = e.pointerId; sx = e.clientX; sy = e.clientY; dx = dy = 0; card.el.style.transition = under.el.style.transition = 'none'; stage.setPointerCapture(pid); });
  stage.addEventListener('pointermove', e => {
    if (!down || e.pointerId !== pid) return;
    dx = e.clientX - sx; dy = e.clientY - sy;
    if (Math.abs(dx) > 8 || Math.abs(dy) > 8) moved = true;
    card.el.style.transform = `translate(${dx}px, ${Math.min(dy, 40)}px) rotate(${dx / 25}deg)`;
    under.el.style.transform = `scale(${.94 + .06 * Math.min(1, Math.max(Math.abs(dx), -dy) / 150)})`;
    const up = -dy > Math.abs(dx);
    const kind = up ? 'maybe' : dx > 0 ? 'keep' : 'skip';
    setStamp(card, moved ? kind : null, Math.min(1, Math.max(Math.abs(dx), -dy) / 100));
  });
  const end = e => {
    if (!down || e.pointerId !== pid) return; down = false;
    if (!moved) {
      card.el.style.transform = ''; under.el.style.transform = UNDER; setStamp(card, null);
      if (cur && cur.g) showGroup(cur);
      else if (cur) openViewer([cur.p], 0, { label: p => `${timeOf(p.takenAt)} · pinch to zoom` });
      return;
    }
    if (-dy > 90 && -dy > Math.abs(dx)) decide('maybe', true);
    else if (dx > 90) decide('keep', true);
    else if (dx < -90) decide('skip', true);
    else { card.el.style.transition = under.el.style.transition = 'transform .18s'; card.el.style.transform = ''; under.el.style.transform = UNDER; setStamp(card, null); }
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', e => { if (down) { down = false; card.el.style.transform = ''; under.el.style.transform = UNDER; setStamp(card, null); } });
  root.tabIndex = -1;
  root.addEventListener('keydown', e => {
    if (V || inGroup) return;
    if (e.key === 'ArrowRight') decide('keep'); else if (e.key === 'ArrowLeft') decide('skip');
    else if (e.key === 'ArrowUp') decide('maybe'); else if (e.key.toLowerCase() === 'z') doUndo();
  });
  setTimeout(() => root.focus(), 50);
  show();
};

const albumIcon = () => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('width', '12'); s.setAttribute('height', '12'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true');
  s.innerHTML = '<rect x="3" y="3" width="18" height="18" rx="3" fill="none" stroke="#fff" stroke-width="2.5"/><path d="M3 16l5-5 4 4 3-3 6 6" fill="none" stroke="#fff" stroke-width="2.5"/>';
  return s;
};

// the side-by-side page for one group of similar shots (used inside the quick pass and in the similar-shots round)
function groupView(root, g, { counter, skipLabel, onKeep, onSkip, onUndo, onBack }) {
  const inAlbum = g.filter(p => p.simDone && p.status === 'keep');
  const sel = new Set(inAlbum.map(p => p.id));
  const tiles = new Map();
  const count = h('div', { class: 'center' });
  const keepBtn = h('button', { class: 'btn primary', ...tap(() => { if (sel.size) onKeep(sel); }) });
  const refresh = () => {
    for (const [pid, t] of tiles) t.classList.toggle('sel', sel.has(pid));
    count.textContent = sel.size ? `${sel.size} selected · you can pick more than one` : 'Tick the one(s) you want to keep';
    keepBtn.disabled = !sel.size;
    keepBtn.textContent = !sel.size ? 'Select at least one' : sel.size === g.length ? 'Keep all' : 'Keep selected, drop the rest';
  };
  const toggle = p => { sel.has(p.id) ? sel.delete(p.id) : sel.add(p.id); refresh(); };
  const t0 = g[0].takenAt, d = dayOf(t0, firstDay());
  root.replaceChildren(...[
    h('div', { class: 'top' },
      onBack ? h('button', { class: 'round', 'aria-label': 'Back to swiping', ...tap(onBack) }, '‹') : back(),
      h('div', { class: 'muted', style: 'font-size:13px' }, counter),
      onSkip ? h('button', { class: 'pill', ...tap(onSkip) }, skipLabel) : h('div', { class: 'spacer' })),
    h('div', {}, h('h2', {}, `${g.length} similar shots`),
      h('div', { class: 'sub' }, `Day ${d.n} · ${timeOf(t0)}. ` + (inAlbum.length ? `${inAlbum.length} already in your album (white frame), ${g.length - inAlbum.length} new. ` : '') + 'Tap a photo to see it full screen.')),
    onUndo ? h('button', { class: 'link', style: 'align-self:flex-start;margin:-10px 0 -6px;padding:0', ...tap(onUndo) }, '↶ Undo last swipe') : null,
    h('div', { class: 'grid2' }, g.map((p, idx) => {
      const t = h('div', { class: 'tile' + (inAlbum.includes(p) ? ' inalbum' : '') },
        h('button', { style: 'all:unset;display:block;width:100%;height:100%;cursor:pointer', 'aria-label': `View photo ${idx + 1} full screen`, ...tap(() => view(idx)) }, thumbImg(p.id)),
        h('button', { class: 'check', 'aria-label': `Select photo ${idx + 1}`, ...tap(() => toggle(p)) }, h('span', {}, '✓')),
        inAlbum.includes(p) ? h('div', { class: 'badge' }, albumIcon(), 'In album') : h('div', { class: 'badge' }, timeOf(p.takenAt)));
      tiles.set(p.id, t); return t;
    })),
    h('div', { class: 'sticky' }, count, keepBtn)].filter(Boolean));
  refresh();
  window.scrollTo(0, 0);
  function view(idx) {
    openViewer(g, idx, {
      label: (p, k) => `${k + 1} of ${g.length} · ${timeOf(p.takenAt)}` + (inAlbum.includes(p) ? ' · in album' : ''),
      framed: p => inAlbum.includes(p),
      actions: p => [
        { label: 'Back to group', fn: () => closeViewer() },
        { label: sel.has(p.id) ? '✓ Picked · undo' : '✓ Pick this one', cls: sel.has(p.id) ? '' : 'primary', fn: () => { toggle(p); V && V.refresh(); } }],
    });
  }
}

screens.similar = async (root, { id }) => {
  if (!(await openProject(id))) { go('home', {}, true); return; }
  const groups = computeGroups();
  let gi = 0;
  if (!groups.length) { await settleIfNoGroups(); go('project', { id }, true); return; }
  const draw = () => {
    const g = groups[gi];
    groupView(root, g, {
      counter: `Group ${gi + 1} of ${groups.length}`, skipLabel: 'Skip group',
      onKeep: async sel => { for (const p of g) { p.status = sel.has(p.id) ? 'keep' : 'skip'; p.simDone = true; } await savePhotos(g); next(); },
      onSkip: async () => { g.forEach(p => { p.simDone = true }); await savePhotos(g); next(); },
    });
  };
  async function next() {
    gi++;
    if (gi < groups.length) { draw(); return; }
    if (!counts().new) { const pc = pendingCands(); pc.forEach(p => { p.simDone = true }); await savePhotos(pc); }
    toast('Similar shots done'); go('project', { id }, true);
  }
  draw();
};

screens.maybe = async (root, { id }) => {
  if (!(await openProject(id))) { go('home', {}, true); return; }
  const list = S.photos.filter(p => p.status === 'maybe').sort(byTime);
  if (!list.length) { go('project', { id }, true); return; }
  const picked = new Set(), tiles = new Map(), inAlbum = counts().keep;
  const total = h('b'), doneBtn = h('button', { class: 'btn primary', onclick: finish });
  const refresh = () => {
    for (const [pid, t] of tiles) t.classList.toggle('sel', picked.has(pid));
    total.replaceChildren(`${inAlbum} `, h('em', {}, picked.size ? `+ ${picked.size} picked = ${inAlbum + picked.size}` : ''));
    const drop = list.length - picked.size;
    doneBtn.textContent = drop ? `Done · drop the other ${drop}` : 'Done · keep all';
  };
  const toggle = p => { picked.has(p.id) ? picked.delete(p.id) : picked.add(p.id); refresh(); };
  root.append(
    h('div', { class: 'top' }, back(), h('div', { class: 'muted', style: 'font-size:13px' }, 'Maybe round'), h('div', { class: 'spacer' })),
    h('div', {}, h('h2', {}, `${plural(list.length, 'maybe')}`), h('div', { class: 'sub' }, 'Tap the ones that make the cut. Press and hold for full screen.')),
    h('div', { class: 'box' }, h('span', { class: 'muted', style: 'font-size:14px' }, 'In album now'), total),
    h('div', { class: 'grid3' }, list.map((p, idx) => {
      let timer = null, long = false;
      const t = h('button', {
        class: 'tile', 'aria-label': `Photo ${idx + 1}, tap to pick`,
        onpointerdown: () => { long = false; timer = setTimeout(() => { long = true; view(idx); }, 450); },
        onpointerup: () => clearTimeout(timer), onpointerleave: () => clearTimeout(timer), onpointercancel: () => clearTimeout(timer),
        oncontextmenu: e => e.preventDefault(),
        onclick: () => { if (long) { long = false; return; } toggle(p); },
      }, thumbImg(p.id), h('div', { class: 'ck' }, '✓'));
      tiles.set(p.id, t); return t;
    })),
    h('div', { class: 'sticky' }, doneBtn));
  refresh();
  function view(idx) {
    openViewer(list, idx, {
      label: (p, k) => `${k + 1} of ${list.length} · ${timeOf(p.takenAt)}`,
      actions: p => [{ label: picked.has(p.id) ? '✓ Picked · undo' : '✓ Pick this one', cls: picked.has(p.id) ? '' : 'primary', fn: () => { toggle(p); V && V.refresh(); } }],
    });
  }
  async function finish() {
    for (const p of list) p.status = picked.has(p.id) ? 'keep' : 'skip';
    // maybes that become keepers are now part of the album
    list.forEach(p => { if (p.status === 'keep') p.simDone = true; });
    await savePhotos(list);
    toast(`${plural(picked.size, 'photo')} added to the album`);
    go('project', { id }, true);
  }
};

screens.final = async (root, { id }) => {
  if (!(await openProject(id))) { go('home', {}, true); return; }
  const keep = S.photos.filter(p => p.status === 'keep').sort(byTime);
  if (!keep.length) { go('project', { id }, true); return; }
  const unshared = keep.filter(p => !p.shared);
  const d0 = firstDay(), days = new Map();
  keep.forEach((p, idx) => { const d = dayOf(p.takenAt, d0); const k = d.n; if (!days.has(k)) days.set(k, { d, items: [] }); days.get(k).items.push([p, idx]); });
  // get file handles ready now so the share sheet opens straight away
  const files = new Map();
  Promise.all(keep.map(async p => { const b = await get('blobs', 'f:' + p.id); if (b) files.set(p.id, new File([b], p.name, { type: b.type || p.type, lastModified: p.takenAt })); }));

  root.append(
    h('div', { class: 'top' }, back(), h('div', { class: 'muted', style: 'font-size:13px' }, 'Final check'), h('div', { class: 'spacer' })),
    h('div', {}, h('h2', {}, `Your album · ${plural(keep.length, 'photo')}`), h('div', { class: 'sub' }, 'In date order. Tap a photo to view it or take it out.')));
  for (const { d, items } of [...days.values()]) {
    root.append(h('div', {}, h('div', { class: 'day' }, h('span', {}, `Day ${d.n} · ${d.date}`), h('span', {}, items.length)),
      h('div', { class: 'grid4' }, items.map(([p, idx]) => h('button', { class: 'tile', 'aria-label': `View photo ${idx + 1}`, onclick: () => view(idx) }, thumbImg(p.id))))));
  }
  const actions = h('div', { class: 'sticky' });
  actions.append(
    h('button', { class: 'btn primary', onclick: () => saveFolder(keep) }, `Save album as a folder (${keep.length})`),
    h('div', { class: 'center' }, 'Makes one zip file you unzip into a folder, then turn into a Google Photos album. Your originals stay untouched.'),
    h('button', { class: 'btn ghost small', onclick: () => share(keep) }, `Or share all ${keep.length} to Google Photos`));
  root.append(actions);

  function view(idx) {
    openViewer(keep, idx, {
      label: (p, k) => `${k + 1} of ${keep.length} · ${dayOf(p.takenAt, d0).date} ${timeOf(p.takenAt)}`,
      actions: p => [{ label: 'Take out of album', fn: async () => { p.status = 'maybe'; await savePhotos([p]); closeViewer(); toast('Moved to maybes'); render(current); } }],
    });
  }
  async function collect(list) {
    const out = [];
    for (const p of list) {
      let f = files.get(p.id);
      if (!f) { const b = await get('blobs', 'f:' + p.id); if (b) f = new File([b], p.name, { type: b.type || p.type, lastModified: p.takenAt }); }
      if (f) out.push(f);
    }
    return out;
  }
  async function markShared(list) {
    list.forEach(p => { p.shared = true }); await savePhotos(list);
    S.project.sharedAt = Date.now(); await put('projects', S.project);
  }
  async function share(list) {
    if (!navigator.share) { toast('Sharing isn’t supported in this browser. Use “save copies” instead.', 4000); return; }
    const fl = await collect(list);
    try {
      if (navigator.canShare && !navigator.canShare({ files: fl })) throw new Error('too many');
      await navigator.share({ files: fl });
      await markShared(list); toast('Shared'); render(current);
    } catch (e) {
      if (e.name === 'AbortError') return;
      shareInParts(list);
    }
  }
  async function shareInParts(list) {
    const size = 10, parts = [];
    for (let k = 0; k < list.length; k += size) parts.push(list.slice(k, k + size));
    const body = h('div', { style: 'display:flex;flex-direction:column;gap:8px' },
      h('p', { class: 'muted', style: 'margin:0' }, 'The phone couldn’t share them all at once, so share them in parts. Pick Google Photos each time.'),
      parts.map((part, k) => {
        const b = h('button', {
          class: 'btn small', onclick: async () => {
            try { await navigator.share({ files: await collect(part) }); await markShared(part); b.textContent = `Part ${k + 1} ✓ shared`; b.disabled = true; }
            catch (e) { if (e.name !== 'AbortError') toast('That part failed. Try “save copies” instead.', 4000); }
          }
        }, `Share part ${k + 1} of ${parts.length} (${part.length})`);
        return b;
      }));
    await sheet('Share in parts', body, [{ label: 'Done', cls: 'primary', value: true }]);
    render(current);
  }
  async function saveFolder(list) {
    const fl = await collect(list);
    const name = (S.project.name.replace(/[\\/:*?"<>|]/g, '').trim() || 'Album');
    const b = busy('Preparing the album folder');
    let blob;
    try { blob = await makeZip(fl, (i, n) => b.set(i, n, `${i} of ${n} photos`)); }
    catch (e) { b.close(); toast(e.message || 'Could not make the folder file.', 5000); return; }
    b.close();
    const u = URL.createObjectURL(blob);
    const a = h('a', { href: u, download: name + '.zip' }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 120000);
    const li = t => h('li', { style: 'margin-bottom:8px' }, t);
    await sheet('Now make the album', h('div', { style: 'font-size:14px;line-height:1.45' },
      h('p', { class: 'muted', style: 'margin:0 0 10px' }, `“${name}.zip” is being saved to your Downloads.`),
      h('ol', { style: 'margin:0;padding-left:20px' },
        li(`Open the Files app → Downloads → tap “${name}.zip” → Extract. This makes a folder called “${name}”.`),
        li(`Open Google Photos → Collections (or Library) → On this device → “${name}”.`),
        li('Select all the photos (tap the tick by the date, or long-press the first and drag) → Add to → Album → New album.'),
        li('Later, delete the zip and the folder in the Files app, not in Google Photos.'))),
      [{ label: 'Got it', cls: 'primary', value: true }]);
  }
  async function saveToPhone(list) {
    const fl = await collect(list);
    const b = busy('Saving copies');
    for (let k = 0; k < fl.length; k++) {
      b.set(k, fl.length);
      const u = URL.createObjectURL(fl[k]);
      const a = h('a', { href: u, download: fl[k].name }); document.body.append(a); a.click(); a.remove();
      await sleep(350); setTimeout(() => URL.revokeObjectURL(u), 60000);
    }
    b.close();
    toast('Saved to Downloads. In Google Photos, upload them from the Download folder.', 5000);
  }
};

// ---------- full-screen viewer: swipe between photos, pinch / double-tap to zoom ----------
let V = null;
function openViewer(items, index, opts = {}) {
  if (V) closeViewer(true);
  history.pushState({ ...(current || {}), viewer: true }, '');
  const GAP = 16; // space between photos while swiping
  const mkSlide = () => { const img = h('img', { alt: '', decoding: 'async', draggable: 'false' }); const sl = h('div', { class: 'vslide' }, img); sl.img = img; return sl; };
  let slides = [mkSlide(), mkSlide(), mkSlide()]; // previous, current, next
  const track = h('div', { class: 'vtrack' }, slides);
  const label = h('div', { class: 'vlabel' });
  const stage = h('div', { class: 'vstage' }, track);
  const bottom = h('div', { class: 'vbottom' });
  const el = h('div', { class: 'viewer', role: 'dialog', 'aria-label': 'Photo viewer' },
    h('div', { class: 'vtop' }, h('button', { class: 'round', 'aria-label': 'Close', ...tap(() => closeViewer()) }, '✕'), label, h('div', { class: 'spacer' })),
    stage, bottom);
  document.body.append(el);
  let k = index, s = 1, tx = 0, ty = 0, animating = false;
  const last = items.length - 1;
  const width = () => stage.clientWidth + GAP;
  const place = () => { slides[0].className = 'vslide p'; slides[1].className = 'vslide c'; slides[2].className = 'vslide n'; };
  const curImg = () => slides[1].img;
  const applyZoom = anim => { const im = curImg(); im.style.transition = anim ? 'transform .2s' : 'none'; im.style.transform = `translate(${tx}px,${ty}px) scale(${s})`; };
  const resetZoom = anim => { s = 1; tx = 0; ty = 0; slides.forEach(sl => { sl.img.style.transition = anim && sl === slides[1] ? 'transform .2s' : 'none'; sl.img.style.transform = ''; }); };
  const setTrack = (x, anim) => { track.style.transition = anim ? 'transform .3s cubic-bezier(.2,.8,.2,1)' : 'none'; track.style.transform = `translateX(${x}px)`; };
  // put photo j into a slide: small version at once, sharp version after
  async function load(slide, j) {
    const im = slide.img;
    if (j < 0 || j > last) { slide.pid = null; im.removeAttribute('src'); im.dataset.q = ''; return; }
    const pid = items[j].id;
    if (slide.pid === pid && im.dataset.q === 'full') return;
    slide.pid = pid;
    if (im.dataset.pid !== pid) { const t = await thumbUrl(pid); if (slide.pid === pid && im.dataset.q !== 'full') { im.src = t; im.dataset.pid = pid; im.dataset.q = 'thumb'; } }
    const u = await fullUrl(pid);
    if (slide.pid === pid) { im.src = u; im.dataset.pid = pid; im.dataset.q = 'full'; }
  }
  function updateInfo() {
    label.textContent = opts.label ? opts.label(items[k], k) : `${k + 1} of ${items.length}`;
    drawBottom(); // buttons always belong to the photo on screen
  }
  function show() { // jump straight to photo k (opening, or tapping a thumbnail)
    place(); setTrack(0, false); resetZoom(false); updateInfo();
    load(slides[1], k).then(() => { load(slides[0], k - 1); load(slides[2], k + 1); });
  }
  // bottom area: dots and thumbnail strip are built once and follow the photo; buttons are redrawn per photo
  const many = items.length > 1;
  const dots = many && items.length <= 12 ? h('div', { class: 'dots' }, items.map(() => h('i'))) : null;
  const strip = many ? h('div', { class: 'thumbs' }) : null;
  const thumbBtns = [];
  if (strip) {
    const fill = b => thumbUrl(b.dataset.pid).then(u => { if (u) b.firstChild.src = u; });
    const io = 'IntersectionObserver' in window
      ? new IntersectionObserver(es => es.forEach(en => { if (en.isIntersecting) { io.unobserve(en.target); fill(en.target); } }), { root: strip, rootMargin: '0px 400px' })
      : null;
    items.forEach((q, j) => {
      const b = h('button', { class: opts.framed && opts.framed(q) ? 'inalbum' : '', 'aria-label': `Photo ${j + 1}`, 'data-pid': q.id,
        ...tap(() => { finish(); if (j !== k) { k = j; show(); } }) }, h('img', { alt: '' }));
      thumbBtns.push(b); strip.append(b);
      if (io) io.observe(b); else fill(b);
    });
  }
  const hint = many ? h('div', { class: 'center' }, `Swipe left / right to flip between the ${items.length}`) : null;
  const actsEl = h('div');
  bottom.append(...[dots, strip, hint, actsEl].filter(Boolean));
  let stripMoved = false;
  function updateStrip() {
    if (dots) [...dots.children].forEach((d, j) => d.classList.toggle('on', j === k));
    if (!strip) return;
    thumbBtns.forEach((b, j) => b.classList.toggle('on', j === k));
    const b = thumbBtns[k]; // keep the current photo's thumbnail in the middle of the strip
    const left = Math.max(0, b.offsetLeft + b.offsetWidth / 2 - strip.clientWidth / 2);
    strip.scrollTo({ left, behavior: stripMoved ? 'smooth' : 'auto' });
    stripMoved = true;
  }
  function drawBottom() {
    updateStrip();
    const acts = opts.actions ? opts.actions(items[k]) : [];
    actsEl.replaceChildren(acts.length
      ? h('div', { class: 'vact' }, acts.map(a => h('button', { class: 'btn ' + (a.cls || ''), ...tap(a.fn) }, a.label)))
      : h('button', { class: 'btn ghost small', ...tap(() => closeViewer()) }, 'Close'));
  }
  // slide one photo along (d = +1 next, -1 previous), carousel style
  let finishTimer = null, finishFn = null;
  function finish() { // complete a glide that is still running, at once
    if (!animating) return;
    clearTimeout(finishTimer); const f = finishFn; finishFn = null; f();
  }
  function go(d) {
    finish();
    const n = k + d;
    if (n < 0 || n > last) { setTrack(0, true); return; } // nothing there: spring back
    animating = true;
    k = n; updateInfo();
    setTrack(-d * width(), true);
    finishFn = () => {
      if (d > 0) slides.push(slides.shift()); else slides.unshift(slides.pop());
      place(); setTrack(0, false); resetZoom(false);
      load(slides[1], k);
      load(d > 0 ? slides[2] : slides[0], k + d);
      animating = false;
    };
    finishTimer = setTimeout(finish, 300);
  }
  // gestures: drag to swipe, pinch / double-tap to zoom, drag to pan when zoomed
  const pts = new Map();
  let startDist = 0, startS = 1, startTx = 0, startTy = 0, sx = 0, sy = 0, st = 0, lastTap = 0, moved = false, dragX = 0;
  stage.addEventListener('pointerdown', e => {
    finish(); // a new touch during a glide: settle it straight away
    stage.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) { const [a, b] = [...pts.values()]; startDist = Math.hypot(a.x - b.x, a.y - b.y); startS = s; setTrack(0, true); }
    if (pts.size === 1) { sx = e.clientX; sy = e.clientY; st = Date.now(); startTx = tx; startTy = ty; moved = false; dragX = 0; }
  });
  stage.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      s = Math.min(5, Math.max(1, startS * Math.hypot(a.x - b.x, a.y - b.y) / (startDist || 1)));
      if (s === 1) { tx = ty = 0; }
      moved = true; applyZoom(false);
    } else if (pts.size === 1) {
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) moved = true;
      if (s > 1) { tx = startTx + dx; ty = startTy + dy; applyZoom(false); }
      else {
        dragX = ((k === 0 && dx > 0) || (k === last && dx < 0)) ? dx * 0.3 : dx; // resist at the ends
        setTrack(dragX, false);
      }
    }
  });
  const up = e => {
    if (!pts.has(e.pointerId)) return;
    const wasPinch = pts.size === 2;
    pts.delete(e.pointerId);
    if (wasPinch) { if (pts.size === 1) { const r = [...pts.values()][0]; sx = r.x; sy = r.y; startTx = tx; startTy = ty; } return; }
    if (pts.size) return;
    if (s === 1 && moved) {
      const dx = e.clientX - sx, quick = Date.now() - st < 250 && Math.abs(dx) > 30;
      if (dx < 0 && (dx < -width() * 0.2 || quick)) go(1);
      else if (dx > 0 && (dx > width() * 0.2 || quick)) go(-1);
      else setTrack(0, true);
      return;
    }
    if (!moved) {
      const now = Date.now();
      if (now - lastTap < 300) {
        if (s > 1) resetZoom(true); else { const r = stage.getBoundingClientRect(); s = 2.5; tx = -(e.clientX - r.left - r.width / 2) * 1.5; ty = -(e.clientY - r.top - r.height / 2) * 1.5; applyZoom(true); }
        lastTap = 0;
      } else lastTap = now;
    }
  };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
  const onKey = e => { if (e.key === 'ArrowRight') go(1); else if (e.key === 'ArrowLeft') go(-1); else if (e.key === 'Escape') closeViewer(); };
  document.addEventListener('keydown', onKey);
  V = { el, refresh: drawBottom, onKey };
  show();
}
function closeViewer(fromPop) {
  if (!V) return;
  V.el.remove(); document.removeEventListener('keydown', V.onKey);
  V = null;
  if (!fromPop) { ignorePop = true; history.back(); }
}

// ---------- start ----------
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => { });
history.replaceState({ name: 'home', params: {} }, '');
render({ name: 'home', params: {} });
