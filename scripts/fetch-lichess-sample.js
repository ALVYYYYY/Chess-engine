import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { encodeFen } from '../src/encoder.js';

export const DATASET = 'Lichess/chess-position-evaluations';
const API = 'https://datasets-server.huggingface.co/rows';
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function normalizeRow(row) {
  if (!row || typeof row.fen !== 'string' || !Number.isInteger(row.depth) || row.depth < 12) return null;
  try { encodeFen(row.fen); } catch { return null; }
  const cp = Number.isFinite(row.cp) ? row.cp : undefined;
  const mate = Number.isInteger(row.mate) && row.mate !== 0 ? row.mate : undefined;
  if (cp === undefined && mate === undefined) return null;
  const pv = { line: typeof row.line === 'string' ? row.line : '' };
  if (cp !== undefined) pv.cp = cp; else pv.mate = mate;
  return { fen: row.fen, evals: [{ depth: row.depth,
    knodes: Number.isFinite(row.knodes) ? row.knodes : 0, pvs: [pv] }] };
}

async function fetchPage(url, offset, fetchImpl, sleepImpl) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    let retryDelay = 500 * 2 ** attempt;
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000),
      });
      if (response.ok) return await response.json();
      lastError = new Error(`Dataset API returned HTTP ${response.status} at offset ${offset}`);
      lastError.status = response.status;
      if (!RETRYABLE_STATUS.has(response.status)) throw lastError;
      if (response.status === 429) {
        const retryAfter = response.headers?.get?.('retry-after');
        const seconds = retryAfter ? Number(retryAfter) : NaN;
        const dateDelay = retryAfter ? Date.parse(retryAfter) - Date.now() : NaN;
        retryDelay = Math.min(120000, Math.max(1000,
          Number.isFinite(seconds) ? seconds * 1000 : Number.isFinite(dateDelay) ? dateDelay : 60000));
      }
    } catch (error) {
      lastError = error;
      if (error.status && !RETRYABLE_STATUS.has(error.status)) throw error;
    }
    if (attempt < 5) await sleepImpl(retryDelay);
  }
  throw lastError;
}

export async function collectSamples({ count = 200, stride = 10000, maxPages = 200,
  fetchImpl = globalThis.fetch, sleepImpl = wait, onProgress = () => {}, onCheckpoint = () => {},
  startPage = 0, initialRecords = [], initialOffsets = [], initialSkippedOffsets = [],
  minIntervalMs = 1500 } = {}) {
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(stride) || stride < 100 ||
      !Number.isInteger(maxPages) || maxPages < 1 || !Number.isInteger(startPage) || startPage < 0 ||
      !Number.isFinite(minIntervalMs) || minIntervalMs < 0) {
    throw new Error('Invalid sample settings');
  }
  const samples = new Map(initialRecords.map(record => [record.fen, record]));
  const offsets = [...initialOffsets];
  const skippedOffsets = [...initialSkippedOffsets];
  const checkpoint = page => onCheckpoint({ nextPage: page, records: [...samples.values()], offsets, skippedOffsets });
  for (let page = startPage; page < maxPages && samples.size < count; page++) {
    if (page > startPage && minIntervalMs > 0) await sleepImpl(minIntervalMs);
    const offset = page * stride;
    const url = new URL(API);
    url.searchParams.set('dataset', DATASET);
    url.searchParams.set('config', 'default');
    url.searchParams.set('split', 'train');
    url.searchParams.set('offset', String(offset));
    url.searchParams.set('length', '100');
    let payload;
    try { payload = await fetchPage(url, offset, fetchImpl, sleepImpl); }
    catch (error) {
      if ([500, 502, 503, 504].includes(error.status)) {
        skippedOffsets.push(offset);
        onProgress({ pages: page + 1, unique: samples.size, skipped: offset });
        await checkpoint(page + 1);
        continue;
      }
      await checkpoint(page);
      throw error;
    }
    if (!Array.isArray(payload.rows)) throw new Error(`Dataset API returned no rows at offset ${offset}`);
    offsets.push(offset);
    for (const item of payload.rows) {
      const sample = normalizeRow(item.row);
      if (!sample) continue;
      const previous = samples.get(sample.fen);
      if (!previous || sample.evals[0].depth > previous.evals[0].depth) samples.set(sample.fen, sample);
    }
    onProgress({ pages: page + 1, unique: samples.size });
    if ((page + 1) % 10 === 0) await checkpoint(page + 1);
    if (payload.rows.length === 0) break;
  }
  await checkpoint(offsets.length + skippedOffsets.length);
  if (samples.size < count) throw new Error(`Only ${samples.size} unique positions found; increase --max-pages`);
  return { records: [...samples.values()].slice(0, count), offsets, skippedOffsets };
}

async function main() {
  let count = 200;
  let output = 'data/lichess-200.jsonl';
  let maxPages = 200;
  let minIntervalMs = 1500;
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--count') count = Number(process.argv[++i]);
    else if (arg === '--out') output = process.argv[++i];
    else if (arg === '--max-pages') maxPages = Number(process.argv[++i]);
    else if (arg === '--interval-ms') minIntervalMs = Number(process.argv[++i]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  const fullPath = resolve(output);
  mkdirSync(dirname(fullPath), { recursive: true });
  const progressPath = fullPath + '.progress.json';
  const progress = existsSync(progressPath) ? JSON.parse(readFileSync(progressPath, 'utf8')) : null;
  if (progress && (progress.version !== 1 || progress.dataset !== DATASET ||
      progress.count !== count || progress.stride !== 10000 || !Array.isArray(progress.records) ||
      !Array.isArray(progress.offsets) || !Array.isArray(progress.skippedOffsets) ||
      progress.offsets.length + progress.skippedOffsets.length !== progress.nextPage)) {
    throw new Error(`Incompatible progress file: ${progressPath}`);
  }
  if (progress) console.error(`resuming pages=${progress.nextPage} unique=${progress.records.length}`);
  const { records, offsets, skippedOffsets } = await collectSamples({ count, maxPages, minIntervalMs,
    startPage: progress?.nextPage ?? 0, initialRecords: progress?.records ?? [],
    initialOffsets: progress?.offsets ?? [], initialSkippedOffsets: progress?.skippedOffsets ?? [],
    onProgress: ({ pages, unique, skipped }) => console.error(`pages=${pages} unique=${unique}${skipped === undefined ? '' : ` skipped_offset=${skipped}`}`),
    onCheckpoint: state => {
      const temporary = progressPath + '.tmp';
      writeFileSync(temporary, JSON.stringify({ version: 1, dataset: DATASET, count, stride: 10000, ...state }));
      renameSync(temporary, progressPath);
    },
  });
  writeFileSync(fullPath, records.map(JSON.stringify).join('\n') + '\n');
  const metadata = { dataset: DATASET, source: API, accessedAt: new Date().toISOString(),
    count: records.length, offsets, skippedOffsets,
    selection: 'one deepest single-PV score per unique FEN; 100 rows every 10000 source rows' };
  writeFileSync(fullPath + '.meta.json', JSON.stringify(metadata, null, 2) + '\n');
  rmSync(progressPath, { force: true });
  console.log(fullPath);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
