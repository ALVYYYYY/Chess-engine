# Bundled Models & Reference Data

This directory tracks trained weights and small reference datasets so the engine and test suite work immediately after cloning. Large training dumps, binary caches, and intermediate checkpoints are excluded via `.gitignore`.

| File | Description |
| --- | --- |
| `lichess-10000-bounded-h64-e40.json` | Default model (64 hidden units, `v4` bounded architecture) |
| `model-tactical-candidate.json` | 256-hidden candidate trained with `positionalScale = 0.25` (used by tactical regression tests) |
| `model-tactical-candidate.json.run.json` | Epoch history for `model-tactical-candidate.json` |
| `benchmark-openings.txt` | Opening FENs used by the paired match benchmarks |
| `lichess-viewer-19.jsonl` | Small sample of Lichess evaluations for smoke testing |
| `loss-stockfish.jsonl` / `muWSBgdj-stockfish.jsonl` | Stockfish depth-16 labels for reference games under `games/` |

Each model JSON stores its full `training` metadata (position counts, hyperparameters, feature spec, and positional scale). `.gitattributes` keeps `.json` and `.jsonl` line endings intact so SHA-256 weight hashes remain stable across platforms.

To download larger datasets or retrain models locally, see [docs/training.md](../docs/training.md).
