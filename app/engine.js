/* Replaces the desktop app's "native Stockfish 19" WebSocket with Stockfish 19 WASM
   running in a Web Worker, speaking the same JSON messages the interface expects. */
import { Chess } from '../vendor/chess.js';

const MAX_DEPTH = 28;
const ENGINE_NAME = 'Stockfish 19';
const NativeWebSocket = window.WebSocket;

let sf = null;
let sfReady = null;
const listeners = new Set();

function engine() {
  if (!sf) {
    sf = new Worker(new URL('../stockfish/stockfish-19-lite-single.js', import.meta.url));
    sf.onmessage = (e) => { const line = String(e.data); for (const l of listeners) l(line); };
    sfReady = new Promise((resolve) => {
      const wait = (line) => { if (line === 'uciok') { listeners.delete(wait); resolve(); } };
      listeners.add(wait);
      sf.postMessage('uci');
    });
  }
  return sfReady;
}

function formatPv(fen, uciMoves, maxPlies = 10) {
  const g = new Chess(fen);
  const uci = [], san = [], tokens = [];
  let first = true;
  for (const u of uciMoves.slice(0, maxPlies)) {
    const turn = g.turn();
    const num = g.moveNumber();
    let mv;
    try { mv = g.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); } catch { break; }
    if (!mv) break;
    uci.push(u); san.push(mv.san);
    if (turn === 'w') tokens.push(`${num}. ${mv.san}`);
    else if (first) tokens.push(`${num}... ${mv.san}`);
    else tokens.push(mv.san);
    first = false;
  }
  return { uci, san, line: tokens.join(' ') };
}

function validate(fen) {
  try { const g = new Chess(fen); return { ok: true, game: g }; }
  catch (e) { return { ok: false, error: String(e.message || e) }; }
}

class EngineSocket extends EventTarget {
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 0;
    this.onopen = this.onmessage = this.onclose = this.onerror = null;
    this.req = null;
    this.gen = 0;
    this.lines = new Map();
    this.stats = {};
    this.lastSend = 0;
    this.listener = (l) => this._onLine(l);
    engine().then(() => {
      if (this.readyState !== 0) return;
      listeners.add(this.listener);
      this.readyState = 1;
      this._fire('open', new Event('open'));
    });
  }

  _fire(type, ev) {
    const h = this['on' + type];
    if (h) h.call(this, ev);
    this.dispatchEvent(ev);
  }

  _emit(obj) {
    if (this.readyState !== 1) return;
    this._fire('message', new MessageEvent('message', { data: JSON.stringify(obj) }));
  }

  base(status, extra = {}) {
    const r = this.req || {};
    return { type: 'analysis', status, fen: r.fen || '', engine_id: r.engine_id || 'stockfish-19', engine_name: ENGINE_NAME,
      depth: 0, seldepth: 0, nodes: 0, nps: 0, best_move_uci: null, lines: [], ...extra };
  }

  send(data) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.type !== 'analyze') return;
    this.req = m;
    this.gen++;
    if (this.searching) { this.ignore = (this.ignore || 0) + 1; sf.postMessage('stop'); }
    this.searching = false;
    this.lines.clear();
    this.stats = {};
    if (!m.enabled || !m.fen) { this._emit(this.base('off')); return; }
    const v = validate(m.fen);
    if (!v.ok) { this._emit(this.base('invalid', { error_message: v.error })); return; }
    const g = v.game;
    if (g.isCheckmate()) {
      const whiteWins = g.turn() === 'b';
      this._emit(this.base('ready', { lines: [{ multipv: 1, depth: 0, score_type: 'mate', score_value: 0, uci_moves: [], san_moves: [],
        formatted_line: whiteWins ? 'Checkmate — White wins (1-0)' : 'Checkmate — Black wins (0-1)' }] }));
      return;
    }
    if (g.isStalemate() || g.isInsufficientMaterial()) {
      this._emit(this.base('ready', { lines: [{ multipv: 1, depth: 0, score_type: 'cp', score_value: 0, uci_moves: [], san_moves: [],
        formatted_line: g.isStalemate() ? 'Stalemate (½-½)' : 'Insufficient material (½-½)' }] }));
      return;
    }
    const legal = g.moves().length;
    const multipv = Math.max(1, Math.min(Number(m.multipv || 1), legal));
    this.multipv = multipv;
    this.turn = g.turn();
    this._emit(this.base('analyzing'));
    sf.postMessage(`setoption name MultiPV value ${multipv}`);
    sf.postMessage(`setoption name Hash value ${Math.max(16, Math.min(Number(m.hash_mb || 64), 128))}`);
    sf.postMessage(`position fen ${m.fen}`);
    sf.postMessage(`go depth ${MAX_DEPTH}`);
    this.searching = true;
  }

  _onLine(line) {
    if (this.ignore > 0) { if (line.startsWith('bestmove')) this.ignore--; return; }
    if (!this.req || !this.req.enabled || !this.searching) return;
    if (line.startsWith('bestmove')) { this.searching = false; this._flush(true); return; }
    if (!line.startsWith('info ') || !line.includes(' pv ')) return;
    if (line.includes(' upperbound') || line.includes(' lowerbound')) return;
    const t = line.split(' ');
    const get = (k) => { const i = t.indexOf(k); return i >= 0 ? t[i + 1] : undefined; };
    const depth = Number(get('depth') || 0);
    const mpv = Number(get('multipv') || 1);
    const si = t.indexOf('score');
    let type = t[si + 1], val = Number(t[si + 2]);
    if (this.turn === 'b') val = -val; // report from White's point of view like the desktop app
    const pv = t.slice(t.indexOf('pv') + 1);
    const f = formatPv(this.req.fen, pv, 10);
    this.lines.set(mpv, { multipv: mpv, depth, score_type: type === 'mate' ? 'mate' : 'cp', score_value: val,
      uci_moves: f.uci, san_moves: f.san, formatted_line: f.line });
    this.stats = { depth: Math.max(this.stats.depth || 0, depth), seldepth: Number(get('seldepth') || 0),
      nodes: Number(get('nodes') || 0), nps: Number(get('nps') || 0) };
    this._flush(false);
  }

  _flush(final) {
    const now = performance.now();
    if (!final && now - this.lastSend < 80) return;
    this.lastSend = now;
    const lines = [...this.lines.keys()].sort((a, b) => a - b).map((k) => this.lines.get(k));
    this._emit(this.base(final ? 'ready' : 'analyzing', { ...this.stats, lines,
      best_move_uci: lines[0] && lines[0].uci_moves[0] || null }));
  }

  close() {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    listeners.delete(this.listener);
    if (sf && this.searching) sf.postMessage('stop');
    this._fire('close', new CloseEvent('close', { code: 1000 }));
  }
}
EngineSocket.CONNECTING = 0; EngineSocket.OPEN = 1; EngineSocket.CLOSING = 2; EngineSocket.CLOSED = 3;

window.WebSocket = function (url, protocols) {
  if (String(url).includes('/ws/')) return new EngineSocket(url);
  return new NativeWebSocket(url, protocols);
};
Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3, prototype: NativeWebSocket.prototype });

// Save battery: stop searching while the app is in the background.
// (a stopped search still reports its best line, so the display stays filled)
document.addEventListener('visibilitychange', () => { if (document.hidden && sf) sf.postMessage('stop'); });
