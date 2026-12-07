/* Runs the original ChessBook Studio Python backend in Pyodide.
   Talks to the page with postMessage and to the ONNX worker through a MessagePort,
   blocking on a SharedArrayBuffer so Python can call the models synchronously. */
importScripts('../pyodide-0.29.5/pyodide.js');

const PY_MODULES = ['main', 'engine_service', 'library_store', 'pgn_converter', 'runtime_paths',
  'setup_engines', 'setup_models', 'vision'];
const PYODIDE_PKGS = ['numpy', 'opencv-python', 'pillow', 'pydantic', 'pydantic-core', 'pymupdf',
  'sqlite3', 'ssl', 'requests', 'urllib3', 'certifi', 'idna', 'charset-normalizer',
  'typing-extensions', 'annotated-types', 'typing-inspection', 'sniffio', 'packaging'];
const WHEELS = ['fastapi-0.165.2-py3-none-any.whl', 'starlette-1.10.0-py3-none-any.whl',
  'anyio-4.16.0-py3-none-any.whl', 'annotated_doc-0.0.7-py3-none-any.whl',
  'opentelemetry_api-1.46.1-py3-none-any.whl', 'chess-1.11.2-py3-none-any.whl',
  'chessimg2pos-0.2.1-py3-none-any.whl', 'python_multipart-0.0.34-py3-none-any.whl'];

let py, handle, runJobs, ortPort, ctrl, shared;
const META_BYTES = 1 << 16;

function status(text) { postMessage({ type: 'status', text }); }

/* ---- synchronous bridge to the ONNX worker ---- */
function callOrt(msg, transfer) {
  Atomics.store(ctrl, 0, 0);
  ortPort.postMessage(msg, transfer || []);
  while (Atomics.wait(ctrl, 0, 0, 120000) === 'timed-out') {
    throw new Error('ONNX worker timed out');
  }
  const metaLen = ctrl[1];
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(shared, 16, metaLen).slice()));
  if (meta.error) throw new Error(meta.error);
  return meta;
}

self.ort_load_sync = (model) => py.toPy(callOrt({ op: 'load', model }));

self.ort_run_sync = (model, inputName, dimsProxy, arrProxy) => {
  const dims = Array.from(dimsProxy.toJs ? dimsProxy.toJs() : dimsProxy);
  const buf = arrProxy.getBuffer('f32');
  const data = buf.data.slice();
  buf.release();
  const meta = callOrt({ op: 'run', model, input: inputName, dims, data }, [data.buffer]);
  return meta.outputs.map((o) => ({
    name: o.name,
    dims: o.dims,
    data: new Uint8Array(shared, o.offset, o.byteLength).slice(),
  }));
};

/* ---- persistence ---- */
let syncTimer = null, syncing = false;
function persist() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    if (syncing) return persist();
    syncing = true;
    py.FS.syncfs(false, (err) => { syncing = false; if (err) console.warn('syncfs', err); });
  }, 400);
}

async function writeFile(path, url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Missing ${url}`);
  py.FS.writeFile(path, new Uint8Array(await r.arrayBuffer()));
}

async function boot(sab, port) {
  shared = sab;
  ctrl = new Int32Array(sab, 0, 4);
  ortPort = port;
  status('Starting Python…');
  py = await loadPyodide({ indexURL: new URL('../pyodide-0.29.5/', location.href).href });
  status('Loading PDF, vision and chess libraries…');
  // Slow or flaky connections can drop a download; Pyodide only logs that, so check and retry.
  const wanted = PYODIDE_PKGS.map((name) => ({ name, src: name }))
    .concat(WHEELS.map((w) => ({ name: w.split('-')[0].replace(/_/g, '-').toLowerCase(), src: new URL('../wheels/' + w, location.href).href })));
  const isLoaded = (n) => Object.keys(py.loadedPackages).some((k) => k.toLowerCase().replace(/_/g, '-') === n);
  let errors = [];
  for (let attempt = 1; attempt <= 4; attempt++) {
    const missing = wanted.filter((p) => !isLoaded(p.name));
    if (!missing.length) break;
    if (attempt > 1) status(`Retrying download (${missing.length} left, try ${attempt} of 4)…`);
    errors = [];
    await py.loadPackage(missing.map((p) => p.src), { messageCallback: () => {}, errorCallback: (m) => errors.push(m) });
  }
  const stillMissing = wanted.filter((p) => !isLoaded(p.name)).map((p) => p.name);
  if (stillMissing.length) {
    throw new Error('Could not download: ' + stillMissing.join(', ') +
      '. Check your internet connection and reopen the app.\n' + errors.join('\n'));
  }

  const FS = py.FS;
  for (const d of ['/app', '/app/py', '/app/_internal', '/app/_internal/models', '/app/_internal/models/v2',
    '/app/_internal/sample_data', '/app/engines', '/data']) {
    try { FS.mkdir(d); } catch (e) { /* exists */ }
  }
  FS.mount(py.FS.filesystems.IDBFS, {}, '/data');
  await new Promise((res, rej) => FS.syncfs(true, (e) => (e ? rej(e) : res())));

  status('Loading ChessBook Studio backend…');
  await Promise.all(PY_MODULES.map((m) => writeFile(`/app/py/${m}.pyc`, `../py/${m}.pyc`)));
  await writeFile('/app/py/bootstrap.py', '../py/bootstrap.py');
  await writeFile('/app/_internal/sample_data/sample_chess_book.pdf', '../py/sample_chess_book.pdf');
  // The real weights live in the ONNX worker; Python only checks that they exist.
  FS.writeFile('/app/_internal/models/v2/board.onnx', 'web');
  FS.writeFile('/app/_internal/models/v2/locator.onnx', 'web');
  FS.writeFile('/app/engines/stockfish', '#!/bin/sh\n');

  py.runPython('import sys; sys.path.insert(0, "/app/py")');
  const bs = py.pyimport('bootstrap');
  status('Loading chess diagram recognizer…');
  await bs.startup();
  handle = bs.handle;
  runJobs = bs.run_pending_jobs;
  persist();
  postMessage({ type: 'ready' });
}

/* ---- request queue: one request at a time, background jobs run between requests ---- */
const queue = [];
let busy = false;
async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const { id, req } = queue.shift();
    try {
      const r = await handle(req.method, req.path, req.query, py.toPy(req.headers), py.toPy(new Uint8Array(req.body || [])));
      const [statusCode, headers, body] = r;
      const bytes = new Uint8Array(body).slice();
      postMessage({ type: 'response', id, status: statusCode, headers, body: bytes.buffer }, [bytes.buffer]);
      if (req.method !== 'GET' && req.method !== 'HEAD') persist();
    } catch (e) {
      console.error(e);
      const body = new TextEncoder().encode(JSON.stringify({ detail: String(e && e.message || e) }));
      postMessage({ type: 'response', id, status: 500, headers: [['content-type', 'application/json']], body: body.buffer }, [body.buffer]);
    }
    if (!queue.length) {
      // Let the page receive the reply first, then run any started conversion job.
      await new Promise((r) => setTimeout(r, 30));
      if (!queue.length && runJobs()) persist();
    }
  }
  busy = false;
}

onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'boot') {
    boot(m.sab, m.port).catch((e) => { console.error(e); postMessage({ type: 'error', text: String(e && e.stack || e) }); });
  } else if (m.type === 'request') {
    queue.push(m);
    pump();
  }
};
