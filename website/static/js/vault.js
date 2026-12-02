/* ===================== Vault =====================
   Photos / Favourites / Memories / Folders / Ignored, selection (tap, long-press, glide, shift-click),
   viewer (zoom, pan, pinch, swipe, slideshow), captions, folders, details with EXIF, phone backup settings,
   and the privacy extras (idle close, blur cover, panic gestures). The photo editor loads on first use. */
(() => {
  'use strict';
  const { toast, size, esc, config } = UI;
  const $ = id => document.getElementById(id);
  const CFG = config();
  const ICON = JSON.parse($('icons').textContent);
  const svg = (n, px) => `<svg width="${px || 24}" height="${px || 24}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${ICON[n] || ''}"/></svg>`;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const body = document.body, grid = $('grid');
  const wide = matchMedia('(min-width: 960px)');

  async function api(path, opts) {
    const r = await fetch(path, Object.assign({ credentials: 'same-origin' }, opts));
    if (r.status === 401) { location.replace('/'); throw new Error('signed out'); }
    return r;
  }
  const postJSON = (url, data) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data || {}) });
  async function postJ(url, data) { return (await postJSON(url, data)).json(); }
  async function getJ(url) { return (await api(url)).json(); }
  const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;
  // picture addresses carry the vault's key, so the browser can keep previews cached between visits (see img_key)
  const KEY = encodeURIComponent(CFG.imgKey || '');
  const thumbUrl = id => `/vault/img/${id}/thumb?k=${KEY}`;
  const fullUrl = id => `/vault/img/${id}/full?k=${KEY}`;

  /* ================= phone backup (upload configuration) ================= */
  let uploadDevices = [], uploadCurrent = null;
  const uploadDeviceLabel = d => `${d.name || d.model || 'Unknown phone'} (${d.device_id.slice(0, 8)})`;
  function uploadDeviceMeta(d) {
    let seen = 'Not seen yet';
    if (d.last_seen) {
      try { seen = 'Last seen ' + new Date(d.last_seen * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); }
      catch (_) { seen = 'Last seen ' + new Date(d.last_seen * 1000).toLocaleString(); }
    }
    return [d.name && d.model ? d.model : '', '#' + d.device_id.slice(-6), seen].filter(Boolean).join(', ');
  }
  function fillUploadForm(c) {
    $('uploadEnabled').checked = !!c.enabled;
    $('uploadWifi').checked = !!c.wifi_only;
    $('uploadExisting').checked = !!c.upload_existing;
    $('uploadDateStart').value = c.date_start || '';
    $('uploadDateEnd').value = c.date_end || '';
    $('uploadEverythingNew').checked = !!c.everything_new_from_start;
    const backupMode = c.backup_mode || (c.date_start || c.date_end || c.everything_new_from_start ? 'dates' : 'normal');
    $('uploadModeNormal').checked = backupMode !== 'dates';
    $('uploadModeDates').checked = backupMode === 'dates';
    syncUploadDateFields();
    $('uploadInterval').value = c.interval_seconds;
    $('uploadMinAge').value = c.min_age_seconds;
    $('uploadMode').value = c.upload_mode || 'normal';
    $('uploadSlowDelay').value = c.slow_delay_seconds || 30;
    $('uploadStart').value = c.start_hour;
    $('uploadEnd').value = c.end_hour;
    $('uploadFolders').value = (c.folders || []).join(', ');
    $('uploadExtensions').value = (c.extensions || []).join(', ');
    $('uploadMaxBytes').value = c.max_bytes;
    maxHint();
  }
  function maxHint() { const v = +$('uploadMaxBytes').value; $('uploadMaxHint').textContent = v > 0 ? `That is ${size(v)}.` : ''; }
  $('uploadMaxBytes').addEventListener('input', maxHint);
  function syncUploadDateFields() {
    const dateMode = $('uploadModeDates').checked;
    $('uploadDateSettings').hidden = !dateMode;
    $('uploadExistingRow').hidden = dateMode;
    $('uploadDateStart').disabled = !dateMode;
    $('uploadDateEnd').disabled = !dateMode || $('uploadEverythingNew').checked;
    $('uploadEverythingNew').disabled = !dateMode;
  }
  $('uploadModeNormal').addEventListener('change', syncUploadDateFields);
  $('uploadModeDates').addEventListener('change', syncUploadDateFields);
  $('uploadEverythingNew').addEventListener('change', syncUploadDateFields);
  function phoneCopy(d) {
    const c = document.createElement('span'); c.className = 'pk-copy';
    const t = document.createElement('b'); t.textContent = d.name || d.model || 'Unknown phone';
    const m = document.createElement('small'); m.textContent = uploadDeviceMeta(d);
    c.append(t, m); return c;
  }
  function phoneIcon(d) {
    const i = document.createElement('span'); i.className = 'pk-ico' + (d && d.config && d.config.enabled ? ' on' : '');
    i.innerHTML = svg('phone', 22); i.title = d && d.config && d.config.enabled ? 'Backup on' : 'Backup off'; return i;
  }
  function setUploadMenu(open) {
    const menu = $('uploadDevices'), btn = $('uploadPickerBtn');
    open = !!open && uploadDevices.length > 1;
    menu.hidden = !open; btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    $('uploadPicker').classList.toggle('open', open);
    if (open) { const a = menu.querySelector('.active'); if (a) a.scrollIntoView({ block: 'nearest' }); }
  }
  function selectUploadDevice(d) { uploadCurrent = d; fillUploadForm(d.config); renderUploadDevices(); setUploadMenu(false); }
  function renderUploadDevices() {
    const select = $('uploadDevice'), menu = $('uploadDevices'), btn = $('uploadPickerBtn');
    select.innerHTML = ''; menu.replaceChildren();
    if (!uploadCurrent || !uploadDevices.includes(uploadCurrent)) uploadCurrent = uploadDevices[0] || null;
    uploadDevices.forEach((d, i) => {
      const o = document.createElement('option'); o.value = i; o.textContent = uploadDeviceLabel(d); select.append(o);
      const row = document.createElement('button');
      row.type = 'button'; row.setAttribute('role', 'option');
      row.className = 'pk-opt' + (d === uploadCurrent ? ' active' : '');
      row.setAttribute('aria-selected', d === uploadCurrent ? 'true' : 'false');
      const tick = document.createElement('span'); tick.className = 'tick'; if (d === uploadCurrent) tick.innerHTML = svg('check', 20);
      row.append(phoneIcon(d), phoneCopy(d), tick);
      row.onclick = () => selectUploadDevice(d);
      menu.append(row);
    });
    btn.replaceChildren();
    if (uploadCurrent) {
      btn.disabled = false;
      btn.append(phoneIcon(uploadCurrent), phoneCopy(uploadCurrent));
      if (uploadDevices.length > 1) btn.insertAdjacentHTML('beforeend', svg('chevron_down').replace('<svg', '<svg class="chev"'));
    } else {
      btn.disabled = true;
      const c = document.createElement('span'); c.className = 'pk-copy';
      const t = document.createElement('b'); t.textContent = 'No phones yet';
      const m = document.createElement('small'); m.textContent = 'Open the app on a phone once to add it here.';
      c.append(t, m); btn.append(phoneIcon(null), c);
      const o = document.createElement('option'); o.textContent = 'No phones registered'; o.value = ''; select.append(o);
    }
    select.value = uploadCurrent ? uploadDevices.indexOf(uploadCurrent) : '';
    $('uploadCount').textContent = uploadDevices.length > 1 ? `${uploadDevices.length} phones` : '';
    const none = !uploadCurrent;
    $('uploadSettings').classList.toggle('off', none);
    $('uploadSave').disabled = none; $('uploadRename').disabled = none; $('uploadDelete').disabled = none;
    if (uploadCurrent) fillUploadForm(uploadCurrent.config);
  }
  async function loadUploadDevices() {
    $('uploadStatus').textContent = 'Loading phones…';
    try {
      const d = await getJ('/vault/api/upload-devices');
      if (!d.ok) throw new Error(d.error || 'Could not load phones.');
      uploadDevices = d.items || []; renderUploadDevices();
      $('uploadStatus').textContent = uploadDevices.length ? '' : 'Open the app on a phone once to add it here.';
    } catch (e) { if (e.message !== 'signed out') $('uploadStatus').textContent = e.message || 'Could not load phones.'; }
  }
  $('uploadPickerBtn').addEventListener('click', () => setUploadMenu($('uploadDevices').hidden));
  $('uploadDlg').addEventListener('click', e => { if (!e.target.closest('#uploadPicker')) setUploadMenu(false); });
  $('uploadDlg').addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('uploadDevices').hidden) { e.preventDefault(); e.stopPropagation(); setUploadMenu(false); }
  });
  $('uploadDlg').addEventListener('close', () => setUploadMenu(false));
  $('uploadDevice').addEventListener('change', () => {
    uploadCurrent = uploadDevices[$('uploadDevice').value] || null;
    if (uploadCurrent) { fillUploadForm(uploadCurrent.config); renderUploadDevices(); }
  });
  $('uploadConfig').onclick = () => { $('uploadStatus').textContent = ''; $('uploadDlg').showModal(); loadUploadDevices(); };
  $('uploadClose').onclick = () => $('uploadDlg').close();
  $('uploadRename').onclick = async () => {
    if (!uploadCurrent) return;
    const name = await promptDialog({ title: 'Name this phone', value: uploadCurrent.name || uploadCurrent.model || '', label: 'Phone name', okLabel: 'Rename', maxLength: 80 });
    if (name === null) return;
    try {
      const d = await postJ('/vault/api/upload-devices/rename', { device_id: uploadCurrent.device_id, name });
      if (!d.ok) throw new Error(d.error || 'Could not rename the phone.');
      uploadCurrent.name = d.name; renderUploadDevices();
      $('uploadStatus').textContent = 'Phone renamed.';
    } catch (e) { if (e.message !== 'signed out') $('uploadStatus').textContent = e.message; }
  };
  $('uploadDelete').onclick = async () => {
    if (!uploadCurrent) return;
    const ok = await confirmDialog(`Remove ${uploadCurrent.name || uploadCurrent.model || 'this phone'}?`,
      'It disappears from this list. The phone adds itself again the next time the app connects.', 'Remove');
    if (!ok) return;
    try {
      const gone = uploadCurrent.device_id;
      const d = await postJ('/vault/api/upload-devices/delete', { device_id: gone });
      if (!d.ok) throw new Error(d.error || 'Could not remove the phone.');
      uploadDevices = uploadDevices.filter(x => x.device_id !== gone);
      renderUploadDevices();
      $('uploadStatus').textContent = 'Phone removed.';
    } catch (e) { if (e.message !== 'signed out') $('uploadStatus').textContent = e.message; }
  };
  $('uploadForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (!uploadCurrent) return;
    const dateStart = $('uploadDateStart').value;
    const dateEnd = $('uploadDateEnd').value;
    const everythingNewFromStart = $('uploadEverythingNew').checked;
    const backupMode = $('uploadModeDates').checked ? 'dates' : 'normal';
    if (backupMode === 'dates' &&
        (!dateStart ||
          (!everythingNewFromStart && !dateEnd) ||
          (!everythingNewFromStart && dateEnd < dateStart))) {
      $('uploadStatus').textContent = everythingNewFromStart
        ? 'Choose a start date for ongoing backup.'
        : 'Choose both dates, with the end date on or after the start date.';
      if (!dateStart || everythingNewFromStart) $('uploadDateStart').focus();
      else $('uploadDateEnd').focus();
      return;
    }
    const config = {
      enabled: $('uploadEnabled').checked,
      wifi_only: $('uploadWifi').checked,
      upload_existing: $('uploadExisting').checked,
      backup_mode: backupMode,
      date_start: backupMode === 'dates' ? dateStart : '',
      date_end: backupMode === 'dates' && !everythingNewFromStart ? dateEnd : '',
      everything_new_from_start: backupMode === 'dates' && everythingNewFromStart,
      interval_seconds: Number($('uploadInterval').value),
      min_age_seconds: Number($('uploadMinAge').value),
      upload_mode: $('uploadMode').value,
      slow_delay_seconds: Number($('uploadSlowDelay').value),
      start_hour: Number($('uploadStart').value),
      end_hour: Number($('uploadEnd').value),
      folders: $('uploadFolders').value.split(',').map(v => v.trim()).filter(Boolean),
      extensions: $('uploadExtensions').value.split(',').map(v => v.trim().toLowerCase()).filter(Boolean),
      max_bytes: Number($('uploadMaxBytes').value),
    };
    $('uploadStatus').textContent = 'Saving…'; $('uploadSave').disabled = true;
    try {
      const d = await postJ('/vault/api/upload-devices/config', { device_id: uploadCurrent.device_id, config });
      if (!d.ok) throw new Error(d.error || 'Could not save the settings.');
      uploadCurrent.config = d.config; fillUploadForm(d.config); renderUploadDevices();
      $('uploadStatus').textContent = 'Saved.';
    } catch (e) { if (e.message !== 'signed out') $('uploadStatus').textContent = e.message; }
    finally { $('uploadSave').disabled = !uploadCurrent; }
  });

  /* ================= list + search + infinite scroll ================= */
  let items = [], total = 0, hasMore = true, loading = false, query = '', gen = 0, needsRefresh = false;
  let view = 'photos', folderId = null, folderName = '', folders = [];
  const selected = new Set();
  let sortBy = 'date', sortDir = 'desc', seed = 1 + Math.floor(Math.random() * 2e9);
  try {
    const sv = JSON.parse(localStorage.getItem('vault_sort') || '{}');
    if (['date', 'name', 'size', 'random'].includes(sv.by)) sortBy = sv.by;
    if (sv.dir === 'asc') sortDir = 'asc';
  } catch (_) {}

  /* ================= previews for the grid =================
     Previews start loading about two screens before they scroll into view and arrive in batches (one request for up
     to 60), which is far quicker than one request per photo. They are kept in the browser's Cache Storage, so the
     next visit shows them without asking the server at all. A preview that scrolls far away before it arrived is
     dropped from the queue; one far away that was shown is released again to keep memory low.
     Photos without a stored preview (or when anything goes wrong) fall back to /vault/img/<id>/thumb. */
  const CACHE = 'vault-thumbs-v1';
  const cacheOk = 'caches' in window && window.isSecureContext;
  let thumbCache = null;
  async function tcache() {
    if (!cacheOk) return null;
    if (!thumbCache) thumbCache = (async () => {
      try {   // a new authenticator means a new key: previews cached under the old one are thrown away
        if (localStorage.getItem('vault_thumb_key') !== KEY) { await caches.delete(CACHE); localStorage.setItem('vault_thumb_key', KEY); }
      } catch (_) {}
      try { return await caches.open(CACHE); } catch (_) { return null; }
    })();
    return thumbCache;
  }
  async function forgetCached(ids) {   // deleted for good: drop their previews from this browser too
    const c = await tcache(); if (!c) return;
    for (const id of ids) c.delete(thumbUrl(id)).catch(() => {});
  }
  const TQ = { want: new Map(), busy: 0, timer: 0, vis: false };
  const tileOf = img => img.closest('.tile');
  function setThumb(img, url, blob) {
    const t = tileOf(img); if (!t || !t.isConnected || t.dataset.ts === 'ok') { if (blob) URL.revokeObjectURL(url); return; }
    t.dataset.ts = 'ok'; img.src = url;
    const it = itemById(+t.dataset.id); if (it && blob) it._blob = url;
  }
  function fallback(img) { const t = tileOf(img); if (t && t.dataset.ts !== 'ok') { t.dataset.ts = 'ok'; img.src = img.dataset.src; } }
  function releaseThumb(t) {
    const img = t.querySelector('img'); if (!img) return;
    const src = img.getAttribute('src');
    if (src && src.startsWith('blob:')) {
      URL.revokeObjectURL(src); img.removeAttribute('src'); img.classList.remove('ok'); t.dataset.ts = '';
      const it = itemById(+t.dataset.id); if (it && it._blob === src) it._blob = null;
    }
  }
  function releaseAll(tiles) { for (const t of [...tiles]) { TQ.want.delete(+t.dataset.id); releaseThumb(t); thumbIO.unobserve(t); farIO.unobserve(t); } }
  async function fetchThumbs(batch) {
    const cache = await tcache();
    let todo = batch;
    if (cache) {   // 1) what this browser already has
      const hits = await Promise.all(batch.map(([id]) => cache.match(thumbUrl(id)).then(r => r && r.blob(), () => null)));
      todo = [];
      batch.forEach((b, i) => { if (hits[i] && hits[i].size) setThumb(b[1], URL.createObjectURL(hits[i]), true); else todo.push(b); });
    }
    if (!todo.length) return;
    const byId = new Map(todo);   // 2) the rest in one request, shown as they arrive
    try {
      const r = await api('/vault/api/thumbs?ids=' + todo.map(b => b[0]).join(','));
      if (!r.ok || !r.body) throw new Error('thumbs');
      const rd = r.body.getReader();
      let buf = new Uint8Array(0);
      for (;;) {
        const { done, value } = await rd.read();
        if (value) { const n = new Uint8Array(buf.length + value.length); n.set(buf); n.set(value, buf.length); buf = n; }
        let off = 0;
        while (buf.length - off >= 8) {
          const dv = new DataView(buf.buffer, buf.byteOffset + off, 8), id = dv.getUint32(0), len = dv.getUint32(4);
          if (buf.length - off - 8 < len) break;
          const blob = new Blob([buf.slice(off + 8, off + 8 + len)], { type: 'image/jpeg' });
          off += 8 + len;
          const img = byId.get(id); if (!img) continue;
          byId.delete(id);
          setThumb(img, URL.createObjectURL(blob), true);
          if (cache) cache.put(thumbUrl(id), new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } })).catch(() => {});
        }
        if (off) buf = buf.slice(off);
        if (done) break;
      }
    } catch (e) { if (e.message === 'signed out') return; }
    for (const img of byId.values()) fallback(img);   // 3) anything that didn't come back
  }
  function pumpThumbs() {
    TQ.timer = 0;
    while (TQ.want.size && TQ.busy < 2 && !TQ.vis) {
      // what is on screen goes first, on its own, so it doesn't share the connection with photos further down
      const vis = [], rest = [];
      for (const e of TQ.want.entries()) { const r = e[1].getBoundingClientRect(); (r.bottom > -40 && r.top < innerHeight + 40 ? vis : rest).push(e); }
      const onScreen = vis.length > 0;
      if (!onScreen && TQ.busy) break;   // photos further down: one batch at a time
      const batch = (onScreen ? vis : rest).slice(0, 60);
      for (const [id, img] of batch) { TQ.want.delete(id); tileOf(img).dataset.ts = 'busy'; }
      TQ.busy++; if (onScreen) TQ.vis = true;
      fetchThumbs(batch).finally(() => {
        TQ.busy--; if (onScreen) TQ.vis = false;
        if (TQ.want.size && !TQ.timer) TQ.timer = setTimeout(pumpThumbs, 0);
      });
    }
  }
  const thumbIO = new IntersectionObserver(entries => {
    for (const e of entries) {
      const t = e.target, img = t.querySelector('img'); if (!img) continue;
      if (e.isIntersecting) {
        if (!t.dataset.ts) { t.dataset.ts = 'want'; TQ.want.set(+t.dataset.id, img); }
      } else if (t.dataset.ts === 'want') { t.dataset.ts = ''; TQ.want.delete(+t.dataset.id); }
    }
    if (TQ.want.size && !TQ.timer) TQ.timer = setTimeout(pumpThumbs, 16);   // gather a whole screen first
  }, { rootMargin: '1600px 0px' });
  const farIO = new IntersectionObserver(entries => {
    for (const e of entries) if (!e.isIntersecting && e.target.dataset.ts === 'ok') releaseThumb(e.target);
  }, { rootMargin: '6000px 0px' });
  const itemById = id => items.find(i => i.id === id);

  /* ================= layouts: Grid (squares), Rows (whole photos in justified rows with dates, like Google
     Photos), Mosaic (columns). Rows and Mosaic place every tile themselves; the tiles stay in the same order in the
     page, so selecting, sliding to select and the viewer work the same in every layout. ================= */
  const LAYOUTS = ['grid', 'rows', 'mosaic'], SIZES = ['s', 'm', 'l'];
  let layout = 'grid', tsize = 'm', flowOn = false, layoutRaf = 0, lastW = 0, headSig = '';
  try {
    const v = JSON.parse(localStorage.getItem('vault_layout') || '{}');
    if (LAYOUTS.includes(v.layout)) layout = v.layout;
    if (SIZES.includes(v.size)) tsize = v.size;
  } catch (_) {}
  const heads = $('heads');
  const flowMode = () => layout !== 'grid' && view !== 'dupes' && view !== 'folders';
  const ratioOf = it => { const r = it.ratio > 0 ? it.ratio : (it._r || 1); return r; };
  function saveLayout() { try { localStorage.setItem('vault_layout', JSON.stringify({ layout, size: tsize })); } catch (_) {} }
  function applyLayoutClass() {
    body.dataset.size = tsize;
    const on = flowMode();
    body.dataset.layout = on ? layout : 'grid';
    grid.classList.toggle('flow', on);
    if (!on && flowOn) {   // back to the plain grid: drop the positions
      grid.style.height = '';
      for (const t of grid.children) { t.style.cssText = ''; t._pos = ''; }
      heads.replaceChildren(); heads.hidden = true; headSig = '';
    }
    flowOn = on;
    if (on) layoutNow();
  }
  // dates as headings in Rows when sorted by date: by day, or by month when the photos are small
  const headingsOn = () => layout === 'rows' && sortBy === 'date' && !['trash', 'dupes', 'folders'].includes(view);
  const dayKey = it => { const d = new Date(it.created * 1000); return tsize === 's' ? `${d.getFullYear()}-${d.getMonth()}` : `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
  function headLabel(it) {
    const d = new Date(it.created * 1000), now = new Date();
    if (tsize === 's') return d.toLocaleDateString([], { month: 'long', year: 'numeric' });
    const day = new Date(d.getFullYear(), d.getMonth(), d.getDate()), today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const diff = Math.round((today - day) / 864e5);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    return d.toLocaleDateString([], d.getFullYear() === now.getFullYear()
      ? { weekday: 'short', day: 'numeric', month: 'short' } : { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  }
  function scheduleLayout() { if (flowOn && !layoutRaf) layoutRaf = requestAnimationFrame(() => { layoutRaf = 0; layoutNow(); }); }
  function layoutNow() {
    if (!flowMode()) return;
    const cs = getComputedStyle(grid), pl = parseFloat(cs.paddingLeft) || 0, pr = parseFloat(cs.paddingRight) || 0;
    const W = Math.max(100, grid.clientWidth - pl - pr); lastW = grid.clientWidth;
    const phone = W < 600, gap = phone ? 3 : 4, tiles = grid.children, n = Math.min(items.length, tiles.length);
    const pos = new Array(n), hs = [];
    let y = 0;
    if (layout === 'mosaic') {
      const target = { s: [95, 170], m: [130, 240], l: [190, 340] }[tsize][phone ? 0 : 1];
      const cols = Math.max(2, Math.round((W + gap) / (target + gap))), cw = (W - gap * (cols - 1)) / cols, col = new Array(cols).fill(0);
      for (let i = 0; i < n; i++) {
        let c = 0; for (let k = 1; k < cols; k++) if (col[k] < col[c] - 0.5) c = k;
        const h = cw / clamp(ratioOf(items[i]), 0.45, 2.4);
        pos[i] = [c * (cw + gap), col[c], cw, h]; col[c] += h + gap;
      }
      y = Math.max(0, ...col) - gap;
    } else {
      const target = { s: [88, 140], m: [128, 200], l: [190, 290] }[tsize][phone ? 0 : 1], headH = phone ? 46 : 52;
      const withHeads = headingsOn();
      let row = [], sum = 0, key = null;
      const flush = full => {
        if (!row.length) return;
        const h = full ? (W - gap * (row.length - 1)) / sum : target;
        let x = 0;
        for (const [i, r] of row) { pos[i] = [x, y, r * h, h]; x += r * h + gap; }
        y += h + gap; row = []; sum = 0;
      };
      for (let i = 0; i < n; i++) {
        if (withHeads) {
          const k = dayKey(items[i]);
          if (k !== key) { flush(false); hs.push({ top: y, label: headLabel(items[i]), from: i }); y += headH; key = k; }
        }
        const r = clamp(ratioOf(items[i]), 0.5, 2.6);
        row.push([i, r]); sum += r;
        if (sum * target + gap * (row.length - 1) >= W) flush(true);
      }
      flush(false);
      y -= gap;
      for (let k = 0; k < hs.length; k++) hs[k].to = k + 1 < hs.length ? hs[k + 1].from : n;
    }
    for (let i = 0; i < n; i++) {   // whole pixels, so neighbours meet without hairline gaps
      const [x, ty, w, h] = pos[i], L = Math.round(x), T = Math.round(ty);
      const css = `left:${L + pl}px;top:${T}px;width:${Math.round(x + w) - L}px;height:${Math.round(ty + h) - T}px`;
      if (tiles[i]._pos !== css) { tiles[i].style.cssText = css; tiles[i]._pos = css; }
    }
    grid.style.height = Math.max(0, Math.ceil(y)) + 'px';
    const sig = hs.map(h => `${h.top}|${h.label}|${h.from}|${h.to}`).join(';') + '|' + pl;
    if (sig !== headSig) {
      headSig = sig; heads.hidden = !hs.length; heads.style.left = pl + 'px'; heads.style.width = W + 'px';
      heads.replaceChildren(...hs.map(h => {
        const el = document.createElement('div'); el.className = 'ghead'; el.style.top = h.top + 'px';
        const b = document.createElement('button'); b.type = 'button'; b.className = 'gsel'; b.title = 'Select this day'; b.setAttribute('aria-label', `Select ${h.label}`);
        b.innerHTML = svg('check', 16); b.dataset.from = h.from; b.dataset.to = h.to;
        const t = document.createElement('span'); t.textContent = h.label;
        el.append(b, t); return el;
      }));
    }
    paintHeads();
  }
  function paintHeads() {   // a heading is ticked when every photo under it is selected
    if (heads.hidden) return;
    for (const b of heads.querySelectorAll('.gsel')) {
      let all = true; for (let i = +b.dataset.from; i < +b.dataset.to; i++) if (!items[i] || !selected.has(items[i].id)) { all = false; break; }
      b.classList.toggle('on', all && selecting);
    }
  }
  heads.addEventListener('click', e => {
    const b = e.target.closest('.gsel'); if (!b) return;
    const from = +b.dataset.from, to = +b.dataset.to, ids = items.slice(from, to).map(i => i.id);
    if (!selecting) setSelecting(true);
    const all = ids.every(id => selected.has(id));
    ids.forEach(id => all ? selected.delete(id) : selected.add(id));
    updateBar();
  });
  new ResizeObserver(() => { if (flowOn && grid.clientWidth !== lastW) scheduleLayout(); }).observe(grid);
  // change the size and keep the photo at the top of the screen where it was
  function setSize(sz) {
    if (!SIZES.includes(sz) || sz === tsize) return;
    const top = $('bar').getBoundingClientRect().bottom + 4;
    let anchor = null, off = 0;
    for (const t of grid.children) { const r = t.getBoundingClientRect(); if (r.bottom > top) { anchor = t; off = r.top; break; } }
    tsize = sz; saveLayout(); applyLayoutClass(); if (flowOn) layoutNow();
    if (anchor && scrollY > 0) scrollBy(0, anchor.getBoundingClientRect().top - off);
    paintLayoutOpts();
  }
  const bumpSize = d => setSize(SIZES[clamp(SIZES.indexOf(tsize) + d, 0, 2)]);
  function setLayout(l) { if (!LAYOUTS.includes(l) || l === layout) return; layout = l; saveLayout(); applyLayoutClass(); paintLayoutOpts(); scrollTo(0, 0); }
  function paintLayoutOpts() {
    for (const b of $('layOpts').children) { const on = b.dataset.l === layout; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); }
    for (const b of $('sizeOpts').children) b.classList.toggle('on', b.dataset.s === tsize);
  }
  $('layOpts').onclick = e => { const b = e.target.closest('button'); if (b) setLayout(b.dataset.l); };
  $('sizeOpts').onclick = e => { const b = e.target.closest('button'); if (b) setSize(b.dataset.s); };
  // pinch the photos with two fingers to make them bigger or smaller
  let gridPinch = 0;
  const tdist = e => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
  grid.addEventListener('touchstart', e => { if (e.touches.length === 2) { gridPinch = tdist(e); clearTimeout(lpTimer); } }, { passive: true });
  grid.addEventListener('touchmove', e => {
    if (e.touches.length !== 2 || !gridPinch) return;
    if (e.cancelable) e.preventDefault();
    const k = tdist(e) / gridPinch;
    if (k > 1.35) { bumpSize(1); gridPinch = tdist(e); } else if (k < 0.74) { bumpSize(-1); gridPinch = tdist(e); }
  }, { passive: false });
  grid.addEventListener('touchend', e => { if (e.touches.length < 2) gridPinch = 0; }, { passive: true });

  function makeTile(it) {
    const b = document.createElement('button');
    b.className = 'tile' + (selected.has(it.id) ? ' sel' : ''); b.dataset.id = it.id; b.title = it.caption || it.name; b.type = 'button';
    const im = document.createElement('img');
    im.decoding = 'async'; im.alt = it.caption || it.name;
    im.onload = () => {
      im.classList.add('ok');
      if (!(it.ratio > 0) && !it._r && im.naturalWidth && im.naturalHeight) { it._r = im.naturalWidth / im.naturalHeight; scheduleLayout(); }
    };
    im.onerror = () => { if (!im.getAttribute('src')) return; b.classList.add('broken'); if (!b.querySelector('.broken-ico')) b.insertAdjacentHTML('afterbegin', `<span class="broken-ico">${svg('image', 28)}</span>`); };
    im.dataset.src = thumbUrl(it.id);
    b.append(im);
    thumbIO.observe(b); farIO.observe(b);
    if (it.fav) b.insertAdjacentHTML('beforeend', `<span class="fbadge">${svg('heart', 18)}</span>`);
    if (it.ignored && view === 'folder') b.insertAdjacentHTML('beforeend', `<span class="ibadge" title="Ignored">${svg('eye_off', 18)}</span>`);
    if (view === 'trash' && it.trashed) {
      const left = Math.max(0, Math.ceil(CFG.trashDays - (Date.now() / 1000 - it.trashed) / 86400));
      const z = document.createElement('span'); z.className = 'tdays' + (left <= 3 ? ' soon' : '');
      z.textContent = left <= 1 ? 'Last day' : `${left} days left`; b.append(z);
    }
    if (view === 'memories') { const y = document.createElement('span'); y.className = 'tyear'; y.textContent = new Date(it.created * 1000).getFullYear(); b.append(y); }
    if (it.caption) { const c = document.createElement('span'); c.className = 'tcap'; c.textContent = it.caption; b.append(c); }
    if (view === 'dupes') {
      if (it._g0) { b.classList.add('gstart'); const g = document.createElement('span'); g.className = 'gbadge'; g.textContent = `${it._gn} copies`; b.append(g); }
      const z = document.createElement('span'); z.className = 'tsize'; z.textContent = size(it.size); b.append(z);
    }
    b.insertAdjacentHTML('beforeend', `<span class="chk">${svg('check', 16)}</span>`);
    return b;
  }

  const EMPTY = {
    search: ['No matches', 'Try a different word. Search looks at captions and file names.'],
    favs: ['No favourites yet', 'Tap the heart on a photo to keep it here.'],
    memories: ['No memories today', 'Photos added on this date in earlier years will appear here.'],
    ignored: ['Nothing ignored', 'Ignored photos are hidden from Photos, Favourites and Memories, but still show in their folders. Select a photo and tap the crossed-out eye to ignore it.'],
    folder: ['This folder is empty', 'Select photos in the Photos tab and add them to this folder.'],
    photos: ['No images yet', 'Tap + to add photos, drop them here, or use the Private upload page.'],
    dupes: ['No duplicates found', 'Every photo in your vault looks unique.'],
    trash: ['The Trash is empty', `Deleted photos wait here for ${CFG.trashDays} days, so you can bring them back.`],
  };
  function refreshInfo() {
    if (view === 'dupes') {
      const groups = items.filter(i => i._g0).length, extra = items.length - groups;
      $('count').textContent = loading ? $('count').textContent : (groups ? `${plural(groups, 'group')} of look-alikes, ${plural(extra, 'extra copy', 'extra copies')}` : '');
      $('empty').hidden = !!(items.length || loading);
      const [title, text] = EMPTY.dupes; $('emptyTitle').textContent = title; $('emptyText').textContent = text;
      $('moreSpin').hidden = true; $('dupeSelect').disabled = !extra;
      return;
    }
    let t = '';
    if (total) {
      t = plural(total, 'image') + (query ? ' found' : '');
      if (!query && view === 'folder') t += ' in this folder';
      if (!query && view === 'memories') t += ' from past years on this day';
      if (!query && view === 'ignored') t += ' ignored';
      if (!query && view === 'trash') t += ` in the Trash. They are deleted for good after ${CFG.trashDays} days.`;
    }
    $('count').textContent = t;
    const none = !items.length && !hasMore && !loading;
    $('empty').hidden = !none;
    const [title, text] = EMPTY[query ? 'search' : view] || EMPTY.photos;
    $('emptyTitle').textContent = title; $('emptyText').textContent = text;
    $('moreSpin').hidden = !(loading && items.length);
  }

  async function load(reset) {
    if (view === 'dupes') { if (reset) loadDupes(); return; }
    if (reset) { gen++; loading = false; items = []; releaseAll(grid.children); grid.replaceChildren(); hasMore = true; selected.clear(); updateBar(); if (flowOn) layoutNow(); }
    if (loading || !hasMore) return;
    loading = true; refreshInfo();
    const g = gen;
    const p = new URLSearchParams({ limit: 60 });
    if (query) p.set('q', query);
    if (folderId) p.set('folder', folderId);
    if (view === 'favs') p.set('mode', 'fav');
    if (view === 'ignored') p.set('mode', 'ignored');
    if (view === 'trash') p.set('mode', 'trash');
    if (view === 'memories') {
      const n = new Date(); p.set('mode', 'memories'); p.set('year', n.getFullYear());
      p.set('md', String(n.getMonth() + 1).padStart(2, '0') + '-' + String(n.getDate()).padStart(2, '0'));
      p.set('tz', -n.getTimezoneOffset() * 60);
    }
    p.set('sort', sortBy); p.set('dir', sortDir); p.set('seed', seed);
    if (items.length) p.set('offset', items.length);
    try {
      const d = await getJ('/vault/api/files?' + p);
      if (g !== gen) return;
      if (!d.ok) throw new Error(d.error);
      total = d.total; hasMore = d.has_more;
      const frag = document.createDocumentFragment();
      for (const it of d.items) { items.push(it); frag.append(makeTile(it)); }
      grid.append(frag);
      if (flowOn) layoutNow();   // placed before the browser decides which previews are near the screen
    } catch (e) {
      if (g === gen) { hasMore = false; if (e.message !== 'signed out') toast('Could not load images. Pull to refresh or try again.'); }
    } finally {
      if (g === gen) { loading = false; refreshInfo(); }
    }
    // a short first page on a tall screen: keep filling until the sentinel is off-screen
    if (g === gen && hasMore && $('sentinel').getBoundingClientRect().top < innerHeight + 800) load(false);
  }
  new IntersectionObserver(es => { if (es[0].isIntersecting) load(false); }, { rootMargin: '1200px 0px' }).observe($('sentinel'));

  let searchTimer;
  $('q').addEventListener('input', e => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { query = e.target.value.trim(); view === 'folders' ? renderFolders() : load(true); }, 250);
  });
  $('q').addEventListener('keydown', e => { if (e.key === 'Escape' && $('q').value) { e.stopPropagation(); $('q').value = ''; $('q').dispatchEvent(new Event('input')); } });

  /* ================= selection ================= */
  let selecting = false, lastIdx = -1;
  function syncBar() {
    body.classList.toggle('selecting', selecting);
    $('selToggle').classList.toggle('on', selecting);
    $('selN').textContent = selected.size;
    for (const id of ['selDel', 'selAdd', 'selRem', 'selFav', 'selIgn', 'selZip', 'selRestore']) $(id).disabled = !selected.size;
    const ign = view === 'ignored';
    $('selIgn').innerHTML = svg(ign ? 'eye' : 'eye_off');
    $('selIgn').title = ign ? 'Unignore' : 'Ignore'; $('selIgn').setAttribute('aria-label', $('selIgn').title);
  }
  function updateBar() {
    syncBar();
    for (const t of grid.children) t.classList.toggle('sel', selected.has(+t.dataset.id));
    if (flowOn) paintHeads();
  }
  function setSelecting(on) { selecting = on; if (!on) { selected.clear(); lastIdx = -1; } updateBar(); }
  function toggleSel(id) { selected.has(id) ? selected.delete(id) : selected.add(id); updateBar(); }
  function glideTip() {
    if (!matchMedia('(pointer: coarse)').matches) return;
    try { if (localStorage.getItem('vault_glide_tip')) return; localStorage.setItem('vault_glide_tip', '1'); } catch (_) { return; }
    toast('Tip: hold a photo, then slide your finger over others to select them.');
  }
  $('selToggle').onclick = () => { setSelecting(!selecting); if (selecting) glideTip(); };
  $('selCancel').onclick = () => setSelecting(false);
  $('selAll').onclick = () => { items.forEach(i => selected.add(i.id)); updateBar(); };
  $('selDel').onclick = () => deleteIds([...selected]);
  $('selAdd').onclick = () => addToFolder([...selected]);
  $('selRem').onclick = () => removeFromFolder([...selected]);

  /* glide select: hold a photo, then slide over others. Everything between the first photo and the one under the
     finger is selected (or deselected if you started on a selected one). Near the top/bottom the page scrolls. */
  let lpTimer = null, lpFired = false, lpX = 0, lpY = 0;
  const glide = { on: false, anchor: -1, last: -1, lo: 0, hi: 0, base: null, add: true, x: 0, y: 0, raf: 0 };
  const tileIndex = t => Array.prototype.indexOf.call(grid.children, t);
  function glideApply(cur) {
    const a = glide.anchor, lo = Math.min(a, cur), hi = Math.max(a, cur);
    for (let i = Math.min(lo, glide.lo); i <= Math.max(hi, glide.hi); i++) {
      const it = items[i], el = grid.children[i]; if (!it || !el) continue;
      const on = i >= lo && i <= hi ? glide.add : glide.base.has(it.id);
      if (on) selected.add(it.id); else selected.delete(it.id);
      el.classList.toggle('sel', on);
    }
    glide.lo = lo; glide.hi = hi; glide.last = cur; lastIdx = cur;
    syncBar();
  }
  function glideTile() {
    const top = $('bar').getBoundingClientRect().bottom;
    const y = clamp(glide.y, top + 8, innerHeight - 90), x = clamp(glide.x, 6, innerWidth - 6);
    for (const [ox, oy] of [[0, 0], [6, 0], [-6, 0], [0, 6], [0, -6]]) {
      const el = document.elementFromPoint(x + ox, y + oy), t = el && el.closest && el.closest('.tile');
      if (t && t.parentNode === grid) return tileIndex(t);
    }
    return -1;
  }
  function glideTrack() { const i = glideTile(); if (i >= 0 && i !== glide.last) glideApply(i); }
  function glideLoop() {
    if (!glide.on) return;
    const top = $('bar').getBoundingClientRect().bottom + 56, bottom = innerHeight - 150;
    let v = 0;
    if (glide.y < top) v = -Math.min(1, (top - glide.y) / 70) * 26;
    else if (glide.y > bottom) v = Math.min(1, (glide.y - bottom) / 70) * 26;
    if (v) { const before = scrollY; scrollBy(0, v); if (scrollY !== before) glideTrack(); }
    glide.raf = requestAnimationFrame(glideLoop);
  }
  function glideStart(idx, add) {
    glide.on = true; glide.anchor = glide.last = glide.lo = glide.hi = idx; glide.add = add;
    glide.base = new Set(selected); glide.x = lpX; glide.y = lpY;
    selecting = true; glideApply(idx); updateBar();
    glide.raf = requestAnimationFrame(glideLoop);
  }
  function glideEnd() { if (!glide.on) return; glide.on = false; cancelAnimationFrame(glide.raf); lpFired = true; updateBar(); }
  document.addEventListener('touchmove', e => { if (glide.on && e.cancelable) e.preventDefault(); }, { passive: false });
  addEventListener('pointermove', e => { if (glide.on) { glide.x = e.clientX; glide.y = e.clientY; glideTrack(); } });
  ['pointerup', 'pointercancel'].forEach(ev => addEventListener(ev, glideEnd));

  grid.addEventListener('pointerdown', e => {
    const t = e.target.closest('.tile'); if (!t) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    lpFired = false; lpX = e.clientX; lpY = e.clientY;
    clearTimeout(lpTimer);
    // outside selection a long press (0.45 s) starts it; inside, a shorter hold (0.22 s) starts a slide
    lpTimer = setTimeout(() => {
      lpFired = true;
      const id = +t.dataset.id, idx = tileIndex(t);
      if (idx < 0) return;
      glideStart(idx, !(selecting && selected.has(id)));
      if (navigator.vibrate) navigator.vibrate(15);
    }, selecting ? 220 : 450);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => grid.addEventListener(ev, () => clearTimeout(lpTimer)));
  grid.addEventListener('pointermove', e => { if (!glide.on && Math.hypot(e.clientX - lpX, e.clientY - lpY) > 10) clearTimeout(lpTimer); });
  grid.addEventListener('contextmenu', e => { if (e.target.closest('.tile')) e.preventDefault(); });
  grid.addEventListener('click', e => {
    const t = e.target.closest('.tile'); if (!t) return;
    if (lpFired) { lpFired = false; return; }
    const id = +t.dataset.id, idx = tileIndex(t);
    if (!selecting && (e.ctrlKey || e.metaKey || e.shiftKey)) { setSelecting(true); }
    if (selecting) {
      if (e.shiftKey && lastIdx >= 0 && lastIdx !== idx) {   // desktop: shift-click selects the whole range
        const add = !selected.has(id);
        for (let i = Math.min(lastIdx, idx); i <= Math.max(lastIdx, idx); i++) { const it = items[i]; if (it) add ? selected.add(it.id) : selected.delete(it.id); }
        updateBar();
      } else toggleSel(id);
      lastIdx = idx;
    } else openLb(items.findIndex(i => i.id === id));
  });

  /* ================= dialogs ================= */
  function confirmDialog(title, text, okLabel) {
    return new Promise(res => {
      const d = $('dlg');
      $('dlgTitle').textContent = title; $('dlgText').textContent = text; $('dlgOk').textContent = okLabel || 'Delete';
      d.returnValue = ''; d.onclose = () => res(d.returnValue === 'ok'); d.showModal();
    });
  }
  function promptDialog({ title, value = '', multiline = false, okLabel = 'Save', placeholder = '', label, maxLength }) {
    return new Promise(res => {
      const d = $('pdlg'), inp = $('pInput'), area = $('pArea'), f = multiline ? area : inp;
      $('pTitle').textContent = title; $('pOk').textContent = okLabel;
      $('pInputWrap').hidden = multiline; $('pAreaWrap').hidden = !multiline;
      (multiline ? $('pAreaLbl') : $('pInputLbl')).textContent = label || placeholder || (multiline ? 'Text' : 'Name');
      f.maxLength = maxLength || (multiline ? 500 : 60);
      f.value = value;
      d.returnValue = '';
      $('pform').onsubmit = e => { e.preventDefault(); d.close('ok'); };
      $('pCancel').onclick = () => d.close('cancel');
      if (multiline) area.onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); d.close('ok'); } };
      d.onclose = () => res(d.returnValue === 'ok' ? f.value.trim() : null);
      d.showModal(); f.focus(); f.select();
    });
  }

  /* ================= delete ================= */
  // take photos out of the list on screen (they were deleted, trashed or restored); returns what was removed, in order
  function dropFromList(ids) {
    const set = new Set(ids), removed = [];
    items.forEach((it, idx) => { if (set.has(it.id)) removed.push({ it, idx }); });
    if (!removed.length) return removed;
    items = items.filter(i => !set.has(i.id));
    for (const t of [...grid.children]) if (set.has(+t.dataset.id)) { releaseAll([t]); t.remove(); }
    set.forEach(id => selected.delete(id));
    total = Math.max(0, total - removed.length);
    if (!selected.size) setSelecting(false); else updateBar();
    refreshInfo(); scheduleLayout();
    return removed;
  }
  // put them back where they were (Undo)
  function putBack(removed) {
    for (const { it, idx } of removed) {
      const at = Math.min(idx, items.length);
      items.splice(at, 0, it);
      grid.insertBefore(makeTile(it), grid.children[at] || null);
      if (lb.open && at <= lb.i) lb.i++;
    }
    total += removed.length;
    if (lb.open) $('lbCount').textContent = `${lb.i + 1} of ${Math.max(total, items.length)}`;
    if (flowOn) layoutNow();
    refreshInfo(); updateBar();
  }

  async function deleteIds(ids) {
    if (!ids.length) return [];
    if (CFG.trashDays && view !== 'trash') return trashIds(ids);
    const n = ids.length;
    const ok = await confirmDialog(n === 1 ? 'Delete this image for good?' : `Delete ${n} images for good?`,
      'They are removed from the Telegram channel too. This can’t be undone.', 'Delete forever');
    if (!ok) return [];
    const gone = new Set(), failed = [];
    try {
      for (let i = 0; i < ids.length; i += 100) {   // the server takes 100 at a time
        const d = await postJ('/vault/api/delete', { ids: ids.slice(i, i + 100) });
        (d.deleted || []).forEach(id => gone.add(id)); failed.push(...(d.failed || []));
      }
    } catch (_) { if (!gone.size) { toast('Delete failed. Check your connection and try again.'); return []; } }
    dropFromList([...gone]);
    forgetCached([...gone]);
    if (view === 'dupes' && gone.size && !lb.open) loadDupes(true);
    if (failed.length) toast(`${failed.length} couldn’t be deleted: ${failed[0].error}`);
    else toast(gone.size === 1 ? 'Deleted' : `Deleted ${gone.size}`);
    return [...gone];
  }

  async function trashIds(ids) {
    let d;
    try { d = await postJ('/vault/api/trash', { ids }); } catch (_) { toast('Could not move to the Trash. Check your connection.'); return []; }
    if (!d.ok) { toast(d.error || 'Could not move to the Trash.'); return []; }
    const g = gen, from = view, removed = dropFromList(ids);
    if (view === 'dupes' && !lb.open) loadDupes(true);
    const n = ids.length;
    toast(n === 1 ? 'Moved to the Trash' : `Moved ${n} photos to the Trash`, 7000, { label: 'Undo', run: async () => {
      let r;
      try { r = await postJ('/vault/api/restore', { ids }); } catch (_) { toast('Could not undo. Find the photos in the Trash.'); return; }
      if (!r.ok) { toast(r.error || 'Could not undo.'); return; }
      if (g === gen && view === from && from !== 'dupes') putBack(removed); else if (view !== 'folders') load(true);
      toast(n === 1 ? 'Photo restored' : `${n} photos restored`);
    } });
    return ids;
  }

  async function restoreIds(ids) {
    let d;
    try { d = await postJ('/vault/api/restore', { ids }); } catch (_) { toast('Could not restore. Check your connection.'); return []; }
    if (!d.ok) { toast(d.error || 'Could not restore.'); return []; }
    if (view === 'trash') dropFromList(ids);
    toast(ids.length === 1 ? 'Photo restored' : `${ids.length} photos restored`);
    return ids;
  }
  $('selRestore').onclick = () => restoreIds([...selected]);
  $('trashEmpty').onclick = async () => {
    const ok = await confirmDialog('Empty the Trash?', `All ${plural(total, 'photo')} in the Trash are deleted for good, from the Telegram channel too. This can’t be undone.`, 'Empty Trash');
    if (!ok) return;
    $('trashEmpty').disabled = true;
    let left = total, done = 0, failed = 0;
    try {
      for (let i = 0; i < 200 && left > 0; i++) {
        const d = await postJ('/vault/api/trash/empty', {});
        if (!d.ok) throw new Error(d.error);
        done += (d.deleted || []).length; failed = (d.failed || []).length; left = d.left;
        forgetCached(d.deleted || []);
        $('count').textContent = `Deleting… ${done} done`;
        if (!(d.deleted || []).length) break;   // Telegram refused everything: stop instead of looping
      }
    } catch (e) { if (e.message !== 'signed out') toast('Could not empty the Trash. Try again.'); }
    $('trashEmpty').disabled = false;
    load(true);
    toast(failed ? `${done} deleted, ${left} couldn’t be deleted` : `Trash emptied (${plural(done, 'photo')})`);
  };

  $('logout').onclick = async () => {
    try { await postJSON('/vault/logout'); } catch (_) {}
    try { if (cacheOk) await caches.delete(CACHE); } catch (_) {}   // signing out also forgets the cached previews
    location.replace('/');
  };

  /* ================= viewer ================= */
  const lbEl = $('lb'), stage = $('stage'), im = $('lbImg');
  const lb = { i: -1, s: 1, x: 0, y: 0, token: 0, max: 8, open: false };
  const apply = () => { im.style.transform = `translate(${lb.x}px, ${lb.y}px) scale(${lb.s})`; };
  function fitted() {
    const W = stage.clientWidth, H = stage.clientHeight, nw = im.naturalWidth || W, nh = im.naturalHeight || H, k = Math.min(W / nw, H / nh);
    return { w: nw * k, h: nh * k, W, H };
  }
  function clampPan() {
    const f = fitted(), mx = Math.max(0, (f.w * lb.s - f.W) / 2), my = Math.max(0, (f.h * lb.s - f.H) / 2);
    lb.x = clamp(lb.x, -mx, mx); lb.y = clamp(lb.y, -my, my);
  }
  const setAnim = on => im.classList.toggle('anim', !!on);
  function resetZoom(animate) { setAnim(animate); lb.s = 1; lb.x = 0; lb.y = 0; apply(); }
  function zoomAt(px, py, ns, animate) {
    ns = clamp(ns, 1, lb.max); setAnim(animate);
    const r = stage.getBoundingClientRect(), ox = px - (r.left + r.width / 2), oy = py - (r.top + r.height / 2), k = ns / lb.s;
    lb.x = ox - k * (ox - lb.x); lb.y = oy - k * (oy - lb.y); lb.s = ns;
    clampPan(); apply();
  }
  const setFade = a => { lbEl.style.background = `rgba(0,0,0,${a})`; };

  // dates the camera recorded are wall-clock times without a zone: format them as written (UTC trick)
  function parseTaken(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2}))?/.exec(s || '');
    if (!m) return null;
    return { d: new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0))), time: !!m[4] };
  }
  const fmt = (d, o) => { try { return d.toLocaleString(undefined, Object.assign({ timeZone: 'UTC' }, o)); } catch (_) { return d.toUTCString(); } };
  function metaLine(it) {
    const t = it._meta && parseTaken(it._meta.taken);
    if (t) return `${size(it.size)}, taken ${fmt(t.d, t.time ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' })}`;
    return `${size(it.size)}, added ${new Date(it.created * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
  }

  let metaTimer = 0;
  function show(dir) {
    const it = items[lb.i]; if (!it) return;
    const my = ++lb.token;
    lb.s = 1; lb.x = 0; lb.y = 0; lb.max = 8;
    setFade(1); lbEl.classList.remove('bare');
    $('lbName').textContent = it.name;
    $('lbMeta').textContent = metaLine(it);
    setCaption(it);
    $('lbCount').textContent = `${lb.i + 1} of ${Math.max(total, items.length)}`;
    $('lbDl').href = `/vault/dl/${it.id}`;
    paintFav(it); paintIgn(it);
    if (!$('sheet').hidden) fillInfo(it);
    $('lbPrev').hidden = lb.i <= 0;
    $('lbNext').hidden = lb.i >= items.length - 1 && !hasMore;

    // 1) the cached thumbnail appears at once (slides/fades in)
    setAnim(false);
    im.style.opacity = '0';
    im.style.transform = dir ? `translate(${dir * 70}px, 0)` : 'none';
    im.src = it._blob || thumbUrl(it.id);
    const enter = () => { if (my !== lb.token) return; requestAnimationFrame(() => { setAnim(true); im.style.opacity = ''; apply(); }); };
    (im.decode ? im.decode() : Promise.resolve()).then(enter, enter);

    // 2) the original loads in the background and replaces the preview once decoded (no flash)
    $('lbSpin').hidden = false;
    const full = new Image();
    full.decoding = 'async';
    full.onload = () => {
      const swap = () => {
        if (my !== lb.token) return;
        im.src = full.src; $('lbSpin').hidden = true;
        const f = fitted(), dpr = devicePixelRatio || 1;
        lb.max = clamp((full.naturalWidth / f.w) / dpr * 2, 4, 24);   // zoom to about 2x the real pixels
      };
      (full.decode ? full.decode() : Promise.resolve()).then(swap, swap);
    };
    full.onerror = () => {
      if (my !== lb.token) return;
      $('lbSpin').hidden = true;
      toast('Full size isn’t available (Telegram’s 20 MB bot limit). Showing the preview.');
    };
    full.src = fullUrl(it.id);
    const nx = items[lb.i + 1]; if (nx) { const p = new Image(); p.decoding = 'async'; p.src = fullUrl(nx.id); }

    // 3) when you stay on a photo, read when it was taken (cheap for new uploads, ~1 MB once for older ones)
    clearTimeout(metaTimer);
    if (!it._meta) metaTimer = setTimeout(() => {
      if (my !== lb.token) return;
      fetchMeta(it).then(() => { if (my === lb.token) $('lbMeta').textContent = metaLine(it); }, () => {});
    }, 700);
  }

  let editorHint = false;
  function openLb(i) {
    if (i < 0) return;
    lb.i = i; lbEl.hidden = false; lb.open = true; body.classList.add('lb-open');
    history.pushState({ lb: 1 }, '');            // the phone's Back button closes the viewer, not the vault
    show(0);
    if (!editorHint) {                            // warm the editor files while the browser is idle
      editorHint = true;
      const idle = window.requestIdleCallback || (f => setTimeout(f, 1500));
      idle(() => { for (const [href, as] of [[CFG.editorJs, 'script'], [CFG.editorCss, 'style']]) { const l = document.createElement('link'); l.rel = 'prefetch'; l.as = as; l.href = href; document.head.append(l); } });
    }
  }
  function hideLb() {
    if (!lb.open) return;
    stopSlides(); closeInfo(); clearTimeout(metaTimer);
    lb.open = false; lb.token++; lbEl.hidden = true; im.removeAttribute('src'); im.style.opacity = '';
    body.classList.remove('lb-open');
    const cur = items[lb.i];
    if (needsRefresh) { needsRefresh = false; if (view !== 'folders') load(true); }   // a saved edit added a new photo
    else if (cur) { const t = grid.querySelector(`.tile[data-id="${cur.id}"]`); if (t) { t.scrollIntoView({ block: 'nearest' }); t.focus({ preventScroll: true }); } }
  }
  function closeLb() { if (history.state && history.state.lb) history.back(); else hideLb(); }
  addEventListener('popstate', () => {
    if (window.VaultGames && window.VaultGames.pop()) return;
    if (window.VaultEditor && window.VaultEditor.pop()) return;
    hideLb();
  });

  async function nav(d, animDir) {
    const n = lb.i + d;
    if (n >= items.length && hasMore) await load(false);
    if (n < 0 || n >= items.length) { resetZoom(true); im.style.opacity = ''; return false; }
    lb.i = n; show(animDir === undefined ? d : animDir);
    return true;
  }
  async function slide(d) {   // swipe: slide the current picture away, then bring the next one in
    const n = lb.i + d;
    if (n < 0 || (n >= items.length && !hasMore)) { resetZoom(true); return; }
    setAnim(true); im.style.opacity = '0';
    im.style.transform = `translate(${-d * Math.min(innerWidth * 0.5, 320)}px, 0)`;
    const my = lb.token;
    await new Promise(r => setTimeout(r, 150));
    if (my === lb.token) nav(d);
  }
  $('lbClose').onclick = closeLb;
  $('lbPrev').onclick = () => nav(-1);
  $('lbNext').onclick = () => nav(1);
  $('lbDel').onclick = async () => {
    const it = items[lb.i]; if (!it) return;
    const idx = lb.i, gone = await deleteIds([it.id]);
    if (!gone.length) return;
    if (!items.length) { closeLb(); return; }
    lb.i = Math.min(idx, items.length - 1); show(0);
  };

  $('lbRestore').onclick = async () => {
    const it = items[lb.i]; if (!it) return;
    const idx = lb.i, back = await restoreIds([it.id]);
    if (!back.length) return;
    if (!items.length) { closeLb(); return; }
    lb.i = Math.min(idx, items.length - 1); show(0);
  };

  const editorOpen = () => !!(window.VaultEditor && window.VaultEditor.isOpen());
  document.addEventListener('keydown', e => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName);
    if (lbEl.hidden) {
      if (document.querySelector('dialog[open]') || typing) return;
      if (e.key === '/' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); $('q').focus(); }
      else if (e.key === 'Escape' && selecting) setSelecting(false);
      else if (e.key === '?') $('kdlg').showModal();
      else if ((e.key === '+' || e.key === '=') && !e.ctrlKey && !e.metaKey && view !== 'folders') bumpSize(1);
      else if (e.key === '-' && !e.ctrlKey && !e.metaKey && view !== 'folders') bumpSize(-1);
      else if ((e.key === 'a' || e.key === 'A') && (e.ctrlKey || e.metaKey) && selecting) { e.preventDefault(); $('selAll').click(); }
      return;
    }
    if (document.querySelector('dialog[open]') || editorOpen() || typing) return;
    const r = stage.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    if (e.key === 'Escape') { if (!$('sheet').hidden && !wide.matches) closeInfo(); else closeLb(); }
    else if (e.key === 'ArrowLeft') nav(-1);
    else if (e.key === 'ArrowRight' || (e.key === ' ' && !slideTimer)) { e.preventDefault(); nav(1); }
    else if (e.key === '+' || e.key === '=') zoomAt(cx, cy, lb.s * 1.5, true);
    else if (e.key === '-') zoomAt(cx, cy, lb.s / 1.5, true);
    else if (e.key === '0') resetZoom(true);
    else if (e.key === 'i' || e.key === 'I') $('lbInfo').click();
    else if (e.key === 'f' || e.key === 'F') $('lbFav').click();
    else if ((e.key === 's' || e.key === 'S') && view !== 'trash' && !e.ctrlKey && !e.metaKey) $('lbShare').click();
    else if (e.key === '?') $('kdlg').showModal();
    else if (e.key === 'Delete') $('lbDel').click();
  });
  addEventListener('resize', () => { if (lb.open) { clampPan(); apply(); } });

  stage.addEventListener('wheel', e => {
    e.preventDefault();
    zoomAt(e.clientX, e.clientY, lb.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018)), false);
  }, { passive: false });

  const ptrs = new Map();
  let dragStart = null, moved = 0, axis = null, dx = 0, dy = 0;
  let pinchD = 0, pinchS = 1, pinchMid = null, tapT = 0, tapX = 0, tapY = 0, tapTimer = 0;
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

  stage.addEventListener('pointerdown', e => {
    stage.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    setAnim(false);
    if (ptrs.size === 1) { dragStart = { x: e.clientX, y: e.clientY, tx: lb.x, ty: lb.y }; moved = 0; axis = null; dx = dy = 0; }
    else if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinchD = dist(a, b) || 1; pinchS = lb.s; pinchMid = mid(a, b); dragStart = null; moved = 99; }
  });
  stage.addEventListener('pointermove', e => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 2) {   // pinch: zoom around the fingers and follow them
      const [a, b] = [...ptrs.values()], m = mid(a, b);
      lb.x += m.x - pinchMid.x; lb.y += m.y - pinchMid.y; pinchMid = m;
      zoomAt(m.x, m.y, pinchS * dist(a, b) / pinchD, false);
      return;
    }
    if (!dragStart) return;
    dx = e.clientX - dragStart.x; dy = e.clientY - dragStart.y;
    moved = Math.max(moved, Math.hypot(dx, dy));
    if (lb.s > 1.001) { lb.x = dragStart.tx + dx; lb.y = dragStart.ty + dy; clampPan(); apply(); return; }
    if (!axis && moved > 10) axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    if (axis === 'x') im.style.transform = `translate(${dx}px, 0)`;
    else if (axis === 'y') {
      const y = dy > 0 ? dy : dy * 0.25;   // pulling down closes, pulling up just resists
      im.style.transform = `translate(${dx * 0.3}px, ${y}px) scale(${1 - Math.min(Math.max(y, 0) / 1200, 0.25)})`;
      setFade(1 - Math.min(Math.max(y, 0) / 400, 0.75));
      lbEl.classList.add('bare');
    }
  });
  function endPointer(e) {
    if (!ptrs.has(e.pointerId)) return;
    const wasPinch = ptrs.size === 2;
    ptrs.delete(e.pointerId);
    if (wasPinch) {
      const r = [...ptrs.values()][0];
      dragStart = r ? { x: r.x, y: r.y, tx: lb.x, ty: lb.y } : null; moved = 99;
      if (lb.s < 1.05) resetZoom(true);
      return;
    }
    const up = e.type === 'pointerup';
    if (up && moved < 8) {   // tap: double-tap zooms, single tap shows/hides the controls
      const now = Date.now();
      if (now - tapT < 300 && Math.hypot(e.clientX - tapX, e.clientY - tapY) < 30) {
        clearTimeout(tapTimer); tapT = 0;
        lb.s > 1.001 ? resetZoom(true) : zoomAt(e.clientX, e.clientY, Math.min(3, lb.max), true);
      } else {
        tapT = now; tapX = e.clientX; tapY = e.clientY;
        clearTimeout(tapTimer);
        tapTimer = setTimeout(() => { if (!$('sheet').hidden && !wide.matches) closeInfo(); else lbEl.classList.toggle('bare'); }, 300);
      }
    } else if (up && lb.s <= 1.001) {   // swipe
      if (axis === 'x' && Math.abs(dx) > 70) slide(dx < 0 ? 1 : -1);
      else if (axis === 'y' && dy > 110) { setFade(1); closeLb(); }
      else { setFade(1); lbEl.classList.remove('bare'); resetZoom(true); }
    } else if (lb.s <= 1.001) { setFade(1); resetZoom(true); }
    dragStart = null; axis = null;
  }
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);

  /* ================= folders ================= */
  async function fetchFolders() {
    try { const d = await getJ('/vault/api/folders'); if (d.ok) folders = d.items; } catch (_) {}
    return folders;
  }
  async function createFolderFlow() {
    const name = await promptDialog({ title: 'New folder', label: 'Folder name', okLabel: 'Create' });
    if (!name) return null;
    let d;
    try { d = await postJ('/vault/api/folders', { name }); } catch (_) { toast('Could not create the folder.'); return null; }
    if (!d.ok) { toast(d.error || 'Could not create the folder.'); return null; }
    return d.folder;
  }
  function pickFolder() {   // resolves with {id, name} or null; "New folder" creates one first
    return new Promise(async res => {
      await fetchFolders();
      const d = $('fdlg'), list = $('fpick'); list.replaceChildren();
      let picked = null;
      const row = (cls, thumb, name, sub, val) => {
        const b = document.createElement('button'); b.type = 'button'; b.className = cls;
        const th = document.createElement('span'); th.className = 'th';
        if (typeof thumb === 'string') th.innerHTML = thumb;
        else if (thumb) { const i = document.createElement('img'); i.src = thumbUrl(thumb); i.alt = ''; i.loading = 'lazy'; th.append(i); }
        else th.innerHTML = svg('folder', 26);
        const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = name;
        if (sub) { const s = document.createElement('small'); s.textContent = sub; nm.append(s); }
        b.append(th, nm); b.onclick = () => { picked = val; d.close(); };
        list.append(b);
      };
      row('plus', svg('plus', 26), 'New folder', '', 'new');
      for (const f of folders) if (f.id !== folderId) row('', f.cover, f.name, plural(f.n, 'image'), f);
      d.onclose = () => { if (picked === 'new') createFolderFlow().then(res); else res(picked); };
      $('fCancel').onclick = () => d.close();
      d.showModal();
    });
  }
  function folderCard(cls, cover, name, sub, onclick) {
    const b = document.createElement('button'); b.className = 'fcard ' + cls; b.type = 'button'; b.onclick = onclick;
    const cv = document.createElement('div'); cv.className = 'fcover';
    if (typeof cover === 'string') cv.innerHTML = cover;
    else if (cover) {
      const i = document.createElement('img'); i.loading = 'lazy'; i.decoding = 'async'; i.alt = ''; i.src = thumbUrl(cover);
      i.onerror = () => { i.remove(); cv.innerHTML = svg('folder', 40); }; cv.append(i);
    } else cv.innerHTML = svg('folder', 40);
    const nm = document.createElement('div'); nm.className = 'fname'; nm.textContent = name;
    b.append(cv, nm);
    if (sub) { const n = document.createElement('div'); n.className = 'fnum'; n.textContent = sub; b.append(n); }
    return b;
  }
  function renderFolders() {
    const box = $('folders'); box.replaceChildren();
    box.append(folderCard('fnew', svg('plus', 40), 'New folder', '', async () => {
      const f = await createFolderFlow();
      if (f) { await fetchFolders(); renderFolders(); toast(`Created “${f.name}”`); }
    }));
    const needle = query.toLowerCase(), list = folders.filter(f => f.name.toLowerCase().includes(needle));
    for (const f of list) box.append(folderCard('', f.cover, f.name, plural(f.n, 'image'), () => setView('folder', f)));
    $('count').textContent = query ? `${plural(list.length, 'folder')} found` : (folders.length ? plural(folders.length, 'folder') : 'Make a folder to organise your photos.');
  }
  async function addToFolder(ids) {
    if (!ids.length) return;
    const f = await pickFolder();
    if (!f) return;
    let d;
    try { d = await postJ('/vault/api/folders/add', { folder_id: f.id, ids }); } catch (_) { toast('Could not add to the folder.'); return; }
    if (!d.ok) { toast(d.error || 'Could not add to the folder.'); return; }
    toast(d.added ? `Added ${d.added} to “${f.name}”` : `Already in “${f.name}”`);
    if (selecting) setSelecting(false);
  }
  async function removeFromFolder(ids) {
    if (!ids.length || !folderId) return;
    let d;
    try { d = await postJ('/vault/api/folders/remove', { folder_id: folderId, ids }); } catch (_) { toast('Could not remove.'); return; }
    if (!d.ok) { toast(d.error || 'Could not remove.'); return; }
    const gone = new Set(d.removed || []);
    items = items.filter(i => !gone.has(i.id));
    for (const t of [...grid.children]) if (gone.has(+t.dataset.id)) { releaseAll([t]); t.remove(); }
    scheduleLayout();
    total = Math.max(0, total - gone.size);
    setSelecting(false); refreshInfo();
    toast(gone.size === 1 ? 'Removed from folder' : `Removed ${gone.size} from folder`);
  }
  $('fRename').onclick = async () => {
    const name = await promptDialog({ title: 'Rename folder', value: folderName, label: 'Folder name', okLabel: 'Rename' });
    if (!name || name === folderName) return;
    let d;
    try { d = await postJ('/vault/api/folders/rename', { id: folderId, name }); } catch (_) { toast('Could not rename.'); return; }
    if (!d.ok) { toast(d.error || 'Could not rename.'); return; }
    folderName = d.name; $('ttl').textContent = d.name; toast('Renamed');
  };
  $('fDelete').onclick = async () => {
    const ok = await confirmDialog('Delete this folder?', 'Your photos stay in the vault. Only the folder is removed.', 'Delete folder');
    if (!ok) return;
    let d;
    try { d = await postJ('/vault/api/folders/delete', { id: folderId }); } catch (_) { toast('Could not delete the folder.'); return; }
    if (!d.ok) { toast(d.error || 'Could not delete the folder.'); return; }
    toast('Folder deleted'); setView('folders');
  };

  /* ================= captions ================= */
  function setCaption(it) { const c = $('lbCaption'); c.textContent = it.caption || ''; c.hidden = !it.caption; }
  function updateTile(it) {
    const old = grid.querySelector(`.tile[data-id="${it.id}"]`); if (!old) return;
    const nt = makeTile(it), oi = old.querySelector('img'), ni = nt.querySelector('img');
    if (old.dataset.ts === 'ok' && oi && oi.getAttribute('src')) {   // keep the preview that is already showing
      nt.dataset.ts = 'ok'; ni.src = oi.getAttribute('src'); if (oi.classList.contains('ok')) ni.classList.add('ok');
    }
    thumbIO.unobserve(old); farIO.unobserve(old);
    nt.style.cssText = old.style.cssText; nt._pos = old._pos;
    old.replaceWith(nt); updateBar();
  }
  $('lbCap').onclick = async () => {
    const it = items[lb.i]; if (!it) return;
    const text = await promptDialog({ title: 'Caption', value: it.caption || '', multiline: true, label: 'Write something about this photo' });
    if (text === null) return;
    let d;
    try { d = await postJ('/vault/api/caption', { id: it.id, caption: text }); } catch (_) { toast('Could not save the caption.'); return; }
    if (!d.ok) { toast(d.error || 'Could not save the caption.'); return; }
    it.caption = d.caption; setCaption(it); updateTile(it);
    if (!$('sheet').hidden) fillInfo(it);
    toast(d.caption ? 'Caption saved' : 'Caption removed');
  };
  $('lbFolder').onclick = () => { const it = items[lb.i]; if (it) addToFolder([it.id]); };

  /* ================= ignore ================= */
  // Photos / Favourites / Memories hide ignored images; the Ignored tab shows only them; folders show both.
  async function setIgnored(ids, val) {
    let d;
    try { d = await postJ('/vault/api/ignore', { ids, ignored: val }); } catch (_) { toast('Could not update.'); return false; }
    if (!d.ok) { toast(d.error || 'Could not update.'); return false; }
    const leaves = view !== 'folder', set = new Set(ids);
    if (leaves) {
      items = items.filter(i => !set.has(i.id));
      for (const t of [...grid.children]) if (set.has(+t.dataset.id)) { releaseAll([t]); t.remove(); }
      total = Math.max(0, total - set.size); scheduleLayout();
    } else {
      for (const id of ids) { const it = items.find(i => i.id === id); if (!it) continue; it.ignored = val; updateTile(it); }
    }
    refreshInfo(); updateBar();
    return leaves ? 'removed' : true;
  }
  const ignoreToast = (n, val) => toast(val ? (n === 1 ? 'Photo ignored' : `${n} photos ignored`) : (n === 1 ? 'Photo restored' : `${n} photos restored`));
  $('selIgn').onclick = async () => {
    const ids = [...selected]; if (!ids.length) return;
    const val = view === 'ignored' ? 0 : (view === 'folder' && ids.every(id => (items.find(i => i.id === id) || {}).ignored) ? 0 : 1);
    if (await setIgnored(ids, val)) { ignoreToast(ids.length, val); setSelecting(false); }
  };
  function paintIgn(it) {
    const b = $('lbIgn'), on = !!it.ignored;
    b.innerHTML = svg(on ? 'eye' : 'eye_off'); b.title = on ? 'Unignore' : 'Ignore'; b.setAttribute('aria-label', b.title);
  }
  $('lbIgn').onclick = async () => {
    const it = items[lb.i]; if (!it) return;
    const val = (view === 'ignored' || it.ignored) ? 0 : 1, idx = lb.i;
    const r = await setIgnored([it.id], val);
    if (!r) return;
    ignoreToast(1, val);
    if (r === 'removed') {   // it left this list: move on to the next photo
      if (!items.length) { closeLb(); return; }
      lb.i = Math.min(idx, items.length - 1); show(0);
    } else { paintIgn(it); if (!$('sheet').hidden) fillInfo(it); }
  };

  /* ================= favourites ================= */
  function paintFav(it) {
    const b = $('lbFav'); b.classList.toggle('on', !!it.fav);
    b.innerHTML = svg(it.fav ? 'heart' : 'heart_o');
    b.title = it.fav ? 'Remove from favourites' : 'Add to favourites'; b.setAttribute('aria-label', b.title);
    b.setAttribute('aria-pressed', it.fav ? 'true' : 'false');
  }
  async function setFav(ids, val) {
    let d;
    try { d = await postJ('/vault/api/fav', { ids, fav: val }); } catch (_) { toast('Could not update favourites.'); return false; }
    if (!d.ok) { toast(d.error || 'Could not update favourites.'); return false; }
    for (const id of ids) { const it = items.find(i => i.id === id); if (!it) continue; it.fav = val; updateTile(it); }
    updateBar(); return true;
  }
  $('lbFav').onclick = async () => {
    const it = items[lb.i]; if (!it) return;
    const val = it.fav ? 0 : 1;
    if (await setFav([it.id], val)) { paintFav(it); if (!$('sheet').hidden) fillInfo(it); toast(val ? 'Added to favourites' : 'Removed from favourites'); }
  };
  $('selFav').onclick = async () => {
    const ids = [...selected]; if (!ids.length) return;
    const val = ids.every(id => (items.find(i => i.id === id) || {}).fav) ? 0 : 1;
    if (await setFav(ids, val)) { toast(val ? 'Added to favourites' : 'Removed from favourites'); setSelecting(false); if (view === 'favs' && !val) load(true); }
  };

  /* ================= details (with photo info: when it was taken, camera, place) ================= */
  const metaReq = new Map();
  function fetchMeta(it) {
    if (it._meta) return Promise.resolve(it._meta);
    if (metaReq.has(it.id)) return metaReq.get(it.id);
    const p = getJ('/vault/api/meta/' + it.id).then(d => {
      metaReq.delete(it.id);
      if (!d.ok) throw new Error(d.error || 'meta');
      if (!d.partial) it._meta = d.meta;
      return d.meta;
    }, e => { metaReq.delete(it.id); throw e; });
    metaReq.set(it.id, p);
    return p;
  }
  const num = (v, d) => (Math.round(v * 10 ** d) / 10 ** d).toString();
  function exposure(s) { if (!s) return ''; return s >= 1 ? `${num(s, 1)} s` : `1/${Math.round(1 / s)} s`; }
  function relAgo(d) {
    const days = (Date.now() - d.getTime() + new Date().getTimezoneOffset() * -60000) / 864e5;
    try {
      const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
      if (Math.abs(days) < 1) return rtf.format(0, 'day');
      if (Math.abs(days) < 30) return rtf.format(-Math.round(days), 'day');
      if (Math.abs(days) < 365) return rtf.format(-Math.round(days / 30.4), 'month');
      return rtf.format(-Math.round(days / 365.25), 'year');
    } catch (_) { return ''; }
  }
  function offsetLabel(o) { return o ? (o === '+00:00' ? 'UTC' : 'UTC' + o.replace(':00', '').replace(/^([+-])0/, '$1')) : ''; }

  function takenBlock(meta, it, loading) {
    if (loading) return `<div class="taken loading"><div class="taken-k">${svg('event', 16)}Taken</div><div class="taken-d"></div><div class="taken-note">Reading the photo’s details…</div></div>`;
    const t = meta && parseTaken(meta.taken);
    if (!t) {
      const added = new Date(it.created * 1000);
      return `<div class="taken none"><div class="taken-k">${svg('event', 16)}When it was taken</div>
        <div class="taken-note">This photo doesn’t say when it was taken. It was added on ${esc(added.toLocaleString([], { dateStyle: 'long', timeStyle: 'short' }))}.</div></div>`;
    }
    const date = fmt(t.d, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const time = t.time ? fmt(t.d, { hour: 'numeric', minute: '2-digit' }) : '';
    const src = { name: 'Read from the file name.', xmp: 'From the photo’s XMP data.', png: 'From the image’s text data.' }[meta.taken_src] || '';
    const ago = relAgo(t.d);
    return `<div class="taken"><div class="taken-k">${svg('event', 16)}Taken${ago ? ' ' + esc(ago) : ''}</div>
      <div class="taken-d">${esc(date)}</div>
      ${time ? `<div class="taken-t">${esc(time)}${meta.taken_offset ? ' ' + esc(offsetLabel(meta.taken_offset)) : ''}</div>` : ''}
      ${src ? `<div class="taken-note">${esc(src)}</div>` : ''}</div>`;
  }
  function cameraBlock(m) {
    if (!m) return '';
    const cam = [m.make, m.model].filter(Boolean);
    if (cam.length === 2 && m.model.toLowerCase().startsWith(m.make.toLowerCase().split(' ')[0])) cam.shift();   // "Apple iPhone" not "Apple Apple iPhone"
    const chips = [];
    if (m.fnumber) chips.push('ƒ/' + num(m.fnumber, 2));
    if (m.exposure) chips.push(exposure(m.exposure));
    if (m.iso) chips.push('ISO ' + m.iso);
    if (m.focal) chips.push(num(m.focal, 1) + ' mm' + (m.focal35 && Math.round(m.focal35) !== Math.round(m.focal) ? ` (${m.focal35} mm equiv.)` : ''));
    else if (m.focal35) chips.push(m.focal35 + ' mm equiv.');
    if (m.ev) chips.push((m.ev > 0 ? '+' : '') + num(m.ev, 1) + ' EV');
    if (m.flash !== undefined) chips.push(m.flash ? 'Flash fired' : 'No flash');
    if (!cam.length && !m.lens && !chips.length && !m.software) return '';
    return `<section class="isec"><div class="isec-h">${svg('camera', 18)}Camera</div>
      ${cam.length ? `<div class="isec-main">${esc(cam.join(' '))}</div>` : ''}
      ${m.lens ? `<div class="isec-sub">${esc(m.lens)}</div>` : ''}
      ${m.software ? `<div class="isec-sub">${esc(m.software)}</div>` : ''}
      ${chips.length ? `<div class="chips">${chips.map(c => `<span class="chip">${esc(c)}</span>`).join('')}</div>` : ''}</section>`;
  }
  function imageBlock(m, d) {
    const rows = [];
    if (m && m.w && m.h) rows.push(['Dimensions', `${m.w} × ${m.h} (${num(m.w * m.h / 1e6, 1)} MP)`]);
    if (m && m.format) rows.push(['Format', m.format + (m.color ? `, ${m.color}` : '')]);
    rows.push(['File size', `${size(d.size)} (${Number(d.size).toLocaleString()} bytes)`]);
    if (m && m.digitized && m.digitized !== m.taken) { const t = parseTaken(m.digitized); if (t) rows.push(['Digitised', fmt(t.d, { dateStyle: 'medium', timeStyle: 'short' })]); }
    if (m && m.modified && m.modified !== m.taken) { const t = parseTaken(m.modified); if (t) rows.push(['Modified', fmt(t.d, { dateStyle: 'medium', timeStyle: 'short' })]); }
    if (m && m.artist) rows.push(['Artist', m.artist]);
    if (m && m.copyright) rows.push(['Copyright', m.copyright]);
    return `<section class="isec"><div class="isec-h">${svg('aspect', 18)}Image</div><dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl></section>`;
  }
  function placeBlock(m) {
    const g = m && m.gps;
    if (!g) return '';
    const ns = `${Math.abs(g.lat).toFixed(5)}° ${g.lat >= 0 ? 'N' : 'S'}`, ew = `${Math.abs(g.lon).toFixed(5)}° ${g.lon >= 0 ? 'E' : 'W'}`;
    const url = `https://www.openstreetmap.org/?mlat=${g.lat}&mlon=${g.lon}#map=16/${g.lat}/${g.lon}`;
    return `<section class="isec"><div class="isec-h">${svg('place', 18)}Location</div>
      <div class="isec-main">${ns}, ${ew}</div>
      ${g.alt !== undefined ? `<div class="isec-sub">${num(g.alt, 0)} m above sea level</div>` : ''}
      <a class="btn tonal sm" href="${url}" target="_blank" rel="noopener noreferrer">${svg('open', 16)}Open in map</a></section>`;
  }
  function fileBlock(it, d) {
    const rows = [['Name', d.name]];
    if (d.caption) rows.push(['Caption', d.caption]);
    rows.push(['Type', d.mime || 'unknown'], ['Added', new Date(d.created * 1000).toLocaleString([], { dateStyle: 'long', timeStyle: 'short' })],
      ['Favourite', d.fav ? 'Yes' : 'No'], ['Ignored', d.ignored ? 'Yes' : 'No'],
      ['Folders', d.folders.length ? d.folders.map(f => f.name).join(', ') : 'None'],
      ['Security', d.encrypted ? 'Encrypted (AES-256-GCM)' : 'Not encrypted']);
    const v = d.vault;
    return `<section class="isec"><div class="isec-h">${svg('file', 18)}File</div><dl class="kv">${rows.map(([k, val]) => `<dt>${k}</dt><dd>${esc(val)}</dd>`).join('')}</dl>
      <div class="vsum"><b>Your vault</b><br>${plural(v.photos, 'photo')}, ${size(v.bytes)}, ${plural(v.favs, 'favourite')}, ${v.ignored} ignored</div></section>`;
  }

  let infoTok = 0;
  async function fillInfo(it) {
    const my = ++infoTok, box = $('infoBody');
    const quick = { name: it.name, size: it.size, created: it.created, caption: it.caption, fav: it.fav, ignored: it.ignored, mime: '', folders: [], encrypted: true, vault: null };
    box.innerHTML = takenBlock(it._meta, it, !it._meta) + (it._meta ? cameraBlock(it._meta) + placeBlock(it._meta) : '') +
      `<section class="isec"><div class="isec-h">${svg('file', 18)}File</div><dl class="kv"><dt>Name</dt><dd>${esc(quick.name)}</dd><dt>File size</dt><dd>${size(quick.size)}</dd></dl></section>`;
    let d;
    try { d = await getJ('/vault/api/info/' + it.id); } catch (_) { return; }
    if (my !== infoTok || !d.ok) return;
    let meta = it._meta || d.meta;
    if (d.meta && !it._meta) it._meta = d.meta;
    const paint = (m, loading) => {
      box.innerHTML = takenBlock(m, it, loading) + cameraBlock(m) + placeBlock(m) + imageBlock(m, d) + fileBlock(it, d);
    };
    paint(meta, !meta);
    if (!meta) {
      try { meta = await fetchMeta(it); } catch (_) { meta = null; }
      if (my !== infoTok) return;
      paint(meta, false);
      if (items[lb.i] === it) $('lbMeta').textContent = metaLine(it);
    }
  }
  function openInfo() {
    const it = items[lb.i]; if (!it) return;
    $('sheet').hidden = false; lbEl.classList.add('info'); lbEl.classList.remove('bare');
    fillInfo(it);
    setTimeout(() => { if (lb.open) { clampPan(); apply(); } }, 260);
  }
  function closeInfo() {
    if ($('sheet').hidden) return;
    $('sheet').hidden = true; lbEl.classList.remove('info'); infoTok++;
    setTimeout(() => { if (lb.open) { clampPan(); apply(); } }, 260);
  }
  $('lbInfo').onclick = () => { $('sheet').hidden ? openInfo() : closeInfo(); };
  $('sheetClose').onclick = closeInfo;
  $('sheet').addEventListener('pointerdown', e => e.stopPropagation());

  /* ================= slideshow ================= */
  let slideTimer = null;
  function stopSlides() { clearInterval(slideTimer); slideTimer = null; $('lbPlay').innerHTML = svg('play'); $('lbPlay').title = 'Slideshow'; }
  $('lbPlay').onclick = () => {
    if (slideTimer) { stopSlides(); return; }
    $('lbPlay').innerHTML = svg('pause'); $('lbPlay').title = 'Pause slideshow';
    closeInfo(); lbEl.classList.add('bare');
    slideTimer = setInterval(() => { if (lb.i >= items.length - 1 && !hasMore) stopSlides(); else nav(1, 1); }, 4000);
  };

  /* ================= sorting ================= */
  const SORTS = { date: 'Date added', name: 'Name', size: 'File size', random: 'Random' };
  const DIR_LABEL = { date: ['Newest first', 'Oldest first'], name: ['Z to A', 'A to Z'], size: ['Largest first', 'Smallest first'] };
  function applySort() {
    try { localStorage.setItem('vault_sort', JSON.stringify({ by: sortBy, dir: sortDir })); } catch (_) {}
    $('sortBtn').classList.toggle('on', !(sortBy === 'date' && sortDir === 'desc'));
    load(true);
  }
  function renderSortOpts() {
    paintLayoutOpts();
    const noSort = view === 'trash';
    $('sortOpts').hidden = noSort; $('sdlg').querySelector('.sort-h').hidden = noSort;
    const box = $('sortOpts'); box.replaceChildren();
    if (noSort) return;
    const add = (label, cur, fn) => {
      const b = document.createElement('button'); b.type = 'button'; if (cur) b.className = 'cur';
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = label; b.append(nm);
      if (cur) b.insertAdjacentHTML('beforeend', svg('check', 20));
      b.onclick = fn; box.append(b);
    };
    for (const k of Object.keys(SORTS)) add(SORTS[k], sortBy === k, () => {
      if (k === 'random') seed = 1 + Math.floor(Math.random() * 2e9);
      else if (k !== sortBy) sortDir = k === 'name' ? 'asc' : 'desc';
      sortBy = k; $('sdlg').close(); applySort();
    });
    if (sortBy === 'random') { add('Shuffle again', false, () => { seed = 1 + Math.floor(Math.random() * 2e9); $('sdlg').close(); applySort(); }); return; }
    const sep = document.createElement('div'); sep.className = 'sep'; box.append(sep);
    DIR_LABEL[sortBy].forEach((lbl, i) => add(lbl, sortDir === (i ? 'asc' : 'desc'), () => { sortDir = i ? 'asc' : 'desc'; $('sdlg').close(); applySort(); }));
  }
  $('sortBtn').onclick = () => { renderSortOpts(); $('sdlg').showModal(); };
  $('sClose').onclick = () => $('sdlg').close();
  $('sortBtn').classList.toggle('on', !(sortBy === 'date' && sortDir === 'desc'));

  /* ================= views ================= */
  const TITLES = { photos: 'Vault', favs: 'Favourites', memories: 'On this day', folders: 'Folders', ignored: 'Ignored', dupes: 'Duplicates', trash: 'Trash' };
  function setView(v, f) {
    gen++; loading = false;   // drop any list request still in flight
    view = v; folderId = v === 'folder' ? f.id : null; folderName = v === 'folder' ? f.name : '';
    query = ''; $('q').value = '';
    if (selecting) setSelecting(false);
    const inFolders = v === 'folders';
    body.dataset.view = v;
    grid.hidden = $('sentinel').hidden = inFolders;
    $('folders').hidden = !inFolders;
    for (const b of document.querySelectorAll('.nav-btn')) {
      const on = b.dataset.view === v || (b.dataset.view === 'folders' && v === 'folder');
      b.classList.toggle('on', on); b.setAttribute('aria-current', on ? 'page' : 'false');
    }
    $('ttl').textContent = TITLES[v] || f.name;
    document.title = (v === 'folder' ? f.name : TITLES[v]) + (v === 'photos' ? '' : ' – Vault');
    $('q').placeholder = inFolders ? 'Search folders' : 'Search captions and names';
    $('fRename').hidden = $('fDelete').hidden = $('zipFolder').hidden = v !== 'folder';
    $('selToggle').hidden = inFolders;
    $('sortBtn').hidden = inFolders || v === 'dupes';
    applyLayoutClass();
    $('dupeTools').hidden = v !== 'dupes';
    $('trashTools').hidden = v !== 'trash';
    $('selDel').title = v === 'trash' ? 'Delete forever' : CFG.trashDays ? 'Move to the Trash' : 'Delete';
    $('selDel').setAttribute('aria-label', $('selDel').title);
    $('lbDel').title = $('selDel').title; $('lbDel').setAttribute('aria-label', $('selDel').title);
    $('q').closest('.search').hidden = v === 'dupes';
    $('selRem').hidden = v !== 'folder';
    const t = v === 'folder' ? 'Back to folders' : (v === 'dupes' || v === 'trash') ? 'Back to photos' : 'Back to home';
    $('back').title = t; $('back').setAttribute('aria-label', t);
    scrollTo(0, 0);
    if (inFolders) {
      items = []; releaseAll(grid.children); grid.replaceChildren(); hasMore = false; total = 0;
      $('empty').hidden = true; $('moreSpin').hidden = true;
      renderFolders();
      fetchFolders().then(() => { if (view === 'folders') renderFolders(); });
    } else load(true);
  }
  for (const b of document.querySelectorAll('.nav-btn')) b.onclick = () => { if (view !== b.dataset.view) setView(b.dataset.view); else scrollTo({ top: 0, behavior: 'smooth' }); };
  $('back').addEventListener('click', e => {
    if (view === 'folder') { e.preventDefault(); setView('folders'); }
    else if (view === 'dupes' || view === 'trash') { e.preventDefault(); setView('photos'); }
  });

  /* ================= photo editor (loaded on first use) ================= */
  let editorLoading = null;
  function loadEditor() {
    if (window.VaultEditor) return Promise.resolve(window.VaultEditor);
    if (!editorLoading) editorLoading = new Promise((res, rej) => {
      const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = CFG.editorCss; document.head.append(l);
      const s = document.createElement('script'); s.src = CFG.editorJs;
      s.onload = () => window.VaultEditor ? res(window.VaultEditor) : rej(new Error('editor'));
      s.onerror = () => { editorLoading = null; s.remove(); rej(new Error('editor')); };
      document.head.append(s);
    });
    return editorLoading;
  }
  // games: loaded the first time they are opened
  let gamesLoading = null;
  function loadGames() {
    if (window.VaultGames) return Promise.resolve(window.VaultGames);
    if (!gamesLoading) gamesLoading = new Promise((res, rej) => {
      const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = CFG.gamesCss;
      const s = document.createElement('script'); s.src = CFG.gamesJs;
      s.onload = () => window.VaultGames ? res(window.VaultGames) : rej(new Error('games'));
      s.onerror = () => { gamesLoading = null; s.remove(); rej(new Error('games')); };
      l.onload = () => document.head.append(s);   // the styles first, so the games never show unstyled
      l.onerror = () => document.head.append(s);
      document.head.append(l);
    });
    return gamesLoading;
  }
  $('gamesBtn').onclick = async () => {
    closeMenu();
    try { (await loadGames()).open(); } catch (_) { toast('Could not load the games. Check your connection and try again.'); }
  };

  $('lbEdit').onclick = async () => {
    const it = items[lb.i]; if (!it) return;
    $('lbEdit').disabled = true;
    try { (await loadEditor()).open(it); }
    catch (_) { toast('Could not load the editor. Check your connection and try again.'); }
    finally { $('lbEdit').disabled = false; }
  };
  // what the editor needs from the vault
  window.V = {
    $, svg, clamp, toast, api, promptDialog, confirmDialog, stopSlides, closeInfo, thumbUrl, fullUrl,
    markRefresh() { needsRefresh = true; },
  };

  /* ================= duplicate finder ================= */
  let dupeGen = 0;
  async function loadDupes(quiet) {
    const g = ++dupeGen;
    loading = true; hasMore = false;
    if (!quiet) { items = []; releaseAll(grid.children); grid.replaceChildren(); }
    $('count').textContent = 'Looking for look-alike photos…';
    $('empty').hidden = true; $('dupeSelect').disabled = true;
    let d;
    try {
      for (let i = 0; i < 1000; i++) {   // the server fingerprints older photos in batches
        d = await getJ('/vault/api/duplicates' + ($('dupeStrict').checked ? '?strict=1' : ''));
        if (g !== dupeGen || view !== 'dupes') return;
        if (!d.ok) throw new Error(d.error || 'scan');
        if (!d.pending) break;
        $('count').textContent = `Fingerprinting photos… ${(d.total - d.pending).toLocaleString()} of ${d.total.toLocaleString()}`;
      }
    } catch (e) {
      if (g === dupeGen) { loading = false; if (e.message !== 'signed out') toast('Could not look for duplicates. Try again.'); refreshInfo(); }
      return;
    }
    const flat = [];
    for (const grp of d.groups) grp.forEach((it, k) => { it._g0 = k === 0; it._gn = grp.length; flat.push(it); });
    items = flat; total = flat.length; loading = false;
    selected.clear(); selecting = false;
    const frag = document.createDocumentFragment();
    for (const it of items) frag.append(makeTile(it));
    releaseAll(grid.children); grid.replaceChildren(frag);
    updateBar(); refreshInfo();
  }
  $('dupesBtn').onclick = () => { closeMenu(); setView('dupes'); };
  if ($('trashBtn')) $('trashBtn').onclick = () => { closeMenu(); setView('trash'); };
  $('dupeStrict').onchange = () => loadDupes();
  $('dupeSelect').onclick = () => {
    selecting = true; selected.clear();
    for (const it of items) if (!it._g0) selected.add(it.id);   // keep the biggest file of each group
    updateBar();
    toast(`${plural(selected.size, 'extra copy', 'extra copies')} selected. The largest file of each group is kept. Check, then delete.`, 5000);
  };

  /* ================= download as ZIP ================= */
  function download(url) { const a = document.createElement('a'); a.href = url; a.download = ''; a.hidden = true; document.body.append(a); a.click(); a.remove(); }
  $('selZip').onclick = () => {
    const ids = [...selected]; if (!ids.length) return;
    if (ids.length > 500) { toast('A ZIP can hold up to 500 photos. Select fewer.'); return; }
    download('/vault/api/zip?ids=' + ids.join(','));
    toast(`Preparing a ZIP of ${plural(ids.length, 'photo')}. It starts downloading in a moment.`);
    setSelecting(false);
  };
  $('zipFolder').onclick = () => { closeMenu(); download('/vault/api/zip?folder=' + folderId); toast('Preparing a ZIP of this folder. It starts downloading in a moment.'); };

  /* ================= "More" menu, theme, shortcuts ================= */
  const menu = $('moreMenu');
  function closeMenu() { menu.hidden = true; $('moreBtn').setAttribute('aria-expanded', 'false'); }
  $('moreBtn').onclick = e => {
    e.stopPropagation();
    const open = menu.hidden; menu.hidden = !open; $('moreBtn').setAttribute('aria-expanded', String(open));
    if (open) { paintTheme(); menu.querySelector('button:not([hidden])').focus(); }
  };
  document.addEventListener('click', e => { if (!menu.hidden && !e.target.closest('.more-wrap')) closeMenu(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !menu.hidden) { e.stopPropagation(); closeMenu(); $('moreBtn').focus(); } }, true);
  menu.addEventListener('click', e => { if (e.target.closest('[role="menuitem"]')) closeMenu(); });

  /* ================= themes: light / dark / auto, colour themes, your own colour, pure black =================
     Saved in cookies, so the server draws every page in the right colours from the first frame. */
  const html = document.documentElement;
  const currentTheme = () => html.dataset.theme || 'auto';
  const cookie = (k, v) => { document.cookie = `${k}=${v}; path=/; max-age=${v === '' ? 0 : 31536000}; samesite=strict${location.protocol === 'https:' ? '; secure' : ''}`; };
  function syncBarColour() {   // the phone's address bar follows the page background
    document.querySelectorAll('meta[name="theme-color"]').forEach(m => m.remove());
    const m = document.createElement('meta'); m.name = 'theme-color';
    m.content = getComputedStyle(html).getPropertyValue('--bg').trim() || '#eef1f5'; document.head.append(m);
  }
  function paintTheme() {
    for (const seg of [$('themeSeg'), $('thMode')]) for (const b of seg.children) b.classList.toggle('on', b.dataset.theme === currentTheme());
    const pal = html.dataset.palette || 'cyanotype';
    for (const c of $('thGrid').children) { const on = c.dataset.p === pal; c.classList.toggle('on', on); c.setAttribute('aria-checked', on); }
    $('thColor').closest('.th-color').classList.toggle('on', pal === 'custom');
    $('thBlack').checked = html.dataset.black === '1';
  }
  function setMode(t) {
    html.dataset.theme = t; cookie('theme', t === 'auto' ? '' : t);
    syncBarColour(); paintTheme();
  }
  for (const seg of [$('themeSeg'), $('thMode')]) seg.onclick = e => { const b = e.target.closest('button'); if (b) setMode(b.dataset.theme); };
  // mirror of the server's accent_style(): black or white text on the chosen colour, in light and dark mode
  function inkFor(rgb) {
    const lum = rgb.map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4).reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i], 0);
    return lum > 0.179 ? '#0b0f17' : '#ffffff';
  }
  function setPalette(p, colour) {
    html.dataset.palette = p; cookie('palette', p === 'cyanotype' ? '' : p);
    for (const k of ['--accent-base', '--accent-ink-l', '--accent-ink-d']) html.style.removeProperty(k);
    if (p === 'custom') {
      const c = /^#[0-9a-f]{6}$/i.test(colour || '') ? colour.toLowerCase() : '#1f4fa3';
      const rgb = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255);
      html.style.setProperty('--accent-base', c);
      html.style.setProperty('--accent-ink-l', inkFor(rgb));
      html.style.setProperty('--accent-ink-d', inkFor(rgb.map(v => v * 0.62 + 0.38)));
      cookie('accent', c.slice(1));   // just the 6 hex digits
    }
    syncBarColour(); paintTheme();
  }
  function buildThemes() {
    const box = $('thGrid'); if (box.children.length) return;
    for (const p of CFG.palettes || []) {
      if (p.key === 'custom') continue;
      const b = document.createElement('button'); b.type = 'button'; b.className = 'th-card'; b.dataset.p = p.key; b.setAttribute('role', 'radio');
      const pv = document.createElement('span'); pv.className = 'th-prev';
      pv.innerHTML = `<i style="background:${p.light}"></i><i style="background:${p.dark}"></i><b style="background:${p.accent}"></b><em style="background:${p.accent}"></em>`;
      const nm = document.createElement('span'); nm.textContent = p.name;
      const tk = document.createElement('span'); tk.className = 'tick'; tk.innerHTML = svg('check', 14);
      b.append(pv, nm, tk); b.onclick = () => setPalette(p.key); box.append(b);
    }
  }
  $('themesBtn').onclick = () => {
    closeMenu(); buildThemes();
    const cur = getComputedStyle(html).getPropertyValue('--accent-base').trim();
    if (/^#[0-9a-f]{6}$/i.test(cur)) $('thColor').value = cur;
    paintTheme(); $('thdlg').showModal();
  };
  $('thColor').addEventListener('input', () => setPalette('custom', $('thColor').value));
  $('thColor').closest('.th-color').addEventListener('click', e => { if (e.target !== $('thColor') && html.dataset.palette !== 'custom') setPalette('custom', $('thColor').value); });
  $('thBlack').onchange = () => { if ($('thBlack').checked) html.dataset.black = '1'; else delete html.dataset.black; cookie('black', $('thBlack').checked ? '1' : ''); syncBarColour(); };
  $('thClose').onclick = () => $('thdlg').close();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (currentTheme() === 'auto') syncBarColour(); });

  $('shortcutsBtn').onclick = () => $('kdlg').showModal();
  $('kClose').onclick = () => $('kdlg').close();

  /* ================= share: send the picture, or make a public link ================= */
  async function sendPicture(it) {
    const url = fullUrl(it.id);
    if (navigator.canShare && navigator.share) {   // phones: the system share sheet
      try {
        const blob = await (await api(url)).blob();
        const file = new File([blob], it.name, { type: blob.type || 'image/jpeg' });
        if (navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: it.name }); return true; }
      } catch (e) { if (e && e.name === 'AbortError') return true; }
    }
    if (navigator.clipboard && window.ClipboardItem) {   // desktop: copy the picture itself
      const png = (async () => {
        const blob = await (await api(url)).blob();
        const bmp = await createImageBitmap(blob);
        const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
        c.getContext('2d').drawImage(bmp, 0, 0);
        return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('png')), 'image/png'));
      })();
      try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]); toast('Photo copied. Paste it anywhere.'); return true; }
      catch (_) {}
    }
    toast('This browser can’t share or copy pictures. Use Download, or make a link below.');
    return false;
  }

  const HOURS_LABEL = { 1: '1 hour', 24: '1 day', 168: '7 days', 720: '30 days', 0: 'always' };
  function untilText(l) {
    if (l.expired) return 'Expired';
    if (!l.expires) return 'Works until you turn it off';
    const s = l.expires - Date.now() / 1000;
    const span = s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : s < 82800 ? plural(Math.round(s / 3600), 'hour') : plural(Math.max(1, Math.round(s / 86400)), 'day');
    return `Expires in ${span}`;
  }
  const linkSub = l => [untilText(l), l.clean ? 'details removed' : 'original file', l.hits ? `opened ${plural(l.hits, 'time')}` : 'not opened yet'].join(', ');
  async function copyLink(link) { await UI.copy(link, 'Link copied'); }
  function linkRow(l, onGone) {
    const row = document.createElement('div'); row.className = 'lk-row' + (l.expired ? ' expired' : '');
    const th = document.createElement('span'); th.className = 'th';
    if (l.id) { const i = document.createElement('img'); i.alt = ''; i.loading = 'lazy'; i.src = thumbUrl(l.id); i.onerror = () => { i.remove(); th.innerHTML = svg('image', 22); }; th.append(i); }
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = l.name;
    const sm = document.createElement('small'); sm.textContent = linkSub(l); nm.append(sm);
    row.append(th, nm);
    if (!l.expired) {
      const cp = document.createElement('button'); cp.type = 'button'; cp.className = 'icon-btn'; cp.title = 'Copy link'; cp.setAttribute('aria-label', 'Copy link');
      cp.innerHTML = svg('copy', 20); cp.onclick = () => copyLink(l.link); row.append(cp);
    }
    const rm = document.createElement('button'); rm.type = 'button'; rm.className = 'icon-btn danger'; rm.title = 'Turn this link off'; rm.setAttribute('aria-label', rm.title);
    rm.innerHTML = svg('close', 20);
    rm.onclick = async () => {
      let d; try { d = await postJ('/vault/api/shares/revoke', { token: l.token }); } catch (_) { toast('Could not turn the link off.'); return; }
      if (!d.ok) { toast(d.error || 'Could not turn the link off.'); return; }
      row.remove(); toast('Link turned off. It no longer works.'); if (onGone) onGone(l);
    };
    row.append(rm);
    return row;
  }

  let shareIt = null, shareHours = 168;
  function paintHours() { for (const b of $('shHours').children) { const on = +b.dataset.h === shareHours; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); } }
  async function fillShareList(it) {
    const box = $('shList'); box.replaceChildren();
    let d; try { d = await getJ('/vault/api/shares?id=' + it.id); } catch (_) { return; }
    if (shareIt !== it || !d.ok) return;
    const live = d.items.filter(l => !l.expired);
    if (!live.length) return;
    const h = document.createElement('div'); h.className = 'sh-label'; h.textContent = live.length === 1 ? 'Link already made for this photo' : `${live.length} links already made for this photo`;
    box.append(h);
    for (const l of live) box.append(linkRow(l));
  }
  function openShare(it) {
    shareIt = it;
    $('shName').textContent = it.name;
    $('shTh').innerHTML = ''; const i = document.createElement('img'); i.alt = ''; i.src = it._blob || thumbUrl(it.id); $('shTh').append(i);
    $('shSendLbl').textContent = navigator.share ? 'Send the picture' : 'Copy the picture';
    $('shOut').hidden = true; $('shLink').value = '';
    try { const v = +localStorage.getItem('vault_share_hours'); if (v in HOURS_LABEL) shareHours = v; } catch (_) {}
    paintHours();
    $('shdlg').showModal();
    fillShareList(it);
  }
  $('lbShare').onclick = () => { const it = items[lb.i]; if (it) { stopSlides(); openShare(it); } };
  $('shHours').onclick = e => { const b = e.target.closest('button'); if (!b) return; shareHours = +b.dataset.h; paintHours(); try { localStorage.setItem('vault_share_hours', shareHours); } catch (_) {} };
  $('shSend').onclick = async () => { const it = shareIt; if (!it) return; $('shSend').disabled = true; try { if (await sendPicture(it)) $('shdlg').close(); } finally { $('shSend').disabled = false; } };
  $('shCreate').onclick = async () => {
    const it = shareIt; if (!it) return;
    $('shCreate').disabled = true;
    let d;
    try { d = await postJ('/vault/api/share', { id: it.id, hours: shareHours, clean: $('shClean').checked }); }
    catch (_) { toast('Could not make the link. Check your connection.'); return; }
    finally { $('shCreate').disabled = false; }
    if (!d.ok) { toast(d.error || 'Could not make the link.'); return; }
    $('shLink').value = d.item.link; $('shOut').hidden = false;
    $('shLink').focus(); $('shLink').select();
    copyLink(d.item.link);
    fillShareList(it);
  };
  $('shCopy').onclick = () => { if ($('shLink').value) copyLink($('shLink').value); };
  $('shClose').onclick = () => $('shdlg').close();

  // every link, from the More menu
  async function openLinks() {
    const box = $('lkList'); box.replaceChildren();
    $('lkText').textContent = 'Loading…'; $('lkClean').hidden = true;
    $('lkdlg').showModal();
    let d; try { d = await getJ('/vault/api/shares'); } catch (_) { $('lkText').textContent = 'Could not load the links.'; return; }
    if (!d.ok) { $('lkText').textContent = d.error || 'Could not load the links.'; return; }
    const paint = () => {
      const live = d.items.filter(l => !l.expired).length, dead = d.items.length - live;
      $('lkText').textContent = d.items.length
        ? `${plural(live, 'link')} working${dead ? `, ${dead} expired` : ''}. Turn one off and it stops working at once.`
        : 'No links yet. Open a photo, tap Share, then “Create link”.';
      $('lkClean').hidden = !dead;
    };
    const gone = l => { d.items = d.items.filter(x => x !== l); paint(); };
    for (const l of d.items) box.append(linkRow(l, gone));
    paint();
    $('lkClean').onclick = async () => {
      const dead = d.items.filter(l => l.expired);
      try { await postJ('/vault/api/shares/revoke', { tokens: dead.map(l => l.token) }); } catch (_) { toast('Could not remove them.'); return; }
      d.items = d.items.filter(l => !l.expired);
      box.replaceChildren(...d.items.map(l => linkRow(l, gone))); paint();
    };
  }
  $('linksBtn').onclick = () => { closeMenu(); openLinks(); };
  $('lkClose').onclick = () => $('lkdlg').close();

  /* ================= vault insights ================= */
  async function openStats() {
    const box = $('stBody');
    box.innerHTML = '<div class="st-wait"><span class="spinner"></span></div>';
    $('stdlg').showModal();
    let d;
    try { d = await getJ('/vault/api/stats?tz=' + (-new Date().getTimezoneOffset() * 60)); } catch (_) { box.textContent = 'Could not load the numbers.'; return; }
    if (!d.ok) { box.textContent = d.error || 'Could not load the numbers.'; return; }
    const num = n => Number(n || 0).toLocaleString();
    const card = (v, l) => `<div class="st-card"><b>${v}</b><span>${esc(l)}</span></div>`;
    const since = d.first ? new Date(d.first * 1000).toLocaleDateString([], { month: 'short', year: 'numeric' }) : '';
    let html = `<div class="st-cards">
      ${card(num(d.photos), 'photos')}${card(size(d.bytes), 'of photos')}${card(num(d.favs), 'favourites')}
      ${card(num(d.folders), 'folders')}${card(num(d.captions), 'with a caption')}${card(num(d.links), 'working links')}
      ${CFG.trashDays ? card(num(d.trash), 'in the Trash') : ''}${card(num(d.ignored), 'ignored')}
      ${d.files ? card(num(d.files), `other files, ${size(d.file_bytes)}`) : ''}</div>`;

    // photos added per month: the last 24 months, gaps filled in
    const now = new Date(), months = [], byM = new Map(d.months.map(m => [m.m, m]));
    for (let i = 23; i >= 0; i--) {
      const t = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const k = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}`;
      months.push({ k, t, n: (byM.get(k) || {}).n || 0, bytes: (byM.get(k) || {}).bytes || 0 });
    }
    const top = Math.max(1, ...months.map(m => m.n));
    const mLabel = t => t.toLocaleDateString([], { month: 'short', year: 'numeric' });
    html += `<h3 class="st-sec">Photos added per month</h3>
      <p class="st-note">${since ? `Your vault goes back to ${esc(since)}. ` : ''}The last two years; tap a bar for the numbers.</p>
      <div class="st-chart" id="stChart">${months.map((m, i) => `<div class="st-bar${i === 23 ? ' now' : ''}" data-i="${i}" title="${esc(mLabel(m.t))}: ${m.n}"><i style="height:${(m.n / top * 100).toFixed(1)}%"></i></div>`).join('')}</div>
      <div class="st-axis"><span>${esc(mLabel(months[0].t))}</span><span>${esc(mLabel(months[12].t))}</span><span>${esc(mLabel(months[23].t))}</span></div>
      <div class="st-tip" id="stTip"></div>`;

    // by year (all of them)
    const years = new Map();
    for (const m of d.months) { const y = m.m.slice(0, 4); years.set(y, (years.get(y) || 0) + m.n); }
    const rows = (list, max) => `<div class="st-rows">${list.map(([l, n]) => `<div class="st-row"><span class="lbl">${esc(l)}</span><span class="track"><i style="width:${(n / max * 100).toFixed(1)}%"></i></span><span class="n">${num(n)}</span></div>`).join('')}</div>`;
    if (years.size > 1) { const ys = [...years.entries()].sort((a, b) => b[0].localeCompare(a[0])); html += `<h3 class="st-sec">By year</h3>${rows(ys, Math.max(...ys.map(y => y[1])))}`; }
    if (d.cameras.length) html += `<h3 class="st-sec">Cameras</h3><p class="st-note">From the ${num(d.details_read)} photos whose details have been read so far${d.located ? `; ${num(d.located)} of them have a location` : ''}.</p>${rows(d.cameras, d.cameras[0][1])}`;
    if (d.types.length > 1) html += `<h3 class="st-sec">File types</h3>${rows(d.types.map(t => [(t.mime || 'unknown').replace('image/', '').toUpperCase(), t.n]), d.types[0].n)}`;
    if (d.biggest.length) html += `<h3 class="st-sec">Largest photos</h3><div class="st-big">${d.biggest.map(b => `<figure><div class="th"><img alt="" loading="lazy" src="${thumbUrl(b.id)}"></div><figcaption>${size(b.size)}</figcaption></figure>`).join('')}</div>`;
    if (d.phones.length) {
      const ago = t => { const m = (Date.now() / 1000 - t) / 60; return m < 2 ? 'just now' : m < 60 ? `${Math.round(m)} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
      html += `<h3 class="st-sec">Phone backup</h3>${d.phones.map(p => `<div class="st-phone"><span class="dot${p.enabled ? ' on' : ''}"></span><b>${esc(p.name)}</b><span>${p.enabled ? 'backing up' : 'off'}</span><small>seen ${esc(ago(p.last_seen))}</small></div>`).join('')}`;
    }
    box.innerHTML = html;
    const tip = $('stTip');
    const showTip = i => { const m = months[i]; tip.textContent = `${mLabel(m.t)}: ${plural(m.n, 'photo')}${m.n ? `, ${size(m.bytes)}` : ''}`; };
    showTip(23);
    $('stChart').addEventListener('pointerover', e => { const b = e.target.closest('.st-bar'); if (b) showTip(+b.dataset.i); });
    $('stChart').addEventListener('click', e => { const b = e.target.closest('.st-bar'); if (b) showTip(+b.dataset.i); });
  }
  $('statsBtn').onclick = () => { closeMenu(); openStats(); };
  $('stClose').onclick = () => $('stdlg').close();

  /* ================= the date of what you're looking at, while scrolling ================= */
  let pillTimer = 0, pillRaf = 0;
  const pill = $('datePill');
  function paintPill() {
    pillRaf = 0;
    if (lb.open || sortBy !== 'date' || view === 'folders' || view === 'dupes' || view === 'trash' || scrollY < 400) { pill.classList.remove('show'); return; }
    const top = $('bar').getBoundingClientRect().bottom + 12, gr = grid.getBoundingClientRect();
    const el = document.elementFromPoint(gr.left + Math.min(40, gr.width / 2), top), t = el && el.closest && el.closest('.tile');
    const it = t && itemById(+t.dataset.id); if (!it) return;
    const d = new Date(it.created * 1000);
    pill.textContent = d.toLocaleDateString([], { month: 'long', year: 'numeric' });
    pill.hidden = false; pill.classList.add('show');
    clearTimeout(pillTimer); pillTimer = setTimeout(() => pill.classList.remove('show'), 1100);
  }
  addEventListener('scroll', () => { if (!pillRaf) pillRaf = requestAnimationFrame(paintPill); }, { passive: true });

  /* ================= add photos from inside the vault ================= */
  const MAX_PHOTO = CFG.maxPhoto || 20 * 1024 * 1024 - 4096;
  const up = { q: [], active: 0, total: 0, done: 0, failed: 0, bytes: 0, reload: false, jobs: [] };
  const upBusy = () => up.active > 0 || up.q.length > 0;
  function paintTray() {
    const finished = up.done + up.failed;
    $('trayTitle').textContent = upBusy() ? `Adding photos: ${finished} of ${up.total}`
      : up.failed ? `${up.done} added, ${up.failed} failed` : (up.done === 1 ? '1 photo added' : `${up.done} photos added`);
    let sent = 0; for (const j of up.jobs) sent += j.loaded;
    $('trayBar').hidden = !upBusy();
    $('trayBar').firstElementChild.style.width = up.bytes ? (sent / up.bytes * 100).toFixed(1) + '%' : '0';
  }
  function trayIdle() {
    paintTray();
    if (up.reload && !lb.open && !selecting) { up.reload = false; load(true); }
    if (view === 'folders') fetchFolders().then(() => { if (view === 'folders') renderFolders(); });
  }
  function placeNew(it, fid) {
    const fits = !query && sortBy === 'date' && sortDir === 'desc' && (view === 'photos' || (view === 'folder' && fid === folderId));
    if (fits && !glide.on) {
      items.unshift(it); grid.prepend(makeTile(it)); total++;
      if (flowOn) layoutNow();
      if (lb.open) { lb.i++; $('lbCount').textContent = `${lb.i + 1} of ${Math.max(total, items.length)}`; }
      if (lastIdx >= 0) lastIdx++;
      refreshInfo();
    } else if (view === 'photos' || (view === 'folder' && fid === folderId)) up.reload = true;
  }
  function addPhotos(list) {
    const all = [...list];
    const imgs = all.filter(f => /^image\/(jpeg|png|gif|webp|bmp|avif)$/.test(f.type) || (!f.type && /\.(jpe?g|png|gif|webp|bmp|avif)$/i.test(f.name)));
    if (!imgs.length) { if (all.length) toast('Only photos (JPG, PNG, WEBP, GIF, AVIF) can be added here. Use Private upload for other files.'); return; }
    if (imgs.length < all.length) toast(`${all.length - imgs.length} file${all.length - imgs.length === 1 ? ' was' : 's were'} skipped (not a photo).`);
    if (!upBusy()) { Object.assign(up, { total: 0, done: 0, failed: 0, bytes: 0, jobs: [] }); $('trayList').replaceChildren(); }
    const target = view === 'folder' ? { id: folderId, name: folderName } : null;
    $('tray').hidden = false;
    for (const f of imgs) {
      const li = document.createElement('li');
      const th = document.createElement('img'); th.className = 'th'; th.alt = ''; th.decoding = 'async'; th.loading = 'lazy';
      if (f.size < 15 * 1024 * 1024) { const u = URL.createObjectURL(f); th.src = u; th.onload = th.onerror = () => URL.revokeObjectURL(u); }
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = f.name;
      const st = document.createElement('span'); st.className = 'st'; st.textContent = 'Waiting';
      li.append(th, nm, st); $('trayList').append(li);
      const job = { f, li, st, target, loaded: 0 };
      up.total++; up.jobs.push(job);
      if (f.size > MAX_PHOTO) { up.failed++; li.className = 'fail'; st.textContent = `Over ${size(MAX_PHOTO)}. Use Private upload for big files.`; continue; }
      up.bytes += f.size; up.q.push(job);
    }
    pumpUp(); paintTray();
    if (!upBusy()) trayIdle();
  }
  function pumpUp() { while (up.active < 3 && up.q.length) startUp(up.q.shift()); }
  function startUp(job) {
    up.active++; job.st.textContent = 'Uploading…';
    const fd = new FormData(); fd.append('file', job.f);
    if (job.target) fd.append('folder_id', job.target.id);
    const x = new XMLHttpRequest();
    x.open('POST', '/vault/api/upload'); x.setRequestHeader('X-Vault', '1');
    x.upload.onprogress = e => {
      if (!e.lengthComputable) return;
      job.loaded = e.loaded / e.total * job.f.size;
      job.st.textContent = e.loaded >= e.total ? 'Encrypting and sending…' : `${Math.round(e.loaded / e.total * 100)}%`;
      paintTray();
    };
    const end = () => { up.active--; pumpUp(); paintTray(); if (!upBusy()) trayIdle(); };
    x.onload = () => {
      let r = {}; try { r = JSON.parse(x.responseText); } catch (_) {}
      if (x.status === 401) { location.replace('/'); return; }
      if (x.status === 200 && r.ok) {
        job.loaded = job.f.size; up.done++; job.li.className = 'done';
        job.st.textContent = job.target ? `Added to “${job.target.name}”` : 'Added';
        placeNew(r.item, r.folder_id);
      } else { up.failed++; job.loaded = 0; up.bytes -= job.f.size; job.li.className = 'fail'; job.st.textContent = r.error || `Failed (${x.status || 'no response'})`; }
      end();
    };
    x.onerror = () => { up.failed++; job.loaded = 0; up.bytes -= job.f.size; job.li.className = 'fail'; job.st.textContent = 'Network error. Check your connection.'; end(); };
    x.send(fd);
  }
  $('addPhotos').onclick = () => $('addInput').click();
  $('addInput').onchange = () => { addPhotos($('addInput').files); $('addInput').value = ''; };
  $('trayClose').onclick = () => { $('tray').hidden = true; };

  // drop photos anywhere on the vault, or paste them
  const canDrop = () => !lb.open && !editorOpen() && !document.querySelector('dialog[open]');
  const hasFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  let dragDepth = 0;
  addEventListener('dragenter', e => {
    if (!hasFiles(e) || !canDrop()) return;
    e.preventDefault(); dragDepth++;
    $('dropTitle').textContent = view === 'folder' ? `Drop to add to “${folderName}”` : 'Drop to add to your vault';
    $('dropZone').hidden = false;
  });
  addEventListener('dragover', e => { if (hasFiles(e) && canDrop()) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  addEventListener('dragleave', e => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; $('dropZone').hidden = true; } });
  addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault(); dragDepth = 0; $('dropZone').hidden = true;
    if (canDrop()) addPhotos(e.dataTransfer.files);
  });
  addEventListener('paste', e => {
    const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement && document.activeElement.tagName);
    if (typing || !canDrop()) return;
    const files = [...((e.clipboardData && e.clipboardData.files) || [])];
    if (files.length) { e.preventDefault(); addPhotos(files); }
  });


  setView('photos');

  /* ================= privacy extras: idle close, cover, panic close, random photo ================= */
  const IDLE_MIN = CFG.idle | 0;
  let closing = false;
  function closeVault() {
    if (closing) return; closing = true;
    body.classList.add('priv');
    fetch('/vault/close', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', keepalive: true })
      .catch(() => {}).finally(() => location.replace('/'));
  }
  if (IDLE_MIN > 0) {
    let t;
    const arm = () => { clearTimeout(t); t = setTimeout(() => upBusy() ? arm() : closeVault(), IDLE_MIN * 60000); };
    ['mousemove', 'keydown', 'touchstart', 'scroll', 'click', 'wheel', 'playing'].forEach(e => addEventListener(e, arm, { passive: true, capture: true }));
    arm();
  }
  const hide = () => body.classList.add('priv'), unhide = () => { if (!closing) body.classList.remove('priv'); };
  document.addEventListener('visibilitychange', () => document.hidden ? hide() : unhide());
  addEventListener('blur', hide); addEventListener('focus', unhide);
  addEventListener('pagehide', hide); document.addEventListener('freeze', hide);   // also covers app/tab switchers
  // Back closes the vault address at once; a page restored from the back/forward cache is never shown again
  $('back').addEventListener('click', e => {
    if (e.defaultPrevented) return;   // Back only left a folder, so the vault stays open
    try { fetch('/vault/close', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', keepalive: true }); } catch (_) {}
  });
  addEventListener('pageshow', e => { if (e.persisted) location.replace('/'); else if (!document.hidden && document.hasFocus()) unhide(); });
  // while you're active, tell the server so the address doesn't expire under you
  let lastPing = 0;
  ['pointerdown', 'keydown', 'wheel', 'touchmove', 'click'].forEach(ev => addEventListener(ev, () => {
    const n = Date.now(); if (n - lastPing < 30000) return; lastPing = n;
    fetch('/vault/ping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then(r => { if (r.status === 401) location.replace('/'); }).catch(() => {});
  }, { passive: true, capture: true }));
  let lastEsc = 0;
  addEventListener('keydown', e => { if (e.key === 'Escape') { const n = Date.now(); if (n - lastEsc < 500) closeVault(); lastEsc = n; } });
  addEventListener('touchstart', e => { if (e.touches.length >= 3) closeVault(); }, { passive: true });
  let lastShake = 0, shakes = 0;
  addEventListener('devicemotion', e => {
    const a = e.accelerationIncludingGravity; if (!a) return;
    if (Math.hypot(a.x || 0, a.y || 0, a.z || 0) > 30) {
      const n = Date.now(); shakes = n - lastShake < 700 ? shakes + 1 : 1; lastShake = n;
      if (shakes >= 3) closeVault();
    }
  });
  $('shuffle').onclick = () => {
    if (!items.length) return toast('Nothing to pick yet');
    openLb(Math.floor(Math.random() * items.length));
  };
})();
