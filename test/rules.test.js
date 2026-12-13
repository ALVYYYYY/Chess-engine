import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';
import { searchRules } from '../src/rules.js';
import { uci, search } from '../src/search.js';

const positions = [
  undefined,
  'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1',
  '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1',
  '4k3/P7/8/8/8/8/8/4K3 w - - 0 1',
  'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1',
];

test('fast chess.js adapter matches public legal moves, make/unmake, hash and draws', () => {
  for (const fen of positions) {
    const board = new Chess(fen), publicBoard = new Chess(fen);
    const rules = searchRules(board);
    const initial = board.fen(), hash = board.hash();
    assert.deepEqual(rules.moves().map(uci).sort(), publicBoard.moves({ verbose: true }).map(uci).sort());
    for (const move of rules.moves()) {
      rules.move(move); publicBoard.move(uci(move));
      assert.equal(board.fen(), publicBoard.fen());
      assert.equal(board.hash(), publicBoard.hash());
      assert.equal(board.isGameOver(), publicBoard.isGameOver());
      rules.undo(); publicBoard.undo();
      assert.equal(board.fen(), initial);
      assert.equal(board.hash(), hash);
      assert.deepEqual(board.history(), []);
    }
  }
});

test('fast move bookkeeping preserves threefold repetition and undo', () => {
  const board = new Chess(), rules = searchRules(board);
  for (const move of ['g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3', 'g8f6', 'f3g1', 'f6g8']) rules.move(rules.moves().find(m => uci(m) === move));
  assert.equal(board.isThreefoldRepetition(), true);
  rules.undo();
  assert.equal(board.isThreefoldRepetition(), false);
  while (board.history().length) rules.undo();
  assert.equal(board.fen(), new Chess().fen());
  assert.equal(board.isThreefoldRepetition(), false);
});

test('legal move tree counts match start position and Kiwipete reference counts', () => {
  function perft(rules, depth) {
    if (!depth) return 1;
    let nodes = 0;
    for (const move of rules.moves()) { rules.move(move); nodes += perft(rules, depth - 1); rules.undo(); }
    return nodes;
  }
  assert.equal(perft(searchRules(new Chess()), 3), 8902);
  assert.equal(perft(searchRules(new Chess(positions.at(-1))), 2), 2039);
});

test('search through the fast adapter agrees with public API search', () => {
  for (const fen of [positions[0], positions[2], positions[3]]) {
    const fast = search(new Chess(fen), { maxDepth: 2, timeMs: 5000 });
    const publicResult = search(new Chess(fen), { maxDepth: 2, timeMs: 5000, useFastRules: false });
    assert.equal(fast.depth, 2);
    assert.equal(publicResult.depth, 2);
    assert.equal(fast.move, publicResult.move);
    assert.equal(fast.score, publicResult.score);
    assert.equal(fast.nodes, publicResult.nodes);
  }
});
