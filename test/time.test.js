import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateTime, FEN_ONLY_TIME_MS } from '../src/time.js';

test('10+5 FEN-only fallback spends some main time without exhausting it in a normal game', () => {
  assert.equal(allocateTime(), FEN_ONLY_TIME_MS);
  assert.equal(FEN_ONLY_TIME_MS, 8000);
});

test('clock-aware budget spends main time and protects low clocks', () => {
  assert.equal(allocateTime({ remainingMs: 600000, incrementMs: 5000 }), 18500);
  assert.equal(allocateTime({ remainingMs: 10000, incrementMs: 5000 }), 1500);
  assert.equal(allocateTime({ remainingMs: 2000, incrementMs: 5000 }), 300);
  assert.ok(allocateTime({ remainingMs: 100, incrementMs: 5000 }) < 100);
});
