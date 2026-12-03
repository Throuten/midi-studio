"""Score existing MIDI files with one protocol and save per-song measurements."""

import argparse
import json
from collections import Counter
from pathlib import Path
from statistics import mean

import numpy as np
import pretty_midi


MAJOR = {0, 2, 4, 5, 7, 9, 11}
CLASH = {1, 6, 11}
METRICS = ("SC", "HCR", "GS", "EB", "H_PC", "VelStd", "Trk", "Poly",
           "Rep1", "LongAB30", "LongABFull")


def melody_events(notes, cutoff):
    events = []
    for onset, pitch in sorted((n.start, n.pitch) for n in notes if n.start < cutoff):
        if events and onset - events[-1][0] <= 0.01:
            start, top = events[-1]
            events[-1] = (start, max(top, pitch))
        else:
            events.append((onset, pitch))
    return events


def alternating_runs(events):
    start = 0
    while start + 2 < len(events):
        a, b, c = (event[1] for event in events[start:start + 3])
        if a == b or a != c:
            start += 1
            continue
        end = start + 3
        while end < len(events) and events[end][1] == events[end - 2][1]:
            end += 1
        yield start, end
        start = end - 2


def long_ab(events, minimum_notes, minimum_seconds):
    covered = set()
    runs = []
    for start, end in alternating_runs(events):
        duration = events[end - 1][0] - events[start][0]
        if end - start >= minimum_notes and duration >= minimum_seconds:
            covered.update(range(start, end))
            runs.append({"start": events[start][0], "duration": duration,
                         "notes": end - start})
    return {
        "coverage": 100 * len(covered) / len(events) if events else None,
        "runs": runs,
    }


def overlap_counts(lead, other):
    ordered = sorted(other, key=lambda n: n.start)
    starts = np.array([n.start for n in ordered])
    ends = np.array([n.end for n in ordered])
    pitches = np.array([n.pitch for n in ordered], dtype=int)
    clashes = pairs = 0
    for note in lead:
        stop = np.searchsorted(starts, note.end - .04, side="left")
        overlap = np.minimum(ends[:stop], note.end) - np.maximum(starts[:stop], note.start)
        intervals = abs(pitches[:stop][overlap > .04] - note.pitch) % 12
        pairs += len(intervals)
        clashes += int(np.isin(intervals, list(CLASH)).sum())
    return clashes, pairs


def groove_and_empty_bars(midi, notes):
    beats = midi.get_beats()
    if len(beats) < 8:
        beats = np.arange(0, midi.get_end_time(), .5)
    bars = beats[::4]
    if len(bars) < 2:
        return None, None
    occupied = np.zeros((len(bars) - 1, 16), dtype=bool)
    for note in notes:
        bar = np.searchsorted(bars, note.start, side="right") - 1
        if 0 <= bar < len(occupied):
            fraction = (note.start - bars[bar]) / (bars[bar + 1] - bars[bar])
            occupied[bar, np.clip(round(16 * fraction), 0, 15)] = True
    groove = np.mean(occupied[1:] == occupied[:-1]) if len(occupied) > 1 else 0
    return float(groove), 100 * float(np.mean(~occupied.any(axis=1)))


def score(path, minimum_notes, minimum_seconds):
    midi = pretty_midi.PrettyMIDI(str(path))
    pitched = [track for track in midi.instruments if track.notes and not track.is_drum]
    notes = [note for track in pitched for note in track.notes]
    if len(notes) < 20 or midi.get_end_time() < 5:
        return None
    lead = pitched[0].notes
    full_events = melody_events(lead, float("inf"))
    # Re-extract at the boundary so a note starting after 30 s cannot change an earlier chord.
    early_events = melody_events(lead, 30)
    repeated = sum(a[1] == b[1] for a, b in zip(full_events, full_events[1:]))
    early = long_ab(early_events, minimum_notes, minimum_seconds)
    full = long_ab(full_events, minimum_notes, minimum_seconds)
    classes = Counter(note.pitch % 12 for note in notes)
    probability = np.array(list(classes.values())) / len(notes)
    scale_fit = max(sum(n for pc, n in classes.items() if (pc + k) % 12 in MAJOR)
                    for k in range(12))
    clashes, pairs = overlap_counts(lead, [n for track in pitched[1:] for n in track.notes])
    groove, empty_bars = groove_and_empty_bars(midi, notes)
    grid = np.zeros(int(np.ceil(max(n.end for n in notes) / .1)) + 1, dtype=int)
    for note in notes:
        a = int(note.start / .1)
        b = max(a + 1, int(np.ceil(note.end / .1)))
        grid[a] += 1
        grid[b] -= 1
    active = np.cumsum(grid)
    return {
        "file": path.name, "SC": 100 * scale_fit / len(notes),
        "HCR": 100 * clashes / pairs if pairs else None, "comparable_pairs": pairs,
        "GS": groove, "EB": empty_bars, "H_PC": float(-sum(probability * np.log2(probability))),
        "VelStd": float(np.std([n.velocity for n in notes])),
        "Trk": sum(bool(track.notes) for track in midi.instruments),
        "Poly": float(np.mean(active[active > 0])),
        "Rep1": 100 * repeated / (len(full_events) - 1) if len(full_events) >= 2 else None,
        "LongAB30": early["coverage"], "LongABFull": full["coverage"],
        "runs_30s": early["runs"], "runs_full": full["runs"],
    }


def evaluate(folder, minimum_notes, minimum_seconds):
    paths = sorted(p for p in folder.iterdir() if p.suffix.lower() in {".mid", ".midi"})
    scores, excluded = [], []
    for path in paths:
        try:
            row = score(path, minimum_notes, minimum_seconds)
        except (OSError, ValueError, EOFError, IndexError, KeyError) as exc:
            excluded.append({"file": path.name, "reason": str(exc)})
            continue
        if row is None:
            excluded.append({"file": path.name, "reason": "fewer than 20 pitched notes or 5 seconds"})
        else:
            scores.append(row)
    averages, denominators = {}, {}
    for key in METRICS:
        values = [row[key] for row in scores if row[key] is not None]
        averages[key] = round(mean(values), 5) if values else None
        denominators[key] = len(values)
    return {
        "n_input": len(paths), "n_valid": len(scores), "means": averages,
        "denominators": denominators, "excluded": excluded,
        "comparable_pairs": sum(row["comparable_pairs"] for row in scores),
        "long_ab_songs_30s": sum(bool(row["runs_30s"]) for row in scores),
        "long_ab_songs_full": sum(bool(row["runs_full"]) for row in scores),
        "longest_ab_seconds": max((r["duration"] for row in scores for r in row["runs_full"]), default=0),
        "songs": scores,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path, help="directory of model folders containing MIDI files")
    parser.add_argument("output", type=Path)
    parser.add_argument("--minimum-notes", type=int, default=12)
    parser.add_argument("--minimum-seconds", type=float, default=2)
    args = parser.parse_args()
    if args.minimum_notes < 3 or args.minimum_seconds < 0:
        parser.error("minimum notes must be at least 3 and minimum seconds must be nonnegative")
    groups = {folder.name: evaluate(folder, args.minimum_notes, args.minimum_seconds)
              for folder in sorted(args.data.iterdir()) if folder.is_dir()}
    if not any(group["n_valid"] for group in groups.values()):
        parser.error("no valid MIDI files found")
    report = {"minimum_notes": args.minimum_notes, "minimum_seconds": args.minimum_seconds,
              "groups": groups}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
