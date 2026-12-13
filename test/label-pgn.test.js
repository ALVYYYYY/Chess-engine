import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Chess } from 'chess.js';
import { Stockfish, parseScore, whiteScore } from '../src/stockfish.js';
import { readPgnGames, normalizePgnComments } from '../src/pgn-games.js';
import { labelPgn, parseArgs } from '../scripts/label-pgn.js';
import { loadTrainingData, sampleFromRecord } from '../scripts/train.js';
import { prepareTrainingCache } from '../scripts/prepare-training.js';

const FAKE_ENGINE = `
const {createInterface} = require('node:readline');
const fs = require('node:fs');
const [mode, log] = process.argv.slice(2);
const lines = createInterface({input:process.stdin});
lines.on('line', line => {
  if(log) fs.appendFileSync(log, line + '\\n');
  if(line === 'uci') {
    process.stdout.write('id name Fake Stockfish for protocol tests\\r\\nuc');
    setImmediate(() => process.stdout.write('iok\\r\\n'));
  }
  if(line === 'isready') console.log('readyok');
  if(line.startsWith('go depth ')) {
    if(mode === 'hang') return;
    if(mode === 'crash') process.exit(7);
    const depth = mode === 'shallow' ? 2 : Number(line.split(' ')[2]);
    console.log('info depth 1 score cp 5 nodes 10 pv e2e4');
    if(mode !== 'missing') {
      const score = mode === 'mate' ? 'mate -3' : 'cp 37';
      console.log('info depth ' + depth + ' multipv 1 score ' + score + ' nodes 1234 pv e2e4');
      console.log('info depth ' + depth + ' multipv 2 score cp 9999');
      console.log('info depth ' + (depth + 1) + ' score cp 8888 lowerbound');
      console.log('info depth ' + (depth + 1) + ' currmove e2e4');
      console.log('info string score cp 7777 depth 100');
    }
    setImmediate(() => console.log('bestmove e2e4'));
  }
  if(line === 'quit') process.exit(0);
});
`;

async function fixture(t, pgn = '1. e4 e5 2. Nf3 Nc6 *', mode = 'cp') {
  const dir = await mkdtemp(join(tmpdir(), 'chess-label-'));
  t.after(async () => {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    assert.ok(dir.split(sep).at(-1).startsWith('chess-label-'));
    await rm(dir, { recursive: true, force: true });
  });
  const input = join(dir, 'games.pgn'), out = join(dir, 'positions.jsonl');
  const fake = join(dir, 'fake.cjs'), log = join(dir, 'commands.txt');
  await writeFile(input, pgn);
  await writeFile(fake, FAKE_ENGINE);
  return { dir, input, out, fake, log, options: { ...parseArgs(['--input', input, '--out', out, '--stockfish', process.execPath]),
    engineArgs: [fake, mode, log], timeoutMs: 3000 } };
}

async function rows(path) { return (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse); }

test('UCI parsing selects exact primary-PV scores and preserves mate signs', () => {
  assert.deepEqual(parseScore('info depth 16 seldepth 22 multipv 1 score cp -42 nodes 210 pv e2e4'),
    { depth: 16, type: 'cp', value: -42, nodes: 210 });
  assert.equal(parseScore('info depth 16 score mate -4').value, -4);
  for (const line of ['info depth 17 score cp 10 upperbound', 'info depth 17 score cp 10 lowerbound',
    'info depth 16 multipv 2 score cp 999', 'info string score cp 99 depth 16',
    'info depth 17 currmove e2e4', 'bestmove e2e4', 'info depth 16 score cp 9007199254740992']) {
    assert.equal(parseScore(line), null, line);
  }
  for (const turn of ['w', 'b']) {
    const fen = `4k3/8/8/8/8/8/P7/4K3 ${turn} - - 0 1`, sign = turn === 'w' ? 1 : -1;
    assert.equal(whiteScore({ type: 'cp', value: -90 }, fen), sign * -90);
    assert.equal(whiteScore({ type: 'mate', value: 3 }, fen), sign * 10000);
    assert.equal(whiteScore({ type: 'mate', value: -3 }, fen), sign * -10000);
    assert.throws(() => whiteScore({ type: 'mate', value: 0 }, fen), /terminal/);
  }
});

test('PGN streaming handles comments, variations, multiple games, FEN starts and missing results', async t => {
  const pgn = `[Event "A [bracket]"]
[Result "*"]
1. e4 {fake 0-1 and [Event "not a game"]} e5 (1... c5) 2. Nf3 ; 1-0
Nc6 * [Event "B"]
[SetUp "1"]
[FEN "4k3/8/8/8/8/8/P7/4K3 b - - 0 1"]
1... Kf7 *
[Event "C"]
1. d4 d5
[Event "D"]
1. c4 e5 *`;
  const f = await fixture(t, pgn);
  const games = [];
  for await (const game of readPgnGames(f.input)) {
    const board = new Chess(); board.loadPgn(game); games.push(board);
  }
  assert.equal(games.length, 4);
  assert.deepEqual(games[0].history(), ['e4', 'e5', 'Nf3', 'Nc6']);
  assert.equal(games[1].history({ verbose: true })[0].color, 'b');
  assert.deepEqual(games[2].history(), ['d4', 'd5']);
});

