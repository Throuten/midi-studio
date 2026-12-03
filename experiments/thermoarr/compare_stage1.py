"""Compute paired Stage 1 differences and a song-level bootstrap interval."""

import argparse
import json
from pathlib import Path

import numpy as np

from evaluate_midi import evaluate


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("midi", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    variants = ("full", "without_interval_bias", "without_smooth_decoding")
    results = {name: evaluate(args.midi / name, 12, 2) for name in variants}
    rows = {name: {row["file"]: row for row in result["songs"]}
            for name, result in results.items()}
    random = np.random.default_rng(20261203)
    comparison = {}
    for name in variants[1:]:
        matched = sorted(rows["full"].keys() & rows[name].keys())
        if not matched:
            parser.error(f"no paired MIDI files for {name}")
        for metric in ("Rep1", "LongAB30", "LongABFull"):
            pairs = [(rows["full"][song][metric], rows[name][song][metric]) for song in matched]
            pairs = [(full, ablation) for full, ablation in pairs
                     if full is not None and ablation is not None]
            if not pairs:
                continue
            baseline, ablated = np.asarray(pairs).T
            delta = ablated - baseline
            means = random.choice(delta, size=(10000, len(delta)), replace=True).mean(axis=1)
            comparison.setdefault(name, {})[metric] = {
                "n_pairs": len(pairs), "full_mean": float(baseline.mean()),
                "ablation_mean": float(ablated.mean()), "ablation_minus_full": float(delta.mean()),
                "confidence_interval_95": np.quantile(means, [.025, .975]).tolist(),
            }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({"comparisons": comparison, "variants": results}, indent=2)
                           + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
