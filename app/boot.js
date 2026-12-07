/* Starts the in-browser backend for the ChessBook Studio web app.
   Loaded before the interface; the service worker routes /api calls here. */
(function () {
  const splash = document.createElement('div');
  splash.id = 'cbs-splash';
  splash.innerHTML = '<img src="app/icon-192.png" alt=""><h1>ChessBook Studio</h1><p id="cbs-status">Starting…</p>' +
    '<div class="bar"><div></div></div><small id="cbs-note"></small>';
  const showSplash = () => document.body.appendChild(splash);
  if (document.body) showSplash(); else document.addEventListener('DOMContentLoaded', showSplash);
  const setStatus = (t) => { const el = document.getElementById('cbs-status'); if (el) el.textContent = t; else splash.querySelector('p').textContent = t; };
  const setNote = (t) => { const el = splash.querySelector('small'); el.textContent = t; };
  const fail = (t) => { splash.classList.add('error'); setStatus('Could not start'); setNote(t); };

  if (!('serviceWorker' in navigator)) { fail('This browser does not support offline web apps.'); return; }

  async function ensureIsolated() {
    const reg = await navigator.serviceWorker.register('sw.js');
    if (navigator.serviceWorker.controller && self.crossOriginIsolated) return true;
    const tries = Number(sessionStorage.getItem('cbs-reload') || 0);
    if (tries >= 3) {
      fail('Your browser blocked the shared memory this app needs. Update iOS/Safari and try again.');
      return false;
    }
    sessionStorage.setItem('cbs-reload', String(tries + 1));
    setStatus('Installing…');
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((r) => { navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }); setTimeout(r, 3000); });
    }
    location.reload();
    return false;
  }

  const pending = [];
  let backend = null, ready = false;
  const waiting = new Map();
  let nextId = 0;

  function sendToBackend(req, port) {
    const id = ++nextId;
    waiting.set(id, port);
    const transfer = req.body ? [req.body] : [];
    backend.postMessage({ type: 'request', id, req }, transfer);
  }

  navigator.serviceWorker.addEventListener('message', (ev) => {
    if (!ev.data || ev.data.type !== 'api') return;
    const port = ev.ports[0];
    if (ready) sendToBackend(ev.data.req, port); else pending.push([ev.data.req, port]);
  });

  function start() {
    sessionStorage.removeItem('cbs-reload');
    const sab = new SharedArrayBuffer(32 * 1024 * 1024);
    const ch = new MessageChannel();
    const ortWorker = new Worker('app/ort-worker.js');
    ortWorker.postMessage({ type: 'boot', sab, port: ch.port2, preload: true }, [ch.port2]);
    backend = new Worker('app/backend-worker.js');
    backend.onmessage = (ev) => {
      const m = ev.data;
      if (m.type === 'status') setStatus(m.text);
      else if (m.type === 'ready') {
        ready = true;
        splash.classList.add('done');
        setTimeout(() => splash.remove(), 400);
        for (const [req, port] of pending.splice(0)) sendToBackend(req, port);
      } else if (m.type === 'response') {
        const port = waiting.get(m.id);
        waiting.delete(m.id);
        if (port) port.postMessage({ status: m.status, headers: m.headers, body: m.body }, [m.body]);
      } else if (m.type === 'error') fail(m.text);
    };
    backend.onerror = (e) => fail(String(e.message || e));
    backend.postMessage({ type: 'boot', sab, port: ch.port1 }, [ch.port1]);
    // Load the original interface (after the engine socket replacement).
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = 'assets/index-DNYT2zrk.css';
    document.head.appendChild(css);
    const s = document.createElement('script');
    s.type = 'module'; s.src = 'app/main.js';
    document.head.appendChild(s);
    setNote(localStorage.getItem('cbs-installed') ? '' : 'First start downloads about 110 MB, after that it works offline.');
    localStorage.setItem('cbs-installed', '1');
  }

  ensureIsolated().then((ok) => { if (ok) start(); }, (e) => fail(String(e && e.message || e)));
})();
