/* ================= photo editor (loaded by the vault on first use) =================
   Everything happens in the browser on a <canvas>. "Save copy" renders the full-size result and uploads it as a
   NEW photo (the original stays untouched). Geometry edits (crop / rotate / flip) are committed to a new bitmap;
   colour edits, filters, drawings and text stay editable until the copy is saved. */
(() => {
  'use strict';
  if (window.VaultEditor) return;
  const { $, svg, clamp, toast, api, promptDialog, confirmDialog, stopSlides, closeInfo } = window.V;

  const T = `
<div class="ed" id="ed" hidden role="dialog" aria-modal="true" aria-label="Photo editor">
  <div class="ed-top">
    <button class="icon-btn" id="edClose" aria-label="Close editor" title="Close">${svg('close')}</button>
    <span class="ed-title">Edit photo</span>
    <span class="ed-grow"></span>
    <button class="icon-btn" id="edUndo" aria-label="Undo" title="Undo (Ctrl+Z)" disabled>${svg('undo')}</button>
    <button class="icon-btn" id="edRedo" aria-label="Redo" title="Redo (Ctrl+Shift+Z)" disabled>${svg('redo')}</button>
    <button class="btn ed-save" id="edSave" disabled>Save copy</button>
  </div>
  <div class="ed-stage" id="edStage">
    <div class="ed-frame" id="edFrame">
      <canvas id="edCv" width="1" height="1"></canvas>
      <div class="crop" id="edCrop" hidden><i class="nw"></i><i class="n"></i><i class="ne"></i><i class="e"></i><i class="se"></i><i class="s"></i><i class="sw"></i><i class="w"></i></div>
    </div>
    <div class="ed-busy" id="edBusy" hidden><span class="spinner"></span><span id="edBusyT"></span></div>
  </div>
  <div class="ed-panel">
    <div class="ed-tools">
      <div class="pn" id="pnCrop" hidden>
        <div class="chips" id="cropRatios">
          <button data-r="free" class="on">Free</button><button data-r="orig">Original</button><button data-r="1">1:1</button>
          <button data-r="1.3333">4:3</button><button data-r="0.75">3:4</button><button data-r="1.7778">16:9</button><button data-r="0.5625">9:16</button>
          <button id="cropApply" class="acc" hidden>Apply crop</button>
        </div>
        <div class="rowbtns">
          <button class="icon-btn" id="rotL" aria-label="Rotate left" title="Rotate left">${svg('rot_l')}</button>
          <button class="icon-btn" id="rotR" aria-label="Rotate right" title="Rotate right">${svg('rot_r')}</button>
          <button class="icon-btn" id="flipH" aria-label="Flip horizontally" title="Flip horizontally">${svg('flip')}</button>
          <button class="icon-btn vflip" id="flipV" aria-label="Flip vertically" title="Flip vertically">${svg('flip')}</button>
        </div>
        <label class="sl"><span>Straighten</span><input type="range" id="straight" min="-45" max="45" step="0.5" value="0"><output id="straightV">0°</output></label>
      </div>
      <div class="pn" id="pnAdj">
        <div class="chips" id="adjChips"></div>
        <label class="sl"><span id="adjName">Brightness</span><input type="range" id="adjRange" min="-100" max="100" step="1" value="0"><output id="adjVal">0</output></label>
      </div>
      <div class="pn" id="pnFil" hidden>
        <div class="fil-row" id="filRow"></div>
        <label class="sl"><span>Strength</span><input type="range" id="filStr" min="0" max="100" step="1" value="100"><output id="filStrV">100</output></label>
      </div>
      <div class="pn" id="pnDraw" hidden>
        <div class="chips" id="drawTools"><button data-t="pen" class="on">Pen</button><button data-t="hl">Highlighter</button></div>
        <div class="swatches" id="drawColors"></div>
        <label class="sl"><span>Size</span><input type="range" id="drawSize" min="1" max="24" step="1" value="6"><output id="drawSizeV">6</output></label>
      </div>
      <div class="pn" id="pnText" hidden>
        <div class="chips"><button id="txAdd" class="acc">Add text</button><button id="txEdit" disabled>Edit</button><button id="txDel" disabled>Delete</button><button id="txBg">Backdrop</button></div>
        <div class="swatches" id="textColors"></div>
        <label class="sl"><span>Size</span><input type="range" id="txSize" min="2" max="24" step="1" value="8"><output id="txSizeV">8</output></label>
      </div>
    </div>
    <div class="ed-tabs" role="tablist">
      <button data-tab="crop"><span class="pill">${svg('crop')}</span>Crop</button>
      <button data-tab="adjust" class="on"><span class="pill">${svg('tune')}</span>Adjust</button>
      <button data-tab="filters"><span class="pill">${svg('filters')}</span>Filters</button>
      <button data-tab="draw"><span class="pill">${svg('brush')}</span>Draw</button>
      <button data-tab="text"><span class="pill">${svg('text')}</span>Text</button>
    </div>
  </div>
</div>`;
  document.body.insertAdjacentHTML('beforeend', T);

  const ed = {
    open: false, id: 0, base: null, proxy: null, thumbsFor: null, angle: 0,
    adj: { b: 0, c: 0, s: 0, w: 0, f: 0, sh: 0, v: 0 }, filter: 'none', fstr: 100,
    ann: [], sel: -1, hist: [], hi: -1, saved: false,
    tab: 'adjust', ratio: null, crop: { x: 0, y: 0, w: 1, h: 1 }, cw: 1, ch: 1,
    busy: false, token: 0, adjKey: 'b', tool: 'pen', color: '#ff3b30', size: 6,
    tcolor: '#ffffff', tsize: 8, tbg: false, raf: 0,
  };

  (() => {
    const ED = $('ed'), cv = $('edCv'), frame = $('edFrame'), cropEl = $('edCrop'), stageEl = $('edStage');
    const MAX_EDIT = 4000;   // longest side of the editable copy (keeps phones from running out of memory)
    const PROXY = 1600;      // longest side of the live preview
    const COLORS = ['#ffffff', '#000000', '#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#00c7be', '#0a84ff', '#bf5af2', '#ff2d95'];
    const ZERO = { b: 0, c: 0, s: 0, w: 0, f: 0, sh: 0, v: 0 };
    const ADJ = [['b', 'Brightness', -100, 100], ['c', 'Contrast', -100, 100], ['s', 'Saturation', -100, 100], ['w', 'Warmth', -100, 100],
                 ['f', 'Fade', 0, 100], ['sh', 'Sharpen', 0, 100], ['v', 'Vignette', -100, 100]];
    const FILTERS = [['none', 'Original'], ['vivid', 'Vivid'], ['bright', 'Bright'], ['warm', 'Warm'], ['cool', 'Cool'], ['fade', 'Fade'],
                     ['vintage', 'Vintage'], ['drama', 'Dramatic'], ['mono', 'Mono'], ['noir', 'Noir'], ['sepia', 'Sepia']];
    const PRESETS = {
      vivid: { s: 35, c: 15, b: 5 }, bright: { b: 20, c: 8, s: 10 }, warm: { w: 35, s: 10, b: 3 }, cool: { w: -35, s: 5 },
      fade: { f: 50, c: -12, s: -10, b: 4 }, vintage: { sepia: .45, f: 35, w: 18, v: 30, c: -5 },
      drama: { c: 35, s: -15, b: -5, v: 30, sh: 30 }, mono: { s: -100, c: 12 }, noir: { s: -100, c: 40, b: -8, v: 35 },
      sepia: { sepia: 1, s: -20, f: 10 },
    };

    const mk = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
    const clone = x => JSON.parse(JSON.stringify(x));
    const nextFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 16)));
    const set = (id, fn) => { $(id).onclick = fn; };

    /* ---------- colour pipeline (works at any size: preview and full-size export share it) ---------- */
    function params(adj, filter, str) {
      const p = PRESETS[filter] || {}, k = str / 100;
      const g = key => (adj[key] || 0) + (p[key] || 0) * k;
      return { b: clamp(g('b'), -100, 100), c: clamp(g('c'), -100, 100), s: clamp(g('s'), -100, 100), w: clamp(g('w'), -100, 100),
               f: clamp(g('f'), 0, 100), sh: clamp(g('sh'), 0, 100), v: clamp(g('v'), -100, 100), sepia: (p.sepia || 0) * k };
    }
    const effective = () => params(ed.adj, ed.filter, ed.fstr);

    function adjustPixels(ctx, w, h, P) {
      if (!P.b && !P.c && !P.s && !P.w && !P.f && !P.sepia && !P.v && !P.sh) return;
      const img = ctx.getImageData(0, 0, w, h), d = img.data;
      const lut = new Uint8ClampedArray(256), gam = Math.pow(2, -P.b / 60), cf = P.c >= 0 ? 1 + P.c / 80 : 1 + P.c / 100;
      for (let i = 0; i < 256; i++) lut[i] = (255 * Math.pow(i / 255, gam) - 128) * cf + 128;
      const sat = 1 + P.s / 100, wm = P.w * 0.35, fd = P.f / 100, sp = P.sepia, vg = P.v / 100;
      const cx = w / 2, cy = h / 2, inv = 1 / (cx * cx + cy * cy);
      const doLut = P.b || P.c, doSat = P.s !== 0;
      if (doLut || doSat || wm || fd || sp || vg) {
        for (let y = 0, i = 0; y < h; y++) {
          const dy = y - cy, dy2 = dy * dy;
          for (let x = 0; x < w; x++, i += 4) {
            let r = d[i], g = d[i + 1], b = d[i + 2];
            if (doLut) { r = lut[r]; g = lut[g]; b = lut[b]; }
            if (wm) { r += wm; b -= wm; }
            if (doSat) { const l = .299 * r + .587 * g + .114 * b; r = l + (r - l) * sat; g = l + (g - l) * sat; b = l + (b - l) * sat; }
            if (fd) { const k = 1 - fd * .25, o = fd * 34; r = r * k + o; g = g * k + o; b = b * k + o; }
            if (sp) {
              const tr = .393 * r + .769 * g + .189 * b, tg = .349 * r + .686 * g + .168 * b, tb = .272 * r + .534 * g + .131 * b;
              r += (tr - r) * sp; g += (tg - g) * sp; b += (tb - b) * sp;
            }
            if (vg) { const dx = x - cx, f = 1 - vg * (dx * dx + dy2) * inv * .85; r *= f; g *= f; b *= f; }
            d[i] = r; d[i + 1] = g; d[i + 2] = b;
          }
        }
      }
      if (P.sh > 0 && w > 2 && h > 2) {   // sharpen with a rolling 3-row window (no full copy of the image)
        const k = P.sh / 100 * 0.9, rl = w * 4;
        let prev = new Uint8ClampedArray(d.subarray(0, rl)), cur = new Uint8ClampedArray(rl);
        for (let y = 1; y < h - 1; y++) {
          cur.set(d.subarray(y * rl, (y + 1) * rl));
          const row = y * rl, nxt = row + rl;
          for (let x = 4; x < rl - 4; x += 4) {
            for (let c = 0; c < 3; c++) {
              const j = x + c;
              d[row + j] = cur[j] * (1 + 4 * k) - k * (cur[j - 4] + cur[j + 4] + prev[j] + d[nxt + j]);
            }
          }
          const t = prev; prev = cur; cur = t;
        }
      }
      ctx.putImageData(img, 0, 0);
    }

    /* ---------- geometry helpers ---------- */
    let tmpFrame = null;
    // Straightened view of a bitmap: same size, rotated by `angle` and scaled just enough to hide the corners.
    function frameOf(src, angle, fresh) {
      if (!angle) return src;
      const w = src.width, h = src.height, a = angle * Math.PI / 180;
      const s = Math.cos(Math.abs(a)) + Math.sin(Math.abs(a)) * Math.max(w / h, h / w);
      let c;
      if (fresh) c = mk(w, h);
      else { if (!tmpFrame) tmpFrame = mk(w, h); if (tmpFrame.width !== w || tmpFrame.height !== h) { tmpFrame.width = w; tmpFrame.height = h; } c = tmpFrame; }
      const x = c.getContext('2d'); x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, w, h);
      x.imageSmoothingQuality = 'high';
      x.translate(w / 2, h / 2); x.rotate(a); x.scale(s, s); x.drawImage(src, -w / 2, -h / 2);
      return c;
    }
    // Full-size bitmap with straightening and drawings baked in (colour edits stay live). Never mutates ed.base.
    function bakeFrame() {
      let f = frameOf(ed.base, ed.angle, true);
      if (ed.ann.length) {
        if (f === ed.base) { const c = mk(f.width, f.height); c.getContext('2d').drawImage(f, 0, 0); f = c; }
        drawAnn(f.getContext('2d'), f.width, f.height, ed.ann, false);
      }
      return f;
    }
    function buildProxy() {
      const b = ed.base, k = Math.min(1, PROXY / Math.max(b.width, b.height));
      if (k >= 1) ed.proxy = b;
      else { const p = mk(Math.round(b.width * k), Math.round(b.height * k)), x = p.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(b, 0, 0, p.width, p.height); ed.proxy = p; }
      ed.thumbsFor = null;
    }
    function commitBase(canvas) {   // a geometry edit produced a new bitmap
      ed.base = canvas; ed.angle = 0; ed.ann = []; ed.sel = -1;
      buildProxy(); ed.crop = { x: 0, y: 0, w: 1, h: 1 }; ed.ratio = null;
      syncControls(); render(); pushHist();
    }
    function rotate90(dir) {
      const s = bakeFrame(), o = mk(s.height, s.width), x = o.getContext('2d');
      x.translate(o.width / 2, o.height / 2); x.rotate(dir * Math.PI / 2); x.drawImage(s, -s.width / 2, -s.height / 2);
      commitBase(o);
    }
    function flip(horizontal) {
      const s = bakeFrame(), o = mk(s.width, s.height), x = o.getContext('2d');
      if (horizontal) { x.translate(o.width, 0); x.scale(-1, 1); } else { x.translate(0, o.height); x.scale(1, -1); }
      x.drawImage(s, 0, 0);
      commitBase(o);
    }
    const cropPending = () => ed.crop.w < .995 || ed.crop.h < .995;
    function applyCrop() {
      if (!cropPending()) return false;
      const s = bakeFrame(), c = ed.crop;
      const sx = Math.round(c.x * s.width), sy = Math.round(c.y * s.height);
      const sw = Math.max(1, Math.min(s.width - sx, Math.round(c.w * s.width))), sh = Math.max(1, Math.min(s.height - sy, Math.round(c.h * s.height)));
      const o = mk(sw, sh); o.getContext('2d').drawImage(s, sx, sy, sw, sh, 0, 0, sw, sh);
      commitBase(o);
      return true;
    }

    /* ---------- drawings + text (stored as fractions of the picture, so they scale with it) ---------- */
    function drawAnn(ctx, w, h, list, preview) {
      const m = Math.min(w, h);
      list.forEach((o, i) => {
        if (o.k === 's') {
          const p = o.pts; if (!p.length) return;
          ctx.save(); ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = o.c;
          ctx.globalAlpha = o.hl ? .4 : 1; ctx.lineWidth = Math.max(1, o.w / 300 * m * (o.hl ? 2.6 : 1));
          ctx.beginPath(); ctx.moveTo(p[0][0] * w, p[0][1] * h);
          if (p.length === 1) ctx.lineTo(p[0][0] * w + .01, p[0][1] * h);
          for (let j = 1; j < p.length - 1; j++) ctx.quadraticCurveTo(p[j][0] * w, p[j][1] * h, (p[j][0] + p[j + 1][0]) / 2 * w, (p[j][1] + p[j + 1][1]) / 2 * h);
          if (p.length > 1) ctx.lineTo(p[p.length - 1][0] * w, p[p.length - 1][1] * h);
          ctx.stroke(); ctx.restore();
        } else if (o.k === 't') {
          const px = Math.max(6, o.z / 100 * m), lh = px * 1.2, lines = String(o.t).split('\n');
          ctx.save(); ctx.font = `700 ${px}px "Roboto Flex", Roboto, system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          let tw = 0; for (const ln of lines) tw = Math.max(tw, ctx.measureText(ln).width);
          const th = lines.length * lh, cx = o.x * w, cy = o.y * h, pad = px * .3;
          if (o.bg) {
            const lum = parseInt(o.c.slice(1, 3), 16) * .299 + parseInt(o.c.slice(3, 5), 16) * .587 + parseInt(o.c.slice(5, 7), 16) * .114;
            ctx.fillStyle = lum > 150 ? 'rgba(0,0,0,.55)' : 'rgba(255,255,255,.7)';
            ctx.beginPath();
            if (ctx.roundRect) ctx.roundRect(cx - tw / 2 - pad, cy - th / 2 - pad * .5, tw + pad * 2, th + pad, px * .25);
            else ctx.rect(cx - tw / 2 - pad, cy - th / 2 - pad * .5, tw + pad * 2, th + pad);
            ctx.fill();
          }
          ctx.fillStyle = o.c;
          lines.forEach((ln, j) => ctx.fillText(ln, cx, cy - th / 2 + lh * (j + .5)));
          o.bb = [(cx - tw / 2 - pad) / w, (cy - th / 2 - pad) / h, (cx + tw / 2 + pad) / w, (cy + th / 2 + pad) / h];
          if (preview && i === ed.sel) {
            ctx.strokeStyle = '#fff'; ctx.lineWidth = Math.max(2, w / 450); ctx.setLineDash([ctx.lineWidth * 3, ctx.lineWidth * 2]);
            ctx.strokeRect(o.bb[0] * w, o.bb[1] * h, (o.bb[2] - o.bb[0]) * w, (o.bb[3] - o.bb[1]) * h);
          }
          ctx.restore();
        }
      });
    }

    /* ---------- rendering ---------- */
    function renderNow() {
      if (!ed.proxy) return;
      const src = frameOf(ed.proxy, ed.angle), w = src.width, h = src.height;
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; fitFrame(); }
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, w, h); ctx.drawImage(src, 0, 0);
      adjustPixels(ctx, w, h, effective());
      drawAnn(ctx, w, h, ed.ann, true);
    }
    function render() { if (ed.raf) return; ed.raf = requestAnimationFrame(() => { ed.raf = 0; renderNow(); }); }

    function fitFrame() {
      if (!cv.width || !ed.open) return;
      const pad = 22, W = stageEl.clientWidth - pad * 2, H = stageEl.clientHeight - pad * 2;
      if (W <= 0 || H <= 0) return;
      const k = Math.min(W / cv.width, H / cv.height);
      ed.cw = Math.max(1, Math.floor(cv.width * k)); ed.ch = Math.max(1, Math.floor(cv.height * k));
      frame.style.width = cv.style.width = ed.cw + 'px'; frame.style.height = cv.style.height = ed.ch + 'px';
      layoutCrop();
    }
    new ResizeObserver(fitFrame).observe(stageEl);

    /* ---------- history ---------- */
    const snap = () => ({ base: ed.base, angle: ed.angle, adj: { ...ed.adj }, filter: ed.filter, fstr: ed.fstr, ann: clone(ed.ann) });
    function pushHist() {
      ed.hist.length = ed.hi + 1; ed.hist.push(snap());
      if (ed.hist.length > 40) ed.hist.shift();
      ed.hi = ed.hist.length - 1; histUI();
    }
    function restore(s) {
      const changed = s.base !== ed.base;
      ed.base = s.base; ed.angle = s.angle; ed.adj = { ...s.adj }; ed.filter = s.filter; ed.fstr = s.fstr; ed.ann = clone(s.ann); ed.sel = -1;
      if (changed) { buildProxy(); ed.crop = { x: 0, y: 0, w: 1, h: 1 }; }
      syncControls(); render(); histUI();
    }
    const undo = () => { if (ed.hi > 0) restore(ed.hist[--ed.hi]); };
    const redo = () => { if (ed.hi < ed.hist.length - 1) restore(ed.hist[++ed.hi]); };
    const isDirty = () => ed.open && !ed.saved && (ed.hi > 0 || (ed.tab === 'crop' && cropPending()));
    function histUI() {
      $('edUndo').disabled = ed.hi <= 0; $('edRedo').disabled = ed.hi >= ed.hist.length - 1;
      $('edSave').disabled = ed.busy || !ed.base;
    }
    set('edUndo', undo); set('edRedo', redo);

    /* ---------- controls ---------- */
    const adjOut = () => { const v = ed.adj[ed.adjKey]; $('adjVal').textContent = v > 0 && ed.adjKey !== 'f' && ed.adjKey !== 'sh' ? '+' + v : v; };
    function syncControls() {
      const spec = ADJ.find(a => a[0] === ed.adjKey);
      $('adjName').textContent = spec[1]; $('adjRange').min = spec[2]; $('adjRange').max = spec[3]; $('adjRange').value = ed.adj[ed.adjKey]; adjOut();
      $('adjChips').querySelectorAll('button[data-k]').forEach(b => {
        b.classList.toggle('on', b.dataset.k === ed.adjKey); b.classList.toggle('dot', !!ed.adj[b.dataset.k]);
      });
      $('straight').value = ed.angle; $('straightV').textContent = ed.angle + '°';
      $('filStr').value = ed.fstr; $('filStrV').textContent = ed.fstr;
      $('filRow').querySelectorAll('.fil').forEach(b => b.classList.toggle('on', b.dataset.f === ed.filter));
      $('cropApply').hidden = !cropPending();
      syncText();
    }

    // Adjust
    const chips = $('adjChips');
    for (const [k, name] of ADJ) { const b = document.createElement('button'); b.dataset.k = k; b.textContent = name; b.onclick = () => { ed.adjKey = k; syncControls(); }; chips.append(b); }
    { const b = document.createElement('button'); b.textContent = 'Reset'; b.onclick = () => { ed.adj = { ...ZERO }; ed.filter = 'none'; syncControls(); render(); pushHist(); }; chips.append(b); }
    $('adjRange').addEventListener('input', e => { ed.adj[ed.adjKey] = +e.target.value; adjOut(); const b = chips.querySelector(`[data-k="${ed.adjKey}"]`); if (b) b.classList.toggle('dot', !!ed.adj[ed.adjKey]); render(); });
    $('adjRange').addEventListener('change', pushHist);

    // Filters
    function buildThumbs() {
      if (!ed.proxy || ed.thumbsFor === ed.proxy) return;
      ed.thumbsFor = ed.proxy;
      const row = $('filRow'), S = 144, src = ed.proxy; row.innerHTML = '';
      for (const [key, name] of FILTERS) {
        const c = mk(S, S), x = c.getContext('2d', { willReadFrequently: true });
        const k = Math.max(S / src.width, S / src.height), dw = src.width * k, dh = src.height * k;
        x.imageSmoothingQuality = 'high'; x.drawImage(src, (S - dw) / 2, (S - dh) / 2, dw, dh);
        adjustPixels(x, S, S, params(ZERO, key, 100));
        const b = document.createElement('button'); b.className = 'fil' + (key === ed.filter ? ' on' : ''); b.dataset.f = key; b.append(c, name);
        b.onclick = () => { ed.filter = key; syncControls(); render(); pushHist(); };
        row.append(b);
      }
    }
    $('filStr').addEventListener('input', e => { ed.fstr = +e.target.value; $('filStrV').textContent = ed.fstr; render(); });
    $('filStr').addEventListener('change', pushHist);

    // Crop / rotate / straighten
    const fpx = () => ({ W: ed.cw, H: ed.ch });
    function layoutCrop() {
      const c = ed.crop;
      cropEl.style.left = c.x * ed.cw + 'px'; cropEl.style.top = c.y * ed.ch + 'px';
      cropEl.style.width = c.w * ed.cw + 'px'; cropEl.style.height = c.h * ed.ch + 'px';
      $('cropApply').hidden = !cropPending();
    }
    function setRatio(r, key) {
      ed.ratio = r;
      if (r) {
        const { W, H } = fpx(), w = Math.min(W, H * r), h = w / r;
        ed.crop = { x: (W - w) / 2 / W, y: (H - h) / 2 / H, w: w / W, h: h / H };
      } else if (key === 'free' && !cropPending()) ed.crop = { x: 0, y: 0, w: 1, h: 1 };
      $('cropRatios').querySelectorAll('button[data-r]').forEach(b => b.classList.toggle('on', b.dataset.r === key));
      layoutCrop();
    }
    $('cropRatios').addEventListener('click', e => {
      const b = e.target.closest('button[data-r]'); if (!b) return;
      const v = b.dataset.r;
      setRatio(v === 'free' ? null : v === 'orig' ? cv.width / cv.height : +v, v);
    });
    set('cropApply', () => { applyCrop(); $('cropRatios').querySelectorAll('button[data-r]').forEach(b => b.classList.toggle('on', b.dataset.r === 'free')); });
    set('rotL', () => rotate90(-1)); set('rotR', () => rotate90(1));
    set('flipH', () => flip(true)); set('flipV', () => flip(false));
    $('straight').addEventListener('input', e => { ed.angle = +e.target.value; $('straightV').textContent = ed.angle + '°'; render(); });
    $('straight').addEventListener('change', pushHist);

    let cd = null;
    function cropDrag(hd, dx, dy) {
      const { W, H } = fpx(), c = cd.s, MIN = 40;
      if (hd === 'move') { ed.crop = { x: clamp(c.x + dx, 0, W - c.w) / W, y: clamp(c.y + dy, 0, H - c.h) / H, w: c.w / W, h: c.h / H }; return; }
      const hasW = hd.includes('w'), hasE = hd.includes('e'), hasN = hd.includes('n'), hasS = hd.includes('s');
      let x1 = c.x, x2 = c.x + c.w, y1 = c.y, y2 = c.y + c.h;
      if (!ed.ratio) {
        if (hasW) x1 = clamp(c.x + dx, 0, x2 - MIN);
        if (hasE) x2 = clamp(x2 + dx, x1 + MIN, W);
        if (hasN) y1 = clamp(c.y + dy, 0, y2 - MIN);
        if (hasS) y2 = clamp(y2 + dy, y1 + MIN, H);
      } else {
        const r = ed.ratio, cx = c.x + c.w / 2, cy = c.y + c.h / 2;
        if (hd === 'n' || hd === 's') {                         // height leads, width follows around the centre
          const maxH = Math.min(hd === 'n' ? c.y + c.h : H - c.y, 2 * Math.min(cx, W - cx) / r);
          const nh = clamp(hd === 'n' ? c.h - dy : c.h + dy, MIN, Math.max(MIN, maxH)), nw = nh * r;
          x1 = cx - nw / 2; x2 = cx + nw / 2;
          if (hd === 'n') { y2 = c.y + c.h; y1 = y2 - nh; } else { y1 = c.y; y2 = y1 + nh; }
        } else {                                                // width leads, height follows
          const ax = hasW ? c.x + c.w : c.x, maxWh = hasW ? ax : W - ax;
          const maxH = hasN ? c.y + c.h : hasS ? H - c.y : 2 * Math.min(cy, H - cy);
          const nw = clamp(hasW ? c.w - dx : c.w + dx, MIN, Math.max(MIN, Math.min(maxWh, maxH * r))), nh = nw / r;
          if (hasW) { x2 = ax; x1 = x2 - nw; } else { x1 = ax; x2 = x1 + nw; }
          if (hasN) { y2 = c.y + c.h; y1 = y2 - nh; } else if (hasS) { y1 = c.y; y2 = y1 + nh; } else { y1 = cy - nh / 2; y2 = cy + nh / 2; }
        }
      }
      ed.crop = { x: x1 / W, y: y1 / H, w: (x2 - x1) / W, h: (y2 - y1) / H };
    }
    cropEl.addEventListener('pointerdown', e => {
      e.preventDefault(); cropEl.setPointerCapture(e.pointerId);
      const hnd = e.target.closest('i'), { W, H } = fpx(), c = ed.crop;
      cd = { id: e.pointerId, h: hnd ? hnd.className : 'move', x: e.clientX, y: e.clientY, s: { x: c.x * W, y: c.y * H, w: c.w * W, h: c.h * H } };
    });
    cropEl.addEventListener('pointermove', e => {
      if (!cd || e.pointerId !== cd.id) return;
      cropDrag(cd.h, e.clientX - cd.x, e.clientY - cd.y); layoutCrop();
    });
    ['pointerup', 'pointercancel'].forEach(t => cropEl.addEventListener(t, e => { if (cd && e.pointerId === cd.id) cd = null; }));

    // Draw
    function swatches(boxId, get, put) {
      const box = $(boxId);
      for (const c of COLORS) {
        const b = document.createElement('button'); b.style.background = c; b.dataset.c = c; b.setAttribute('aria-label', c);
        b.onclick = () => { put(c); paintSwatches(boxId, c); }; box.append(b);
      }
      paintSwatches(boxId, get());
    }
    const paintSwatches = (boxId, cur) => $(boxId).querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.c === cur));
    swatches('drawColors', () => ed.color, c => { ed.color = c; });
    $('drawTools').addEventListener('click', e => {
      const b = e.target.closest('button[data-t]'); if (!b) return; ed.tool = b.dataset.t;
      $('drawTools').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
    });
    $('drawSize').addEventListener('input', e => { ed.size = +e.target.value; $('drawSizeV').textContent = ed.size; });

    const fpos = e => { const r = cv.getBoundingClientRect(); return [clamp((e.clientX - r.left) / r.width, 0, 1), clamp((e.clientY - r.top) / r.height, 0, 1)]; };
    let stroke = null, tdrag = null;
    frame.addEventListener('pointerdown', e => {
      if (e.target.closest('.crop') || !ed.base || ed.busy) return;
      if (ed.tab === 'draw' && !stroke) {
        frame.setPointerCapture(e.pointerId);
        stroke = { k: 's', c: ed.color, w: ed.size, hl: ed.tool === 'hl', pts: [fpos(e)], id: e.pointerId };
        ed.ann.push(stroke); render();
      } else if (ed.tab === 'text' && !tdrag) {
        const p = fpos(e); let hit = -1;
        for (let i = ed.ann.length - 1; i >= 0; i--) { const o = ed.ann[i]; if (o.k === 't' && o.bb && p[0] >= o.bb[0] && p[0] <= o.bb[2] && p[1] >= o.bb[1] && p[1] <= o.bb[3]) { hit = i; break; } }
        const was = hit >= 0 && hit === ed.sel;
        ed.sel = hit; syncText(); render();
        if (hit < 0) return;
        frame.setPointerCapture(e.pointerId);
        const o = ed.ann[hit]; tdrag = { id: e.pointerId, sx: p[0], sy: p[1], ox: o.x, oy: o.y, moved: false, was };
      }
    });
    frame.addEventListener('pointermove', e => {
      if (stroke && e.pointerId === stroke.id) {
        const p = fpos(e), l = stroke.pts[stroke.pts.length - 1];
        if (Math.hypot((p[0] - l[0]) * ed.cw, (p[1] - l[1]) * ed.ch) > 1.5) { stroke.pts.push(p); render(); }
      } else if (tdrag && e.pointerId === tdrag.id) {
        const p = fpos(e), o = ed.ann[ed.sel]; if (!o) return;
        if (Math.hypot((p[0] - tdrag.sx) * ed.cw, (p[1] - tdrag.sy) * ed.ch) > 4) tdrag.moved = true;
        if (tdrag.moved) { o.x = clamp(tdrag.ox + p[0] - tdrag.sx, 0, 1); o.y = clamp(tdrag.oy + p[1] - tdrag.sy, 0, 1); render(); }
      }
    });
    const endPtr = e => {
      if (stroke && e.pointerId === stroke.id) { delete stroke.id; stroke = null; pushHist(); }
      else if (tdrag && e.pointerId === tdrag.id) {
        const t = tdrag; tdrag = null;
        if (t.moved) pushHist(); else if (t.was) editText();
      }
    };
    frame.addEventListener('pointerup', endPtr); frame.addEventListener('pointercancel', endPtr);

    // Text
    swatches('textColors', () => ed.tcolor, c => { ed.tcolor = c; const o = ed.ann[ed.sel]; if (o && o.k === 't') { o.c = c; render(); pushHist(); } });
    function syncText() {
      const o = ed.ann[ed.sel], on = !!(o && o.k === 't');
      $('txEdit').disabled = $('txDel').disabled = !on;
      if (on) { ed.tcolor = o.c; ed.tsize = o.z; ed.tbg = !!o.bg; }
      paintSwatches('textColors', ed.tcolor);
      $('txSize').value = ed.tsize; $('txSizeV').textContent = ed.tsize; $('txBg').classList.toggle('on', ed.tbg);
    }
    set('txAdd', async () => {
      const t = await promptDialog({ title: 'Add text', multiline: true, okLabel: 'Add', placeholder: 'Type something' });
      if (!t) return;
      ed.ann.push({ k: 't', t, x: .5, y: .5, z: ed.tsize, c: ed.tcolor, bg: ed.tbg }); ed.sel = ed.ann.length - 1;
      syncText(); render(); pushHist();
    });
    async function editText() {
      const o = ed.ann[ed.sel]; if (!o || o.k !== 't') return;
      const t = await promptDialog({ title: 'Edit text', value: o.t, multiline: true });
      if (t === null) return;
      if (!t) return;
      o.t = t; render(); pushHist();
    }
    set('txEdit', editText);
    set('txDel', () => { if (!ed.ann[ed.sel]) return; ed.ann.splice(ed.sel, 1); ed.sel = -1; syncText(); render(); pushHist(); });
    set('txBg', () => { ed.tbg = !ed.tbg; const o = ed.ann[ed.sel]; if (o && o.k === 't') { o.bg = ed.tbg; render(); pushHist(); } syncText(); });
    $('txSize').addEventListener('input', e => { ed.tsize = +e.target.value; $('txSizeV').textContent = ed.tsize; const o = ed.ann[ed.sel]; if (o && o.k === 't') { o.z = ed.tsize; render(); } });
    $('txSize').addEventListener('change', () => { const o = ed.ann[ed.sel]; if (o && o.k === 't') pushHist(); });

    /* ---------- tabs ---------- */
    function setTab(t) {
      if (t !== ed.tab && ed.tab === 'crop') applyCrop();
      ed.tab = t;
      ED.querySelectorAll('.ed-tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
      $('pnCrop').hidden = t !== 'crop'; $('pnAdj').hidden = t !== 'adjust'; $('pnFil').hidden = t !== 'filters';
      $('pnDraw').hidden = t !== 'draw'; $('pnText').hidden = t !== 'text';
      cropEl.hidden = t !== 'crop';
      frame.style.cursor = t === 'draw' ? 'crosshair' : '';
      if (t !== 'text' && ed.sel >= 0) { ed.sel = -1; render(); }
      if (t === 'filters') buildThumbs();
      if (t === 'crop') layoutCrop();
      syncControls();
      requestAnimationFrame(fitFrame);
    }
    ED.querySelector('.ed-tabs').addEventListener('click', e => { const b = e.target.closest('button[data-tab]'); if (b) setTab(b.dataset.tab); });

    /* ---------- open / close / save ---------- */
    function busy(msg) { ed.busy = !!msg; $('edBusy').hidden = !msg; if (msg) $('edBusyT').textContent = msg; histUI(); }
    function loadImg(blob) {
      return new Promise((res, rej) => {
        const u = URL.createObjectURL(blob), i = new Image();
        i.onload = () => { URL.revokeObjectURL(u); res(i); };
        i.onerror = () => { URL.revokeObjectURL(u); rej(new Error('image')); };
        i.src = u;
      });
    }
    function closeNow() {
      ed.token++; ed.open = false; ED.hidden = true; ed.base = ed.proxy = ed.thumbsFor = null; ed.hist = []; ed.hi = -1; ed.ann = []; ed.sel = -1;
      tmpFrame = null; cv.width = cv.height = 1; $('filRow').innerHTML = ''; busy('');
    }
    async function openEditor(it) {
      if (!it || ed.open) return;
      stopSlides(); closeInfo();
      const token = ++ed.token;
      Object.assign(ed, { open: true, saved: false, id: it.id, base: null, proxy: null, thumbsFor: null, angle: 0, adj: { ...ZERO }, filter: 'none', fstr: 100,
        ann: [], sel: -1, hist: [], hi: -1, ratio: null, crop: { x: 0, y: 0, w: 1, h: 1 }, adjKey: 'b' });
      ED.hidden = false; history.pushState({ ed: 1 }, '');
      $('cropRatios').querySelectorAll('button[data-r]').forEach(b => b.classList.toggle('on', b.dataset.r === 'free'));
      setTab('adjust'); histUI(); busy('Opening photo…');
      try {
        const r = await api(V.fullUrl ? V.fullUrl(it.id) : `/vault/img/${it.id}/full`);
        if (!r.ok) throw new Error('load');
        const img = await loadImg(await r.blob());
        if (token !== ed.token) return;
        const k = Math.min(1, MAX_EDIT / Math.max(img.naturalWidth, img.naturalHeight));
        const base = mk(Math.max(1, Math.round(img.naturalWidth * k)), Math.max(1, Math.round(img.naturalHeight * k)));
        const bx = base.getContext('2d'); bx.imageSmoothingQuality = 'high'; bx.drawImage(img, 0, 0, base.width, base.height);
        ed.base = base; buildProxy(); syncControls(); pushHist(); renderNow(); fitFrame(); busy('');
      } catch (_) {
        if (token === ed.token) { toast('Could not open this photo for editing.'); ed.saved = true; history.back(); }
      }
    }

    function requestClose() {
      if (!ed.open) return;
      if (!isDirty()) { history.back(); return; }
      confirmDialog('Discard your edits?', 'This photo has changes that haven\u2019t been saved.', 'Discard').then(ok => { if (ok) { ed.saved = true; history.back(); } });
    }
    set('edClose', requestClose);
    // the vault calls this on every popstate (phone Back button / swipe): true = the editor handled it
    const editorPop = () => {
      if (!ed.open) return false;
      if (!isDirty()) { closeNow(); return true; }
      confirmDialog('Discard your edits?', 'This photo has changes that haven\u2019t been saved.', 'Discard')
        .then(ok => { if (ok) closeNow(); else history.pushState({ ed: 1 }, ''); });
      return true;
    };

    async function exportBlob() {
      const src = frameOf(ed.base, ed.angle, true), w = src.width, h = src.height;
      const out = mk(w, h), ctx = out.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); ctx.drawImage(src, 0, 0);
      adjustPixels(ctx, w, h, effective());
      drawAnn(ctx, w, h, ed.ann, false);
      return new Promise((res, rej) => out.toBlob(b => b ? res(b) : rej(new Error('encode')), 'image/jpeg', 0.92));
    }
    async function saveCopy() {
      if (ed.busy || !ed.base) return;
      applyCrop();
      if (ed.hi <= 0) { toast('Make a change first, then save.'); return; }
      busy('Saving a copy…'); await nextFrame();
      try {
        const blob = await exportBlob();
        busy('Uploading to Telegram…');
        const fd = new FormData(); fd.append('file', blob, 'edited.jpg'); fd.append('source_id', ed.id);
        const d = await (await api('/vault/api/edit/save', { method: 'POST', headers: { 'X-Vault': '1' }, body: fd })).json();
        if (!d.ok) throw new Error(d.error || 'Upload failed.');
        V.markRefresh(); ed.saved = true; busy('');
        toast('Saved a copy to your vault'); history.back();
      } catch (e) {
        busy(''); toast(e && e.message && e.message !== 'signed out' ? e.message : 'Could not save the copy.');
      }
    }
    set('edSave', saveCopy);

    document.addEventListener('keydown', e => {
      if (!ed.open || document.querySelector('dialog[open]')) return;
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === 'Escape') requestClose();
      else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
      else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
    });
    window.VaultEditor = { open: openEditor, pop: editorPop, isOpen: () => ed.open };
  })();
})();
