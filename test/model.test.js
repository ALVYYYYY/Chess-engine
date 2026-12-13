import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFen, FEATURE_COUNT, LEGACY_FEATURE_SPEC } from '../src/encoder.js';
import { createModel, forward, scoreToTarget, targetToScore, neuralEvaluation, validateModel } from '../src/model.js';
import { sampleFromRecord, trainOne } from '../scripts/train.js';

test('encoding includes pieces, side and castling rights', () => {
  const white = encodeFen('4k3/8/8/8/8/8/8/4K3 w Kq - 0 1');
  const black = encodeFen('4k3/8/8/8/8/8/8/4K3 b Kq - 0 1');
  assert.ok(white.includes(769));
  assert.ok(white.includes(772));
  assert.ok(!white.includes(768));
  assert.ok(black.includes(768));
  assert.equal(FEATURE_COUNT, 783);
  const withQueen = encodeFen('4k3/8/8/8/8/8/8/3QK3 w - - 0 1');
  const withoutQueen = encodeFen('4k3/8/8/8/8/8/8/4K3 w - - 0 1');
  assert.ok(withQueen.includes(777));
  assert.ok(!withoutQueen.includes(777));
  assert.ok(!encodeFen('4k3/8/8/8/8/8/8/3QK3 w - - 0 1', LEGACY_FEATURE_SPEC).includes(777));
});

test('model training lowers error on a repeated example and converts score POV', () => {
  const record = { fen: '4k3/8/8/8/8/8/8/4K3 b - -', evals: [{ depth: 25, pvs: [{ cp: 300 }] }] };
  const example = sampleFromRecord(record, 'stm');
  assert.ok(example.target < 0);
  const model = createModel(8, 7);
  const before = Math.abs(forward(model, example.features).value - example.target);
  for (let i = 0; i < 200; i++) trainOne(model, example, 0.01);
  const after = Math.abs(forward(model, example.features).value - example.target);
  assert.ok(after < before);
  const evaluate = neuralEvaluation(model);
  const board = { fen: () => record.fen, turn: () => 'b' };
  assert.ok(evaluate(board) > 0);
  assert.ok(Math.abs(targetToScore(scoreToTarget(300)) - 300) <= 1);
});

test('new model values a missing queen before positional training', () => {
  const model = createModel(8, 7);
  const evaluate = neuralEvaluation(model);
  const whiteTurn = fen => ({ fen: () => fen, turn: () => 'w' });
  assert.ok(evaluate(whiteTurn('rnb1kbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1')) > 600);
  assert.ok(evaluate(whiteTurn('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNB1KBNR w KQkq - 0 1')) < -600);
  model.b2 = 1000;
  assert.ok(evaluate(whiteTurn('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNB1KBNR w KQkq - 0 1')) < -500);
  model.b2 = -1000;
  assert.ok(evaluate(whiteTurn('rnb1kbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1')) > 500);
});

test('saved positional scale bounds the correction and scales its training gradient', () => {
  const model = createModel(8, 7), features = encodeFen('4k3/8/8/8/8/8/8/4K3 w - - 0 1');
  model.w2.fill(0); model.b2 = 1;
  const legacy = forward(model, features);
  assert.ok(Math.abs(legacy.value - Math.tanh(0.75 * Math.tanh(1))) < 1e-7);
  model.positionalScale = 0.25;
  const scaled = forward(model, features);
  assert.ok(Math.abs(scaled.value - Math.tanh(0.25 * Math.tanh(1))) < 1e-7);
  assert.ok(Math.abs(scaled.positionalDerivative * 3 - legacy.positionalDerivative) < 1e-7);
  for (const bad of [0, -1, NaN, Infinity, 3, null, '0.25', true]) {
    model.positionalScale = bad;
    assert.throws(() => validateModel(model), /positional scale/);
  }
});
