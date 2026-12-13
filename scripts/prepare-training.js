import { createWriteStream, readFileSync, statSync, renameSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFile } from 'node:fs/promises';
import { loadTrainingData, SPLIT_DESCRIPTION, TRAINING_DATA_VERSION } from './train.js';
import { FEATURE_SPEC, FEATURE_COUNT } from '../src/encoder.js';

export const FEATURE_SLOTS = 136;
export const RECORD_BYTES = 280;

export function sourceSettings(options) {
  const stat = statSync(options.input);
  return { input: resolve(options.input), size: stat.size, mtimeMs: stat.mtimeMs,
    trainingDataVersion: TRAINING_DATA_VERSION,
    limit: options.limit, minDepth: options.minDepth, scorePov: options.scorePov, flipColors: !!options.flipColors };
}

export function reusableCache(path, options) {
  try {
    const metadata = JSON.parse(readFileSync(`${path}.meta.json`, 'utf8'));
    return metadata.format === 'chess-value-training-v1' && metadata.featureSpec === FEATURE_SPEC &&
      metadata.recordBytes === RECORD_BYTES && metadata.featureSlots === FEATURE_SLOTS &&
      statSync(path).size === metadata.records * RECORD_BYTES &&
      JSON.stringify(metadata.sourceSettings) === JSON.stringify(sourceSettings(options));
  } catch { return false; }
}

export async function prepareTrainingCache(options) {
  if (!options.input || !options.out || !['white', 'stm'].includes(options.scorePov) ||
      !Number.isInteger(options.limit) || options.limit < 2 || !Number.isInteger(options.minDepth) || options.minDepth < 0) {
    throw new Error('Use --input data.jsonl --out data.cache --score-pov white|stm and valid limits');
  }
  if ([resolve(options.out), resolve(`${options.out}.meta.json`)].includes(resolve(options.input))) throw new Error('Cache must not overwrite input');
  const settings = sourceSettings(options);
  const { train, validation, rootPositions, flippedPositions, skipped } = await loadTrainingData(options);
  const temporary = `${options.out}.tmp-${process.pid}`;
  const stream = createWriteStream(temporary);
  // Observe stream failures immediately, including while a backpressure wait is pending.
  const completed = new Promise((resolve, reject) => { stream.on('finish', resolve); stream.on('error', reject); });
  completed.catch(() => {});
  const hash = createHash('sha256');
  try {
    for (const [examples, flag] of [[train, 0], [validation, 1]]) {
      for (let offset = 0; offset < examples.length; offset += 4096) {
        if (options.shouldStop?.() || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) throw new Error('Training preparation interrupted or time budget exhausted');
        const batch = examples.slice(offset, offset + 4096);
        const block = Buffer.alloc(batch.length * RECORD_BYTES);
        for (let row = 0; row < batch.length; row++) {
          const { features, target } = batch[row];
          if (features.length > FEATURE_SLOTS) throw new Error('Too many active features');
          const start = row * RECORD_BYTES;
          block.writeUInt16LE(features.length, start);
          for (let i = 0; i < FEATURE_SLOTS; i++) block.writeUInt16LE(features[i] ?? FEATURE_COUNT, start + 2 + i * 2);
          block.writeFloatLE(target, start + 274);
          block[start + 278] = flag;
        }
        hash.update(block);
        if (!stream.write(block)) await once(stream, 'drain');
      }
    }
    stream.end(); await completed;
    const metadata = { format: 'chess-value-training-v1', featureSpec: FEATURE_SPEC, featureCount: FEATURE_COUNT,
      featureSlots: FEATURE_SLOTS, recordBytes: RECORD_BYTES, cpScale: 400, source: options.input,
      scorePov: options.scorePov, minDepth: options.minDepth, sourceSettings: settings,
      records: train.length + validation.length, trainPositions: train.length, rootTrainPositions: rootPositions,
      colorFlippedPositions: flippedPositions, validationPositions: validation.length, skipped,
      cacheSha256: hash.digest('hex'),
      split: SPLIT_DESCRIPTION, trainingDataVersion: TRAINING_DATA_VERSION };
    await writeFile(`${temporary}.meta.json`, JSON.stringify(metadata, null, 2) + '\n');
    renameSync(temporary, options.out);
    renameSync(`${temporary}.meta.json`, `${options.out}.meta.json`);
    return metadata;
  } catch (error) {
    stream.destroy(error);
    await completed.catch(() => {});
    if (!stream.closed) await new Promise(resolve => stream.once('close', resolve));
    for (const path of [temporary, `${temporary}.meta.json`]) rmSync(path, { force: true });
    throw error;
  }
}

async function main() {
  const options = { limit: 100000, minDepth: 12, flipColors: false };
  for (let i = 2; i < process.argv.length; i++) {
    const key = process.argv[i];
    if (key === '--flip-colors') { options.flipColors = true; continue; }
    if (!['--input', '--out', '--score-pov', '--limit', '--min-depth'].includes(key)) throw new Error(`Unknown option: ${key}`);
    const value = process.argv[++i];
    const name = key.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    options[name] = ['limit', 'minDepth'].includes(name) ? Number(value) : value;
  }
  const result = await prepareTrainingCache(options);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
