import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { Chess, DEFAULT_POSITION } from 'chess.js';
import { search } from '../src/search.js';
import { materialEvaluation } from '../src/evaluation.js';
import { loadModel, neuralEvaluation } from '../src/model.js';
import { allocateTime, DEFAULT_INCREMENT_MS, DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES } from '../src/time.js';

function parseArgs(argv) {
  const options = { initialMs: 600000, incrementMs: DEFAULT_INCREMENT_MS,
    depth: DEFAULT_MAX_DEPTH, nodes: DEFAULT_MAX_NODES, maxPlies: 200 };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!['--model', '--opponent-model', '--positions', '--time-ms', '--initial-ms', '--increment-ms', '--depth', '--nodes', '--max-plies', '--max-seconds', '--out', '--pgn-out'].includes(key)) throw new Error(`Unknown option: ${key}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`Missing value for ${key}`);
    const name = key.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    options[name] = ['model', 'opponentModel', 'positions', 'out', 'pgnOut'].includes(name) ? value : Number(value);
  }
  if (!options.model) throw new Error('Use --model <trained-weights.json>');
  if ((options.timeMs !== undefined && !(options.timeMs > 0)) || !(options.initialMs > 0) ||
      !(options.incrementMs >= 0) || !(options.nodes > 0) || !Number.isInteger(options.depth) || options.depth < 1 ||
      !Number.isInteger(options.maxPlies) || options.maxPlies < 1 ||
      (options.maxSeconds !== undefined && (!Number.isFinite(options.maxSeconds) || options.maxSeconds <= 0))) throw new Error('Invalid match limits');
  return options;
}

function play(fen, neuralColor, options, evaluators) {
  const board = new Chess(fen);
  const names = { neural: basename(options.model), material: options.opponentModel ? basename(options.opponentModel) : 'material' };
  board.header('Event', 'Paired local engine screening', 'White', names[neuralColor === 'w' ? 'neural' : 'material'],
    'Black', names[neuralColor === 'b' ? 'neural' : 'material']);
  const clocks = { w: options.initialMs, b: options.initialMs };
  let flagged = null;
  let budgetExhausted = false;
  const stats = { neural: { nodes: 0, depth: 0, timeMs: 0, moves: 0 }, material: { nodes: 0, depth: 0, timeMs: 0, moves: 0 } };
  const moves = [];
  while (!board.isGameOver() && moves.length < options.maxPlies) {
    if (performance.now() >= deadline) { budgetExhausted = true; break; }
    const turn = board.turn();
    const kind = turn === neuralColor ? 'neural' : 'material';
    const budget = options.timeMs ?? allocateTime({ remainingMs: clocks[turn], incrementMs: options.incrementMs });
    const result = search(board, { evaluate: evaluators[kind], maxDepth: options.depth,
      timeMs: Math.min(budget, Math.max(0, deadline - performance.now())), maxNodes: options.nodes });
    if (performance.now() >= deadline) { budgetExhausted = true; break; }
    if (!result.move) throw new Error(`No move from nonterminal position: ${board.fen()}`);
    const legal = board.moves({ verbose: true }).some(m => m.from + m.to + (m.promotion || '') === result.move);
    if (!legal) throw new Error(`Illegal move ${result.move} from ${board.fen()}`);
    stats[kind].nodes += result.nodes;
    stats[kind].depth += result.depth;
    stats[kind].timeMs += result.timeMs;
    stats[kind].moves++;
    clocks[turn] -= result.timeMs;
    if (clocks[turn] <= 0) { flagged = turn; break; }
    board.move(result.move);
    moves.push(result.move);
    clocks[turn] += options.incrementMs;
  }
  let outcome = 'unfinished';
  if (flagged) outcome = flagged === neuralColor ? 'loss' : 'win';
  else if (board.isCheckmate()) outcome = board.turn() === neuralColor ? 'loss' : 'win';
  else if (board.isGameOver()) outcome = 'draw';
  const winner = outcome === 'win' ? neuralColor : outcome === 'loss' ? (neuralColor === 'w' ? 'b' : 'w') : null;
  board.header('Result', outcome === 'draw' ? '1/2-1/2' : winner === 'w' ? '1-0' : winner === 'b' ? '0-1' : '*');
  return { initialFen: fen, neuralColor, outcome, plies: moves.length,
    termination: budgetExhausted ? 'budget' : flagged ? 'time' : board.isCheckmate() ? 'checkmate' : board.isGameOver() ? 'draw' : 'max-plies',
    finalClockMs: clocks, stats, moves, pgn: board.pgn() };
}

const options = parseArgs(process.argv.slice(2));
const deadline = options.maxSeconds === undefined ? Infinity : performance.now() + options.maxSeconds * 1000;
const positions = options.positions
  ? readFileSync(options.positions, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'))
  : [DEFAULT_POSITION];
const evaluators = { material: options.opponentModel ? neuralEvaluation(loadModel(options.opponentModel)) : materialEvaluation,
  neural: neuralEvaluation(loadModel(options.model)) };
const games = [];
const metadata = path => path ? { path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex'), training: loadModel(path).training } : { evaluator: 'material' };
const provenance = { models: { neural: metadata(options.model), material: metadata(options.opponentModel) },
  engineSources: Object.fromEntries(['src/search.js', 'src/rules.js', 'src/model.js', 'src/encoder.js'].map(path =>
    [path, createHash('sha256').update(readFileSync(new URL(`../${path}`, import.meta.url))).digest('hex')])) };

function makeReport() {
const summary = { wins: games.filter(g => g.outcome === 'win').length,
  draws: games.filter(g => g.outcome === 'draw').length,
  losses: games.filter(g => g.outcome === 'loss').length,
  unfinished: games.filter(g => g.outcome === 'unfinished').length, games: games.length,
  timeMsPerMove: {}, nodesPerMove: {}, depthPerMove: {} };
for (const kind of ['neural', 'material']) {
  const totals = games.reduce((acc, game) => {
    for (const key of ['nodes', 'depth', 'timeMs', 'moves']) acc[key] += game.stats[kind][key];
    return acc;
  }, { nodes: 0, depth: 0, timeMs: 0, moves: 0 });
  summary.timeMsPerMove[kind] = totals.moves ? totals.timeMs / totals.moves : 0;
  summary.nodesPerMove[kind] = totals.moves ? totals.nodes / totals.moves : 0;
  summary.depthPerMove[kind] = totals.moves ? totals.depth / totals.moves : 0;
}
return { createdAt: new Date().toISOString(), ...provenance, complete: games.length === positions.length * 2,
  budgetExhausted: performance.now() >= deadline,
  settings: { ...options, nodes: Number.isFinite(options.nodes) ? options.nodes : 'unlimited' }, summary, games };
}
function atomicWrite(path, contents) {
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, contents);
  renameSync(temporary, path);
}
function checkpoint() {
  if (options.out) atomicWrite(options.out, JSON.stringify(makeReport(), null, 2) + '\n');
  if (options.pgnOut) atomicWrite(options.pgnOut, games.map(game => game.pgn).join('\n\n') + '\n');
}
checkpoint();
matches: for (const fen of positions) {
  for (const color of ['w', 'b']) {
    if (performance.now() >= deadline) break matches;
    const game = play(fen, color, options, evaluators);
    games.push(game);
    console.error(`game=${games.length} neural=${color} outcome=${game.outcome} plies=${game.plies}`);
    checkpoint();
  }
}
checkpoint();
console.log(JSON.stringify(makeReport(), null, 2));
