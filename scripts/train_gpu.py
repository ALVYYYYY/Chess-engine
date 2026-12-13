"""Batched CUDA trainer; export stays compatible with src/model.js (v4).

Data encoding, labels, augmentation and splitting are delegated to Node.js.
Only this optional training command requires PyTorch; engine inference does not.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import sys
import time

FEATURE_SPEC = "piece-square-12x64-stm-castling-piece-count-bounded-v4"
FEATURE_COUNT = 783
FEATURE_SLOTS = 136
RECORD_BYTES = 280
CP_SCALE = 400


class TrainingDeadline(Exception):
    pass


class EarlyStopping:
    """Keep the absolute best model; only meaningful gains reset patience."""
    def __init__(self, patience=0, min_delta=0.00001):
        self.patience = patience
        self.min_delta = min_delta
        self.best = float("inf")
        self.meaningful_best = float("inf")
        self.stale_epochs = 0

    def observe(self, loss, baseline=False):
        improved = loss < self.best
        self.best = min(loss, self.best)
        if loss < self.meaningful_best - self.min_delta:
            self.meaningful_best = loss
            self.stale_epochs = 0
        elif not baseline:
            self.stale_epochs += 1
        return improved, bool(self.patience and self.stale_epochs >= self.patience)


def cache_metadata(path):
    path = Path(path)
    metadata = json.loads(Path(str(path) + ".meta.json").read_text(encoding="utf-8"))
    expected = {"format": "chess-value-training-v1", "featureSpec": FEATURE_SPEC,
                "featureCount": FEATURE_COUNT, "featureSlots": FEATURE_SLOTS,
                "recordBytes": RECORD_BYTES, "cpScale": CP_SCALE}
    if any(metadata.get(key) != value for key, value in expected.items()):
        raise ValueError("Incompatible training cache; recreate it with prepare:training")
    train = metadata.get("trainPositions", 0)
    validation = metadata.get("validationPositions", 0)
    if train < 1 or validation < 1 or metadata.get("records") != train + validation:
        raise ValueError("Cache must contain both training and validation examples")
    if path.stat().st_size != metadata["records"] * RECORD_BYTES:
        raise ValueError("Training cache size does not match metadata")
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != metadata.get("cacheSha256"):
        raise ValueError("Training cache checksum mismatch; recreate the cache")
    return metadata


def dependencies():
    try:
        import numpy as np
        import torch
    except ImportError as error:
        raise RuntimeError("Install PyTorch/CUDA and NumPy first; see docs/training.md. " + str(error)) from error
    return np, torch


def make_model(torch, hidden, positional_scale=0.75):
    class ValueNet(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.positional_scale = positional_scale
            self.fc1 = torch.nn.Linear(FEATURE_COUNT, hidden)
            self.fc2 = torch.nn.Linear(hidden, 1)
            values = [100, 320, 330, 500, 900]
            self.direct = torch.nn.Parameter(torch.tensor(values + [-v for v in values], dtype=torch.float32) / CP_SCALE)
            torch.nn.init.uniform_(self.fc1.weight, -0.02, 0.02)
            torch.nn.init.zeros_(self.fc1.bias)
            torch.nn.init.uniform_(self.fc2.weight, -0.02, 0.02)
            torch.nn.init.zeros_(self.fc2.bias)

        def forward(self, features):
            positional = self.fc2(torch.relu(self.fc1(features))).squeeze(-1)
            material = features[:, 773:783] @ self.direct
            return torch.tanh(material + self.positional_scale * torch.tanh(positional))

    return ValueNet()


def initialize_model(model, saved, torch):
    hidden = model.fc1.out_features
    if saved.get("featureSpec") != FEATURE_SPEC or saved.get("hidden") != hidden:
        raise ValueError("Initial model must use v4 features and the same hidden size")
    expected = {"w1": FEATURE_COUNT * hidden, "b1": hidden, "w2": hidden, "direct": 10}
    for key, size in expected.items():
        values = saved.get(key)
        if not isinstance(values, list) or len(values) != size or not all(math.isfinite(v) for v in values):
            raise ValueError("Invalid initial model weights: " + key)
    if not math.isfinite(saved.get("b2", float("nan"))):
        raise ValueError("Invalid initial model bias")
    scale = saved.get("positionalScale", 0.75)
    if type(scale) not in (float, int) or not math.isfinite(scale) or not 0 < scale <= 2:
        raise ValueError("Invalid initial model positional scale")
    model.positional_scale = scale
    model.load_state_dict({
        "fc1.weight": torch.tensor(saved["w1"], dtype=torch.float32).reshape(FEATURE_COUNT, hidden).T.contiguous(),
        "fc1.bias": torch.tensor(saved["b1"], dtype=torch.float32),
        "fc2.weight": torch.tensor(saved["w2"], dtype=torch.float32).reshape(1, hidden),
        "fc2.bias": torch.tensor([saved["b2"]], dtype=torch.float32),
        "direct": torch.tensor(saved["direct"], dtype=torch.float32),
    })


def export_model(model, training):
    state = {key: value.detach().float().cpu() for key, value in model.state_dict().items()}
    result = {"featureSpec": FEATURE_SPEC, "hidden": model.fc1.out_features,
              "w1": state["fc1.weight"].T.contiguous().reshape(-1).tolist(),
              "b1": state["fc1.bias"].tolist(), "w2": state["fc2.weight"].reshape(-1).tolist(),
              "b2": state["fc2.bias"].item(), "direct": state["direct"].tolist(),
              "positionalScale": model.positional_scale, "training": training}
    # Fail rather than exporting NaNs/Infinity that JavaScript cannot load.
    json.dumps(result, allow_nan=False)
    return result


def save_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + f".tmp-{os.getpid()}")
    try:
        temporary.write_text(json.dumps(value, allow_nan=False), encoding="utf-8")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def select_device(torch, name):
    if name == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA is unavailable. Install a CUDA-enabled PyTorch build (see docs/training.md), or pass --device cpu.")
    return torch.device(name)


def check_device(torch, device):
    # Detection alone does not prove that this wheel can run this GPU's kernels.
    model = make_model(torch, 8).to(device)
    model(torch.ones((16, FEATURE_COUNT), device=device)).sum().backward()
    if device.type == "cuda":
        torch.cuda.synchronize()
    print(json.dumps({"device": str(device), "name": torch.cuda.get_device_name(0) if device.type == "cuda" else platform.processor(),
                      "torch": torch.__version__, "cudaRuntime": torch.version.cuda,
                      "forwardAndBackward": "passed"}), flush=True)


def train(options, np, torch, device):
    def check_deadline():
        if options.deadline is not None and time.perf_counter() >= options.deadline:
            raise TrainingDeadline()

    check_deadline()
    metadata = cache_metadata(options.cache)
    if Path(options.cache).resolve() == Path(options.out).resolve() or Path(options.out).resolve() == Path(str(options.cache) + ".meta.json").resolve():
        raise ValueError("Model output must not overwrite the training cache")
    initial = json.loads(Path(options.init_model).read_text(encoding="utf-8")) if options.init_model else None
    hidden = options.hidden or (initial.get("hidden") if initial else 128)
    if not isinstance(hidden, int) or hidden < 1:
        raise ValueError("Hidden size must be a positive integer")
    torch.manual_seed(options.seed)
    if device.type == "cuda":
        torch.cuda.manual_seed_all(options.seed)
    rng = np.random.default_rng(options.seed)
    positional_scale = options.positional_scale if options.positional_scale is not None else (initial.get("positionalScale", 0.75) if initial else 0.75)
    if type(positional_scale) not in (float, int) or not math.isfinite(positional_scale) or not 0 < positional_scale <= 2:
        raise ValueError("Positional scale must be in (0, 2]")
    model = make_model(torch, hidden, positional_scale)
    if initial:
        initialize_model(model, initial, torch)
    model.positional_scale = positional_scale
    model = model.to(device)
    dtype = np.dtype([("length", "<u2"), ("features", "<u2", (FEATURE_SLOTS,)),
                      ("target", "<f4"), ("validation", "u1"), ("padding", "u1")])
    records = np.memmap(options.cache, dtype=dtype, mode="r")
    train_indices = np.flatnonzero(records["validation"] == 0)
    validation_indices = np.flatnonzero(records["validation"] == 1)
    if len(train_indices) != metadata["trainPositions"] or len(validation_indices) != metadata["validationPositions"]:
        raise ValueError("Cache split flags do not match metadata")

    def batch(indices):
        ids = torch.from_numpy(np.array(records["features"][indices], dtype=np.int64)).to(device)
        target = torch.from_numpy(np.array(records["target"][indices], dtype=np.float32)).to(device)
        dense = torch.zeros((len(indices), FEATURE_COUNT + 1), device=device)
        # Duplicate count indices must add, not overwrite. Padding goes into the
        # extra column, which is discarded before inference.
        dense.scatter_add_(1, ids, torch.ones_like(ids, dtype=torch.float32))
        return dense[:, :FEATURE_COUNT].contiguous(), target

    positional = [parameter for name, parameter in model.named_parameters() if name != "direct"]
    optimizer = torch.optim.Adam([{"params": positional}, {"params": [model.direct], "lr": options.learning_rate * 0.01}], lr=options.learning_rate)
    amp = device.type == "cuda" and not options.no_amp
    scaler = torch.amp.GradScaler("cuda", enabled=amp)
    stopping = EarlyStopping(options.patience, options.min_delta)
    best_epoch, completed_epochs = 0, 0
    started = time.perf_counter()
    history = []
    stop_reason = "epochs"

    def validation_error():
        model.eval()
        loss = torch.zeros((), device=device)
        with torch.inference_mode():
            for offset in range(0, len(validation_indices), options.batch_size):
                check_deadline()
                indices = validation_indices[offset:offset + options.batch_size]
                features, targets = batch(indices)
                loss += (model(features) - targets).square().sum()
        return loss.item() / len(validation_indices)

    def checkpoint(epoch, loss):
        training = {key: metadata[key] for key in ["source", "scorePov", "cpScale", "featureSpec", "minDepth",
                    "trainPositions", "rootTrainPositions", "colorFlippedPositions", "validationPositions", "skipped", "split"]}
        training.update({"backend": "pytorch", "device": str(device), "gpu": torch.cuda.get_device_name(0) if device.type == "cuda" else None,
                         "torchVersion": torch.__version__, "numpyVersion": np.__version__, "pythonVersion": platform.python_version(),
                         "cudaRuntime": torch.version.cuda, "seed": options.seed, "hidden": hidden, "epochs": options.epochs,
                         "completedEpochs": epoch, "learningRate": options.learning_rate, "batchSize": options.batch_size, "amp": amp,
                         "optimizer": "Adam; direct material learning rate x 0.01; positional rate / sqrt(epoch)",
                         "bestEpoch": epoch, "validationMse": loss, "cacheSha256": metadata["cacheSha256"],
                         "initModel": options.init_model, "elapsedSeconds": time.perf_counter() - started,
                         "patience": options.patience, "minDelta": options.min_delta, "maxMinutes": options.max_minutes})
        training["positionalScale"] = positional_scale
        save_json(options.out, export_model(model, training))

    # A previously trained starting model is also a candidate. Fine-tuning must
    # not silently replace it with a worse first epoch on this validation split.
    if initial:
        baseline = validation_error()
        if not math.isfinite(baseline):
            raise ValueError("Non-finite starting-model validation error")
        stopping.observe(baseline, baseline=True)
        checkpoint(0, baseline)
        print(f"baseline_val_mse={baseline:.6f} (starting trained weights saved)", flush=True)
    print(f"Training {len(train_indices)} examples, validating {len(validation_indices)}; device={device}, hidden={hidden}, batch={options.batch_size}, amp={amp}", flush=True)
    for epoch in range(1, options.epochs + 1):
        epoch_start = time.perf_counter()
        rate = options.learning_rate / math.sqrt(epoch)
        optimizer.param_groups[0]["lr"] = rate
        optimizer.param_groups[1]["lr"] = rate * 0.01
        model.train()
        if options.deadline is not None and time.perf_counter() >= options.deadline:
            stop_reason = "time"; break
        total_loss = torch.zeros((), device=device)
        order = rng.permutation(train_indices)
        for offset in range(0, len(order), options.batch_size):
            if options.deadline is not None and time.perf_counter() >= options.deadline:
                stop_reason = "time"; break
            indices = order[offset:offset + options.batch_size]
            features, targets = batch(indices)
            optimizer.zero_grad(set_to_none=True)
            with torch.autocast(device_type=device.type, dtype=torch.float16, enabled=amp):
                prediction = model(features)
                loss = torch.nn.functional.mse_loss(prediction.float(), targets)
            scaler.scale(loss).backward()
            scaler.unscale_(optimizer)
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            scaler.step(optimizer)
            scaler.update()
            total_loss += loss.detach() * len(indices)
        if stop_reason == "time":
            break
        train_loss = total_loss.item() / len(train_indices)
        # Full float32 validation matches the exported float32 engine weights.
        try:
            validation_loss = validation_error()
        except TrainingDeadline:
            stop_reason = "time"; break
        seconds = time.perf_counter() - epoch_start
        if not math.isfinite(train_loss) or not math.isfinite(validation_loss):
            raise RuntimeError("Non-finite loss; retry with --no-amp or a lower --learning-rate")
        print(f"epoch={epoch} train_mse={train_loss:.6f} val_mse={validation_loss:.6f} seconds={seconds:.3f} train_examples_per_second={len(train_indices) / seconds:.0f}", flush=True)
        completed_epochs = epoch
        improved, plateau = stopping.observe(validation_loss)
        history.append({"epoch": epoch, "trainMse": train_loss, "validationMse": validation_loss, "seconds": seconds})
        if improved:
            best_epoch = epoch
            checkpoint(epoch, validation_loss)
        if plateau:
            stop_reason = "patience"; break
    save_json(str(options.out) + ".run.json", {"stopReason": stop_reason, "completedEpochs": completed_epochs,
              "bestEpoch": best_epoch, "bestValidationMse": stopping.best if math.isfinite(stopping.best) else None,
              "elapsedSeconds": time.perf_counter() - started, "history": history})
    if not math.isfinite(stopping.best):
        raise RuntimeError("Time budget ended before a trained checkpoint could be saved")
    print(f"saved={options.out} best_epoch={best_epoch} validation_mse={stopping.best:.6f} stopped={stop_reason}", flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--cache")
    parser.add_argument("--out")
    parser.add_argument("--device", choices=["cuda", "cpu"], default="cuda")
    parser.add_argument("--epochs", type=int, default=30)
    parser.add_argument("--hidden", type=int)
    parser.add_argument("--batch-size", type=int, default=2048)
    parser.add_argument("--learning-rate", type=float, default=0.001)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--threads", type=int, default=min(4, os.cpu_count() or 1))
    parser.add_argument("--init-model")
    parser.add_argument("--positional-scale", type=float, help="Bounded positional correction in cp/400 units; inherit initial model by default")
    parser.add_argument("--no-amp", action="store_true")
    parser.add_argument("--max-minutes", type=float)
    parser.add_argument("--patience", type=int, default=0)
    parser.add_argument("--min-delta", type=float, default=0.00001)
    options = parser.parse_args(argv)
    options.deadline = time.perf_counter() + options.max_minutes * 60 if options.max_minutes is not None else None
    if not options.check and (not options.cache or not options.out):
        parser.error("Use --cache <prepared-data> --out <model.json>, or --check")
    if any(value < 1 for value in [options.epochs, options.batch_size, options.threads]) or (options.hidden is not None and options.hidden < 1) or not math.isfinite(options.learning_rate) or options.learning_rate <= 0 or options.patience < 0 or not math.isfinite(options.min_delta) or options.min_delta < 0 or (options.max_minutes is not None and (not math.isfinite(options.max_minutes) or options.max_minutes <= 0)):
        parser.error("Invalid training limits")
    np, torch = dependencies()
    torch.set_num_threads(options.threads)
    device = select_device(torch, options.device)
    check_device(torch, device)
    if not options.check:
        train(options, np, torch, device)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("Training interrupted; any best-model checkpoint already written remains available.", file=sys.stderr)
        sys.exit(130)
    except TrainingDeadline:
        print("Training time budget ended during setup; no new checkpoint was produced.", file=sys.stderr)
        sys.exit(1)
    except (RuntimeError, ValueError, OSError) as error:
        print(f"Training error: {error}", file=sys.stderr)
        if "out of memory" in str(error).lower():
            print("Reduce --batch-size, for example to 512.", file=sys.stderr)
        sys.exit(1)
