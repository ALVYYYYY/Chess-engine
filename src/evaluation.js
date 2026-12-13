export const PIECE_VALUE = Object.freeze({ p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 });

// Every evaluator returns centipawns from the side-to-move perspective.
export function materialEvaluation(board) {
  let white = 0;
  for (const row of board.board()) {
    for (const piece of row) {
      if (piece) white += (piece.color === 'w' ? 1 : -1) * PIECE_VALUE[piece.type];
    }
  }
  return board.turn() === 'w' ? white : -white;
}
