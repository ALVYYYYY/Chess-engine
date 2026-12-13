# Interactive Terminal Play

Start an interactive session against the engine:

```sh
npm run play
```

By default the engine plays **Black** using a 2-second search budget per move. Enter the opponent's move and press Enter; the engine replies automatically and tracks both moves.

To start the engine as White or select specific weights:

```sh
npm run play -- --color white --time-ms 2000 --model data/model-tactical-candidate.json
npm run play -- --color black --fen "<FEN>"
```

## Accepted Move Input

- Standard Algebraic Notation (SAN): `e4`, `Nf3`, `Bxc6`, `O-O`, `e8=Q`
- Dutch piece letters: `Pf3`, `Lb5`, `Td1`, `Dh5`, `Ke2`
- Coordinate / UCI notation: `e2e4`, `e2-e4`, `e2 e4`, `e7e8q`
- Multiple moves on one line: `1. e4 e5 2. Nf3 Nc6`
- Press **Tab** for legal move completion; invalid or ambiguous sequences leave the board unchanged.

## Commands

| Command | Action |
| --- | --- |
| `wit` / `zwart` | Switch the engine's color |
| `go` (or empty Enter) | Trigger an engine move if it is the engine's turn |
| `undo` / `undo N` | Undo the last move pair (or `N` half-moves) |
| `board` | Print the board and latest evaluation |
| `eval` | Evaluate the current position without playing a move |
| `history` | Print the current move list |
| `fen` / `fen <FEN>` | Display the current FEN or load a position |
| `sync <moves>` | Replace the move history from the starting position |
| `pgn` / `pgn <PGN>` | Export or import a single-line PGN |
| `time <ms>` | Set search time per move in milliseconds |
| `stop` | Interrupt search and play the best move from the last completed depth |
| `new` | Start a new game with the same engine color |
| `help` / `quit` | Show commands / exit |

## Live Evaluation & Mistake Detection

Scores are printed from **White's perspective** (`+1.00` = +100 cp for White, `-1.00` = +100 cp for Black; forced mates appear as `+M3` / `-M2`).

Between moves, the worker can run a brief (up to 250 ms) background evaluation that yields immediately when new input arrives. Single-move drops of at least `1.00` are flagged as possible mistakes and `2.00+` as possible blunders.
