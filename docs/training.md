# Training & Data Pipeline

The engine evaluates positions using a small sparse-input MLP (`v4` feature spec, 783 inputs) with a trainable linear piece-count path and a bounded positional correction. Models can be trained either directly in Node.js (CPU) or via PyTorch (CUDA/CPU), and both export the same JSON weight format for inference in Node.js.

## 1. Obtaining Labeled Positions

### Lichess Evaluation Database

The trainers accept decompressed JSONL records matching the [Lichess evaluation format](https://database.lichess.org/#evals) (`fen` + `evals`) or flat `{"fen", "score", "depth"}` records.

- **Small smoke sample (200 positions via Hugging Face dataset viewer API)**:
  ```sh
  npm run sample:lichess
  ```
- **Larger samples directly from the `.jsonl.zst` stream**:
  ```sh
  python -m pip install -r requirements-data.txt
  python scripts/fetch_lichess_direct.py --count 10000 --out data/lichess-10000.jsonl --every 10
  ```

Pass `--score-pov white` for White-perspective datasets (such as Lichess evaluations) or `--score-pov stm` if labels are from the side to move.

### Offline PGN Labeling with Stockfish

To label positions from PGN files using a local Stockfish UCI binary:

```sh
npm run label:pgn -- \
  --input games/example.pgn \
  --out data/pgn-stockfish.jsonl \
  --stockfish /path/to/stockfish \
  --depth 16
```

You can also set `STOCKFISH_PATH` in your environment. Key options:

- `--resume`: append to an existing JSONL file (verifies engine name and depth match).
- `--skip-plies N` / `--every K`: thin out opening or consecutive plies on large PGN collections.
- `--limit N`: stop after `N` newly labeled positions.

Each output line stores White-perspective `score`, raw `evals` (preserving mate distances), depth metadata, and a deterministic `group` hash per game so training/validation splits keep positions from the same game together. Terminal positions (checkmate, stalemate, draws) are excluded.

## 2. CPU Training (Node.js)

```sh
npm run train -- \
  --input data/lichess-10000.jsonl \
  --out data/model-cpu.json \
  --score-pov white \
  --hidden 64 \
  --epochs 40 \
  --learning-rate 0.002 \
  --flip-colors
```

Exact FEN duplicates are removed, and validation splitting groups positions by game ID (`record.group`) when available or by pawn structure, king squares, and castling rights otherwise. `--flip-colors` adds vertically mirrored, color-swapped examples to the training split only.

## 3. GPU Training (PyTorch)

Install PyTorch (CUDA or CPU wheel) and NumPy in a virtual environment (see `requirements-train.txt` for tested CUDA 12.6 versions):

```sh
python -m venv .venv
# Activate the virtual environment, then install dependencies:
pip install -r requirements-train.txt
```

Verify CUDA forward/backward execution:

```sh
npm run train:gpu -- --check
```

Train a model (Node.js encodes positions once into a compact binary cache; PyTorch trains in batches and exports `v4` JSON weights):

```sh
npm run train:gpu -- \
  --input data/lichess-1M.jsonl \
  --out data/model-gpu.json \
  --score-pov white \
  --limit 100000 \
  --epochs 30 \
  --hidden 128 \
  --batch-size 2048 \
  --flip-colors
```

### Fine-Tuning & Positional Bound

- Pass `--init-model data/existing-model.json` to initialize weights from a saved `v4` model (starts a fresh Adam optimizer).
- Pass `--positional-scale 0.25` to tighten the bounded positional correction (default `0.75`, ~300 cp; `0.25` limits the positional term to ~100 cp above the learned material path). The scale is stored in the model JSON and applied identically in PyTorch and Node.js.
- Pass `--device cpu` to run the batched PyTorch trainer on CPU, or `--no-amp` to disable mixed precision.

## 4. Validating a New Model

Validation MSE alone does not guarantee stronger play—larger hidden layers also reduce search depth at fixed time controls. Compare candidates in paired matches with alternating colors and identical search limits:

```sh
npm run match -- \
  --model data/model-candidate.json \
  --opponent-model data/lichess-10000-bounded-h64-e40.json \
  --positions benchmarks/stockfish-openings.txt \
  --time-ms 150 \
  --max-plies 200 \
  --out results.json \
  --pgn-out results.pgn
```

Run Python cache/loader unit tests with:

```sh
python -m unittest discover -s test -v
```
