import test from 'node:test';
import assert from 'node:assert/strict';
import { search, MATE, uci } from '../src/search.js';

// A tiny deterministic game tree tests search behavior without depending on the
// chess rules package. Integration tests below use real boards when installed.
class TreeBoard {
  constructor(root) { this.node = root; this.stack = []; }
  moves() { return (this.node.children || []).map(edge => ({ from: edge.from, to: edge.to, promotion: edge.promotion, captured: edge.captured, piece: edge.piece || 'q', child: edge.child })); }
  move(move) { this.stack.push(this.node); this.node = move.child; }
  undo() { this.node = this.stack.pop(); }
  inCheck() { return !!this.node.check; }
  isStalemate() { return !this.node.check && !this.node.children?.length && !!this.node.terminal; }
  isDrawByFiftyMoves() { return !!this.node.fifty; }
  isInsufficientMaterial() { return !!this.node.insufficient; }
  isThreefoldRepetition() { return !!this.node.repetition; }
}

test('selects a mate in one and reports mate score', () => {
  const mate = { check: true, children: [] };
  const quiet = { value: 20, children: [{ from: 'a8', to: 'a7', child: { value: -20 } }] };
  const board = new TreeBoard({ children: [
    { from: 'a1', to: 'a2', child: quiet },
    { from: 'h1', to: 'h8', child: mate },
  ] });
  const result = search(board, { evaluate: b => b.node.value || 0, maxDepth: 2, timeMs: 1000 });
  assert.equal(result.move, 'h1h8');
  assert.equal(result.score, MATE - 1);
  assert.equal(result.depth, 1);
  assert.equal(board.stack.length, 0);
});

test('returns last completed move when node budget interrupts next depth', () => {
  const board = new TreeBoard({ children: [
    { from: 'a1', to: 'a2', child: { value: -10 } },
    { from: 'b1', to: 'b2', child: { value: -20 } },
  ] });
  const result = search(board, { evaluate: b => b.node.value || 0, maxDepth: 4, maxNodes: 5, timeMs: 1000 });
  assert.equal(result.move, 'b1b2');
  assert.equal(result.depth, 1);
  assert.equal(board.stack.length, 0);
});

test('draws override evaluation and promotion UCI retains suffix', () => {
  const board = new TreeBoard({ children: [{ from: 'a7', to: 'a8', promotion: 'q', child: { fifty: true, value: -500 } }] });
  const result = search(board, { evaluate: b => b.node.value || 0, maxDepth: 1, timeMs: 1000 });
  assert.ok(result.score === 0);
  assert.equal(result.move, 'a7a8q');
  assert.equal(uci({ from: 'e7', to: 'e8', promotion: 'n' }), 'e7e8n');
});

test('quiescence sees the recapture beyond a nominal depth-one leaf', () => {
  const board = new TreeBoard({ children: [
    { from: 'd1', to: 'd5', captured: 'p', child: { value: -100, children: [
      { from: 'd8', to: 'd5', captured: 'q', child: { value: -800 } },
    ] } },
    { from: 'd1', to: 'c1', child: { value: 0 } },
  ] });
  const result = search(board, { maxDepth: 1, evaluate: b => b.node.value || 0 });
  assert.equal(result.move, 'd1c1');
  assert.equal(result.score, 0);
  assert.equal(board.stack.length, 0);
});

test('quiescence searches quiet evasions without evaluating a checked board, even at its cap', () => {
  const board = new TreeBoard({ children: [{ from: 'h1', to: 'h7', child: {
    check: true, children: [{ from: 'h8', to: 'g8', child: { value: 75 } }],
  } }] });
  const result = search(board, { maxDepth: 1, maxQuiescencePly: 0, evaluate: b => {
    assert.equal(b.inCheck(), false);
    return b.node.value || 0;
  } });
  assert.equal(result.score, 75);
});

test('evaluation errors restore the board through every search frame', () => {
  const board = new TreeBoard({ children: [{ from: 'a1', to: 'a2', child: {} }] });
  assert.throws(() => search(board, { evaluate: () => { throw new Error('broken evaluator'); } }), /broken evaluator/);
  assert.equal(board.stack.length, 0);
});
