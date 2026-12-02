/* Sign-in and authenticator setup (vault and wallpapers share this). */
(() => {
  'use strict';
  const { postJSON, config, copy, $ } = UI;
  const cfg = config(), STATE = cfg.state, BASE = cfg.base;
  const form = $('form'), go = $('go'), err = $('err'), code = $('code'), key = $('key');
  if (!form) return;
  let busy = false;

  async function submit(e) {
    if (e) e.preventDefault();
    if (busy) return;
    let url, data;
    if (STATE === 'setup_key') {
      if (!key.value.trim()) { err.textContent = 'Enter the setup key.'; key.focus(); return; }
      url = BASE + '/setup/key'; data = { key: key.value };
    } else {
      const c = code.value.replace(/\D/g, '');
      if (c.length !== 6) { err.textContent = 'Enter all 6 digits.'; code.focus(); return; }
      url = STATE === 'login' ? BASE + '/login' : BASE + '/setup/confirm';
      data = { code: c };
    }
    busy = true; go.disabled = true; err.textContent = '';
    const label = go.textContent; go.textContent = 'Checking…';
    let res;
    try { res = await postJSON(url, data); } catch (_) { res = { error: 'Could not reach the server. Check your connection.' }; }
    if (res.ok) { location.reload(); return; }
    err.textContent = res.error || 'Something went wrong. Try again.';
    busy = false; go.disabled = false; go.textContent = label;
    if (code) {
      code.classList.remove('bad'); void code.offsetWidth; code.classList.add('bad');
      code.value = ''; code.focus();
    } else if (key) key.select();
  }

  form.addEventListener('submit', submit);
  if (code) {
    code.addEventListener('input', () => {
      code.classList.remove('bad');
      code.value = code.value.replace(/\D/g, '').slice(0, 6);
      if (code.value.length === 6) submit();
    });
    if (STATE === 'login') code.focus();
  }
  const cs = $('copySecret');
  if (cs) cs.onclick = () => copy($('secret').textContent.replace(/\s+/g, ''), 'Key copied');
})();
