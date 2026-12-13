import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// UCI scores describe the root side to move. Only exact, primary-PV scores
// are labels; aspiration-window bounds and diagnostic strings are not.
export function parseScore(line) {
  if (!/^info\s/.test(line) || /^info\s+string\b/.test(line) || /\b(?:lowerbound|upperbound)\b/.test(line)) return null;
  const pv = line.match(/\bmultipv (\d+)\b/);
  const depth = line.match(/\bdepth (\d+)\b/);
  const score = line.match(/\bscore (cp|mate) (-?\d+)\b/);
  if (!depth || !score || (pv && Number(pv[1]) !== 1)) return null;
  const value = Number(score[2]);
  if (!Number.isSafeInteger(value)) return null;
  return { depth: Number(depth[1]), type: score[1], value,
    nodes: Number(line.match(/\bnodes (\d+)\b/)?.[1] || 0) };
}

export function whiteScore(score, fen, mateCp = 10000) {
  const turn = fen.trim().split(/\s+/)[1];
  if (!['w', 'b'].includes(turn)) throw new Error('Invalid FEN turn');
  if (score.type === 'mate' && score.value === 0) throw new Error('mate 0 is terminal; do not use it as a static label');
  const cp = score.type === 'mate' ? Math.sign(score.value) * mateCp : score.value;
  return (turn === 'b' ? -cp : cp) || 0;
}

export class Stockfish {
  constructor(executable, { args = [], timeoutMs = 120000 } = {}) {
    this.timeoutMs = timeoutMs;
    this.pending = null;
    this.failure = null;
    this.stderr = '';
    this.name = null;
    this.child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
    this.closed = new Promise(resolve => this.child.once('close', resolve));
    this.child.on('error', error => this.fail(new Error(`Cannot start Stockfish: ${error.message}`)));
    this.child.on('exit', (code, signal) => this.fail(new Error(`Stockfish exited (${signal || code})${this.stderr ? ': ' + this.stderr.trim() : ''}`)));
    this.child.stdin.on('error', error => this.fail(error));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-4000); });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on('line', line => {
      if (line.startsWith('id name ')) this.name = line.slice(8);
      const request = this.pending;
      if (!request) return;
      try {
        const result = request.accept(line);
        if (result !== undefined) {
          this.pending = null;
          clearTimeout(request.timer);
          request.resolve(result);
        }
      } catch (error) { this.fail(error); }
    });
  }

  fail(error) {
    this.failure ||= error;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(error);
      this.pending = null;
    }
  }

  request(commands, accept) {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending) return Promise.reject(new Error('Stockfish requests must be sequential'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error(`Stockfish timed out after ${this.timeoutMs} ms`));
        this.child.kill();
      }, this.timeoutMs);
      // Install the listener before writing: a fast engine can answer immediately.
      this.pending = { accept, resolve, reject, timer };
      this.child.stdin.write(commands.join('\n') + '\n');
    });
  }

  async ready() {
    await this.request(['isready'], line => line === 'readyok' ? true : undefined);
  }

  async initialize({ threads = 1, hashMb = 128 } = {}) {
    await this.request(['uci'], line => line === 'uciok' ? true : undefined);
    await this.request([
      `setoption name Threads value ${threads}`, `setoption name Hash value ${hashMb}`,
      'setoption name MultiPV value 1', 'setoption name UCI_LimitStrength value false',
      'setoption name Skill Level value 20', 'isready',
    ], line => line === 'readyok' ? true : undefined);
  }

  async newGame() {
    await this.request(['ucinewgame', 'isready'], line => line === 'readyok' ? true : undefined);
  }

  async evaluate(fen, depth) {
    if (/[\r\n]/.test(fen)) throw new Error('FEN must fit on one line');
    await this.ready();
    let latest = null;
    return this.request([`position fen ${fen}`, `go depth ${depth}`], line => {
      const score = parseScore(line);
      if (score && (!latest || score.depth >= latest.depth)) latest = score;
      if (/^bestmove\s/.test(line)) return { score: latest, bestmove: line.split(/\s+/)[1] };
    });
  }

  abort() {
    this.fail(new Error('Stockfish labeling interrupted'));
    this.child.kill();
  }

  async close() {
    if (this.child.exitCode !== null || this.child.signalCode !== null || this.child.pid === undefined) return this.closed;
    this.child.stdin.end('quit\n');
    const timer = setTimeout(() => this.child.kill(), 1000);
    try { await this.closed; }
    finally { clearTimeout(timer); this.lines.close(); }
  }
}
