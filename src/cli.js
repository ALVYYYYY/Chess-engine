import { Chess } from 'chess.js';
import { search } from './search.js';
import { materialEvaluation } from './evaluation.js';
import { loadModel, neuralEvaluation } from './model.js';
import { allocateTime, DEFAULT_INCREMENT_MS, DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES } from './time.js';

function parseArgs(args) {
  const options = { maxDepth: DEFAULT_MAX_DEPTH, maxNodes: DEFAULT_MAX_NODES,
    incrementMs: DEFAULT_INCREMENT_MS, evaluator: 'material' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--fen') options.fen = args[++i];
    else if (arg === '--time-ms') options.timeMs = Number(args[++i]);
    else if (arg === '--remaining-ms') options.remainingMs = Number(args[++i]);
    else if (arg === '--increment-ms') options.incrementMs = Number(args[++i]);
    else if (arg === '--depth') options.maxDepth = Number(args[++i]);
    else if (arg === '--nodes') options.maxNodes = Number(args[++i]);
    else if (arg === '--evaluator') options.evaluator = args[++i];
    else if (arg === '--model') options.model = args[++i];
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!options.fen) throw new Error('Use --fen "<FEN>"');
  return options;
}

try {
  const options = parseArgs(process.argv.slice(2));
  const board = new Chess(options.fen);
  let evaluate = materialEvaluation;
  if (options.evaluator === 'neural') {
    if (!options.model) throw new Error('Neural evaluator requires --model <trained-weights.json>');
    evaluate = neuralEvaluation(loadModel(options.model));
  } else if (options.evaluator !== 'material') throw new Error('Unknown evaluator');
  const timeMs = options.timeMs ?? allocateTime({ remainingMs: options.remainingMs, incrementMs: options.incrementMs });
  const answer = search(board, { ...options, timeMs, evaluate });
  if (answer.move) console.log(answer.move);
  else {
    console.error('No legal move: position is terminal');
    process.exitCode = 2;
  }
  console.error(`depth=${answer.depth} nodes=${answer.nodes} budget_ms=${timeMs} time_ms=${answer.timeMs.toFixed(1)} score_cp=${answer.score}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
