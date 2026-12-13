# NeuralChess

A Node.js chess engine combining alpha-beta search with a trained neural position evaluator. Includes a CLI, a UCI adapter, an interactive terminal interface, a Lichess Bot API client, and CPU/PyTorch training pipelines.

## Features

- **Search (`src/search.js`)**: iterative deepening negamax with alpha-beta pruning, quiescence search (with full evasion search when in check), MVV-LVA capture/promotion ordering, killer and history heuristics, and a bounded transposition table keyed by position, halfmove clock, and repetition context.
- **Neural evaluator (`src/encoder.js`, `src/model.js`)**: compact 783-feature sparse encoding (12 piece-square planes, side to move, castling rights, and shared piece-count features) feeding a single ReLU hidden layer plus a trainable linear material path and configurable bounded positional correction (`tanh` output).
- **Rules (`src/rules.js`)**: backed by `chess.js` 1.4.0 with an isolated fast-path adapter for legal move generation and make/unmake, verified against the public API and perft reference counts.
- **Interfaces**: single-position FEN CLI, UCI protocol runner, interactive terminal play with live evaluation/blunder tracking, and a standalone Lichess Bot API client running search in a worker thread.
- **Training & benchmarking**: Node.js CPU trainer, PyTorch CUDA/CPU trainer exporting identical JSON weights, Stockfish PGN labeling tool, and a paired match runner.

## Quick Start

Requires **Node.js 20+** (Python/PyTorch is only needed for optional GPU training).

```sh
git clone https://github.com/ALVYYYYY/Chess-engine.git
cd Chess-engine
npm ci
npm test
```

Play interactively against the bundled tactical candidate model:

```sh
npm run play -- --model data/model-tactical-candidate.json
```

Evaluate a single FEN and print the best UCI move to `stdout` (search diagnostics go to `stderr`):

```sh
node src/cli.js \
  --fen "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1" \
  --evaluator neural \
  --model data/model-tactical-candidate.json \
  --time-ms 2000
```

## Scripts

| Command | Description |
| --- | --- |
| `npm run move -- --fen "<FEN>"` | Compute one legal UCI move for a FEN position |
| `npm run play` | Interactive terminal play (supports SAN, UCI, and Dutch piece letters) |
| `npm run uci` | Start the UCI engine (`scripts/uci.js`) |
| `npm run bot -- --opponent <BOT>` | Run the standalone Lichess Bot API client |
| `npm run match` | Run paired head-to-head matches with color swapping |
| `npm run benchmark` | Benchmark search speed and clock adherence across evaluators |
| `npm run train` | Train a value network on CPU in Node.js |
| `npm run train:gpu` | Train a value network with PyTorch (CUDA or CPU) |
| `npm run label:pgn` | Label PGN games offline using a local Stockfish UCI binary |
| `npm test` | Run the full Node.js test suite |
| `npm run test:core` | Run core search, model, training, and time-management tests |

## Architecture Notes

- **Scoring convention**: evaluators return centipawns from the **side-to-move** perspective during search. Internally, the neural network predicts White's score (`tanh(cp / 400)`), and the wrapper negates it when Black is to move. Mate scores use `±(100000 - ply)`; draws score `0`.
- **Time management**: FEN-only CLI calls default to 8 s per move (`--time-ms` overrides). With `--remaining-ms` and `--increment-ms`, the engine allocates time dynamically from the clock and returns the best move from the last completed depth when interrupted.
- **Included weights**: `data/lichess-10000-bounded-h64-e40.json` (64 hidden units, default) and `data/model-tactical-candidate.json` (256 hidden units, tighter positional bound) are committed so the engine works immediately after cloning. See [data/README.md](data/README.md).

## Project Layout

```text
src/          Core engine: search, encoder, neural model, rules adapter, UCI/Lichess helpers
scripts/      CLI entrypoints: UCI, interactive play, Lichess bot, training, labeling, matches
test/         Node.js and Python test suites
data/         Bundled trained weights and small reference datasets
benchmarks/   Speed benchmarks, game analyses, and paired match results
games/        Reference PGNs used for tactical regression tests
docs/         Detailed usage and training guides
```

## Documentation

- [Interactive CLI Play](docs/cli-play.md)
- [Training & Labeling Pipeline](docs/training.md)
- [UCI & Lichess Bot Setup](docs/lichess.md)
- [Benchmarks & Match Results](benchmarks/README.md)

## License

[MIT](LICENSE)
