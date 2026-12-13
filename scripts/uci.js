import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { MATE } from '../src/search.js';
import { EngineClient } from '../src/engine-client.js';
import { applyUciMove, boardFromUciPosition, toLichessUci } from '../src/position.js';
import { allocateTime, DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES, FEN_ONLY_TIME_MS } from '../src/time.js';
export { boardFromUciPosition, fromLichessUci, toLichessUci } from '../src/position.js';

export const DEFAULT_MODEL = resolve(dirname(fileURLToPath(import.meta.url)), '../data/lichess-10000-bounded-h64-e40.json');

export function searchOptionsFromGo(line, turn, limits = {}) {
  const parts = line.trim().split(/\s+/);
  if (parts[0] !== 'go') throw new Error('Expected UCI go command');
  const values = {};
  const numeric = new Set(['wtime', 'btime', 'winc', 'binc', 'movetime', 'depth', 'nodes']);
  for (let i = 1; i < parts.length; i++) {
    if (!numeric.has(parts[i])) continue;
    const key = parts[i], value = Number(parts[++i]);
    if (!Number.isFinite(value) || value < 0 || (['depth', 'nodes', 'movetime'].includes(key) && (!Number.isInteger(value) || value < 1))) {
      throw new Error('Invalid UCI go limit');
    }
    values[key] = value;
  }
  const remaining = turn === 'w' ? values.wtime : values.btime;
  const increment = turn === 'w' ? values.winc : values.binc;
  const timeMs = values.movetime ?? (remaining !== undefined ?
    allocateTime({ remainingMs: Math.max(1, remaining), incrementMs: increment || 0, overheadMs: 1000 }) :
    parts.includes('infinite') ? 2147483647 : values.depth ? 60000 : FEN_ONLY_TIME_MS);
  return { timeMs, maxDepth: Math.min(limits.maxDepth || DEFAULT_MAX_DEPTH, values.depth || DEFAULT_MAX_DEPTH),
    maxNodes: Math.min(limits.maxNodes || DEFAULT_MAX_NODES, values.nodes || DEFAULT_MAX_NODES) };
}

function scoreInfo(score) {
  if (Math.abs(score) >= MATE - 1000) return `mate ${Math.sign(score) * Math.max(1, Math.ceil((MATE - Math.abs(score)) / 2))}`;
  return `cp ${score}`;
}

function parseArgs(argv) {
  const options = { model: DEFAULT_MODEL, maxDepth: DEFAULT_MAX_DEPTH, maxNodes: DEFAULT_MAX_NODES };
  for (let i = 0; i < argv.length; i++) {
    const [key, inline] = argv[i].split(/=(.*)/s);
    if (!['--model', '--depth', '--nodes'].includes(key)) throw new Error(`Unknown option: ${argv[i]}`);
    const value = inline === undefined ? argv[++i] : inline;
    if (value === undefined) throw new Error(`Missing value for ${key}`);
    if (key === '--model') options.model = resolve(value);
    else if (key === '--depth') options.maxDepth = Number(value);
    else options.maxNodes = Number(value);
  }
  if (!Number.isInteger(options.maxDepth) || options.maxDepth < 1 ||
      !Number.isInteger(options.maxNodes) || options.maxNodes < 1) throw new Error('Invalid search limits');
  return options;
}

export async function runUci(argv = process.argv.slice(2), input = process.stdin, output = process.stdout) {
  const options = parseArgs(argv);
  const engine = new EngineClient(options.model);
  let position = 'position startpos', board = boardFromUciPosition(position);
  let chess960 = false, autoTime = 0, manual = false, active = null;
  let clockRemaining = null, clockInc = 0;
  const say = line => output.write(`${line}\n`);
  const info = result => say(`info depth ${result.depth} nodes ${result.nodes} time ${Math.round(result.timeMs)} score ${scoreInfo(result.score)}`);
  let lines;
  async function finish(discard = false) {
    if (!active) return;
    if (discard) active.discard = true;
    engine.stop();
    await active.promise;
  }
  function start(searchOptions) {
    const task = { discard: false };
    const began = performance.now();
    task.promise = engine.search(position, searchOptions, result => { if (!task.discard) info(result); })
      .then(result => {
        if (task.discard) return;
        info(result);
        say(`bestmove ${result.move ? toLichessUci(result.move, chess960) : '0000'}`);
        if (manual && result.move) {
          applyUciMove(board, result.move);
          position += ` ${position.includes(' moves ') ? '' : 'moves '}${result.move}`;
          if (clockRemaining !== null) clockRemaining = Math.max(0, clockRemaining - (performance.now() - began) - 3000 + clockInc);
        }
      }).catch(error => {
        process.stderr.write(`UCI error: ${error.message}\n`);
        if (!task.discard) say('bestmove 0000');
      }).finally(() => { if (active === task) active = null; });
    active = task;
  }
  try {
    await engine.ready;
    lines = createInterface({ input, crlfDelay: Infinity });
    for await (const raw of lines) {
      const line = raw.trim();
      try {
        if (line === 'uci') {
          say('id name NeuralChess');
          say('id author NeuralChess');
          say('option name UCI_Chess960 type check default false');
          say('option name Ponder type check default false');
          say('uciok');
        } else if (line === 'isready') say('readyok');
        else if (line === 'stop') await finish();
        else if (line === 'ucinewgame') {
          await finish(true);
          position = 'position startpos'; board = boardFromUciPosition(position);
          autoTime = 0; manual = false; clockRemaining = null;
        } else if (line.startsWith('position ')) {
          const next = boardFromUciPosition(line);
          await finish(true);
          position = line; board = next; manual = false;
        } else if (line.startsWith('setoption name UCI_Chess960 value ')) chess960 = line.endsWith('true');
        else if (line.startsWith('clock ')) {
          const [, minutes, increment] = line.split(/\s+/).map((v, i) => i ? Number(v) : v);
          if (!(minutes > 0) || !Number.isFinite(minutes) || !(increment >= 0) || !Number.isFinite(increment)) throw new Error('Use clock <minutes> <increment-seconds>');
          clockRemaining = minutes * 60000; clockInc = increment * 1000; autoTime = 0; manual = true;
          say('info string Manual clock estimate enabled; automatic play uses actual server clocks');
        } else if (line.startsWith('auto ')) {
          const value = Number(line.slice(5));
          if (!Number.isInteger(value) || value < 0) throw new Error('Use auto <milliseconds>');
          autoTime = value; clockRemaining = null; manual = true;
          say(`info string Fixed manual search budget ${autoTime}ms`);
        } else if (line === 'go' || line.startsWith('go ')) {
          await finish(true);
          start(searchOptionsFromGo(line, board.turn(), options));
        } else if (line.startsWith('move ')) {
          await finish(true);
          const move = line.slice(5).trim();
          applyUciMove(board, move);
          position += ` ${position.includes(' moves ') ? '' : 'moves '}${move}`;
          manual = true;
          if (clockRemaining !== null) start({ ...options,
            timeMs: allocateTime({ remainingMs: Math.max(1, clockRemaining), incrementMs: clockInc, overheadMs: 3000 }) });
          else if (autoTime > 0) start({ ...options, timeMs: autoTime });
          else say('info string Board updated. Ready for go');
        } else if (line === 'quit') { await finish(); break; }
      } catch (error) { process.stderr.write(`UCI error: ${error.message}\n`); }
    }
    if (active) await active.promise;
  } finally {
    lines?.close();
    await engine.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runUci().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
