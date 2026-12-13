import { readFileSync } from 'node:fs';
import { encodeFen, FEATURE_COUNT, FEATURE_SPEC, LINEAR_FEATURE_SPEC, COUNT_FEATURE_SPEC, LEGACY_FEATURE_COUNT, LEGACY_FEATURE_SPEC } from './encoder.js';
import { PIECE_VALUE } from './evaluation.js';

export const CP_SCALE = 400;
export const OUTPUT_LIMIT = 0.995;
export const POSITIONAL_RAW_LIMIT = 0.75;

export function positionalScale(model) {
  return model.positionalScale === undefined ? POSITIONAL_RAW_LIMIT : model.positionalScale;
}

export function scoreToTarget(whiteCp) {
  return Math.tanh(whiteCp / CP_SCALE);
}

export function targetToScore(value) {
  const clipped = Math.max(-OUTPUT_LIMIT, Math.min(OUTPUT_LIMIT, value));
  return Math.round(CP_SCALE * Math.atanh(clipped));
}

export function createModel(hidden = 32, seed = 1, featureSpec = FEATURE_SPEC) {
  if (!Number.isInteger(hidden) || hidden < 1) throw new Error('hidden must be positive');
  const featureCount = featureSpec === FEATURE_SPEC ? FEATURE_COUNT :
    featureSpec === LINEAR_FEATURE_SPEC ? FEATURE_COUNT :
    featureSpec === COUNT_FEATURE_SPEC ? FEATURE_COUNT :
    featureSpec === LEGACY_FEATURE_SPEC ? LEGACY_FEATURE_COUNT : 0;
  if (!featureCount) throw new Error('Unknown feature specification');
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const w1 = new Float32Array(featureCount * hidden);
  for (let i = 0; i < w1.length; i++) w1[i] = (random() - 0.5) * 0.04;
  const w2 = new Float32Array(hidden);
  for (let i = 0; i < hidden; i++) w2[i] = (random() - 0.5) * 0.04;
  // A trainable linear path gives piece values a shared effect at every square.
  const direct = [FEATURE_SPEC, LINEAR_FEATURE_SPEC].includes(featureSpec)
    ? Float32Array.from('pnbrq'.split('').map(piece => PIECE_VALUE[piece] / CP_SCALE)
      .concat('pnbrq'.split('').map(piece => -PIECE_VALUE[piece] / CP_SCALE)))
    : undefined;
  return { featureSpec, hidden, w1, b1: new Float32Array(hidden), w2, b2: 0, direct };
}

export function validateModel(model) {
  const featureCount = model.featureSpec === FEATURE_SPEC ? FEATURE_COUNT :
    model.featureSpec === LINEAR_FEATURE_SPEC ? FEATURE_COUNT :
    model.featureSpec === COUNT_FEATURE_SPEC ? FEATURE_COUNT :
    model.featureSpec === LEGACY_FEATURE_SPEC ? LEGACY_FEATURE_COUNT : 0;
  if (!featureCount || !Number.isInteger(model.hidden) || model.hidden < 1 ||
      model.w1?.length !== featureCount * model.hidden || model.b1?.length !== model.hidden ||
      model.w2?.length !== model.hidden || !Number.isFinite(model.b2) ||
      ([FEATURE_SPEC, LINEAR_FEATURE_SPEC].includes(model.featureSpec) && model.direct?.length !== 10)) {
    throw new Error('Model shape or feature specification does not match this engine');
  }
  for (const values of [model.w1, model.b1, model.w2, ...(model.direct ? [model.direct] : [])]) {
    if (!Array.from(values).every(Number.isFinite)) throw new Error('Model has non-finite weights');
  }
  if (!Number.isFinite(positionalScale(model)) || positionalScale(model) <= 0 || positionalScale(model) > 2 ||
      (model.positionalScale !== undefined && model.featureSpec !== FEATURE_SPEC)) throw new Error('Invalid positional scale for model');
  return model;
}

export function loadModel(path) {
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  if (!saved.training || saved.training.trainPositions < 1 || saved.training.validationPositions < 1 ||
      !['white', 'stm'].includes(saved.training.scorePov) || saved.training.cpScale !== CP_SCALE) {
    throw new Error('Model file lacks compatible training metadata');
  }
  return validateModel({
    ...saved,
    w1: Float32Array.from(saved.w1),
    b1: Float32Array.from(saved.b1),
    w2: Float32Array.from(saved.w2),
    direct: saved.direct ? Float32Array.from(saved.direct) : undefined,
  });
}

export function forward(model, features) {
  const hidden = new Float32Array(model.hidden);
  for (let j = 0; j < model.hidden; j++) hidden[j] = model.b1[j];
  for (const feature of features) {
    const offset = feature * model.hidden;
    for (let j = 0; j < model.hidden; j++) hidden[j] += model.w1[offset + j];
  }
  let materialRaw = 0;
  if (model.direct) {
    for (const feature of features) {
      if (feature >= LEGACY_FEATURE_COUNT) materialRaw += model.direct[feature - LEGACY_FEATURE_COUNT];
    }
  }
  let positionalRaw = model.b2;
  for (let j = 0; j < model.hidden; j++) {
    if (hidden[j] < 0) hidden[j] = 0;
    positionalRaw += hidden[j] * model.w2[j];
  }
  const bounded = model.featureSpec === FEATURE_SPEC;
  const positional = bounded ? Math.tanh(positionalRaw) : positionalRaw;
  const scale = positionalScale(model);
  const raw = materialRaw + (bounded ? scale * positional : positional);
  const positionalDerivative = bounded ? scale * (1 - positional * positional) : 1;
  return { hidden, value: Math.tanh(raw), positionalDerivative };
}

export function neuralEvaluation(model) {
  validateModel(model);
  return board => {
    const whiteCp = targetToScore(forward(model, encodeFen(board.fen(), model.featureSpec)).value);
    return board.turn() === 'w' ? whiteCp : -whiteCp;
  };
}
