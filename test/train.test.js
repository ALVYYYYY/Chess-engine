import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadModel } from '../src/model.js';
import { colorFlipFen, sampleFromRecord } from '../scripts/train.js';

test('color flip is reversible and swaps the score perspective', () => {
  const fen = 'r3k2r/8/8/3pP3/8/8/8/R3K2R w Kq d6 0 1';
  const flipped = colorFlipFen(fen);
  assert.equal(colorFlipFen(flipped), fen);
  const original = sampleFromRecord({ fen, evals: [{ depth: 20, pvs: [{ cp: 250 }] }] }, 'white');
  const reversed = sampleFromRecord({ fen: flipped, evals: [{ depth: 20, pvs: [{ cp: -250 }] }] }, 'white');
  assert.ok(Math.abs(original.target + reversed.target) < 1e-12);
});

test('training CLI saves compatible trained weights', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chess-training-'));
  try {
    const input = join(dir, 'positions.jsonl');
    const output = join(dir, 'model.json');
    const records = [];
    let validation = 0;
    let training = 0;
    for (const rank of [2, 3, 4, 5, 6]) {
      for (const file of 'abcdefgh') {
        const pawnRow = file === 'a' ? 'P7' : file === 'h' ? '7P' : `${file.charCodeAt(0) - 97}P${104 - file.charCodeAt(0)}`;
        const rows = ['4k3', ...Array(6).fill('8'), '4K3'];
        rows[8 - rank] = pawnRow;
        const record = { fen: `${rows.join('/')} w - -`, evals: [{ depth: 20, pvs: [{ cp: 100 + rank * 10 }] }] };
        const sample = sampleFromRecord(record, 'white');
        if (sample.validation) validation++; else training++;
        records.push(record);
      }
    }
    assert.ok(training > 0 && validation > 0);
    writeFileSync(input, records.map(JSON.stringify).join('\n'));
    const result = spawnSync(process.execPath, ['scripts/train.js', '--input', input, '--out', output,
      '--score-pov', 'white', '--epochs', '2', '--hidden', '8', '--limit', '40', '--flip-colors'],
    { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const model = loadModel(output);
    assert.equal(model.hidden, 8);
    assert.ok(model.training.trainPositions > 0);
    assert.ok(model.training.validationPositions > 0);
    assert.ok(model.training.colorFlippedPositions > 0);
  } finally {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    assert.ok(dir.split(sep).at(-1).startsWith('chess-training-'));
    rmSync(dir, { recursive: true, force: true });
  }
});
