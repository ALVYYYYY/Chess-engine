import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

// Lichess exports often put prose, eval and clock in consecutive comments.
// chess.js 1.4 accepts a single comment there. Merge only brace-comment runs,
// preserving tag strings, line comments and all actual annotations.
export function normalizePgnComments(pgn) {
  return pgn.replace(/\[(?:"(?:\\.|[^"\\])*"|[^\]"])*\]|;[^\r\n]*|\{[^}]*\}(?:\s*\{[^}]*\})*/g,
    token => token.startsWith('{') ? token.replace(/\}\s*\{/g, ' ') : token);
}

// Stream game boundaries, leaving SAN, FEN headers and variation parsing to
// chess.js. Results inside comments, tags or variations do not end a game.
export async function* readPgnGames(path) {
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let buffer = '', token = '', mode = 'normal', variation = 0;
  let quoted = false, escaped = false, hasMoves = false;
  try {
    for await (const line of lines) {
      for (const ch of line.replace(/^\uFEFF/, '') + '\n') {
        if (mode !== 'normal') {
          buffer += ch;
          if (mode === 'brace' && ch === '}') mode = 'normal';
          else if (mode === 'comment' && ch === '\n') mode = 'normal';
          else if (mode === 'tag') {
            if (escaped) escaped = false;
            else if (ch === '\\' && quoted) escaped = true;
            else if (ch === '"') quoted = !quoted;
            else if (ch === ']' && !quoted) mode = 'normal';
          }
          continue;
        }
        if (/\s/.test(ch) || '{}();[]'.includes(ch)) {
          if (token && variation === 0) {
            if (['1-0', '0-1', '1/2-1/2', '*'].includes(token)) {
              yield normalizePgnComments(buffer.trim()); buffer = ''; hasMoves = false;
            } else hasMoves = true;
          }
          token = '';
          // Also accept a game without a trailing result before new headers.
          if (ch === '[' && variation === 0 && hasMoves) {
            yield normalizePgnComments(buffer.trim()); buffer = ''; hasMoves = false;
          }
          buffer += ch;
          if (ch === '{') mode = 'brace';
          if (ch === ';') mode = 'comment';
          if (ch === '[') { mode = 'tag'; quoted = false; escaped = false; }
          if (ch === '(') variation++;
          if (ch === ')') variation--;
        } else { buffer += ch; token += ch; }
      }
    }
    if (mode === 'brace' || mode === 'tag' || variation !== 0) throw new Error('Unclosed PGN comment, header or variation');
    if (hasMoves) yield normalizePgnComments(buffer.trim());
  } finally { lines.close(); input.destroy(); }
}
