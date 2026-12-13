export const LEGACY_FEATURE_SPEC = 'piece-square-12x64-stm-castling-v1';
export const LEGACY_FEATURE_COUNT = 773;
export const COUNT_FEATURE_SPEC = 'piece-square-12x64-stm-castling-piece-count-v2';
export const LINEAR_FEATURE_SPEC = 'piece-square-12x64-stm-castling-piece-count-linear-v3';
export const FEATURE_SPEC = 'piece-square-12x64-stm-castling-piece-count-bounded-v4';
export const FEATURE_COUNT = 783;
const PIECES = 'PNBRQKpnbrqk';

// Piece-square features in a8..h1 order, then black-to-move and castling rights.
// V2 through V4 also repeat one shared feature per non-king piece, so the network can learn
// piece counts independently of squares. The model target is always White's score.
export function encodeFen(fen, featureSpec = FEATURE_SPEC) {
  if (![FEATURE_SPEC, LINEAR_FEATURE_SPEC, COUNT_FEATURE_SPEC, LEGACY_FEATURE_SPEC].includes(featureSpec)) throw new Error('Unknown feature specification');
  const [placement, turn, castling] = fen.trim().split(/\s+/);
  if (!placement || !['w', 'b'].includes(turn) || !castling) throw new Error('Invalid FEN fields');
  const rows = placement.split('/');
  if (rows.length !== 8) throw new Error('FEN must have eight ranks');
  const active = [];
  for (let rank = 0; rank < 8; rank++) {
    let file = 0;
    for (const char of rows[rank]) {
      if (/^[1-8]$/.test(char)) file += Number(char);
      else {
        const piece = PIECES.indexOf(char);
        if (piece < 0 || file >= 8) throw new Error('Invalid FEN piece placement');
        active.push(piece * 64 + rank * 8 + file);
        if (featureSpec !== LEGACY_FEATURE_SPEC && piece !== 5 && piece !== 11) {
          active.push(LEGACY_FEATURE_COUNT + (piece < 5 ? piece : piece - 1));
        }
        file++;
      }
    }
    if (file !== 8) throw new Error('Invalid FEN rank length');
  }
  if (turn === 'b') active.push(768);
  if (castling !== '-') {
    for (const char of castling) {
      const index = 'KQkq'.indexOf(char);
      if (index < 0) throw new Error('Invalid castling rights');
      active.push(769 + index);
    }
  }
  return active;
}
