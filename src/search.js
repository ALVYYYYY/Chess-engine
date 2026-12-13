import { materialEvaluation, PIECE_VALUE } from './evaluation.js';
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES, FEN_ONLY_TIME_MS } from './time.js';
import { searchRules } from './rules.js';

export const MATE = 100000;
const MATE_THRESHOLD = MATE - 1000;
const ABORT = Symbol('search interrupted');
export const uci = move => move.from + move.to + (move.promotion || '');

// Compatibility with UCI ucinewgame. Tables live per search: scores cannot
// leak between evaluators, games, or different pre-root histories.
export function clearTT() {}

const packMate = (score, ply) => score >= MATE_THRESHOLD ? score + ply : score <= -MATE_THRESHOLD ? score - ply : score;
const unpackMate = (score, ply) => score >= MATE_THRESHOLD ? score - ply : score <= -MATE_THRESHOLD ? score + ply : score;

export function search(board, {
  evaluate = materialEvaluation, timeMs = FEN_ONLY_TIME_MS,
  maxDepth = DEFAULT_MAX_DEPTH, maxNodes = DEFAULT_MAX_NODES,
  useTT = true, ttMaxEntries = 50000, useHistory = true,
  maxQuiescencePly = 16, stopSignal, onIteration, useFastRules = true,
} = {}) {
  if (typeof evaluate !== 'function' || !Number.isFinite(timeMs) || timeMs < 0 ||
      !Number.isInteger(maxDepth) || maxDepth < 1 || !Number.isInteger(maxNodes) || maxNodes < 1 ||
      !Number.isInteger(ttMaxEntries) || ttMaxEntries < 1 ||
      !Number.isInteger(maxQuiescencePly) || maxQuiescencePly < 0) throw new Error('Invalid search limits');
  const start = performance.now();
  const deadline = start + timeMs;
  const table = new Map();
  const rules = searchRules(board, useFastRules);
  const killers = [];
  const history = new Map();
  let nodes = 0, qnodes = 0, evaluations = 0, ttHits = 0, ttCutoffs = 0, betaCutoffs = 0;
  let completedDepth = 0, bestMove = null, bestScore = 0, iterationMove = null;
  let stopped = null;
  const positionId = () => board.hash?.();
  const rootId = positionId();
  const tableEnabled = useTT && rootId !== undefined;
  const rootHalfmove = Number(board.fen?.().split(/\s+/)[4]) || 0;
  const rootContext = { origin: 'root', counts: new Map(rootId === undefined ? [] : [[rootId, 1]]) };

  function checkBudget() {
    if (stopSignal && Atomics.load(stopSignal, 0)) stopped = 'stop';
    else if (performance.now() >= deadline) stopped = 'time';
    else if (nodes >= maxNodes) stopped = 'nodes';
    if (stopped) throw ABORT;
  }
  function visit(quiescent) {
    checkBudget();
    nodes++;
    if (quiescent) qnodes++;
  }
  function staticScore() {
    evaluations++;
    const value = evaluate(board);
    if (!Number.isFinite(value) || Math.abs(value) >= MATE_THRESHOLD) throw new Error('Evaluator returned an invalid score');
    return value;
  }
  function ruleDraw() {
    return board.isDrawByFiftyMoves() || board.isThreefoldRepetition() || board.isInsufficientMaterial();
  }
  function terminal(moves, check, ply) {
    if (!moves.length && check) return -MATE + ply;
    // Test fixtures can represent a nonterminal frontier without children.
    if (!moves.length && board.isStalemate()) return 0;
    if (ruleDraw()) return 0;
    return null;
  }
  function ordered(moves, preferred, ply) {
    return moves.map((move, index) => {
      const key = uci(move);
      let priority = history.get(key) || 0;
      if (useHistory && killers[ply]?.includes(key)) priority += 800000 - killers[ply].indexOf(key);
      if (move.captured) priority = 1000000 + 16 * PIECE_VALUE[move.captured] - (PIECE_VALUE[move.piece] || 0);
      if (move.promotion) priority += 2000000 + PIECE_VALUE[move.promotion];
      if (key === preferred) priority = 10000000;
      return { move, priority, index };
    }).sort((a, b) => b.priority - a.priority || a.index - b.index).map(item => item.move);
  }
  function rememberQuiet(move, depth, ply) {
    if (!useHistory || move.captured || move.promotion) return;
    const key = uci(move);
    killers[ply] = [key, ...(killers[ply] || []).filter(m => m !== key)].slice(0, 2);
    history.set(key, Math.min(700000, (history.get(key) || 0) + depth * depth));
  }
  function child(move, halfmove, context, callback) {
    rules.move(move);
    const irreversible = move.piece === 'p' || !!move.captured;
    const nextHalfmove = irreversible ? 0 : halfmove + 1;
    const id = tableEnabled ? positionId() : undefined;
    const nextContext = irreversible ? { origin: 'reset', counts: new Map() } : context;
    const previous = nextContext.counts.get(id) || 0;
    if (tableEnabled) nextContext.counts.set(id, previous + 1);
    try {
      return callback(nextHalfmove, nextContext);
    } finally {
      if (tableEnabled) {
        if (previous) nextContext.counts.set(id, previous);
        else nextContext.counts.delete(id);
      }
      rules.undo();
    }
  }
  function tableKey(halfmove, context) {
    // The pre-root history is fixed for this local table. Track the exact
    // multiset of visited position hashes since root/the last irreversible move.
    return `${positionId()}:${halfmove}:${context.origin}:` +
      [...context.counts].sort(([a], [b]) => a.localeCompare(b)).map(([id, count]) => `${id}=${count}`).join(',');
  }
  function save(key, entry) {
    if (table.size >= ttMaxEntries && !table.has(key)) table.delete(table.keys().next().value);
    if (!table.has(key) || table.get(key).depth <= entry.depth) table.set(key, entry);
  }
  function quiescence(alpha, beta, ply, qply, halfmove, context, alreadyVisited = false) {
    if (!alreadyVisited) visit(true);
    else qnodes++;
    const check = board.inCheck();
    const moves = rules.moves();
    const outcome = terminal(moves, check, ply);
    if (outcome !== null) return outcome;
    checkBudget();
    if (!check) {
      const standPat = staticScore();
      if (standPat >= beta) return standPat;
      if (standPat > alpha) alpha = standPat;
      if (qply >= maxQuiescencePly) return alpha;
    }
    // No stand-pat while checked, even at the normal quiescence depth cap.
    const candidates = check ? moves : moves.filter(move => move.captured || move.promotion);
    for (const move of ordered(candidates, null, ply)) {
      checkBudget();
      const score = -child(move, halfmove, context, (nextHalfmove, nextContext) =>
        quiescence(-beta, -alpha, ply + 1, qply + 1, nextHalfmove, nextContext));
      if (score >= beta) { betaCutoffs++; return score; }
      if (score > alpha) alpha = score;
    }
    return alpha;
  }
  const rootMoves = rules.moves();
  const rootOutcome = terminal(rootMoves, board.inCheck(), 0);
  function negamax(depth, alpha, beta, ply, halfmove, context) {
    visit(false);
    if (depth <= 0) return quiescence(alpha, beta, ply, 0, halfmove, context, true);
    const check = board.inCheck();
    // Draw checks precede table probes; checkmate overrides the fifty-move rule.
    if (ruleDraw()) {
      if (check && !rules.moves().length) return -MATE + ply;
      return 0;
    }
    const key = tableEnabled ? tableKey(halfmove, context) : null;
    const entry = key === null ? undefined : table.get(key);
    if (entry) {
      ttHits++;
      if (entry.depth >= depth && ply !== 0) {
        const value = unpackMate(entry.value, ply);
        if (entry.bound === 'exact') { ttCutoffs++; return value; }
        if (entry.bound === 'lower') alpha = Math.max(alpha, value);
        if (entry.bound === 'upper') beta = Math.min(beta, value);
        if (alpha >= beta) { ttCutoffs++; return value; }
      }
    }
    const alphaStart = alpha, betaStart = beta;
    const moves = ply === 0 ? rootMoves : rules.moves();
    if (!moves.length) return check ? -MATE + ply : board.isStalemate() ? 0 : staticScore();
    let value = -Infinity, moveUci = null;
    for (const move of ordered(moves, ply === 0 ? (completedDepth ? bestMove : null) : entry?.move, ply)) {
      checkBudget();
      const score = -child(move, halfmove, context, (nextHalfmove, nextContext) =>
        negamax(depth - 1, -beta, -alpha, ply + 1, nextHalfmove, nextContext));
      if (score > value) {
        value = score;
        moveUci = uci(move);
        if (ply === 0) iterationMove = moveUci;
      }
      alpha = Math.max(alpha, value);
      if (alpha >= beta) { betaCutoffs++; rememberQuiet(move, depth, ply); break; }
    }
    if (key !== null) save(key, { depth, value: packMate(value, ply), move: moveUci,
      bound: value <= alphaStart ? 'upper' : value >= betaStart ? 'lower' : 'exact' });
    return value;
  }
  if (rootOutcome === null) {
    bestMove = uci(rootMoves[0]);
    for (let depth = 1; depth <= maxDepth; depth++) {
      try {
        iterationMove = bestMove;
        const score = negamax(depth, -Infinity, Infinity, 0, rootHalfmove, rootContext);
        bestMove = iterationMove;
        bestScore = score;
        completedDepth = depth;
        onIteration?.({ move: bestMove, score, depth, nodes, timeMs: performance.now() - start });
        if (Math.abs(score) >= MATE_THRESHOLD) break;
      } catch (error) {
        if (error !== ABORT) throw error;
        break;
      }
    }
  } else bestScore = rootOutcome;
  return { move: bestMove, score: bestScore || 0, depth: completedDepth, nodes,
    timeMs: performance.now() - start, stopped, qnodes, evaluations, ttHits, ttCutoffs, betaCutoffs,
    ttEntries: table.size };
}
