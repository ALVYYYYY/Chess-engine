import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { Chess } from 'chess.js';
import { boardFromUciPosition, searchOptionsFromGo, toLichessUci } from '../scripts/uci.js';
import { createModel, CP_SCALE } from '../src/model.js';

test('UCI position replay preserves history and understands king-to-rook castling', () => {
  const board = boardFromUciPosition('position fen r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1 moves e1h1');
  assert.equal(board.get('g1')?.type, 'k');
  assert.equal(board.get('f1')?.type, 'r');
  assert.equal(board.history().length, 1);
  assert.equal(toLichessUci('e1g1', true), 'e1h1');
  assert.equal(searchOptionsFromGo('go wtime 600000 btime 600000 winc 5000 binc 5000', 'w').timeMs, 18500);
});

test('UCI subprocess answers handshake and emits a legal bestmove from saved weights', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chess-uci-'));
  try {
    const model = createModel(8, 3);
    const path = join(dir, 'model.json');
    writeFileSync(path, JSON.stringify({ ...model, w1: Array.from(model.w1), b1: Array.from(model.b1),
      w2: Array.from(model.w2), direct: Array.from(model.direct),
      training: { trainPositions: 1, validationPositions: 1, scorePov: 'white', cpScale: CP_SCALE } }));
    const result = spawnSync(process.execPath, ['scripts/uci.js', '--model', path], {
      cwd: new URL('..', import.meta.url), encoding: 'utf8',
      input: 'uci\nisready\nposition startpos moves e2e4 e7e5\ngo depth 2 movetime 1000\nquit\n',
      timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /uciok\r?\n/);
    assert.match(result.stdout, /readyok\r?\n/);
    const move = result.stdout.match(/bestmove ([a-h][1-8][a-h][1-8][qrbn]?)/)?.[1];
    const board = new Chess();
    board.move('e2e4');
    board.move('e7e5');
    assert.ok(board.moves({ verbose: true }).some(m => m.from + m.to + (m.promotion || '') === move), result.stdout);
  } finally {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    assert.ok(dir.split(sep).at(-1).startsWith('chess-uci-'));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UCI stays responsive during search and go does not advance the GUI position', { timeout: 15000 }, async () => {
  const child = spawn(process.execPath, ['scripts/uci.js'], { cwd: new URL('..', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'] });
  const queued = [], waiters = [];
  let pending = '', errors = '';
  child.stderr.on('data', data => { errors += data; });
  function flush() {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const index = queued.findIndex(line => waiters[i].pattern.test(line));
      if (index >= 0) {
        const [waiter] = waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(queued.splice(index, 1)[0]);
      }
    }
  }
  child.stdout.on('data', data => {
    pending += data;
    let end;
    while ((end = pending.indexOf('\n')) >= 0) { queued.push(pending.slice(0, end).trim()); pending = pending.slice(end + 1); }
    flush();
  });
  function line(pattern) {
    return new Promise((resolve, reject) => {
      const waiter = { pattern, resolve, timer: setTimeout(() => reject(new Error(`Missing ${pattern}: ${errors}`)), 5000) };
      waiters.push(waiter); flush();
    });
  }
  try {
    child.stdin.write('uci\n');
    await line(/^uciok$/);
    child.stdin.write('position startpos\ngo infinite\n');
    await line(/^info depth [1-9]/);
    const stoppedAt = performance.now();
    child.stdin.write('isready\nstop\n');
    await line(/^readyok$/);
    const best = await line(/^bestmove /);
    assert.ok(performance.now() - stoppedAt < 3000);
    assert.doesNotThrow(() => new Chess().move(best.split(' ')[1]));
    child.stdin.write('go depth 1\n');
    const first = await line(/^bestmove /);
    child.stdin.write('go depth 1\n');
    assert.equal(await line(/^bestmove /), first);
    child.stdin.write('quit\n');
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, errors);
  } finally {
    for (const waiter of waiters) clearTimeout(waiter.timer);
    child.kill();
  }
});
