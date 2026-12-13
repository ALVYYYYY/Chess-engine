import { MATE } from './search.js';

const MATE_THRESHOLD = MATE - 1000;
const colorName = color => color === 'w' ? 'Wit' : 'Zwart';
const moveUci = move => move.from + move.to + (move.promotion || '');
const signed = cp => `${cp >= 0 ? '+' : '-'}${(Math.abs(cp) / 100).toFixed(2)}`;

function historyKeys(board) {
  const history = board.history({ verbose: true });
  const prefix = `${history[0]?.before || board.fen()}|`;
  const moves = history.map(moveUci);
  return { key: prefix + moves.join(' '), previous: history.length ? prefix + moves.slice(0, -1).join(' ') : null,
    last: history.at(-1) };
}

export function positionAssessment(board, result) {
  // Actual outcomes take precedence even if no search iteration completed.
  if (board.isCheckmate()) return { whiteCp: board.turn() === 'w' ? -MATE : MATE, terminal: 'mate', depth: 0 };
  if (board.isGameOver()) return { whiteCp: 0, terminal: 'draw', depth: 0 };
  if (!result || !Number.isFinite(result.score) || !Number.isInteger(result.depth) || result.depth < 1) return null;
  return { whiteCp: (board.turn() === 'w' ? result.score : -result.score) || 0, depth: result.depth };
}

export function assessmentText(assessment) {
  if (!assessment) return 'Evaluatie: nog geen voltooide zoekdiepte; voordeel onbekend.';
  const { whiteCp, depth, terminal, predicted } = assessment;
  if (terminal === 'draw') return 'Evaluatie: 0.00 | Remise.';
  if (terminal === 'mate') return `Evaluatie: schaakmat | ${colorName(whiteCp > 0 ? 'w' : 'b')} wint.`;
  const source = `${predicted ? 'verwacht, ' : ''}diepte ${depth}`;
  if (Math.abs(whiteCp) >= MATE_THRESHOLD) {
    const moves = Math.max(1, Math.ceil((MATE - Math.abs(whiteCp)) / 2));
    return `Evaluatie: ${whiteCp > 0 ? '+' : '-'}M${moves} | ${colorName(whiteCp > 0 ? 'w' : 'b')} heeft geforceerd mat in ${moves} | ${source}.`;
  }
  const advantage = Math.abs(whiteCp), leader = colorName(whiteCp >= 0 ? 'w' : 'b');
  const description = advantage < 30 ? 'Ongeveer gelijk' : `${leader} staat ${advantage < 150 ? 'iets' : advantage < 400 ? 'duidelijk' : 'ruim'} beter`;
  return `Evaluatie: ${signed(whiteCp)} | ${description} | ${source}.`;
}

export function moveWarning(before, after, move) {
  if (!before || !after || !move) return null;
  const who = colorName(move.color), sign = move.color === 'w' ? 1 : -1;
  const wasMate = Math.abs(before.whiteCp) >= MATE_THRESHOLD;
  const isMate = Math.abs(after.whiteCp) >= MATE_THRESHOLD;
  if (isMate && Math.sign(after.whiteCp) === -sign && (!wasMate || Math.sign(before.whiteCp) !== -sign)) {
    return `MOGELIJKE BLUNDER van ${who} na ${move.san}: laat geforceerd mat toe.`;
  }
  if (wasMate && Math.sign(before.whiteCp) === sign && (!isMate || Math.sign(after.whiteCp) !== sign)) {
    return `MOGELIJKE BLUNDER van ${who} na ${move.san}: geeft een gevonden geforceerd mat weg.`;
  }
  // Mate distances are not centipawns and must never be subtracted as such.
  if (wasMate || isMate) return null;
  const loss = sign * (before.whiteCp - after.whiteCp);
  if (loss < 100) return null;
  return `${loss >= 200 ? 'MOGELIJKE BLUNDER' : 'Mogelijke fout'} van ${who} na ${move.san}: evaluatie verslechtert met ${(loss / 100).toFixed(2)}.`;
}

export class GameAnalysis {
  constructor() { this.reset(); }
  reset() { this.positions = new Map(); this.warned = new Set(); }

  observe(board, result) {
    const keys = historyKeys(board);
    const assessment = positionAssessment(board, result);
    if (!assessment) return { text: assessmentText(null), warning: null };
    const before = this.positions.get(keys.previous);
    const warning = this.warned.has(keys.key) ? null : moveWarning(before, assessment, keys.last);
    this.positions.set(keys.key, assessment);
    // A deeper repeat analysis can still discover a warning, but reconnects
    // and duplicate state notifications never repeat an existing warning.
    if (warning) this.warned.add(keys.key);
    return { text: assessmentText(assessment), warning };
  }

  expectBestMove(board, result) {
    const assessment = positionAssessment(board, result);
    if (!assessment || assessment.terminal || !result.move || result.depth < 2) return;
    const { key } = historyKeys(board);
    const childKey = key + (key.endsWith('|') ? '' : ' ') + result.move;
    if (this.positions.has(childKey)) return;
    // Negamax's score already assumes the selected best move. In the child,
    // the winner is unchanged and a forced mate is one ply closer.
    const whiteCp = Math.abs(assessment.whiteCp) >= MATE_THRESHOLD
      ? assessment.whiteCp + Math.sign(assessment.whiteCp) : assessment.whiteCp;
    this.positions.set(childKey, { whiteCp, depth: result.depth - 1, predicted: true });
  }

  currentText(board) { return assessmentText(positionAssessment(board) || this.positions.get(historyKeys(board).key)); }
}
