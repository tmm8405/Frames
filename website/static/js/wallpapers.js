/* Wallpapers panel: bulk upload, edit, delete, the app's JSON link and shuffle. */
(() => {
  'use strict';
  const { toast, size, copy, postJSON, h, $ } = UI;
  const ICON = JSON.parse($('icons').textContent);
  const svg = (n, px) => `<svg width="${px || 18}" height="${px || 18}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${ICON[n] || ''}"/></svg>`;
  const OK_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
  let items = [], editId = null, files = [], urls = [], busy = false;

  async function api(url, data) {
    let j;
    try { j = await postJSON(url, data); } catch (_) { return { ok: false, error: 'Could not reach the server. Check your connection.' }; }
    if (j.status === 401) location.reload();
    return j;
  }
  const splitTags = s => (s || '').split(',').map(t => t.trim()).filter(Boolean);
  const tags = () => splitTags($('cols').value);
  const ownTags = it => splitTags(it.collections).filter(s => s.toLowerCase() !== 'featured');

  function confirmDialog(title, text) {
    return new Promise(res => {
      const d = $('dlg'); $('dlgTitle').textContent = title; $('dlgText').textContent = text;
      d.returnValue = ''; d.onclose = () => res(d.returnValue === 'ok'); d.showModal();
    });
  }

  /* ---------- collection chips (tap to add / remove) ---------- */
  function renderChips() {
    const seen = new Map();
    for (const it of items) for (const t of ownTags(it)) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
    const cur = tags().map(t => t.toLowerCase());
    const box = $('colChips'); box.replaceChildren();
    for (const [low, label] of seen) {
      const on = cur.includes(low);
      const c = h('button', { type: 'button', className: 'tagchip' + (on ? ' on' : ''), textContent: label, 'aria-pressed': on ? 'true' : 'false' });
      c.onclick = () => {
        const t = tags(), i = t.findIndex(x => x.toLowerCase() === low);
        if (i >= 0) t.splice(i, 1); else t.push(label);
        $('cols').value = t.join(', '); renderChips();
      };
      box.append(c);
    }
  }
  $('cols').addEventListener('input', renderChips);

  /* ---------- grid ---------- */
  function render() {
    $('count').textContent = items.length === 1 ? '1 wallpaper' : `${items.length} wallpapers`;
    $('empty').hidden = items.length > 0;
    const g = $('grid'); g.replaceChildren();
    for (const it of items) {
      const chips = h('div', { className: 'w-tags' });
      if (it.featured) chips.append(h('span', { className: 'wtag feat', html: svg('star', 12) + 'Featured' }));
      for (const s of ownTags(it)) chips.append(h('span', { className: 'wtag', textContent: s }));
      if (!it.downloadable) chips.append(h('span', { className: 'wtag muted', textContent: 'No download' }));
      const edit = h('button', { className: 'btn ghost sm', type: 'button', html: svg('pencil', 16) + 'Edit' });
      edit.onclick = () => startEdit(it);
      const del = h('button', { className: 'btn ghost sm danger', type: 'button', html: svg('delete', 16) + 'Delete' });
      del.onclick = async () => {
        if (!(await confirmDialog(`Delete “${it.name}”?`, 'It is removed from Telegram and from the list your app reads.'))) return;
        del.disabled = true;
        const r = await api('/wallpapers/api/delete', { ids: [it.id] });
        if (r.deleted && r.deleted.includes(it.id)) { items = items.filter(x => x.id !== it.id); if (editId === it.id) resetForm(); render(); toast('Deleted'); }
        else { del.disabled = false; toast((r.failed && r.failed[0] && r.failed[0].error) || r.error || 'Could not delete.'); }
      };
      const img = h('img', { src: it.thumbnail, loading: 'lazy', decoding: 'async', alt: '' });
      img.onload = () => img.classList.add('ok');
      g.append(h('article', { className: 'wcard' + (editId === it.id ? ' editing' : '') },
        h('div', { className: 'wthumb' }, img, h('span', { className: 'wdim', textContent: it.dimensions })),
        h('div', { className: 'winfo' },
          h('b', { textContent: it.name, title: it.name }),
          h('small', { textContent: `${it.author || 'Unknown author'}, ${size(it.size)}` }), chips),
        h('div', { className: 'wacts' }, edit, del)));
    }
    renderChips();
  }

  async function load() {
    let r = {};
    try { r = await (await fetch('/wallpapers/api/list', { credentials: 'same-origin' })).json(); } catch (_) {}
    if (!r.ok) { if (r.error) location.reload(); else toast('Could not load the wallpapers.'); return; }
    items = r.items; $('jsonUrl').textContent = r.json_url; $('openUrl').href = r.json_url; render();
  }

  /* ---------- form ---------- */
  function clearPreviews() { urls.forEach(u => URL.revokeObjectURL(u)); urls = []; $('previews').replaceChildren(); }
  function resetForm() {
    editId = null; files = []; clearPreviews();
    ['name', 'author', 'copy', 'cols'].forEach(i => { $(i).value = ''; });
    $('featured').checked = false; $('dl').checked = true; $('file').value = '';
    $('pick').classList.remove('has'); $('pick').hidden = false;
    $('picked').hidden = true; $('bulkNote').hidden = true; $('bulkProgress').hidden = true;
    $('formTitle').textContent = 'Add wallpapers'; $('formHint').hidden = false; $('nameLbl').textContent = 'Name';
    $('save').textContent = 'Upload'; $('cancel').hidden = true;
    $('formPanel').classList.remove('editing');
    renderChips(); render();
  }
  function startEdit(it) {
    resetForm(); editId = it.id;
    $('name').value = it.name; $('author').value = it.author; $('copy').value = it.copyright;
    $('cols').value = ownTags(it).join(', ');
    $('featured').checked = it.featured; $('dl').checked = it.downloadable;
    $('pick').hidden = true; $('formHint').hidden = true;
    $('formTitle').textContent = `Edit “${it.name}”`;
    $('save').textContent = 'Save changes'; $('cancel').hidden = false;
    $('formPanel').classList.add('editing');
    renderChips(); render();
    $('formPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('name').focus({ preventScroll: true });
  }
  $('cancel').onclick = resetForm;

  const prettyName = f => f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  function bulkExample() {
    const p = $('name').value.trim() || 'Wallpaper';
    $('bulkEx').textContent = `${p} 1, ${p} 2, ${p} 3${files.length > 3 ? ', …' : ''}`;
  }
  $('name').addEventListener('input', () => { if (files.length > 1) bulkExample(); });

  function takeFiles(list) {
    const all = [...list], good = all.filter(f => OK_TYPES.includes(f.type));
    if (all.length && !good.length) { toast('Only JPG, PNG and WEBP images can be used.'); return; }
    if (good.length < all.length) toast(`${all.length - good.length} file${all.length - good.length === 1 ? ' was' : 's were'} skipped (only JPG, PNG and WEBP).`);
    const big = good.filter(f => f.size > 20 * 1024 * 1024);
    if (big.length) toast(`${big.length} image${big.length === 1 ? ' is' : 's are'} over 20 MB and will be refused.`);
    files = good; clearPreviews();
    for (const f of files.slice(0, 6)) {
      const u = URL.createObjectURL(f); urls.push(u);
      $('previews').append(h('img', { src: u, alt: '' }));
    }
    if (files.length > 6) $('previews').append(h('span', { className: 'more', textContent: '+' + (files.length - 6) }));
    $('pick').classList.add('has');
    $('picked').hidden = false;
    $('picked').textContent = files.length === 1 ? `${files[0].name}, ${size(files[0].size)}` : `${files.length} images selected, ${size(files.reduce((a, f) => a + f.size, 0))} in total`;
    $('bulkNote').hidden = files.length < 2;
    $('nameLbl').textContent = files.length > 1 ? 'Name prefix' : 'Name';
    if (!$('name').value && files[0]) $('name').value = prettyName(files[0]);
    if (files.length > 1) bulkExample();
  }
  $('file').onchange = e => takeFiles(e.target.files);
  const pick = $('pick');
  ['dragenter', 'dragover'].forEach(t => pick.addEventListener(t, e => { e.preventDefault(); pick.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(t => pick.addEventListener(t, e => { e.preventDefault(); pick.classList.remove('over'); }));
  pick.addEventListener('drop', e => { if (e.dataTransfer && e.dataTransfer.files.length) takeFiles(e.dataTransfer.files); });

  function sendUpload(fd, label) {
    return new Promise(res => {
      const x = new XMLHttpRequest();
      x.open('POST', '/wallpapers/api/upload'); x.setRequestHeader('X-Vault', '1');
      x.upload.onprogress = e => {
        if (!e.lengthComputable) return;
        $('barI').style.width = Math.round(e.loaded / e.total * 100) + '%';
        if (e.loaded === e.total) { $('bar').classList.add('wait'); $('save').textContent = `Sending ${label}…`; }
      };
      x.onload = () => {
        $('bar').classList.remove('wait');
        let j = {}; try { j = JSON.parse(x.responseText); } catch (_) {}
        if (x.status === 401) { location.reload(); return; }
        if (!j.ok && !j.error) j.error = `Upload failed (${x.status}).`;
        res(j);
      };
      x.onerror = () => { $('bar').classList.remove('wait'); res({ ok: false, error: 'Network error. Check your connection.' }); };
      x.send(fd);
    });
  }

  $('save').onclick = async () => {
    if (busy) return;
    const btn = $('save'), label = btn.textContent;
    const body = { name: $('name').value, author: $('author').value, copyright: $('copy').value,
      collections: $('cols').value, featured: $('featured').checked, downloadable: $('dl').checked };
    if (!editId && !files.length) { toast('Choose an image first.'); pick.focus(); return; }
    if (editId && !body.name.trim()) { toast('Give it a name.'); $('name').focus(); return; }
    busy = true; btn.disabled = true; $('cancel').disabled = true;
    let r, uploaded = 0, failed = 0;
    if (editId) {
      btn.textContent = 'Saving…';
      r = await api('/wallpapers/api/update', { id: editId, ...body });
      if (r.ok) items = items.map(x => x.id === editId ? r.item : x);
    } else {
      $('bar').hidden = false; $('barI').style.width = '0';
      $('bulkProgress').hidden = files.length < 2;
      // new wallpapers go to the front, so send the batch last-to-first: it keeps the order it was chosen in
      for (let i = files.length - 1; i >= 0; i--) {
        const f = files[i], fd = new FormData();
        const name = files.length > 1 ? `${body.name.trim() || 'Wallpaper'} ${i + 1}` : body.name;
        fd.append('file', f);
        fd.append('name', name); fd.append('author', body.author); fd.append('copyright', body.copyright);
        fd.append('collections', body.collections); fd.append('featured', body.featured ? '1' : '0');
        fd.append('downloadable', body.downloadable ? '1' : '0');
        $('bulkProgress').textContent = `Uploading ${files.length - i} of ${files.length}: ${name}`;
        $('barI').style.width = '0'; btn.textContent = 'Uploading…';
        r = await sendUpload(fd, name);
        if (r.ok) { uploaded++; items.unshift(r.item); render(); }
        else { failed++; toast(r.error || `Could not upload ${f.name}.`); }
      }
      $('bar').hidden = true;
    }
    busy = false; btn.disabled = false; $('cancel').disabled = false; btn.textContent = label;
    if (editId) { if (r.ok) { toast('Saved'); resetForm(); } else toast(r.error || 'Could not save.'); }
    else if (uploaded) { toast(failed ? `${uploaded} uploaded, ${failed} failed` : (uploaded === 1 ? 'Wallpaper uploaded' : `${uploaded} wallpapers uploaded`)); resetForm(); }
  };

  $('copyUrl').onclick = () => copy($('jsonUrl').textContent, 'Link copied');
  $('shuffleJson').onclick = async () => {
    const b = $('shuffleJson'); b.disabled = true;
    const r = await api('/wallpapers/api/shuffle', {});
    b.disabled = false;
    if (r.ok) { await load(); toast('Order shuffled'); } else toast(r.error || 'Could not shuffle the order.');
  };
  $('logout').onclick = async () => { await api('/wallpapers/logout', {}); location.reload(); };
  addEventListener('beforeunload', e => { if (busy) { e.preventDefault(); e.returnValue = ''; } });
  load();
})();
