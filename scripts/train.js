import { createReadStream, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { encodeFen, FEATURE_SPEC, LEGACY_FEATURE_COUNT } from '../src/encoder.js';
import { createModel, forward, scoreToTarget, CP_SCALE } from '../src/model.js';

export const TRAINING_DATA_VERSION = 2;
export const SPLIT_DESCRIPTION = 'SHA256 of explicit game group when present, otherwise pawn/king squares, castling rights and piece counts; first byte < 26 is validation; deduplicated positions; flipped examples never enter validation';

function args(argv) {
  const options = { epochs: 5, hidden: 32, learningRate: 0.005, limit: 100000, minDepth: 12, seed: 1, flipColors: false };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--flip-colors') { options.flipColors = true; continue; }
    if (!['--input', '--out', '--score-pov', '--epochs', '--hidden', '--learning-rate', '--limit', '--min-depth', '--seed'].includes(key)) {
      throw new Error(`Unknown option: ${key}`);
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`Missing value for ${key}`);
    const name = key.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    options[name] = ['input', 'out', 'scorePov'].includes(name) ? value : Number(value);
  }
  if (!options.input || !options.out || !['white', 'stm'].includes(options.scorePov)) {
    throw new Error('Use --input data.jsonl --out model.json --score-pov white|stm');
  }
  if (![options.epochs, options.hidden, options.limit, options.minDepth].every(Number.isInteger) ||
      options.epochs < 1 || options.hidden < 1 || options.limit < 2 || options.minDepth < 0 ||
      !(options.learningRate > 0) || !Number.isInteger(options.seed)) throw new Error('Invalid training parameters');
  return options;
}

export function colorFlipFen(fen) {
  const fields = fen.trim().split(/\s+/);
  if (fields.length < 4 || !['w', 'b'].includes(fields[1])) throw new Error('Invalid FEN fields');
  const rows = fields[0].split('/');
  if (rows.length !== 8) throw new Error('FEN must have eight ranks');
  fields[0] = rows.reverse().map(row => row.replace(/[a-zA-Z]/g, piece =>
    piece === piece.toUpperCase() ? piece.toLowerCase() : piece.toUpperCase())).join('/');
  fields[1] = fields[1] === 'w' ? 'b' : 'w';
  const rights = new Set(fields[2] === '-' ? [] : [...fields[2]].map(right =>
    right === right.toUpperCase() ? right.toLowerCase() : right.toUpperCase()));
  fields[2] = [...'KQkq'].filter(right => rights.has(right)).join('') || '-';
  if (fields[3] !== '-') fields[3] = fields[3][0] + (9 - Number(fields[3][1]));
  return fields.join(' ');
}

function exampleFromTarget(fen, target, group) {
  const features = encodeFen(fen);
  const unique = fen.trim().split(/\s+/).slice(0, 4).join(' ');
  // Pawn and king squares, castling rights and counts keep related positions together.
  const counts = new Array(10).fill(0);
  for (const feature of features) {
    if (feature >= LEGACY_FEATURE_COUNT) counts[feature - LEGACY_FEATURE_COUNT]++;
  }
  const family = group || features.filter(i => i < 64 || (i >= 320 && i < 448) ||
    (i >= 704 && i < 768) || (i >= 769 && i < LEGACY_FEATURE_COUNT)).join(',') + '|' + counts.join(',');
  const bucket = createHash('sha256').update(String(family)).digest()[0];
  return { features, target, unique, validation: bucket < 26 };
}

export function sampleFromRecord(record, scorePov, minDepth = 12) {
  if (typeof record.fen !== 'string' || !['white', 'stm'].includes(scorePov) ||
      (record.scorePov !== undefined && record.scorePov !== scorePov)) return null;
  let score;
  if (Array.isArray(record.evals)) {
    const candidates = record.evals.filter(entry =>
      Number.isInteger(entry.depth) && entry.pvs?.length === 1 &&
      !entry.lowerbound && !entry.upperbound && !entry.bound &&
      !entry.pvs[0].lowerbound && !entry.pvs[0].upperbound && !entry.pvs[0].bound &&
      (entry.depth >= minDepth || (record.source === 'stockfish-pgn-v1' &&
        record.requestedDepth >= minDepth && Number.isInteger(entry.pvs[0].mate) && entry.pvs[0].mate !== 0)));
    candidates.sort((a, b) => b.depth - a.depth);
    score = candidates[0]?.pvs[0];
  } else if (Number.isFinite(record.score) && !record.bound && !record.lowerbound && !record.upperbound &&
      (Number.isInteger(record.depth) ? record.depth >= minDepth : minDepth === 0)) {
    // Minimal {fen, score} rows are supported with --min-depth 0 because
    // their analysis depth is unknown. Our labeler preserves depth and raw mates.
    score = { cp: record.score };
  }
  if (!score) return null;
  const turn = record.fen.trim().split(/\s+/)[1];
  let cp;
  if (Number.isFinite(score.cp)) cp = score.cp;
  else if (Number.isInteger(score.mate) && score.mate !== 0) cp = Math.sign(score.mate) * 1200;
  else return null;
  if (scorePov === 'stm' && turn === 'b') cp = -cp;
  return exampleFromTarget(record.fen, scoreToTarget(cp), record.group);
}

