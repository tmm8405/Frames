/* Shared helpers for every page (toast, copy, sizes, JSON posts, page config). */
(() => {
  'use strict';
  const toastEl = document.getElementById('toast');
  let toastTimer = 0;

  // toast('Saved') or toast('Moved to Trash', 6000, { label: 'Undo', run: () => ... })
  function toast(msg, ms, action) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.toggle('has-act', !!action);
    if (action) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'toast-act'; b.textContent = action.label;
      b.onclick = () => { toastEl.classList.remove('show'); clearTimeout(toastTimer); action.run(); };
      toastEl.append(b);
    }
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms || (action ? 6500 : 3500));
  }

  function size(n) {
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    n = Number(n) || 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i ? n.toFixed(1) : Math.round(n)) + ' ' + u[i];
  }

  async function copy(text, msg) {
    try { await navigator.clipboard.writeText(text); }
    catch (_) {
      const t = document.createElement('textarea');
      t.value = text; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.append(t); t.select();
      try { document.execCommand('copy'); } catch (_) {}
      t.remove();
    }
    if (msg) toast(msg);
  }

  // JSON POST (the server requires JSON for state-changing calls, which blocks cross-site forms)
  async function postJSON(url, data) {
    const r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data || {}), credentials: 'same-origin',
    });
    let j = {};
    try { j = await r.json(); } catch (_) {}
    return Object.assign({ status: r.status }, j);
  }

  function config() {
    const el = document.getElementById('page-config');
    if (!el) return {};
    try { return JSON.parse(el.textContent); } catch (_) { return {}; }
  }

  const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // tiny element builder: h('div', { className: 'x' }, child, 'text')
  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    if (props) for (const k in props) {
      if (k === 'dataset') Object.assign(e.dataset, props[k]);
      else if (k === 'html') e.innerHTML = props[k];
      else if (k in e) e[k] = props[k];
      else e.setAttribute(k, props[k]);
    }
    for (const k of kids) if (k != null && k !== false) e.append(k);
    return e;
  }

  window.UI = { toast, size, copy, postJSON, config, esc, h, $: id => document.getElementById(id) };
})();
