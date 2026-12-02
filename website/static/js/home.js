/* Hidden entrance: tap the title 10 times quickly. The server makes a brand-new random vault address
   (a background request, so it never shows up in the browser history) and we go there. */
(() => {
  'use strict';
  const title = document.getElementById('title');
  if (!title) return;
  let n = 0, last = 0, busy = false;
  title.addEventListener('click', () => {
    const now = Date.now();
    n = now - last < 800 ? n + 1 : 1;
    last = now;
    if (n < 10 || busy) return;
    n = 0; busy = true;
    fetch('/vault/enter', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then(r => r.json())
      .then(d => { if (d && d.url) location.assign(d.url); else busy = false; }, () => { busy = false; });
  });
})();
