/* ===================== Vault games =====================
   Three small games played with your own photos: Memory (find the pairs), Puzzle (slide the pieces back) and
   Which came first? (tap the older photo). Loaded the first time Games is opened. Uses window.V from vault.js.
   Best scores are kept in this browser only. */
(() => {
  'use strict';
  const { $, svg, toast, api, thumbUrl, fullUrl } = window.V;
  const dlg = $('gmdlg'), bodyEl = $('gmBody'), titleEl = $('gmTitle'), statEl = $('gmStat');
  let current = null;          // the running game: { stop() }
  let tick = 0;                // timer interval

  const best = {
    get(k) { try { return JSON.parse(localStorage.getItem('vault_game_' + k)); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem('vault_game_' + k, JSON.stringify(v)); } catch (_) {} },
  };
  const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const clock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  async function randomPhotos(n) {
    const r = await api('/vault/api/random?n=' + n);
    const d = await r.json();
    if (!d.ok) throw new Error(d.error || 'random');
    return d.items;
  }
  function preload(urls) {
    return Promise.all(urls.map(u => new Promise(res => { const i = new Image(); i.onload = i.onerror = () => res(i); i.src = u; })));
  }
  function stopGame() { clearInterval(tick); tick = 0; if (current && current.stop) current.stop(); current = null; statEl.textContent = ''; }
  function wait(msg) { bodyEl.replaceChildren(el('div', 'st-wait', `<span class="spinner"></span>${msg ? `<span>${msg}</span>` : ''}`)); }
  function note(title, text, again) {
    const box = el('div', 'gm-note', `<b>${title}</b><p>${text}</p>`);
    if (again) { const b = el('button', 'btn', 'Try again'); b.type = 'button'; b.onclick = again; box.append(b); }
    bodyEl.replaceChildren(box);
  }
  function winCard(title, lines, onAgain) {
    const box = el('div', 'gm-win');
    box.append(el('div', 'gm-burst', svg('trophy', 44)), el('b', '', title));
    for (const l of lines) box.append(el('p', '', l));
    const row = el('div', 'gm-actions');
    const again = el('button', 'btn', 'Play again'); again.type = 'button'; again.onclick = onAgain;
    const menu = el('button', 'btn ghost', 'Other games'); menu.type = 'button'; menu.onclick = showMenu;
    row.append(menu, again); box.append(row);
    return box;
  }

  /* ---------------- menu ---------------- */
  const GAMES = [
    { key: 'memory', name: 'Memory', icon: 'grid_view', text: 'Turn over two cards at a time and find the pairs of your photos.',
      best: () => { const b = best.get('memory'); return b ? `Best: ${b.moves} moves` : ''; }, start: () => memory() },
    { key: 'puzzle', name: 'Puzzle', icon: 'mosaic', text: 'One of your photos, cut into pieces and mixed up. Slide them back.',
      best: () => { const b = best.get('puzzle'); return b ? Object.entries(b).map(([n, v]) => `${n}×${n}: ${v.moves} moves`).join(', ') : ''; }, start: () => puzzle(3) },
    { key: 'when', name: 'Which came first?', icon: 'history', text: 'Two photos. Tap the older one. How long can you keep the streak going?',
      best: () => { const b = best.get('when'); return b ? `Best streak: ${b}` : ''; }, start: () => whenGame() },
  ];
  function showMenu() {
    stopGame();
    titleEl.textContent = 'Games';
    const box = el('div', 'gm-menu');
    for (const g of GAMES) {
      const b = el('button', 'gm-card'); b.type = 'button';
      b.append(el('span', 'gm-ico', svg(g.icon, 30)));
      const t = el('span', 'gm-txt'); t.append(el('b', '', g.name), el('span', '', g.text));
      const bs = g.best(); if (bs) t.append(el('small', '', bs));
      b.append(t);
      b.onclick = () => { titleEl.textContent = g.name; g.start(); };
      box.append(b);
    }
    bodyEl.replaceChildren(box);
  }

  /* ---------------- Memory ---------------- */
  async function memory() {
    stopGame();
    const pairs = innerWidth < 520 || innerHeight < 620 ? 6 : 8;
    wait('Shuffling your photos…');
    let photos;
    try { photos = await randomPhotos(pairs); } catch (e) { if (e.message !== 'signed out') note('Could not load photos', 'Check your connection.', memory); return; }
    if (photos.length < 3) { note('Not enough photos', 'Add a few more photos to your vault to play Memory.'); return; }
    await preload(photos.map(p => thumbUrl(p.id)));
    const deck = shuffle(photos.flatMap(p => [p, p]));
    const board = el('div', 'mm-board' + (deck.length > 12 ? ' four' : ''));
    let open = [], found = 0, moves = 0, start = 0, lock = false;
    const stat = () => { statEl.textContent = `${moves} moves · ${clock(start ? (Date.now() - start) / 1000 : 0)}`; };
    for (const p of deck) {
      const c = el('button', 'mm-card'); c.type = 'button'; c.setAttribute('aria-label', 'Card');
      const inner = el('span', 'mm-inner');
      const front = el('span', 'mm-front'); const img = new Image(); img.src = thumbUrl(p.id); img.alt = ''; img.draggable = false; front.append(img);
      inner.append(el('span', 'mm-back', svg('lock', 26)), front);
      c.append(inner); c._id = p.id;
      c.onclick = () => {
        if (lock || c.classList.contains('up') || c.classList.contains('done')) return;
        if (!start) { start = Date.now(); tick = setInterval(stat, 500); }
        c.classList.add('up'); open.push(c);
        if (open.length < 2) return;
        moves++; stat();
        const [a, b] = open; open = [];
        if (a._id === b._id) {
          setTimeout(() => { a.classList.add('done'); b.classList.add('done'); }, 250);
          found++;
          if (found === photos.length) {
            clearInterval(tick);
            const secs = Math.round((Date.now() - start) / 1000), prev = best.get('memory');
            const record = !prev || moves < prev.moves || (moves === prev.moves && secs < prev.secs);
            if (record) best.set('memory', { moves, secs });
            setTimeout(() => board.replaceWith(winCard(record ? 'New best!' : 'All pairs found!',
              [`${moves} moves in ${clock(secs)}.`, prev && !record ? `Your best is ${prev.moves} moves.` : ''].filter(Boolean), memory)), 700);
          }
        } else {
          lock = true;
          setTimeout(() => { a.classList.remove('up'); b.classList.remove('up'); lock = false; }, 850);
        }
      };
      board.append(c);
    }
    bodyEl.replaceChildren(board);
    stat();
  }

  /* ---------------- Puzzle (sliding pieces) ---------------- */
  async function puzzlePicture() {
    const [p] = await randomPhotos(1);
    if (!p) return null;
    let bmp = null;
    for (const url of [fullUrl(p.id), thumbUrl(p.id)]) {   // the full photo for sharp pieces, the preview if that fails
      try { const r = await api(url); if (!r.ok) continue; bmp = await createImageBitmap(await r.blob()); break; } catch (e) { if (e.message === 'signed out') throw e; }
    }
    if (!bmp) return null;
    const side = Math.min(bmp.width, bmp.height), px = Math.min(1080, side);
    const c = document.createElement('canvas'); c.width = c.height = px;
    c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, px, px);
    const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.9));
    return { url: URL.createObjectURL(blob), name: p.name };
  }
  async function puzzle(n, pic) {
    stopGame();
    if (!pic) {
      wait('Cutting up one of your photos…');
      try { pic = await puzzlePicture(); } catch (e) { if (e.message !== 'signed out') note('Could not load a photo', 'Check your connection.', () => puzzle(n)); return; }
      if (!pic) { note('No photo to use', 'Add some photos to your vault first.'); return; }
    }
    const wrap = el('div', 'sp-wrap');
    const tools = el('div', 'sp-tools');
    const seg = el('span', 'seg');
    for (const k of [3, 4, 5]) { const b = el('button', k === n ? 'on' : '', `${k}×${k}`); b.type = 'button'; b.onclick = () => { if (k !== n) puzzle(k, pic); }; seg.append(b); }
    const peek = el('button', 'btn tonal sm', `${svg('eye', 16)}Peek`); peek.type = 'button';
    const other = el('button', 'btn ghost sm', `${svg('shuffle', 16)}Another photo`); other.type = 'button';
    other.onclick = () => { URL.revokeObjectURL(pic.url); puzzle(n); };
    tools.append(seg, peek, other);
    const board = el('div', 'sp-board'); board.style.setProperty('--n', n);
    const full = el('img', 'sp-full'); full.src = pic.url; full.alt = '';
    board.append(full);
    // cell[i] = which piece is at position i (n*n - 1 is the gap)
    const N = n * n, gap = N - 1;
    let cell = [...Array(N).keys()], moves = 0, start = 0, done = false;
    const pieces = [];
    for (let k = 0; k < N - 1; k++) {
      const t = el('button', 'sp-piece'); t.type = 'button'; t.tabIndex = -1;
      t.style.backgroundImage = `url("${pic.url}")`;
      t.style.backgroundSize = `${n * 100}% ${n * 100}%`;
      t.style.backgroundPosition = `${(k % n) / (n - 1) * 100}% ${Math.floor(k / n) / (n - 1) * 100}%`;
      t.onclick = () => tap(cell.indexOf(k));
      pieces.push(t); board.append(t);
    }
    const place = () => cell.forEach((pc, pos) => { if (pc !== gap) pieces[pc].style.transform = `translate(${(pos % n) * 100}%, ${Math.floor(pos / n) * 100}%)`; });
    const stat = () => { statEl.textContent = `${moves} moves · ${clock(start ? (Date.now() - start) / 1000 : 0)}`; };
    // mix by making random legal moves from the solved picture, so it can always be solved
    let g = gap, last = -1;
    for (let i = 0; i < n * n * 40; i++) {
      const r = Math.floor(g / n), c = g % n, opts = [];
      if (r > 0) opts.push(g - n); if (r < n - 1) opts.push(g + n); if (c > 0) opts.push(g - 1); if (c < n - 1) opts.push(g + 1);
      const nx = shuffle(opts.filter(o => o !== last))[0];
      [cell[g], cell[nx]] = [cell[nx], cell[g]]; last = g; g = nx;
    }
    if (cell.every((pc, i) => pc === i)) { [cell[0], cell[1]] = [cell[1], cell[0]]; [cell[2], cell[3]] = [cell[3], cell[2]]; }
    // tap a piece in the same row or column as the gap: it slides, pushing the ones in between
    function tap(pos) {
      if (done) return;
      const gp = cell.indexOf(gap), pr = Math.floor(pos / n), pc = pos % n, gr = Math.floor(gp / n), gc = gp % n;
      if (pr !== gr && pc !== gc) return;
      const step = pr === gr ? (pc < gc ? -1 : 1) : (pr < gr ? -n : n);
      for (let p = gp; p !== pos; p += step) { [cell[p], cell[p + step]] = [cell[p + step], cell[p]]; }
      if (!start) { start = Date.now(); tick = setInterval(stat, 500); }
      moves++; place(); stat();
      if (cell.every((x, i) => x === i)) win();
    }
    function win() {
      done = true; clearInterval(tick);
      const secs = Math.round((Date.now() - start) / 1000), all = best.get('puzzle') || {}, prev = all[n];
      const record = !prev || moves < prev.moves;
      if (record) { all[n] = { moves, secs }; best.set('puzzle', all); }
      board.classList.add('solved');
      setTimeout(() => wrap.append(winCard(record ? 'New best!' : 'Solved!', [`${n}×${n} in ${moves} moves and ${clock(secs)}.`], () => puzzle(n))), 900);
    }
    const key = e => {
      if (done || !dlg.open) return;
      const gp = cell.indexOf(gap), r = Math.floor(gp / n), c = gp % n;
      const m = { ArrowUp: r < n - 1 ? gp + n : -1, ArrowDown: r > 0 ? gp - n : -1, ArrowLeft: c < n - 1 ? gp + 1 : -1, ArrowRight: c > 0 ? gp - 1 : -1 }[e.key];
      if (m === undefined) return;
      e.preventDefault(); if (m >= 0) tap(m);
    };
    document.addEventListener('keydown', key);
    const show = on => board.classList.toggle('peek', on);
    peek.addEventListener('pointerdown', () => show(true));
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) peek.addEventListener(ev, () => show(false));
    current = { stop() { document.removeEventListener('keydown', key); } };
    place();
    wrap.append(tools, board, el('p', 'sp-hint', 'Tap a piece next to the gap, or in the same row or column, to slide it. Hold Peek to see the photo.'));
    bodyEl.replaceChildren(wrap);
    stat();
  }

  /* ---------------- Which came first? ---------------- */
  async function whenGame() {
    stopGame();
    wait('Picking photos…');
    let pool = [], streak = 0, busy = false;
    const seen = new Set();
    async function refill() {
      const more = await randomPhotos(40);
      for (const p of more) if (!seen.has(p.id)) { pool.push(p); seen.add(p.id); }
    }
    try { await refill(); } catch (e) { if (e.message !== 'signed out') note('Could not load photos', 'Check your connection.', whenGame); return; }
    const DAY = 86400;
    function nextPair() {
      for (let i = 0; i < pool.length; i++) for (let j = i + 1; j < pool.length; j++) {
        if (Math.abs(pool[i].when - pool[j].when) > 2 * DAY) { const a = pool[i], b = pool[j]; pool.splice(j, 1); pool.splice(i, 1); return Math.random() < 0.5 ? [a, b] : [b, a]; }
      }
      return null;
    }
    const fmt = p => {
      const d = new Date(p.when * 1000), s = d.toLocaleDateString([], { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
      return (p.src === 'added' ? 'Added ' : 'Taken ') + s;
    };
    async function round() {
      let pair = nextPair();
      if (!pair) { try { await refill(); } catch (_) {} pair = nextPair(); }
      if (!pair) {
        if (!streak) note('Your photos are all from about the same time', 'This game needs photos taken (or added) on different days.');
        else over(null);
        return;
      }
      await preload(pair.map(p => thumbUrl(p.id)));
      const box = el('div', 'wf-wrap');
      box.append(el('p', 'wf-q', 'Which photo is older?'));
      const row = el('div', 'wf-row');
      const cards = pair.map(p => {
        const b = el('button', 'wf-card'); b.type = 'button';
        const img = new Image(); img.src = thumbUrl(p.id); img.alt = ''; img.draggable = false;
        b.append(img, el('span', 'wf-date'));
        b.onclick = () => pick(p, b);
        row.append(b); return b;
      });
      box.append(row);
      bodyEl.replaceChildren(box);
      statEl.textContent = `Streak ${streak}`;
      busy = false;
      function pick(p, b) {
        if (busy) return; busy = true;
        const older = pair[0].when <= pair[1].when ? pair[0] : pair[1], right = p === older;
        pair.forEach((q, i) => { cards[i].querySelector('.wf-date').textContent = fmt(q); cards[i].classList.add(q === older ? 'old' : 'new'); });
        b.classList.add(right ? 'right' : 'wrong');
        if (right) { streak++; statEl.textContent = `Streak ${streak}`; setTimeout(round, 1300); }
        else setTimeout(() => over(pair), 1600);
      }
    }
    function over() {
      const prev = best.get('when') || 0, record = streak > prev;
      if (record) best.set('when', streak);
      bodyEl.replaceChildren(winCard(record ? 'New best streak!' : 'Game over',
        [`Your streak: ${streak}.`, !record && prev ? `Your best is ${prev}.` : ''].filter(Boolean), whenGame));
    }
    round();
  }

  /* ---------------- open / close (Back closes, like the viewer) ---------------- */
  function close() { stopGame(); if (dlg.open) dlg.close(); }
  $('gmBack').onclick = () => {
    if (current || bodyEl.querySelector('.mm-board, .sp-wrap, .wf-wrap, .gm-win, .gm-note')) showMenu();
    else if (history.state && history.state.gm) history.back(); else close();
  };
  dlg.addEventListener('cancel', e => { e.preventDefault(); $('gmBack').click(); });
  window.VaultGames = {
    open() {
      if (dlg.open) return;
      V.stopSlides();
      dlg.showModal();
      history.pushState({ gm: 1 }, '');
      showMenu();
    },
    pop() { if (!dlg.open) return false; close(); return true; },
  };
})();
