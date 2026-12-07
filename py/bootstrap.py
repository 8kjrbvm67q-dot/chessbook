"""Runs the original ChessBook Studio backend (compiled Python 3.13 modules) inside Pyodide.

Browser adaptations:
  * no OS threads: anyio.to_thread and threading.Thread are made cooperative
  * onnxruntime is a shim that forwards to onnxruntime-web in another worker (js.ort_run_sync)
  * the native Stockfish engine manager is kept for its settings/registry API only;
    live analysis is done by Stockfish WASM on the page.
"""
import asyncio
import os
import sys
import types
import threading

import numpy as np
import js
from pyodide.ffi import to_js

APP = "/app"
sys.path.insert(0, APP + "/py")
sys.frozen = True
sys._MEIPASS = APP + "/_internal"
sys.executable = APP + "/backend"
os.environ.setdefault("CHESSBOOK_DATA_DIR", "/data")
os.environ.setdefault("STOCKFISH_PATH", APP + "/engines/stockfish")
os.environ.setdefault("CHESSBOOK_HOST", "127.0.0.1")

# ---------------------------------------------------------------- threads
import anyio.to_thread


async def _run_sync(func, *args, abandon_on_cancel=False, cancellable=None, limiter=None):
    return func(*args)


anyio.to_thread.run_sync = _run_sync

_orig_start = threading.Thread.start
_pending_jobs = []


def _thread_start(self):
    target = getattr(self, "_target", None)
    name = getattr(target, "__name__", "")
    if name == "_run_loop":  # native engine worker loop: not used in the browser
        self._started.set()
        return
    self._started.set()
    _pending_jobs.append(self)


threading.Thread.start = _thread_start
threading.Thread.is_alive = lambda self: self in _pending_jobs
threading.Thread.join = lambda self, timeout=None: None


def run_pending_jobs():
    """Run background jobs (PGN conversion) one at a time, after the HTTP reply was sent."""
    ran = False
    while _pending_jobs:
        t = _pending_jobs[0]
        try:
            t.run()
        finally:
            _pending_jobs.pop(0)
        ran = True
    return ran


# ---------------------------------------------------------------- onnxruntime shim
ort = types.ModuleType("onnxruntime")
ort.__version__ = "1.31.1-web"


class _Arg:
    def __init__(self, name):
        self.name = name


class InferenceSession:
    def __init__(self, path, providers=None, **kw):
        self._model = os.path.basename(str(path))
        meta = js.ort_load_sync(self._model)
        meta = meta.to_py() if hasattr(meta, "to_py") else meta
        self._inputs = meta["inputs"]
        self._outputs = meta["outputs"]

    def get_inputs(self):
        return [_Arg(n) for n in self._inputs]

    def get_outputs(self):
        return [_Arg(n) for n in self._outputs]

    def run(self, output_names, feeds, run_options=None):
        (name, arr), = feeds.items()
        arr = np.ascontiguousarray(arr, dtype=np.float32)
        res = js.ort_run_sync(self._model, name, to_js(list(arr.shape)), arr)
        out = {}
        for i in range(res.length):
            o = res[i]
            data = np.asarray(o.data.to_py(), dtype=np.uint8).view(np.float32).copy()
            out[o.name] = data.reshape([int(d) for d in o.dims.to_py()])
        names = output_names or self._outputs
        return [out[n] for n in names]


ort.InferenceSession = InferenceSession
ort.get_available_providers = lambda: ["CPUExecutionProvider"]
ort.get_device = lambda: "CPU"
sys.modules["onnxruntime"] = ort

# ---------------------------------------------------------------- import the original app
import engine_service  # noqa: E402

_orig_get_info = engine_service.NativeUciEngineManager.get_info


def _get_info(self):
    info = _orig_get_info(self)
    info["engine_ready"] = True
    info["loaded_engine_name"] = info.get("loaded_engine_name") or "Stockfish 19"
    return info


engine_service.NativeUciEngineManager.get_info = _get_info

import main  # noqa: E402

app = main.app
_lifespan_cm = None


async def startup():
    global _lifespan_cm
    _lifespan_cm = app.router.lifespan_context(app)
    await _lifespan_cm.__aenter__()


# ---------------------------------------------------------------- minimal ASGI client
async def handle(method, path, query, headers, body):
    """headers: list of [name, value]; body: bytes. Returns (status, [[k, v]...], bytes)."""
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "root_path": "",
        "query_string": query.encode(),
        "headers": [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in headers],
        "client": ("127.0.0.1", 1),
        "server": ("127.0.0.1", 80),
        "state": {},
        "app": app,
    }
    sent = False

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": bytes(body), "more_body": False}
        await asyncio.sleep(3600)
        return {"type": "http.disconnect"}

    status = 500
    out_headers = []
    chunks = []

    async def send(msg):
        nonlocal status, out_headers
        if msg["type"] == "http.response.start":
            status = msg["status"]
            out_headers = [[k.decode("latin-1"), v.decode("latin-1")] for k, v in msg.get("headers", [])]
        elif msg["type"] == "http.response.body":
            chunks.append(msg.get("body", b""))

    await app(scope, receive, send)
    return to_js([status, out_headers, memoryview(b"".join(chunks))])


def format_pv(fen, uci_moves, max_plies=24):
    """Same SAN line formatting as the desktop engine service."""
    import chess

    board = chess.Board(fen)
    moves = []
    for u in uci_moves:
        try:
            moves.append(chess.Move.from_uci(u))
        except Exception:
            break
    uci, san, line = engine_service._format_pv_san(board, moves, max_plies)
    return to_js([uci, san, line])
