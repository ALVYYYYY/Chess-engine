import test from 'node:test';
import assert from 'node:assert/strict';
import { collectSamples, normalizeRow } from '../scripts/fetch-lichess-sample.js';

const makeRow = (fen, depth, cp) => ({ row: { fen, depth, cp, mate: null, knodes: 100, line: 'e2e4' } });

test('normalizes dataset viewer rows and prefers the deepest duplicate', async () => {
  const a = '4k3/8/8/8/8/8/4P3/4K3 w - -';
  const b = '4k3/8/8/8/8/8/3P4/4K3 w - -';
  const pages = [
    [makeRow(a, 20, 80), makeRow(a, 25, 90)],
    [makeRow(b, 30, 120)],
  ];
  let call = 0;
  const fakeFetch = async () => ({ ok: true, json: async () => ({ rows: pages[call++] }) });
  const result = await collectSamples({ count: 2, stride: 100, maxPages: 2, fetchImpl: fakeFetch, minIntervalMs: 0 });
  assert.equal(result.records.length, 2);
  assert.equal(result.records[0].evals[0].depth, 25);
  assert.equal(result.records[1].evals[0].pvs[0].cp, 120);
  assert.deepEqual(result.offsets, [0, 100]);
  assert.equal(normalizeRow({ fen: a, depth: 2, cp: 50 }), null);
});

test('retries a temporary 502 and resumes from a checkpoint', async () => {
  const a = '4k3/8/8/8/8/8/4P3/4K3 w - -';
  const b = '4k3/8/8/8/8/8/3P4/4K3 w - -';
  let calls = 0;
  let saved;
  const result = await collectSamples({ count: 2, stride: 100, maxPages: 2,
    minIntervalMs: 0,
    startPage: 1, initialRecords: [normalizeRow(makeRow(a, 20, 80).row)], initialOffsets: [0],
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 502 };
      return { ok: true, json: async () => ({ rows: [makeRow(b, 30, 120)] }) };
    },
    sleepImpl: async () => {},
    onCheckpoint: state => { saved = state; },
  });
  assert.equal(calls, 2);
  assert.equal(result.records.length, 2);
  assert.equal(saved.nextPage, 2);
  assert.deepEqual(saved.offsets, [0, 100]);
});

test('skips a persistently broken server page after retries', async () => {
  const fen = '4k3/8/8/8/8/8/4P3/4K3 w - -';
  let calls = 0;
  const result = await collectSamples({ count: 1, stride: 100, maxPages: 2,
    minIntervalMs: 0,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      calls++;
      if (calls <= 6) return { ok: false, status: 502 };
      return { ok: true, json: async () => ({ rows: [makeRow(fen, 20, 80)] }) };
    },
  });
  assert.equal(calls, 7);
  assert.deepEqual(result.skippedOffsets, [0]);
  assert.deepEqual(result.offsets, [100]);
  assert.equal(result.records.length, 1);
});

test('waits for Retry-After when the dataset API rate-limits requests', async () => {
  const fen = '4k3/8/8/8/8/8/4P3/4K3 w - -';
  const delays = [];
  let calls = 0;
  const result = await collectSamples({ count: 1, maxPages: 1, minIntervalMs: 0,
    sleepImpl: async ms => { delays.push(ms); },
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 429, headers: { get: () => '2' } };
      return { ok: true, json: async () => ({ rows: [makeRow(fen, 20, 80)] }) };
    },
  });
  assert.equal(result.records.length, 1);
  assert.deepEqual(delays, [2000]);
});
