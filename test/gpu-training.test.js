import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { prepareTrainingCache, reusableCache, RECORD_BYTES, FEATURE_SLOTS } from '../scripts/prepare-training.js';
import { loadTrainingData } from '../scripts/train.js';
import { loadModel, forward } from '../src/model.js';
import { encodeFen, FEATURE_COUNT } from '../src/encoder.js';

function fixture(path) {
  const records = [];
  for (const rank of [2, 3, 4, 5, 6]) for (let file = 0; file < 8; file++) {
    const rows = ['4k3', ...Array(6).fill('8'), '4K3'];
    rows[8 - rank] = (file ? String(file) : '') + 'P' + (file < 7 ? String(7 - file) : '');
    records.push({ fen: `${rows.join('/')} w - - 0 1`, evals: [{ depth: 20, pvs: [{ cp: 100 + rank * 10 }] }] });
  }
  writeFileSync(path, records.map(JSON.stringify).join('\n'));
}
function cleanup(dir) {
  assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep));
  assert.ok(dir.split(sep).at(-1).startsWith('chess-gpu-'));
  rmSync(dir, { recursive: true, force: true });
}

test('GPU data cache preserves JS features, repeated counts, targets, augmentation and held-out split', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chess-gpu-'));
  try {
    const input = join(dir, 'positions.jsonl'), out = join(dir, 'positions.cache');
    fixture(input);
    const options = { input, out, limit: 40, minDepth: 12, scorePov: 'white', flipColors: true };
    const metadata = await prepareTrainingCache(options);
    const expected = await loadTrainingData(options);
    assert.equal(metadata.trainPositions, expected.train.length);
    assert.equal(metadata.validationPositions, expected.validation.length);
    assert.ok(metadata.colorFlippedPositions > 0);
    const data = readFileSync(out);
    let record = 0;
    for (const [examples, flag] of [[expected.train, 0], [expected.validation, 1]]) for (const example of examples) {
      const start = record++ * RECORD_BYTES;
      const count = data.readUInt16LE(start);
      const features = Array.from({ length: count }, (_, i) => data.readUInt16LE(start + 2 + i * 2));
      assert.deepEqual(features, example.features);
      assert.ok(Math.abs(data.readFloatLE(start + 274) - example.target) < 1e-7);
      assert.equal(data[start + 278], flag);
      for (let i = count; i < FEATURE_SLOTS; i++) assert.equal(data.readUInt16LE(start + 2 + i * 2), FEATURE_COUNT);
    }
    assert.equal(data.length, record * RECORD_BYTES);
    assert.equal(reusableCache(out, options), true);
    assert.equal(reusableCache(out, { ...options, flipColors: false }), false);
    await assert.rejects(prepareTrainingCache({ ...options, out: input }), /overwrite input/);
  } finally { cleanup(dir); }
});

test('PyTorch CPU training exports weights with identical Node.js predictions', { timeout: 120000 }, async t => {
  const python = fileURLToPath(new URL(process.platform === 'win32' ? '../.venv/Scripts/python.exe' : '../.venv/bin/python', import.meta.url));
  if (!existsSync(python)) return t.skip('Project Python environment is not installed');
  const available = spawnSync(python, ['-c', 'import torch, numpy'], { encoding: 'utf8', timeout: 15000 });
  if (available.status !== 0) return t.skip('PyTorch/NumPy are not installed; GPU runtime is unverified');
  const dir = mkdtempSync(join(tmpdir(), 'chess-gpu-'));
  try {
    const input = join(dir, 'positions.jsonl'), cache = join(dir, 'positions.cache'), out = join(dir, 'model.json');
    fixture(input);
    await prepareTrainingCache({ input, out: cache, limit: 40, minDepth: 12, scorePov: 'white', flipColors: true });
    const trained = spawnSync(python, ['scripts/train_gpu.py', '--cache', cache, '--out', out, '--device', 'cpu',
      '--epochs', '3', '--hidden', '8', '--batch-size', '16', '--learning-rate', '0.003', '--positional-scale', '0.25'],
    { encoding: 'utf8', timeout: 60000, cwd: new URL('..', import.meta.url) });
    assert.equal(trained.status, 0, trained.stdout + trained.stderr);
    const model = loadModel(out);
    assert.equal(model.training.backend, 'pytorch');
    assert.equal(model.training.device, 'cpu');
    assert.equal(model.positionalScale, 0.25);
    assert.ok(Number.isFinite(model.training.validationMse));
    const fens = ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      '4k3/8/8/8/8/8/PP6/3QK3 b - - 0 1'];
    const features = fens.map(fen => encodeFen(fen));
    const predicted = spawnSync(python, ['-c',
      'import sys,json,torch; sys.path.insert(0,"scripts"); from train_gpu import make_model,initialize_model; saved=json.load(open(sys.argv[1])); m=make_model(torch,saved["hidden"]); initialize_model(m,saved,torch); rows=json.load(sys.stdin); x=torch.zeros((len(rows),783)); [x[i].scatter_add_(0,torch.tensor(row),torch.ones(len(row))) for i,row in enumerate(rows)]; print(json.dumps(m(x).detach().tolist()))', out],
    { input: JSON.stringify(features), encoding: 'utf8', timeout: 15000, cwd: new URL('..', import.meta.url) });
    assert.equal(predicted.status, 0, predicted.stderr);
    const reference = JSON.parse(predicted.stdout.trim());
    for (let i = 0; i < features.length; i++) assert.ok(Math.abs(forward(model, features[i]).value - reference[i]) < 1e-5);
  } finally { cleanup(dir); }
});
