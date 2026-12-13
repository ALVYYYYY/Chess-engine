import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';
import { MATE } from '../src/search.js';
import { GameAnalysis, positionAssessment, assessmentText, moveWarning } from '../src/game-analysis.js';

const result = (board, whiteCp, depth = 3) => ({ score: board.turn() === 'w' ? whiteCp : -whiteCp, depth });

test('display keeps a White perspective across both side-to-move colors', () => {
  const board = new Chess();
  for (const turn of ['w', 'b']) {
    if (turn === 'b') board.move('e4');
    assert.match(assessmentText(positionAssessment(board, result(board, 230))), /\+2\.30 \| Wit staat duidelijk beter/);
    assert.match(assessmentText(positionAssessment(board, result(board, -230))), /-2\.30 \| Zwart staat duidelijk beter/);
    assert.match(assessmentText(positionAssessment(board, result(board, -15))), /Ongeveer gelijk/);
  }
});

test('mate signs and distances name the winner without printing a giant centipawn advantage', () => {
  assert.match(assessmentText({ whiteCp: MATE - 5, depth: 4 }), /\+M3 \| Wit heeft geforceerd mat in 3/);
  assert.match(assessmentText({ whiteCp: -MATE + 4, depth: 4 }), /-M2 \| Zwart heeft geforceerd mat in 2/);
});

test('actual checkmate and draws override scores, even with no completed search', () => {
  const mate = new Chess('7k/6Q1/6K1/8/8/8/8/8 b - - 100 1');
  assert.match(assessmentText(positionAssessment(mate, { score: 0, depth: 0 })), /schaakmat \| Wit wint/);
  const draw = new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1');
  assert.match(assessmentText(positionAssessment(draw, { score: -700, depth: 4 })), /0\.00 \| Remise/);
  const repetition = new Chess();
  for (const move of ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1', 'Ng8']) repetition.move(move);
  assert.equal(positionAssessment(repetition).terminal, 'draw');
});

test('an interrupted search without a completed depth never pretends that zero means equality', () => {
  const board = new Chess();
  for (const incomplete of [undefined, { score: 0, depth: 0 }, { score: NaN, depth: 3 }]) {
    assert.equal(positionAssessment(board, incomplete), null);
    assert.match(new GameAnalysis().observe(board, incomplete).text, /voordeel onbekend/);
  }
});

test('single-move drops are attributed correctly to White and Black', () => {
  for (const color of ['w', 'b']) {
    const board = new Chess(), analysis = new GameAnalysis();
    if (color === 'b') board.move('e4');
    analysis.observe(board, result(board, 0));
    const move = board.move(color === 'w' ? 'f3' : 'e5');
    const report = analysis.observe(board, result(board, color === 'w' ? -250 : 250));
    assert.match(report.warning, color === 'w' ? /BLUNDER van Wit na f3/ : /BLUNDER van Zwart na e5/);
    assert.match(report.warning, /2\.50/);
    assert.equal(analysis.observe(board, result(board, color === 'w' ? -300 : 300)).warning, null, 'duplicate evaluation must not repeat a warning');
    assert.equal(board.history().at(-1), move.san, 'analysis must leave board history intact');
  }
});

test('small losses and favorable changes are not called blunders', () => {
  const move = { san: 'e4', color: 'w' };
  assert.equal(moveWarning({ whiteCp: 20 }, { whiteCp: 200 }, move), null);
  assert.equal(moveWarning({ whiteCp: 20 }, { whiteCp: -79 }, move), null);
  assert.match(moveWarning({ whiteCp: 20 }, { whiteCp: -80 }, move), /Mogelijke fout/);
  assert.match(moveWarning({ whiteCp: 20 }, { whiteCp: -180 }, move), /MOGELIJKE BLUNDER/);
});

test('missing intermediate evaluations cannot attribute a two-ply swing to one player', () => {
  const board = new Chess(), analysis = new GameAnalysis();
  analysis.observe(board, result(board, 0));
  board.move('e4'); board.move('e5');
  assert.equal(analysis.observe(board, result(board, 500)).warning, null);
  analysis.reset(); board.move('Nf3');
  assert.equal(analysis.observe(board, result(board, -500)).warning, null);
});

test('lost forced mates and newly allowed mate have separate warnings; changing mate distance is not a cp loss', () => {
  const move = { san: 'f3', color: 'w' };
  assert.match(moveWarning({ whiteCp: 20 }, { whiteCp: -MATE + 4 }, move), /laat geforceerd mat toe/);
  assert.match(moveWarning({ whiteCp: MATE - 3 }, { whiteCp: 20 }, move), /geforceerd mat weg/);
  assert.equal(moveWarning({ whiteCp: MATE - 3 }, { whiteCp: MATE - 7 }, move), null);
  assert.equal(moveWarning({ whiteCp: -MATE + 3 }, { whiteCp: -MATE + 1 }, move), null);
});

test('expected best-move scores bridge a fast opponent reply without comparing whole turns', () => {
  const board = new Chess(), analysis = new GameAnalysis();
  const searched = { score: 80, depth: 4, move: 'e2e4' };
  analysis.observe(board, searched); analysis.expectBestMove(board, searched);
  board.move('e4');
  assert.match(analysis.currentText(board), /\+0\.80.*verwacht, diepte 3/);
  board.move('e5');
  assert.match(analysis.observe(board, { score: 320, depth: 4 }).warning, /BLUNDER van Zwart/);
});

test('mate predictions move one ply closer and maintain their White sign', () => {
  const board = new Chess();
  const analysis = new GameAnalysis();
  analysis.expectBestMove(board, { score: MATE - 3, depth: 4, move: 'e2e4' });
  board.move('e4');
  assert.match(analysis.currentText(board), /\+M1/);
});
