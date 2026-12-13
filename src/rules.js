// chess.js 1.4.0's public verbose moves calculate SAN and before/after FENs
// for every generated move. Search needs none of those strings. Keep its exact
// legal move generator and make/unmake here, including repetition bookkeeping.
// These internal calls are isolated and covered against the public API + perft.
const SQUARES = Array.from({ length: 128 }, (_, square) =>
  `${'abcdefgh'[square & 7]}${8 - (square >> 4)}`);

export function searchRules(board, fast = true) {
  if (fast && ['_moves', '_makeMove', '_undoMove', '_incPositionCount', '_decPositionCount'].every(key => typeof board[key] === 'function') && typeof board._hash === 'bigint') {
    return {
      moves: () => board._moves().map(raw => ({ from: SQUARES[raw.from], to: SQUARES[raw.to],
        piece: raw.piece, captured: raw.captured, promotion: raw.promotion, raw })),
      move: move => { board._makeMove(move.raw); board._incPositionCount(); },
      undo: () => {
        const hash = board._hash;
        const move = board._undoMove();
        if (move) board._decPositionCount(hash);
      },
    };
  }
  return { moves: () => board.moves({ verbose: true }), move: move => board.move(move), undo: () => board.undo() };
}
