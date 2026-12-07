/* Runs the board-recognition ONNX models with onnxruntime-web and answers the
   Python worker through a SharedArrayBuffer (so Python can wait synchronously). */
importScripts('../ort/ort.wasm.min.js');

ort.env.wasm.wasmPaths = new URL('../ort/', location.href).href;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)) : 1;
ort.env.wasm.proxy = false;

const sessions = {};
let ctrl, shared, u8;
const META_OFFSET = 16;
const DATA_OFFSET = 1 << 16;

function reply(meta) {
  const bytes = new TextEncoder().encode(JSON.stringify(meta));
  u8.set(bytes, META_OFFSET);
  ctrl[1] = bytes.length;
  Atomics.store(ctrl, 0, 1);
  Atomics.notify(ctrl, 0);
}

async function getSession(model) {
  if (!sessions[model]) {
    sessions[model] = (async () => {
      const r = await fetch(new URL('../models/' + model, location.href));
      if (!r.ok) throw new Error('Model not found: ' + model);
      const buf = new Uint8Array(await r.arrayBuffer());
      return ort.InferenceSession.create(buf, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    })();
  }
  return sessions[model];
}

async function handle(m) {
  const s = await getSession(m.model);
  if (m.op === 'load') return { inputs: s.inputNames, outputs: s.outputNames };
  const feeds = { [m.input]: new ort.Tensor('float32', m.data, m.dims) };
  const res = await s.run(feeds);
  let offset = DATA_OFFSET;
  const outputs = [];
  for (const name of s.outputNames) {
    const t = res[name];
    const bytes = new Uint8Array(t.data.buffer, t.data.byteOffset, t.data.byteLength);
    if (offset + bytes.length > shared.byteLength) throw new Error('Output too large');
    u8.set(bytes, offset);
    outputs.push({ name, dims: Array.from(t.dims), offset, byteLength: bytes.length });
    offset += (bytes.length + 7) & ~7;
  }
  return { outputs };
}

let port;
onmessage = (ev) => {
  if (ev.data.type !== 'boot') return;
  shared = ev.data.sab;
  ctrl = new Int32Array(shared, 0, 4);
  u8 = new Uint8Array(shared);
  port = ev.data.port;
  port.onmessage = (e) => {
    handle(e.data).then(reply, (err) => reply({ error: String(err && err.message || err) }));
  };
  // Warm up the models in the background so the first scan is quicker.
  if (ev.data.preload) Promise.all(['locator.onnx', 'board.onnx'].map(getSession)).catch(() => {});
};
