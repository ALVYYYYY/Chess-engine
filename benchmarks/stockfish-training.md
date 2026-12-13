# Stockfish Labeling & Fine-Tuning Experiment

> Note: this candidate later exhibited the `8.Nxe5` tactical blunder analyzed in [muWSBgdj.md](muWSBgdj.md), which led to `data/model-tactical-candidate.json`.

Offline Stockfish 19 (depth 16, 1 thread, 128 MiB hash) was used solely to label positions from [games/loss-2026-10-27.pgn](../games/loss-2026-10-27.pgn) (44 non-terminal positions saved in `data/loss-stockfish.jsonl`). All played match moves were chosen by NeuralChess's own alpha-beta search and neural weights. Full analysis data is recorded in [loss-stockfish-analysis.json](loss-stockfish-analysis.json).

## Dataset & Training

The 44 newly labeled positions were combined with the first 250,000 positions from the Lichess evaluation dataset (White-perspective labels), split into:

| Split | Count |
| --- | ---: |
| Original training positions | 224,920 |
| Color-flipped training augmentations | 202,106 |
| Total training examples | 427,026 |
| Held-out validation positions | 25,124 |

Fine-tuning a 256-hidden `v4` model for 20 epochs (batch size 2048, lr `0.0002`, float32, seed 1) lowered validation MSE on `tanh(cp / 400)` targets from `0.166487` to `0.155990` (~6.3% reduction).

## Paired Screening

Each opening was played from both colors at 150 ms/move (60+0 clock, max 200 plies):

| Opponent | Openings | W | D | L | Unfinished | Avg depth |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Default model (64h) | 4 | 6 | 0 | 2 | 0 | 2.53 vs 2.62 |
| Material baseline | 2 | 3 | 0 | 0 | 1 | 2.50 vs 3.22 |

Artifacts:

- vs default: [match-stockfish-candidate-default.json](match-stockfish-candidate-default.json), [match-stockfish-candidate-default.pgn](match-stockfish-candidate-default.pgn)
- vs material: [match-stockfish-candidate-material.json](match-stockfish-candidate-material.json), [match-stockfish-candidate-material.pgn](match-stockfish-candidate-material.pgn)

Note that this screening compares a 256-hidden model against a 64-hidden model and does not isolate the effect of the 44 extra labels from network capacity or longer training.
