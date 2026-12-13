import { open, readFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Chess } from 'chess.js';
import { Stockfish, whiteScore } from '../src/stockfish.js';
import { readPgnGames } from '../src/pgn-games.js';

const HELP = `Label PGN mainline positions with a local Stockfish (training only).
  npm run label:pgn -- --input games.pgn --out data/stockfish.jsonl --stockfish /path/to/stockfish
  --depth N        search depth (default 16)
  --threads N      Stockfish threads (default 1)
  --hash-mb N      hash memory in MiB (default 128)
  --timeout-ms N   fail a stalled position (default 120000)
  --limit N        cap newly written positions (default 10000)
  --skip-plies N   omit opening plies (default 0)
  --every N        sample every N plies after skip (default 1)
  --resume        append missing positions to compatible output
Scores are centipawns for White. Depth, engine, game group and raw mate labels
are preserved. The output works with train and train:gpu --score-pov white.
Stockfish may also be set through the STOCKFISH_PATH environment variable.`;

export function parseArgs(argv) {
  const options = { depth: 16, threads: 1, hashMb: 128, timeoutMs: 120000,
    limit: 10000, skipPlies: 0, every: 1, stockfish: process.env.STOCKFISH_PATH };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--help') return { help: true };
    if (key === '--resume') { options.resume = true; continue; }
    if (!['--input', '--out', '--stockfish', '--depth', '--threads', '--hash-mb', '--timeout-ms', '--limit', '--skip-plies', '--every'].includes(key)) throw new Error(`Unknown option: ${key}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${key}`);
    const name = key.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    options[name] = ['input', 'out', 'stockfish'].includes(name) ? value : Number(value);
  }
  validate(options);
  return options;
}

function validate(options) {
  if (!options.input || !options.out || !options.stockfish) throw new Error('Use --input games.pgn --out data/stockfish.jsonl --stockfish path/to/stockfish.exe (or STOCKFISH_PATH)');
  for (const key of ['depth', 'threads', 'hashMb', 'timeoutMs', 'limit', 'every', 'skipPlies']) {
    if (!Number.isSafeInteger(options[key]) || options[key] < (key === 'skipPlies' ? 0 : 1)) throw new Error(`Invalid ${key}`);
  }
  if (options.depth > 128 || options.threads > 1024) throw new Error('Unreasonable depth or thread count');
  if (resolve(options.input) === resolve(options.out)) throw new Error('Output must not overwrite the input PGN');
}

const positionKey = fen => fen.trim().split(/\s+/).slice(0, 4).join(' ');

export async function labelPgn(options) {
  validate(options);
  const seen = new Set();
  await mkdir(dirname(resolve(options.out)), { recursive: true });
  // Exclusive creation avoids silently mixing data with incompatible labels.
  const output = await open(options.out, options.resume ? 'a+' : 'wx');
  let engine;
  let interrupted = false;
  const interrupt = () => { interrupted = true; engine?.abort(); };
  const stats = { games: 0, written: 0, duplicates: 0, terminal: 0, inadequate: 0 };
  try {
    if (options.resume) {
      const text = await readFile(options.out, 'utf8');
      if (text && !text.endsWith('\n')) throw new Error('Output has an incomplete last line; repair it before --resume');
      for (const line of text.split('\n').filter(line => line.trim())) {
        const row = JSON.parse(line);
        if (row.source !== 'stockfish-pgn-v1' || row.scorePov !== 'white' || row.requestedDepth !== options.depth ||
            !Number.isFinite(row.score) || typeof row.fen !== 'string') throw new Error('Resume requires compatible output from label-pgn at the same depth');
        seen.add(positionKey(row.fen));
      }
    }
    engine = new Stockfish(options.stockfish, { args: options.engineArgs || [], timeoutMs: options.timeoutMs });
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    await engine.initialize(options);
    let existingEngine;
    // Engine version must match for resumed labels as well.
    if (options.resume && seen.size) {
      existingEngine = JSON.parse((await readFile(options.out, 'utf8')).split('\n').find(line => line.trim())).engine;
      if (existingEngine !== engine.name) throw new Error(`Resume engine mismatch: ${existingEngine} versus ${engine.name}`);
    }
    games: for await (const pgn of readPgnGames(options.input)) {
      const parsed = new Chess();
      try { parsed.loadPgn(pgn); }
      catch (error) { throw new Error(`Invalid PGN game ${stats.games + 1}: ${error.message}`); }
      if (parsed.getHeaders().Variant && !['standard', 'chess'].includes(parsed.getHeaders().Variant.toLowerCase())) throw new Error('Only standard chess PGNs are supported');
      const moves = parsed.history({ verbose: true });
      if (!moves.length) continue;
      stats.games++;
      // Canonical starting position + UCI mainline: metadata/comments do not
      // change the split, and all positions of this game share one group.
      const group = 'pgn:' + createHash('sha256').update(moves[0].before + '\n' + moves.map(m => m.from + m.to + (m.promotion || '')).join(' ')).digest('hex');
      const board = new Chess(moves[0].before);
      await engine.newGame();
      for (let i = 0; i < moves.length; i++) {
        board.move({ from: moves[i].from, to: moves[i].to, promotion: moves[i].promotion });
        const ply = i + 1;
        if (ply <= options.skipPlies || (ply - options.skipPlies - 1) % options.every !== 0) continue;
        // In particular, never turn mate 0 into a draw. History-dependent
        // outcomes cannot be learned from our position-only input features.
        if (board.isGameOver()) { stats.terminal++; continue; }
        const fen = board.fen();
        const key = positionKey(fen);
        if (seen.has(key)) { stats.duplicates++; continue; }
        const { score } = await engine.evaluate(fen, options.depth);
        if (!score || (score.depth < options.depth && score.type !== 'mate') || (score.type === 'mate' && score.value === 0)) {
          stats.inadequate++; continue;
        }
        const sign = board.turn() === 'b' ? -1 : 1;
        const pv = score.type === 'mate' ? { mate: sign * score.value } : { cp: sign * score.value };
        const record = { fen, score: whiteScore(score, fen), scorePov: 'white',
          depth: score.depth, requestedDepth: options.depth, group, ply,
          source: 'stockfish-pgn-v1', engine: engine.name,
          evals: [{ depth: score.depth, knodes: score.nodes / 1000, pvs: [pv] }] };
        // Await each append. Completed rows survive an interrupted analysis.
        await output.writeFile(JSON.stringify(record) + '\n');
        seen.add(key);
        stats.written++;
        options.onProgress?.({ ...stats, ply });
        if (stats.written >= options.limit) break games;
      }
    }
    if (!stats.games) throw new Error('No games with legal mainline moves found in PGN');
    return stats;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    await engine?.close();
    await output.close();
    if (interrupted) process.exitCode = 130;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(HELP); return; }
  options.onProgress = stats => {
    if (stats.written === 1 || stats.written % 10 === 0) console.error(`games=${stats.games} ply=${stats.ply} written=${stats.written}`);
  };
  const stats = await labelPgn(options);
  console.error(JSON.stringify({ ...stats, out: options.out, scorePov: 'white' }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode ||= 1; });
}
