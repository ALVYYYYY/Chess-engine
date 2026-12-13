import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cpus, platform, arch } from 'node:os';
import { createHash } from 'node:crypto';
import { Chess } from 'chess.js';
import { search, uci } from '../src/search.js';
import { materialEvaluation } from '../src/evaluation.js';
import { loadModel, neuralEvaluation } from '../src/model.js';

const options = { positions: 'benchmarks/positions.txt', timeMs: 250, depth: 4, rounds: 2, nodes: 2000000, models: [] };
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i];
  if (!['--positions', '--time-ms', '--depth', '--rounds', '--nodes', '--model', '--out', '--before'].includes(key)) throw new Error(`Unknown option: ${key}`);
  const value = process.argv[++i];
  if (value === undefined) throw new Error(`Missing ${key}`);
  if (key === '--model') options.models.push(value);
  else options[key.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = ['--time-ms', '--depth', '--rounds', '--nodes'].includes(key) ? Number(value) : value;
}
if (![options.depth, options.rounds, options.nodes].every(v => Number.isInteger(v) && v > 0) || !(options.timeMs > 0)) throw new Error('Invalid benchmark limits');
const positions = readFileSync(options.positions, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
const variants = [
  { name: 'material/public-rules', evaluate: materialEvaluation, useFastRules: false },
  { name: 'material/basic', evaluate: materialEvaluation, useTT: false, useHistory: false },
  { name: 'material/ordered', evaluate: materialEvaluation, useTT: false },
  { name: 'material/tt', evaluate: materialEvaluation },
];
if (options.before) variants.unshift({ name: 'material/before', evaluate: materialEvaluation,
  search: (await import(pathToFileURL(resolve(options.before)).href)).search });
for (const path of options.models) {
  const model = loadModel(path);
  variants.push({ name: path, evaluate: neuralEvaluation(model), model: { hidden: model.hidden,
    sha256: createHash('sha256').update(readFileSync(path)).digest('hex'), training: model.training } });
}
// Warm the same inference and rules code before collecting timing samples.
for (const variant of variants) (variant.search || search)(new Chess(), { ...variant, timeMs: 50, maxDepth: 1, maxNodes: 2000000 });
const rows = [];
for (let round = 0; round < options.rounds; round++) {
  const order = round % 2 ? [...variants].reverse() : variants;
  for (let position = 0; position < positions.length; position++) for (const variant of order) {
    const board = new Chess(positions[position]);
    const result = (variant.search || search)(board, { ...variant, timeMs: options.timeMs, maxDepth: options.depth, maxNodes: options.nodes });
    if (!board.moves({ verbose: true }).some(move => uci(move) === result.move)) throw new Error(`Illegal benchmark move: ${variant.name}`);
    rows.push({ variant: variant.name, round, position, ...result });
  }
}
const summary = variants.map(variant => {
  const samples = rows.filter(row => row.variant === variant.name);
  const total = key => samples.reduce((sum, row) => sum + (row[key] || 0), 0);
  return { variant: variant.name, samples: samples.length, averageDepth: total('depth') / samples.length,
    completedTargetDepth: samples.filter(row => row.depth >= options.depth).length,
    nodesPerSecond: 1000 * total('nodes') / total('timeMs'), averageTimeMs: total('timeMs') / samples.length,
    maxOverrunMs: Math.max(0, ...samples.map(row => row.timeMs - options.timeMs)),
    ttCutoffs: total('ttCutoffs'), model: variant.model };
});
const report = { createdAt: new Date().toISOString(), environment: { node: process.version, platform: platform(), arch: arch(), cpu: cpus()[0]?.model },
  engineSources: Object.fromEntries(['src/search.js', 'src/rules.js', 'src/model.js', 'src/encoder.js'].map(path =>
    [path, createHash('sha256').update(readFileSync(new URL(`../${path}`, import.meta.url))).digest('hex')])),
  settings: options, positions, summary, rows };
if (options.out) writeFileSync(options.out, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
