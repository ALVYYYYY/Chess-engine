import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { Chess, DEFAULT_POSITION } from 'chess.js';
import { ManualGame } from '../src/manual.js';
import { runManual } from '../scripts/play.js';

test('accepts SAN, Dutch piece letters, coordinates, and numbered move lists', () => {
  const game = new ManualGame();
  game.play('1. e4 e5 2. Pf3 Pc6 3. Lb5 a6');
  const expected = new Chess();
  for (const move of ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6']) expected.move(move);
  assert.equal(game.board.fen(), expected.fen());
  game.play('b5-a4');
  expected.move('Ba4');
  game.play('g8 f6');
  expected.move('Nf6');
  assert.equal(game.board.fen(), expected.fen());
  assert.ok(game.position().endsWith('b5a4 g8f6'));
});

test('an invalid move in a batch never partially changes the position or history', () => {
  const game = new ManualGame();
  game.play('d4 d5');
  const before = game.board.fen(), history = game.board.history();
  assert.throws(() => game.play('c4 e6 invalid'), /Niets toegevoegd/);
  assert.equal(game.board.fen(), before);
  assert.deepEqual(game.board.history(), history);
  assert.throws(() => game.play('e4 e5 invalid', { sync: true }), /Niets toegevoegd/);
  assert.equal(game.board.fen(), before);
  assert.deepEqual(game.board.history(), history);
});

test('ambiguous SAN is rejected instead of guessing a piece', () => {
  const game = new ManualGame('4k3/p7/8/8/8/5N2/8/1N2K3 w - - 0 1');
  assert.throws(() => game.play('Pd2'), /niet eenduidig/);
  assert.equal(game.moves.length, 0);
  assert.equal(game.play('Pbd2')[0].uci, 'b1d2');
});

test('castling, en passant and explicitly chosen promotions are legal', () => {
  const castle = new ManualGame('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
  assert.equal(castle.play('0-0')[0].uci, 'e1g1');
  const ep = new ManualGame('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1');
  assert.equal(ep.play('exd6')[0].uci, 'e5d6');
  const promotion = new ManualGame('4k3/P7/8/8/8/8/8/4K3 w - - 0 1');
  assert.throws(() => promotion.play('a7a8'), /Niets toegevoegd/);
  assert.equal(promotion.play('a7-a8=N')[0].uci, 'a7a8n');
});

test('undo removes an input and its reply, or just the first engine move as White', () => {
  const game = new ManualGame();
  game.play('e4'); game.engineMove('e7e5');
  assert.deepEqual(game.undo().map(move => move.san), ['e4', 'e5']);
  assert.equal(game.board.fen(), DEFAULT_POSITION);
  game.engineMove('d2d4');
  assert.equal(game.undo().length, 1);
  assert.equal(game.board.fen(), DEFAULT_POSITION);
});

test('PGN import and sync preserve history for repetition and can be undone', () => {
  const game = new ManualGame();
  game.loadPgn('1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1 Ng8');
  assert.equal(game.board.isThreefoldRepetition(), true);
  game.undo(1);
  assert.equal(game.board.isThreefoldRepetition(), false);
  game.play('1. d4 d5 2. c4', { sync: true });
  assert.deepEqual(game.board.history(), ['d4', 'd5', 'c4']);
  const before = game.board.fen();
  assert.throws(() => game.loadPgn('1. e4 invalid'));
  assert.equal(game.board.fen(), before);
});

test('completion offers legal SAN, Dutch and UCI moves', () => {
  const game = new ManualGame();
  assert.ok(game.legalSuggestions('N').includes('Nf3'));
  assert.ok(game.legalSuggestions('P').includes('Pf3'));
  assert.ok(game.legalSuggestions('g1').includes('g1f3'));
  assert.deepEqual(game.legalSuggestions('e7'), []);
});

test('interactive workflow answers once with trained weights and repairs a wrong input', { timeout: 10000 }, async () => {
  const input = new PassThrough(), output = new PassThrough();
  let transcript = '', started = false, replied = false;
  output.on('data', data => {
    const text = data.toString(); transcript += text;
    if (!started && text.includes('Typ een zet zoals')) { started = true; input.write('e4\n'); }
    if (!replied && text.startsWith('SPEEL:')) {
      replied = true;
      input.write('history\nundo\ninvalid\nfen\nquit\n');
    }
  });
  try {
    await runManual(['--depth', '1', '--time-ms', '1000'], input, output);
    assert.equal((transcript.match(/SPEEL:/g) || []).length, 1);
    assert.match(transcript, /Evaluatie vanuit Wit/);
    assert.match(transcript, /Evaluatie: [+-]\d+\.\d{2}.*diepte 1/);
    const raw = transcript.match(/SPEEL:.*\| ([a-h][1-8][a-h][1-8][qrbn]?)/)?.[1];
    const board = new Chess(); board.move('e4');
    assert.doesNotThrow(() => board.move(raw));
    assert.match(transcript, /Teruggenomen: e4 /);
    assert.match(transcript, /Niets toegevoegd/);
    assert.ok(transcript.includes(DEFAULT_POSITION));
  } finally { input.destroy(); output.destroy(); }
});

test('manual eval assesses without playing and a loaded mate shows the winner', { timeout: 10000 }, async () => {
  const input = new PassThrough(), output = new PassThrough();
  let transcript = '', started = false, evaluated = false;
  output.on('data', data => {
    const text = data.toString(); transcript += text;
    if (!started && text.includes('Typ een zet zoals')) { started = true; input.write('eval\n'); }
    if (!evaluated && /Evaluatie: [+-]\d+\.\d{2}/.test(text)) {
      evaluated = true;
      input.write('fen 7k/6Q1/6K1/8/8/8/8/8 b - - 0 1\nquit\n');
    }
  });
  try {
    await runManual(['--depth', '1', '--time-ms', '1000'], input, output);
    assert.equal(evaluated, true);
    assert.doesNotMatch(transcript, /SPEEL:/);
    assert.match(transcript, /schaakmat \| Wit wint/);
  } finally { input.destroy(); output.destroy(); }
});