test('PGN labeler waits for bestmove, converts Black scores and appends trainer-compatible records', async t => {
  const f = await fixture(t);
  const stats = await labelPgn(f.options);
  assert.equal(stats.written, 4);
  const records = await rows(f.out);
  assert.deepEqual(records.map(r => r.score), [-37, 37, -37, 37]);
  assert.equal(new Set(records.map(r => r.group)).size, 1);
  assert.equal(records[0].evals[0].pvs[0].cp, -37);
  assert.ok(records.every(r => r.depth === 16 && r.scorePov === 'white' && r.engine.startsWith('Fake')));
  const samples = records.map(r => sampleFromRecord(r, 'white'));
  assert.ok(samples.every(Boolean));
  assert.equal(new Set(samples.map(s => s.validation)).size, 1, 'whole game must stay in one partition');
  const log = await readFile(f.log, 'utf8');
  assert.ok(log.startsWith('uci\n'));
  assert.equal(log.match(/^go depth 16$/gm).length, 4);
  assert.equal(log.match(/^ucinewgame$/gm).length, 1);
  assert.ok(log.includes('setoption name MultiPV value 1'));
  assert.ok(log.endsWith('quit\n'));
  await assert.rejects(labelPgn(f.options), /EEXIST/);
  const resumed = await labelPgn({ ...f.options, resume: true });
  assert.equal(resumed.written, 0);
  assert.equal(resumed.duplicates, 4);
  assert.equal((await rows(f.out)).length, 4);
});

test('mate labels retain raw distance and normalize correctly for both colors', async t => {
  const f = await fixture(t, '1. e4 e5 *', 'mate');
  await labelPgn(f.options);
  const records = await rows(f.out);
  assert.deepEqual(records.map(r => r.score), [10000, -10000]);
  assert.deepEqual(records.map(r => r.evals[0].pvs[0].mate), [3, -3]);
  assert.ok(sampleFromRecord(records[0], 'white').target > 0.99);
  assert.ok(sampleFromRecord(records[1], 'white').target < -0.99);
  const earlyMate = { ...records[0], evals: [{ depth: 4, pvs: [{ mate: 2 }] }] };
  assert.ok(sampleFromRecord(earlyMate, 'white', 12));
});

test('PGN replay handles en passant, castling, promotion and Black FEN starts', async t => {
  const pgn = `1. e4 a6 2. e5 d5 3. exd6 *
[SetUp "1"]
[FEN "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1"]
1. O-O O-O-O *
[SetUp "1"]
[FEN "4k3/P7/8/8/8/8/8/4K3 w - - 0 1"]
1. a8=Q+ *
[SetUp "1"]
[FEN "4k3/8/8/8/8/8/P7/4K3 b - - 0 1"]
1... Kf7 *`;
  const f = await fixture(t, pgn);
  const stats = await labelPgn(f.options);
  const records = await rows(f.out);
  assert.equal(stats.games, 4);
  assert.equal(stats.written, 9);
  assert.ok(records.some(r => r.fen.startsWith('rnbqkbnr/1pp1pppp/p2P4/')));
  assert.ok(records.some(r => r.fen.startsWith('2kr3r/8/8/8/8/8/8/R4RK1')));
  assert.ok(records.some(r => r.fen.startsWith('Q3k3/')));
  assert.equal(records.at(-1).fen.split(' ')[1], 'w');
});

test('terminal mate and repetition are excluded, not mislabeled as static targets', async t => {
  const f = await fixture(t, '1. f3 e5 2. g4 Qh4# 0-1\n1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1 Ng8 1/2-1/2');
  const stats = await labelPgn(f.options);
  assert.equal(stats.terminal, 2);
  for (const r of await rows(f.out)) assert.equal(new Chess(r.fen).isCheckmate(), false);
});

test('limit, opening skip, stride and resume preserve existing rows', async t => {
  const f = await fixture(t, '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 *');
  const options = { ...f.options, skipPlies: 1, every: 2, limit: 2 };
  await labelPgn(options);
  assert.deepEqual((await rows(f.out)).map(r => r.ply), [2, 4]);
  const stats = await labelPgn({ ...options, resume: true });
  assert.equal(stats.written, 1);
  assert.deepEqual((await rows(f.out)).map(r => r.ply), [2, 4, 6]);
  await assert.rejects(labelPgn({ ...options, resume: true, depth: 12 }), /compatible/);
  await writeFile(f.out, '{"incomplete":');
  await assert.rejects(labelPgn({ ...options, resume: true }), /incomplete/);
});

test('too-shallow and missing final scores never reuse labels from other positions', async t => {
  for (const mode of ['shallow', 'missing']) {
    const f = await fixture(t, '1. e4 e5 *', mode);
    const stats = await labelPgn(f.options);
    assert.equal(stats.written, 0);
    assert.equal(stats.inadequate, 2);
    assert.deepEqual(await rows(f.out), []);
  }
});

