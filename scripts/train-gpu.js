import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { prepareTrainingCache, reusableCache } from './prepare-training.js';

async function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(signal ? 130 : code ?? 1));
  });
}

async function main() {
  const options = { limit: 100000, minDepth: 12, flipColors: false, device: 'cuda' };
  const trainerArgs = [];
  const trainingFlags = new Set(['--epochs', '--hidden', '--batch-size', '--learning-rate', '--seed', '--init-model', '--threads', '--patience', '--min-delta', '--max-minutes', '--positional-scale']);
  for (let i = 2; i < process.argv.length; i++) {
    const key = process.argv[i];
    if (key === '--flip-colors') { options.flipColors = true; continue; }
    if (key === '--check') { options.check = true; continue; }
    if (key === '--no-amp') { trainerArgs.push(key); continue; }
    if (!trainingFlags.has(key) && !['--python', '--input', '--out', '--cache', '--score-pov', '--limit', '--min-depth', '--device'].includes(key)) throw new Error(`Unknown option: ${key}`);
    const value = process.argv[++i];
    if (value === undefined) throw new Error(`Missing ${key}`);
    if (trainingFlags.has(key)) trainerArgs.push(key, value);
    else {
      const name = key.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      options[name] = ['limit', 'minDepth'].includes(name) ? Number(value) : value;
    }
  }
  const localPython = fileURLToPath(new URL(process.platform === 'win32' ? '../.venv/Scripts/python.exe' : '../.venv/bin/python', import.meta.url));
  const python = options.python || (existsSync(localPython) ? localPython : 'python');
  const trainer = fileURLToPath(new URL('./train_gpu.py', import.meta.url));
  if (!options.check && (!options.input || !options.out || !['white', 'stm'].includes(options.scorePov))) {
    throw new Error('Use --input positions.jsonl --out data/model-gpu.json --score-pov white, or --check; see docs/training.md');
  }
  const checked = await run(python, [trainer, '--check', '--device', options.device]);
  if (checked || options.check) { process.exitCode = checked; return; }
  const cache = options.cache || `${options.out}.cache`;
  const settings = { ...options, out: cache };
  if (resolve(options.input) === resolve(options.out) || resolve(cache) === resolve(options.out) || resolve(cache) === resolve(options.input)) throw new Error('Input, cache and output must be different files');
  if (reusableCache(cache, settings)) console.error(`Reusing prepared data: ${cache}`);
  else {
    console.error('Preparing labeled positions with the existing Node.js encoder and split...');
    const metadata = await prepareTrainingCache(settings);
    console.error(`Prepared ${metadata.trainPositions} training and ${metadata.validationPositions} validation examples`);
  }
  process.exitCode = await run(python, [trainer, '--cache', cache, '--out', options.out, '--device', options.device, ...trainerArgs]);
}

main().catch(error => { console.error(`${error.message}\nSee docs/training.md for setup instructions.`); process.exitCode = 1; });
