# Tactical Regression: Game `muWSBgdj`

Analysis of [games/muWSBgdj.pgn](../games/muWSBgdj.pgn) (66 plies, 5+5), where an earlier 256-hidden candidate sacrificed a knight on move 8 without compensation.

## Diagnosis

The decisive blunder was **8.Nxe5? Nxe5**, trading a knight for a pawn. Offline Stockfish 19 depth-16 labels (`data/muWSBgdj-stockfish.jsonl`, 65 non-terminal positions) drop from `+0.47` to `-3.78` for White (matching the Lichess annotations `+0.44` -> `-3.94`). Full per-ply scores and hashes are stored in [muWSBgdj-analysis.json](muWSBgdj-analysis.json).

Replaying the position before move 8 with full move history (10 s budget, max depth 64, 2M nodes; each reached depth 5):

| Model | Chosen move | Search score (White) |
| --- | --- | ---: |
| Default (`lichess-10000-bounded-h64-e40.json`, 64h) | `d4` | -0.15 |
| `model-stockfish-candidate.json` (256h, scale 0.75) | `Nxe5` | +0.28 |
| `model-tactical-candidate.json` (256h, scale 0.25) | `O-O` | +0.06 |

Even though quiescence search saw the recapture `8...Nxe5`, the earlier 256h network's static evaluation after `8.Nxe5 Nxe5` was still `+0.44` for White—the positional output offset the missing piece. See [muWSBgdj-reproduction.json](muWSBgdj-reproduction.json).

## Model Adjustment (`positionalScale`)

To prevent the positional branch from masking a full minor piece loss, `v4` models now store a configurable `positionalScale` parameter (defaulting to `0.75` for older files). `data/model-tactical-candidate.json` was fine-tuned from `model-stockfish-candidate.json` on the same 250,044-position dataset (without adding `muWSBgdj.pgn`) using `--positional-scale 0.25` (~100 cp max positional correction above the learned material path).

- **Training setup**: PyTorch float32, 20 epochs, batch size 2048, seed 1, lr `0.0002`, patience 4, 427,026 training examples (with color flips) and 25,124 validation positions.
- **Trade-off**: broad validation MSE increased from `0.155990` to `0.188478` because clamping the positional term limits how well the network fits large non-material advantages.
- **Regression test**: `test/integration.test.js` replays the first 14 plies, searches to depth 5 with `data/model-tactical-candidate.json`, and verifies that `f3e5` is avoided and the static evaluation after `8.Nxe5 Nxe5` is negative for White.

## Paired Screening

Four independent openings (`benchmarks/stockfish-openings.txt`), both colors, 150 ms/move, 60+0 clock, max 200 plies:

- **vs `model-stockfish-candidate.json`**: **7 W / 0 D / 1 L** (avg 144.4 ms vs 145.6 ms; avg depth 2.58 vs 2.78). Results: [match-tactical-stockfish.json](match-tactical-stockfish.json), [match-tactical-stockfish.pgn](match-tactical-stockfish.pgn).
- **vs material baseline** (`data/benchmark-openings.txt`): **2 W / 0 D / 0 L / 2 unfinished**. Results: [match-tactical-material.json](match-tactical-material.json), [match-tactical-material.pgn](match-tactical-material.pgn).

Reproduce:

```sh
node scripts/match.js \
  --model data/model-tactical-candidate.json \
  --opponent-model data/model-stockfish-candidate.json \
  --positions benchmarks/stockfish-openings.txt \
  --time-ms 150 --initial-ms 60000 --increment-ms 0 --max-plies 200 \
  --out benchmarks/match-tactical-stockfish.json \
  --pgn-out benchmarks/match-tactical-stockfish.pgn
```