export function trainOne(model, example, learningRate) {
  const { hidden, value, positionalDerivative } = forward(model, example.features);
  const error = value - example.target;
  const gradient = 2 * error * (1 - value * value);
  const positionalGradient = gradient * positionalDerivative;
  if (model.direct) {
    // Keep the learned piece values near their material initialization while
    // still allowing the training labels to tune them.
    for (const feature of example.features) {
      if (feature >= LEGACY_FEATURE_COUNT) model.direct[feature - LEGACY_FEATURE_COUNT] -= learningRate * 0.01 * gradient;
    }
  }
  const oldW2 = Float32Array.from(model.w2);
  model.b2 -= learningRate * positionalGradient;
  for (let j = 0; j < model.hidden; j++) {
    model.w2[j] -= learningRate * positionalGradient * hidden[j];
    if (hidden[j] <= 0) continue;
    const delta = learningRate * positionalGradient * oldW2[j];
    model.b1[j] -= delta;
    for (const feature of example.features) model.w1[feature * model.hidden + j] -= delta;
  }
  return error * error;
}

function shuffle(items, seed) {
  let state = seed >>> 0;
  for (let i = items.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
}

function serializable(model) {
  return { featureSpec: model.featureSpec, hidden: model.hidden, w1: Array.from(model.w1),
    b1: Array.from(model.b1), w2: Array.from(model.w2), b2: model.b2,
    ...(model.positionalScale !== undefined ? { positionalScale: model.positionalScale } : {}),
    ...(model.direct ? { direct: Array.from(model.direct) } : {}) };
}

export async function loadTrainingData(options) {
  const train = [];
  const validation = [];
  const seen = new Set();
  const trainSources = [];
  let skipped = 0;
  const lines = createInterface({ input: createReadStream(options.input), crlfDelay: Infinity });
  for await (const line of lines) {
    if (options.shouldStop?.() || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) throw new Error('Training preparation interrupted or time budget exhausted');
    let example, record;
    try { record = JSON.parse(line); example = sampleFromRecord(record, options.scorePov, options.minDepth); }
    catch { skipped++; continue; }
    if (!example || seen.has(example.unique)) { skipped++; continue; }
    seen.add(example.unique);
    (example.validation ? validation : train).push(example);
    if (!example.validation && options.flipColors) trainSources.push({ record: { fen: record.fen, group: record.group }, example });
    if (train.length + validation.length >= options.limit) break;
  }
  if (!train.length || !validation.length) throw new Error('Need both training and validation positions; increase --limit');
  const rootPositions = train.length;
  let flippedPositions = 0;
  if (options.flipColors) {
    for (const { record, example } of trainSources) {
      if (options.shouldStop?.() || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) throw new Error('Training preparation interrupted or time budget exhausted');
      let flipped;
      try { flipped = exampleFromTarget(colorFlipFen(record.fen), -example.target, record.group); }
      catch { continue; }
      if (flipped.validation || seen.has(flipped.unique)) continue;
      seen.add(flipped.unique);
      train.push(flipped);
      flippedPositions++;
    }
  }
  return { train, validation, rootPositions, flippedPositions, skipped };
}

async function main() {
  const options = args(process.argv.slice(2));
  const { train, validation, rootPositions, flippedPositions, skipped } = await loadTrainingData(options);
  const model = createModel(options.hidden, options.seed);
  let bestLoss = Infinity;
  let best = null;
  let bestEpoch = 0;
  for (let epoch = 1; epoch <= options.epochs; epoch++) {
    shuffle(train, options.seed + epoch);
    let trainingLoss = 0;
    const rate = options.learningRate / Math.sqrt(epoch);
    for (const example of train) trainingLoss += trainOne(model, example, rate);
    let validationLoss = 0;
    for (const example of validation) {
      const error = forward(model, example.features).value - example.target;
      validationLoss += error * error;
    }
    trainingLoss /= train.length;
    validationLoss /= validation.length;
    console.error(`epoch=${epoch} train_mse=${trainingLoss.toFixed(6)} val_mse=${validationLoss.toFixed(6)}`);
    if (validationLoss < bestLoss) {
      bestLoss = validationLoss;
      best = serializable(model);
      bestEpoch = epoch;
    }
  }
  const saved = { ...best, training: { source: options.input, scorePov: options.scorePov,
    cpScale: CP_SCALE, featureSpec: FEATURE_SPEC, seed: options.seed, hidden: options.hidden,
    epochs: options.epochs,
    learningRate: options.learningRate, minDepth: options.minDepth, trainPositions: train.length,
    rootTrainPositions: rootPositions, colorFlippedPositions: flippedPositions,
    validationPositions: validation.length, skipped, bestEpoch, validationMse: bestLoss,
    split: SPLIT_DESCRIPTION, trainingDataVersion: TRAINING_DATA_VERSION,
  } };
  writeFileSync(options.out, JSON.stringify(saved));
  console.error(`saved=${options.out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
