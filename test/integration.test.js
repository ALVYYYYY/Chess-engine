import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';
import { search, MATE } from '../src/search.js';
import { existsSync } from 'node:fs';
import { loadModel, neuralEvaluation } from '../src/model.js';
import { fileURLToPath } from 'node:url';

const legalUci = board => board.moves({ verbose: true }).map(m => m.from + m.to + (m.promotion || ''));

test('trained tactical candidate avoids the reproduced Nxe5 piece loss at depth five', { timeout: 25000 }, t => {
  const path = fileURLToPath(new URL('../data/model-tactical-candidate.json', import.meta.url));
  if (!existsSync(path)) return t.skip('Trained tactical weights have not been generated on this machine');
  const model = loadModel(path), evaluate = neuralEvaluation(model), board = new Chess();
  for (const move of ['c4', 'e5', 'Nc3', 'Nf6', 'Nf3', 'Nc6', 'g3', 'd5', 'cxd5', 'Nxd5', 'Bg2', 'Nxc3', 'bxc3', 'Be7']) board.move(move);
  const fen = board.fen(), history = board.history();
  const result = search(board, { evaluate, maxDepth: 5, maxNodes: 300000, timeMs: 20000 });
  assert.equal(result.depth, 5);
  assert.ok(legalUci(board).includes(result.move));
  assert.notEqual(result.move, 'f3e5', 'must not sacrifice a knight for one pawn here');
  assert.equal(board.fen(), fen);
  assert.deepEqual(board.history(), history);
  board.move('Nxe5'); board.move('Nxe5');
  assert.ok(evaluate(board) < 0, 'the trained evaluator must recognize White is worse after losing the knight');
});

for (const fen of [
  'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1',
  '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1',
  '4k3/P7/8/8/8/8/8/4K3 w - - 0 1',
]) {
  test(`returns a legal move and preserves board for ${fen}`, () => {
    const board = new Chess(fen);
    const before = board.fen();
    const result = search(board, { maxDepth: 2, maxNodes: 3000, timeMs: 3000 });
    assert.ok(legalUci(board).includes(result.move));
    assert.equal(board.fen(), before);
  });
}

test('finds mate in one', () => {
  const board = new Chess('7k/5Q2/6K1/8/8/8/8/8 w - - 0 1');
  const result = search(board, { maxDepth: 2, timeMs: 3000 });
  board.move(result.move);
  assert.equal(board.isCheckmate(), true);
  assert.equal(result.score, MATE - 1);
});

test('checkmate and stalemate have different terminal scores', () => {
  const mate = search(new Chess('7k/6Q1/6K1/8/8/8/8/8 b - - 0 1'));
  const stale = search(new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1'));
  assert.equal(mate.move, null);
  assert.equal(mate.score, -MATE);
  assert.equal(stale.move, null);
  assert.equal(stale.score, 0);
});

test('draw history is preserved and cannot leak through the table', () => {
  const board = new Chess();
  for (const move of ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1', 'Ng8']) board.move(move);
  const history = board.history();
  const drawn = search(board, { evaluate: () => 123, maxDepth: 2 });
  assert.equal(drawn.move, null);
  assert.equal(drawn.score, 0);
  const fresh = search(new Chess(board.fen()), { evaluate: () => 123, maxDepth: 1 });
  assert.ok(fresh.move);
  assert.equal(fresh.score, -123);
  assert.deepEqual(board.history(), history);
});

test('table scores cannot leak between evaluators', () => {
  const first = search(new Chess(), { evaluate: () => 123, maxDepth: 1 });
  const second = search(new Chess(), { evaluate: () => 456, maxDepth: 1 });
  assert.equal(first.score, -123);
  assert.equal(second.score, -456);
});

test('bounded table agrees with search without a table near a fifty-move draw', () => {
  const fen = '4k3/8/8/8/8/8/4R3/4K3 w - - 96 50';
  const withTable = search(new Chess(fen), { maxDepth: 3, timeMs: 5000, ttMaxEntries: 8 });
  const without = search(new Chess(fen), { maxDepth: 3, timeMs: 5000, useTT: false });
  assert.equal(withTable.depth, 3);
  assert.equal(without.depth, 3);
  assert.equal(withTable.score, without.score);
  assert.equal(withTable.move, without.move);
  assert.ok(withTable.ttEntries <= 8);
});

test('checkmate overrides a fifty-move draw', () => {
  const result = search(new Chess('7k/6Q1/6K1/8/8/8/8/8 b - - 100 80'));
  assert.equal(result.score, -MATE);
  assert.equal(result.move, null);
});

test('an immediate deadline returns a legal fallback with no completed depth', () => {
  const board = new Chess();
  const result = search(board, { timeMs: 0 });
  assert.ok(legalUci(board).includes(result.move));
  assert.equal(result.depth, 0);
  assert.equal(result.stopped, 'time');
  assert.ok(Number.isFinite(result.score));
});
