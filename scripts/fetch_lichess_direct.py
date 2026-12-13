"""Stream a small JSONL sample from the original Lichess .zst export."""

import argparse
import json
import sys
import urllib.request
from pathlib import Path


URL = "https://database.lichess.org/lichess_db_eval.jsonl.zst"


def select_record(record, min_depth):
    fen = record.get("fen")
    if not isinstance(fen, str) or not isinstance(record.get("evals"), list):
        return None
    candidates = [
        evaluation for evaluation in record["evals"]
        if isinstance(evaluation, dict)
        and isinstance(evaluation.get("depth"), int)
        and evaluation["depth"] >= min_depth
        and isinstance(evaluation.get("pvs"), list)
        and len(evaluation["pvs"]) == 1
    ]
    if not candidates:
        return None
    best = max(candidates, key=lambda evaluation: evaluation["depth"])
    pv = best["pvs"][0]
    if not isinstance(pv, dict):
        return None
    if not ((isinstance(pv.get("cp"), int) and not isinstance(pv["cp"], bool))
            or (isinstance(pv.get("mate"), int) and pv["mate"] != 0)):
        return None
    return {"fen": fen, "evals": [best]}


def extract_records(lines, output, count, every=10, min_depth=12, initial_records=()):
    seen = set()
    for record in initial_records:
        selected = select_record(record, min_depth)
        if selected is None or selected["fen"] in seen:
            continue
        seen.add(selected["fen"])
        output.write(json.dumps(selected, separators=(",", ":"), ensure_ascii=False) + "\n")
        if len(seen) == count:
            return 0, len(seen)
    scanned = 0
    for scanned, line in enumerate(lines, 1):
        if (scanned - 1) % every:
            continue
        try:
            selected = select_record(json.loads(line), min_depth)
        except (ValueError, TypeError):
            continue
        if selected is None or selected["fen"] in seen:
            continue
        seen.add(selected["fen"])
        output.write(json.dumps(selected, separators=(",", ":"), ensure_ascii=False) + "\n")
        if len(seen) % 1000 == 0:
            print(f"positions={len(seen)} source_lines={scanned}", file=sys.stderr)
        if len(seen) == count:
            return scanned, len(seen)
    return scanned, len(seen)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default="data/lichess-10000.jsonl")
    parser.add_argument("--count", type=int, default=10000)
    parser.add_argument("--every", type=int, default=10,
                        help="consider every Nth source position for a broader sample")
    parser.add_argument("--min-depth", type=int, default=12)
    args = parser.parse_args()
    if args.count < 1 or args.every < 1 or args.min_depth < 0:
        parser.error("--count and --every must be positive; --min-depth cannot be negative")
    try:
        import zstandard
    except ImportError as exc:
        raise SystemExit("Install zstandard first: .\\.venv\\Scripts\\python.exe -m pip install -r requirements-data.txt") from exc

    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    progress_path = Path(args.out + ".progress.json")
    seed_records = []
    if progress_path.exists():
        progress = json.loads(progress_path.read_text(encoding="utf-8"))
        if progress.get("count") != args.count or not isinstance(progress.get("records"), list):
            parser.error(f"incompatible progress file: {progress_path}")
        seed_records = progress["records"]
        print(f"using {len(seed_records)} saved positions from {progress_path}", file=sys.stderr)
    # The response contains zstd-compressed bytes, so it must be decoded before
    # the JSONL text can be written to the UTF-8 output file.
    with urllib.request.urlopen(URL, timeout=60) as response, open(args.out, "w", newline="", encoding="utf-8") as output:
        with zstandard.open(response, mode="rt", encoding="utf-8") as source:
            scanned, saved = extract_records(source, output, args.count, args.every,
                                              args.min_depth, seed_records)
    if saved != args.count:
        raise SystemExit(f"Only {saved} usable positions after {scanned} source lines")
    metadata = {"source": URL, "count": saved, "scannedSourceLines": scanned,
                "sampleEvery": args.every, "minDepth": args.min_depth,
                "seedProgress": str(progress_path) if seed_records else None,
                "seedPositions": len(seed_records),
                "selection": "deepest single-PV evaluation per sampled unique FEN"}
    with open(args.out + ".meta.json", "w", encoding="utf-8") as meta:
        json.dump(metadata, meta, indent=2)
    print(args.out)


if __name__ == "__main__":
    main()
