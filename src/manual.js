import { Chess, DEFAULT_POSITION } from 'chess.js';
import { applyUciMove } from './position.js';
import { uci } from './search.js';
import { normalizePgnComments } from './pgn-games.js';

export function inputTokens(text) {
  const trimmed = text.trim();
  // Coordinates with a space or dash are a single move, including promotions.
  if (/^[a-h][1-8]-[a-h][1-8](?:\s*=?[qrbn])?$/i.test(trimmed)) {
    return [trimmed.replace(/[\s=-]/g, '').toLowerCase()];
  }
  return trimmed.replace(/\{[^}]*\}/g, ' ').replace(/\d+\.(?:\.\.)?/g, ' ')
    .split(/\s+/).filter(token => token && !['1-0', '0-1', '1/2-1/2', '*'].includes(token));
}

export function applyHumanMove(board, text) {
  let token = text.trim().replace(/[!?]+$/g, '').replace(/0/g, 'O');
  const coordinate = token.replace(/[-=]/g, '').toLowerCase();
  if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(coordinate)) {
    return applyUciMove(board, coordinate);
  }
  // Accept Dutch piece letters, and the usual English SAN from move lists.
  const dutch = { P: 'N', L: 'B', T: 'R', D: 'Q' };
  if (dutch[token[0]]) token = dutch[token[0]] + token.slice(1);
  if (/^[nqrk][a-h1-8]/.test(token)) token = token[0].toUpperCase() + token.slice(1);
  return board.move(token, { strict: true });
}

export class ManualGame {
  constructor(fen = DEFAULT_POSITION) {
    this.reset(fen);
  }
  reset(fen = DEFAULT_POSITION) {
    const board = new Chess(fen);
    this.initialFen = board.fen();
    this.board = board;
    this.moves = [];
  }
  position() {
    return `position fen ${this.initialFen}${this.moves.length ? ` moves ${this.moves.map(move => move.uci).join(' ')}` : ''}`;
  }
  cloneBoard() {
    const board = new Chess(this.initialFen);
    for (const move of this.moves) applyUciMove(board, move.uci);
    return board;
  }
  play(text, { sync = false } = {}) {
    let tokens = inputTokens(text);
    if (!tokens.length) throw new Error('Voer een zet in, bijvoorbeeld e4, Pf3 of e2e4.');
    const board = sync ? new Chess(this.initialFen) : this.cloneBoard();
    // "d4 d5" can be two SAN moves; "e2 e4" can be coordinates. Join
    // spaces only when they identify an actual legal coordinate move.
    const coordinate = text.trim().replace(/[\s=-]/g, '').toLowerCase();
    if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(coordinate) &&
        board.moves({ verbose: true }).some(move => uci(move) === coordinate)) tokens = [coordinate];
    const added = [];
    for (const token of tokens) {
      try {
        const move = applyHumanMove(board, token);
        added.push({ uci: uci(move), san: move.san, color: move.color, source: 'input' });
      } catch {
        const choices = board.moves().join(', ');
        throw new Error(`Zet "${token}" is ongeldig of niet eenduidig. Niets toegevoegd. Legaal: ${choices || 'geen zetten'}`);
      }
    }
    // Commit only after validating the whole pasted sequence.
    this.board = board;
    this.moves = [...(sync ? [] : this.moves), ...added];
    return added;
  }
  engineMove(raw) {
    const move = applyUciMove(this.board, raw);
    const entry = { uci: uci(move), san: move.san, color: move.color, source: 'engine' };
    this.moves.push(entry);
    return entry;
  }
  undo(count) {
    const last = this.moves.at(-1);
    const amount = count ?? (last?.source === 'engine' && this.moves.at(-2)?.source === 'input' ? 2 : 1);
    if (!Number.isInteger(amount) || amount < 1 || amount > this.moves.length) throw new Error('Er zijn niet zoveel zetten om terug te nemen.');
    const removed = this.moves.splice(-amount);
    for (let i = 0; i < amount; i++) this.board.undo();
    return removed;
  }
  loadPgn(text) {
    const board = new Chess();
    board.loadPgn(normalizePgnComments(text));
    const moves = board.history({ verbose: true }).map(move => ({ uci: uci(move), san: move.san, color: move.color, source: 'input' }));
    this.initialFen = board.getHeaders().FEN || DEFAULT_POSITION;
    this.board = board;
    this.moves = moves;
    return moves;
  }
  legalSuggestions(prefix) {
    const candidates = this.board.moves({ verbose: true }).flatMap(move => [move.san, uci(move)]);
    const dutch = { N: 'P', B: 'L', R: 'T', Q: 'D' };
    candidates.push(...this.board.moves().filter(move => dutch[move[0]]).map(move => dutch[move[0]] + move.slice(1)));
    return [...new Set(candidates)].filter(move => move.toLowerCase().startsWith(prefix.toLowerCase()));
  }
}
