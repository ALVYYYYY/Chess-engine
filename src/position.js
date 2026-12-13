import { Chess } from 'chess.js';

const FROM_LICHESS = Object.freeze({ e1h1: 'e1g1', e1a1: 'e1c1', e8h8: 'e8g8', e8a8: 'e8c8' });
const TO_LICHESS = Object.freeze(Object.fromEntries(Object.entries(FROM_LICHESS).map(([a, b]) => [b, a])));
export const fromLichessUci = move => FROM_LICHESS[move] || move;
export const toLichessUci = (move, chess960 = false) => chess960 ? TO_LICHESS[move] || move : move;

export function applyUciMove(board, raw) {
  // Only translate king-to-rook castling for an actual king. A rook can also
  // legally move e1h1 in an arbitrary FEN.
  const move = board.get(raw.slice(0, 2))?.type === 'k' ? fromLichessUci(raw) : raw;
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move)) throw new Error(`Invalid UCI move: ${raw}`);
  return board.move({ from: move.slice(0, 2), to: move.slice(2, 4),
    ...(move.length === 5 ? { promotion: move[4] } : {}) });
}

export function boardFromUciPosition(line) {
  const parts = line.trim().split(/\s+/);
  if (parts[0] !== 'position') throw new Error('Expected UCI position command');
  const movesAt = parts.indexOf('moves');
  const setup = parts.slice(1, movesAt < 0 ? undefined : movesAt);
  let board;
  if (setup.length === 1 && setup[0] === 'startpos') board = new Chess();
  else if (setup[0] === 'fen' && setup.length >= 5) board = new Chess(setup.slice(1).join(' '));
  else throw new Error('Expected position startpos or position fen');
  if (movesAt >= 0) for (const move of parts.slice(movesAt + 1)) applyUciMove(board, move);
  return board;
}
