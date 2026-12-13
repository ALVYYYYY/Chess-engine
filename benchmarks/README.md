# Benchmarks & Match Results

Local measurements recorded on Node.js v24.21.0 (Windows x64, AMD Ryzen 5 5600). Because search is time-bounded, repeated runs vary slightly with system load.

## Search Speed & Time Adherence

Measured over six fixed positions (`benchmarks/positions.txt`), two rounds in reversed order, max depth 4, and 250 ms per search after warm-up. Full raw output is stored in [search-screening.json](search-screening.json).

| Configuration | Nodes/sec | Avg completed depth | Max overshoot (250 ms budget) |
| --- | ---: | ---: | ---: |
| Legacy search (no quiescence, material) | 2,511 | 3.08 | 455.14 ms |
| Current search, public `chess.js` API | 947 | 1.75 | 2.18 ms |
| Current search, fast rules adapter + material + TT | 20,796 | 3.58 | 0.06 ms |
| Trained neural model, 64 hidden units | 16,769 | 3.25 | 0.10 ms |
| Trained neural model, 128 hidden units | 16,469 | 3.25 | 0.08 ms |
| Trained neural model, 256 hidden units | 15,575 | 3.25 | 0.07 ms |

Isolating the `chess.js` 1.4.0 internal move generator and make/unmake routines in `src/rules.js` (~22x faster than the public API) avoids SAN/FEN formatting per move while preserving exact rule equivalence (verified by unit and perft tests). `search-before.js` is a frozen baseline snapshot kept solely for reproducing this comparison and is not imported by the engine.

Reproduce:

```sh
npm run benchmark -- --time-ms 250 --rounds 2 --before benchmarks/search-before.js \
  --model data/lichess-10000-bounded-h64-e40.json \
  --model data/model-tactical-candidate.json \
  --out benchmarks/search-screening.json
```

## Paired Match Screenings

The match runner (`scripts/match.js`) plays each opening position from both sides with identical search limits and isolated engine state. Games reaching `--max-plies` are logged as `unfinished` rather than draws.

| Matchup (150 ms/move, 60+0, max 160–200 plies) | W | D | L | Unfinished | Report |
| --- | ---: | ---: | ---: | ---: | --- |
| `model-1M` (256h) vs default (64h) | 3 | 0 | 1 | 0 | [match-large-small.json](match-large-small.json) |
| Default (64h) vs material | 0 | 0 | 0 | 4 | [match-neural-material.json](match-neural-material.json) |
| `model-stockfish-candidate` (256h) vs default (64h) | 6 | 0 | 2 | 0 | [stockfish-training.md](stockfish-training.md) |
| `model-stockfish-candidate` (256h) vs material | 3 | 0 | 0 | 1 | [stockfish-training.md](stockfish-training.md) |
| `model-tactical-candidate` (256h, scale 0.25) vs `model-stockfish-candidate` | 7 | 0 | 1 | 0 | [muWSBgdj.md](muWSBgdj.md) |
| `model-tactical-candidate` (256h, scale 0.25) vs material | 2 | 0 | 0 | 2 | [muWSBgdj.md](muWSBgdj.md) |

These short screenings are development checks and do not establish strength at full 5+5 or 10+5 time controls. Larger opening suites and longer clocks should be used before changing the default model.

## Detailed Analysis Notes

- [Stockfish labeling & candidate screening](stockfish-training.md)
- [Game `muWSBgdj` tactical diagnosis & `positionalScale` adjustment](muWSBgdj.md)