test('engine failures and timeouts reject promptly and clean up the child', async t => {
  for (const mode of ['crash', 'hang']) {
    const f = await fixture(t, '1. e4 *', mode);
    await assert.rejects(labelPgn({ ...f.options, timeoutMs: 500 }), /exited|timed out/);
  }
  const engine = new Stockfish(join(tmpdir(), 'missing-stockfish-executable-for-test'), { timeoutMs: 500 });
  try { await assert.rejects(engine.initialize(), /Cannot start Stockfish/); }
  finally { await engine.close(); }
});

test('invalid PGN and CLI arguments fail visibly', async t => {
  const f = await fixture(t, '1. e4 illegalmove *');
  await assert.rejects(labelPgn(f.options), /Invalid PGN game 1/);
  const args = ['--input', f.input, '--out', f.out, '--stockfish', process.execPath];
  assert.throws(() => parseArgs([...args, '--depth', '0']), /Invalid/);
  assert.throws(() => parseArgs([...args, '--every', '-2']), /Invalid/);
  assert.throws(() => parseArgs([...args, '--unknown', 'x']), /Unknown/);
  assert.throws(() => parseArgs([...args, '--depth']), /Missing/);
  assert.throws(() => parseArgs(['--input', f.input, '--out', f.input, '--stockfish', process.execPath]), /overwrite/);
  const help = spawnSync(process.execPath, ['scripts/label-pgn.js', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Stockfish/);
});

test('new JSONL schema reaches CPU training and GPU preparation without changing perspective', async t => {
  const f = await fixture(t);
  const records = [];
  for (let i = 0; i < 40; i++) records.push({
    fen: '4k3/8/8/8/8/8/P7/4K3 ' + (i % 2 ? 'w' : 'b') + ' - - 0 1',
    score: i % 2 ? 170 : -170, depth: 16, scorePov: 'white', group: `game-${i}`,
  });
  // Vary pawn squares to retain distinct positions after deduplication.
  for (let i = 0; i < records.length; i++) {
    const board = new Chess('4k3/8/8/8/8/8/8/4K3 w - - 0 1');
    board.put({ type: 'p', color: 'w' }, 'abcdefgh'[i % 8] + (2 + Math.floor(i / 8)));
    records[i].fen = board.fen();
  }
  await writeFile(f.out, records.map(JSON.stringify).join('\n') + '\n');
  const options = { input: f.out, scorePov: 'white', minDepth: 12, limit: 40 };
  const data = await loadTrainingData(options);
  assert.equal(data.train.length + data.validation.length, 40);
  const cache = await prepareTrainingCache({ ...options, out: join(f.dir, 'data.cache') });
  assert.equal(cache.records, 40);
  assert.match(cache.split, /game group/);
  const trained = spawnSync(process.execPath, ['scripts/train.js', '--input', f.out, '--out', join(f.dir, 'model.json'),
    '--score-pov', 'white', '--epochs', '1', '--hidden', '8'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(trained.status, 0, trained.stderr);
  const flat = { fen: records[0].fen, score: 170 };
  assert.equal(sampleFromRecord(flat, 'white'), null, 'unknown depth must not silently pass the quality threshold');
  assert.ok(sampleFromRecord(flat, 'white', 0));
  assert.equal(sampleFromRecord({ ...flat, depth: 16, scorePov: 'white' }, 'stm'), null);
  assert.equal(sampleFromRecord({ ...flat, depth: 16, lowerbound: true }, 'white'), null);
});

test('recorded loss game is legal and reaches expected checkmate position', async () => {
  const board = new Chess();
  board.loadPgn(await readFile(new URL('../games/loss-2026-10-27.pgn', import.meta.url), 'utf8'));
  assert.equal(board.history().length, 45);
  assert.equal(board.isCheckmate(), true);
  assert.equal(board.fen(), 'r1bb4/p1k2p2/q1p5/2p1BP2/2P4p/5N1P/P4PP1/1R1R1BK1 b - - 0 23');
});

test('annotated Lichess export with adjacent comments retains all 66 legal mainline plies', async () => {
  const input = new URL('../games/muWSBgdj.pgn', import.meta.url);
  const original = await readFile(input, 'utf8');
  const board = new Chess(); board.loadPgn(normalizePgnComments(original));
  assert.equal(board.history().length, 66);
  assert.equal(board.history()[14], 'Nxe5');
  assert.equal(board.fen(), '8/pp4k1/2p1p3/4P1P1/8/2P2qP1/P7/6Kr w - - 2 34');
  assert.equal(board.isCheckmate(), true);
  assert.ok(board.getComments().some(row => row.comment.includes('Blunder') && row.comment.includes('[%eval -3.94]')));
  const games = [];
  for await (const game of readPgnGames(input)) games.push(game);
  assert.equal(games.length, 1);
  assert.doesNotThrow(() => new Chess().loadPgn(games[0]));
  assert.equal(normalizePgnComments('[Event "literal } { text"]\n; } {\n1. e4 {one} {two} {three} *'),
    '[Event "literal } { text"]\n; } {\n1. e4 {one two three} *');
});
