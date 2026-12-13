import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ManualGame } from '../src/manual.js';
import { EngineClient } from '../src/engine-client.js';
import { DEFAULT_MODEL } from './uci.js';
import { GameAnalysis } from '../src/game-analysis.js';

const HELP = `Typ alleen de zet van de tegenstander: e4, Nf3/Pf3, O-O of e2e4.
De engine antwoordt vanzelf en onthoudt beide zetten. Tab vult legale zetten aan.
  wit / zwart       kleur van de engine kiezen
  go of Enter       engine laten spelen als hij aan zet is
  undo [aantal]     vorige invoer + engineantwoord terugnemen, of N halve zetten
  board             bord bekijken
  eval              stelling beoordelen zonder een zet te spelen
  history           zettenlijst bekijken
  fen [FEN]         FEN tonen of een stelling laden
  sync 1. e4 e5     volledige zettenlijst opnieuw invoeren vanaf de beginstelling
  pgn [PGN]         PGN tonen of plakken (op één regel)
  time 1000         zoektijd per zet in milliseconden
  stop              zoeken onderbreken en de beste voltooide zet gebruiken
  new               nieuwe partij, met dezelfde enginekleur
  help / quit       hulp tonen / afsluiten
Je kunt meerdere zetten tegelijk plakken. Een fout laat de stelling intact.`;

