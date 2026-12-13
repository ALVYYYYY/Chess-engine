import test from 'node:test';
import assert from 'node:assert/strict';
import { EngineClient } from '../src/engine-client.js';
import { Chess } from 'chess.js';

test('a worker search responds to stop and returns the last completed iteration', { timeout: 10000 }, async () => {
  const engine = new EngineClient();
  try {
    await engine.ready;
    let last;
    const result = await engine.search('position startpos', { timeMs: 60000, maxDepth: 64 }, iteration => {
      last = iteration;
      engine.stop();
    });
    assert.ok(last);
    assert.equal(result.move, last.move);
    assert.equal(result.depth, last.depth);
    assert.equal(result.stopped, 'stop');
    assert.ok(result.timeMs < 5000);
    assert.doesNotThrow(() => new Chess().move(result.move));
    const next = await engine.search('position startpos moves e2e4', { maxDepth: 1, timeMs: 1000 });
    const board = new Chess(); board.move('e4');
    assert.doesNotThrow(() => board.move(next.move));
  } finally { await engine.close(); }
});
