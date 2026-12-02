/* Upload page (private + share). Parallel uploads with per-file and total progress, retry, paste and drop. */
(() => {
  'use strict';
  const { toast, size, copy, config, h, $ } = UI;
  const cfg = config();
  const MAX = cfg.max * 1024 * 1024, PARALLEL = Math.max(1, cfg.parallel | 0), ENDPOINT = cfg.endpoint;
  const ICON = JSON.parse(document.getElementById('icons')?.textContent || '{}');
  const svg = (name, px) => `<svg width="${px || 22}" height="${px || 22}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${ICON[name] || ''}"/></svg>`;

  const drop = $('drop'), picker = $('picker'), list = $('list'), wrap = $('queueWrap');
  const jobs = [], queue = [];
  let active = 0;

  function paintTotals() {
    const live = jobs.filter(j => !j.removed);
    wrap.hidden = !live.length;
    const done = live.filter(j => j.state === 'done').length, failed = live.filter(j => j.state === 'fail').length;
    const busy = live.filter(j => j.state === 'up' || j.state === 'wait' || j.state === 'send').length;
    let bytes = 0, sent = 0;
    for (const j of live) if (j.state !== 'fail') { bytes += j.f.size; sent += j.state === 'done' || j.state === 'send' ? j.f.size : j.loaded; }
    $('totalBar').hidden = !busy;
    $('totalBar').firstElementChild.style.width = bytes ? (sent / bytes * 100).toFixed(1) + '%' : '0';
    const parts = [];
    if (busy) parts.push(`${busy} in progress`);
    if (done) parts.push(`${done} sent`);
    if (failed) parts.push(`${failed} failed`);
    $('summary').textContent = parts.join(', ');
    $('clear').hidden = !(done || failed);
    $('retryAll').hidden = !live.some(j => j.state === 'fail' && j.retry);
    $('copyAll').hidden = !live.some(j => j.link);
  }

  function setState(job, state, meta) {
    job.state = state;
    job.el.className = 'q-item ' + state;
    const badge = job.el.querySelector('.q-badge');
    badge.innerHTML = svg(state === 'done' ? 'check' : state === 'fail' ? 'error' : 'file');
    if (meta != null) job.el.querySelector('.q-meta').textContent = meta;
    job.el.querySelector('.q-retry').hidden = !(state === 'fail' && job.retry);
    paintTotals();
  }

  function add(files) {
    let n = 0;
    for (const f of files) {
      if (!f) continue;
      const retryBtn = h('button', { className: 'icon-btn q-retry', type: 'button', title: 'Retry', 'aria-label': 'Retry ' + f.name, html: svg('refresh', 20), hidden: true });
      const el = h('li', { className: 'q-item wait', title: f.name },
        h('span', { className: 'q-badge', html: svg('file') }),
        h('span', { className: 'q-name', textContent: f.name }),
        h('span', { className: 'q-meta', textContent: 'Waiting' }),
        retryBtn,
        h('span', { className: 'progress q-bar' }, h('i')));
      list.prepend(el);
      const job = { f, el, state: 'wait', loaded: 0, retry: true };
      retryBtn.onclick = () => retry(job);
      jobs.push(job); n++;
      if (f.size > MAX) { job.retry = false; setState(job, 'fail', `Larger than ${cfg.max} MB`); continue; }
      if (f.size === 0) { job.retry = false; setState(job, 'fail', 'The file is empty'); continue; }
      queue.push(job);
      setState(job, 'wait', 'Waiting');
    }
    if (n) next();
  }

  function retry(job) {
    if (job.state !== 'fail' || !job.retry) return;
    job.loaded = 0; queue.push(job); setState(job, 'wait', 'Waiting'); next();
  }

  function next() { while (active < PARALLEL && queue.length) start(queue.shift()); }

  function start(job) {
    active++;
    const fill = job.el.querySelector('.q-bar > i'), bar = job.el.querySelector('.q-bar');
    bar.classList.remove('wait'); fill.style.width = '0';
    const fd = new FormData();
    fd.append('file', job.f);
    if (cfg.needsCode) fd.append('code', $('code').value);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', ENDPOINT);
    setState(job, 'up', 'Starting…');
    xhr.upload.onprogress = e => {
      if (!e.lengthComputable) return;
      job.loaded = Math.min(job.f.size, e.loaded / e.total * job.f.size);
      const p = Math.round(e.loaded / e.total * 100);
      fill.style.width = p + '%';
      if (p >= 100) { bar.classList.add('wait'); setState(job, 'send', 'Sending to Telegram…'); }
      else { job.el.querySelector('.q-meta').textContent = `${p}% of ${size(job.f.size)}`; paintTotals(); }
    };
    const finish = () => { active--; next(); };
    xhr.onload = () => {
      let res = {};
      try { res = JSON.parse(xhr.responseText); } catch (_) {}
      if (xhr.status === 200 && res.ok) {
        job.link = res.link || '';
        setState(job, 'done', `Sent · ${size(job.f.size)}`);
        if (job.link) addLink(job);
      } else {
        const msg = res.error || `Upload failed (${xhr.status || 'no response'})`;
        job.retry = xhr.status !== 413;
        setState(job, 'fail', msg);
        if (xhr.status === 401) { toast(msg); $('code')?.focus(); } else toast(msg);
      }
      finish();
    };
    xhr.onerror = () => { setState(job, 'fail', 'Network error. Check your connection.'); finish(); };
    xhr.send(fd);
  }

  function addLink(job) {
    const a = h('a', { href: job.link, textContent: job.link, target: '_blank', rel: 'noopener noreferrer' });
    const b = h('button', { className: 'btn tonal sm', type: 'button', html: svg('copy', 16) + 'Copy' });
    b.onclick = () => copy(job.link, 'Link copied');
    job.el.append(h('span', { className: 'q-link' }, a, b));
    paintTotals();
  }

  drop.onclick = () => picker.click();
  drop.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); picker.click(); } };
  picker.onchange = () => { add([...picker.files]); picker.value = ''; };

  // Dropping anywhere on the page works; the drop zone lights up while files are dragged over the window
  let depth = 0;
  const hasFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); depth++; drop.classList.add('over'); });
  addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  addEventListener('dragleave', e => { if (!hasFiles(e)) return; if (--depth <= 0) { depth = 0; drop.classList.remove('over'); } });
  addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; drop.classList.remove('over');
    add([...e.dataTransfer.files]);
  });
  addEventListener('paste', e => {
    if (e.target && e.target.id === 'code') return;
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); add(files); }
  });
  addEventListener('beforeunload', e => {
    if (jobs.some(j => j.state === 'up' || j.state === 'send' || j.state === 'wait')) { e.preventDefault(); e.returnValue = ''; }
  });

  $('copyAll').onclick = () => {
    const urls = jobs.filter(j => j.link && !j.removed).map(j => j.link);
    if (urls.length) copy(urls.join('\n'), urls.length === 1 ? 'Link copied' : `${urls.length} links copied`);
  };
  $('clear').onclick = () => {
    for (const j of jobs) if (!j.removed && (j.state === 'done' || j.state === 'fail')) { j.removed = true; j.el.remove(); }
    paintTotals();
  };
  $('retryAll').onclick = () => jobs.filter(j => !j.removed && j.state === 'fail' && j.retry).forEach(retry);
})();