export async function runManual(argv = process.argv.slice(2), input = process.stdin, output = process.stdout) {
  const options = { model: DEFAULT_MODEL, timeMs: 2000, maxDepth: 64, maxNodes: 2000000, color: 'b' };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i], value = argv[++i];
    if (value === undefined) throw new Error(`Ontbrekende waarde voor ${key}`);
    if (key === '--model') options.model = resolve(value);
    else if (key === '--fen') options.fen = value;
    else if (key === '--color') {
      const colors = { white: 'w', wit: 'w', w: 'w', black: 'b', zwart: 'b', b: 'b' };
      if (!colors[value]) throw new Error('Gebruik --color white of --color black');
      options.color = colors[value];
    } else if (['--time-ms', '--depth', '--nodes'].includes(key)) {
      options[{ '--time-ms': 'timeMs', '--depth': 'maxDepth', '--nodes': 'maxNodes' }[key]] = Number(value);
    } else throw new Error(`Onbekende optie: ${key}`);
  }
  if (![options.timeMs, options.maxDepth, options.maxNodes].every(n => Number.isInteger(n) && n > 0)) throw new Error('Ongeldige zoeklimiet');
  const game = new ManualGame(options.fen);
  const engine = new EngineClient(options.model);
  const analysis = new GameAnalysis();
  const say = text => output.write(`${text}\n`);
  const interactive = !!input.isTTY && !!output.isTTY;
  let lines, active = null, closed = false;
  const colorName = color => color === 'w' ? 'wit' : 'zwart';
  function prompt() { if (interactive && !closed) { lines.setPrompt(active?.playing ? 'Rekent > ' : 'Zet > '); lines.prompt(); } }
  function status() {
    if (game.board.isCheckmate()) say(`Schaakmat. ${colorName(game.board.turn())} verliest.`);
    else if (game.board.isGameOver()) say('Partij afgelopen: remise.');
    else say(`${colorName(game.board.turn())} aan zet${game.board.inCheck() ? ' - schaak' : ''}.`);
  }
  async function finish(discard = false) {
    if (!active) return;
    if (discard) active.discard = true;
    engine.stop();
    await active.promise;
  }
  function showAssessment(board, result) {
    const report = analysis.observe(board, result);
    say(report.text);
    if (report.warning) say(report.warning);
  }
  function think(analysisOnly = false) {
    if (active || closed) return;
    if (game.board.isGameOver()) { showAssessment(game.board); return; }
    const playing = !analysisOnly && game.board.turn() === options.color;
    const task = { discard: false, playing, followup: false };
    const snapshot = game.cloneBoard();
    const timeMs = playing || analysisOnly ? options.timeMs : Math.min(250, options.timeMs);
    if (playing) say(`Engine rekent (${timeMs} ms)...`);
    task.promise = engine.search(game.position(), { timeMs, maxDepth: options.maxDepth, maxNodes: options.maxNodes })
      .then(result => {
        if (task.discard) return;
        showAssessment(snapshot, result);
        if (playing && result.move) {
          analysis.expectBestMove(snapshot, result);
          const move = game.engineMove(result.move);
          say(`SPEEL: ${move.san} | ${move.uci.slice(0, 2)} -> ${move.uci.slice(2, 4)}${move.uci[4] ? `, promotie ${move.uci[4].toUpperCase()}` : ''} | ${move.uci}`);
          say(`Diepte ${result.depth}, ${result.nodes} stellingen, ${Math.round(result.timeMs)} ms. Zet staat al op het interne bord.`);
          if (game.board.isGameOver()) showAssessment(game.board);
          else task.followup = true;
        }
        status();
      }).catch(error => { if (!closed) say(`Fout bij zoeken: ${error.message}`); })
      .finally(() => { if (active === task) active = null; if (task.followup && !task.discard) think(); prompt(); });
    active = task;
  }
  try {
    await engine.ready;
    lines = createInterface({ input, output, terminal: interactive, crlfDelay: Infinity,
      completer: line => [game.legalSuggestions(line), line] });
    const incoming = lines[Symbol.asyncIterator]();
    say(`Handmatige invoer. Engine speelt ${colorName(options.color)}, zoektijd ${options.timeMs} ms.`);
    say('Typ een zet zoals e4 of Pf3; de engine antwoordt automatisch. Typ help voor alle opties.');
    say('Evaluatie vanuit Wit: + is beter voor Wit, - voor Zwart. Blundermeldingen zijn schattingen van de eigen engine.');
    const interrupted = () => { if (active) engine.stop(); else lines.close(); };
    lines.on('SIGINT', interrupted);
    think(); prompt();
    for await (const raw of incoming) {
      const text = raw.trim();
      const [command, ...rest] = text.split(/\s+/);
      const lower = command.toLowerCase(), argument = rest.join(' ');
      try {
        if (['quit', 'exit', 'q'].includes(lower)) { await finish(true); break; }
        if (['help', '?', 'hulp'].includes(lower)) say(HELP);
        else if (['board', 'bord'].includes(lower)) { say(game.board.ascii()); say(analysis.currentText(game.board)); status(); }
        else if (['eval', 'evaluatie'].includes(lower)) { await finish(true); think(true); }
        else if (['history', 'historie'].includes(lower)) say(game.board.pgn() || 'Nog geen zetten.');
        else if (lower === 'fen' && !argument) say(game.board.fen());
        else if (lower === 'pgn' && !argument) say(game.board.pgn());
        else if (lower === 'stop') await finish();
        else if (lower === 'time') {
          const value = Number(argument);
          if (!Number.isInteger(value) || value < 1) throw new Error('Gebruik time 1000 voor één seconde zoeken.');
          options.timeMs = value; say(`Zoektijd: ${value} ms per zet.`);
        } else if (['undo', 'back', 'terug'].includes(lower)) {
          await finish(true);
          const removed = game.undo(argument ? Number(argument) : undefined);
          analysis.reset();
          say(`Teruggenomen: ${removed.map(move => move.san).join(' ')}. Voer de juiste zet in.`); status();
        } else if (lower === 'fen' || lower === 'pgn' || lower === 'sync' || lower === 'new') {
          await finish(true);
          if (lower === 'fen') game.reset(argument);
          else if (lower === 'pgn') game.loadPgn(argument);
          else if (lower === 'sync') game.play(argument, { sync: true });
          else game.reset();
          analysis.reset();
          say(`Stelling geladen. ${game.moves.length} halve zetten in de historie.`); status(); think();
        } else if (['wit', 'white', 'zwart', 'black'].includes(lower)) {
          await finish(true);
          options.color = ['wit', 'white'].includes(lower) ? 'w' : 'b';
          say(`Engine speelt ${colorName(options.color)}.`); think();
        } else if (!text || lower === 'go') {
          if (game.board.turn() !== options.color) say('De tegenstander is aan zet. Typ diens zet, of kies wit/zwart voor de engine.');
          else think();
        } else {
          if (active?.playing) throw new Error('Engine rekent nog. Wacht op SPEEL, of typ stop/undo. Deze invoer is niet toegevoegd.');
          // Background analysis yields immediately when a human enters a move.
          if (active) await finish();
          if (game.board.isGameOver()) throw new Error('De partij is afgelopen. Gebruik new, undo of fen.');
          const moveText = lower === 'move' ? argument : text;
          const last = game.moves.at(-1);
          if (last?.source === 'engine' && [last.uci, last.san].includes(moveText)) throw new Error('Die enginezet staat al op het interne bord. Typ de volgende zet van de tegenstander.');
          if (game.board.turn() === options.color) throw new Error('Engine is aan zet. Druk Enter of typ go.');
          const added = game.play(moveText);
          say(`Ingevoerd: ${added.map(move => `${move.san} (${move.uci})`).join(', ')}.`);
          status(); think();
        }
      } catch (error) { say(`Invoerfout: ${error.message}`); }
      prompt();
    }
    // A piped final move can finish normally; quit/undo explicitly discard it.
    while (active) await active.promise;
  } finally {
    closed = true;
    lines?.close();
    await engine.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runManual().catch(error => { console.error(error.message); process.exitCode = 1; });
}
