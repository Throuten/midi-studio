"""Run paired Stage 1 ablations with the checkpoint used for the ICME draft."""

import argparse
import json
import time
from pathlib import Path

import pretty_midi
import torch
import torch.nn.functional as F
from anticipation import vocab as v
from peft import PeftModel
from transformers import AutoModelForCausalLM, AutoTokenizer

LLAMA_VOCAB_SIZE = 128256
AMT_GPT2_BOS_ID = 55026
STEM_ORDER = ("drums", "bass", "strings", "pizz", "arp", "violin")

RATE = 100

KEY_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]

def chord_id_to_name(cid: int) -> str:
    if cid == 0:
        return "N"
    if 1 <= cid <= 12:
        return KEY_NAMES[(cid - 1) % 12]
    return KEY_NAMES[(cid - 13) % 12] + "m"

def transpose_chord(cid: int, shift: int) -> int:
    if cid == 0:
        return 0
    if 1 <= cid <= 12:
        return ((cid - 1 + shift) % 12) + 1
    return ((cid - 13 + shift) % 12) + 13

SIXTEENTH_SEC = 0.14

PHRASE_SLOTS = 64

def build_clean_prompt(tokenizer, stage_name, key_shift, bar_chords_4, anchor_events=None, prev_tail_events=None):
    bar_chords = [chord_id_to_name(transpose_chord(cid, key_shift)) for cid in bar_chords_4]
    instr = {
        "task": "clean_melody_16th",
        "stage": stage_name,
        "key": f"{KEY_NAMES[key_shift % 12]} major",
        "chords": bar_chords,
    }
    prefix = tokenizer.encode(json.dumps(instr) + " ") + [LLAMA_VOCAB_SIZE + AMT_GPT2_BOS_ID]
    ctx = []
    if anchor_events:
        ctx.extend([LLAMA_VOCAB_SIZE + tok for tri in anchor_events[:10] for tok in tri])
    if prev_tail_events:
        ctx.extend([LLAMA_VOCAB_SIZE + tok for tri in prev_tail_events[-4:] for tok in tri])
    if ctx:
        prefix = prefix + ctx + [LLAMA_VOCAB_SIZE + v.ANTICIPATE]
    return prefix

def chord_id_to_pcs_mel(cid: int):
    if cid == 0:
        return {0, 2, 4, 5, 7, 9, 11}
    if 1 <= cid <= 12:
        r = (cid - 1) % 12
        return {r, (r + 4) % 12, (r + 7) % 12}
    r = (cid - 13) % 12
    return {r, (r + 3) % 12, (r + 7) % 12}

GROOVE_DUR_WEIGHT = {1: -1.0, 2: 1.0, 3: 0.7, 4: 1.1, 5: -0.8, 6: 0.9, 7: -1.0, 8: 0.7,
                     9: -1.5, 10: -1.2, 11: -1.5, 12: -0.4, 13: -1.8, 14: -1.8, 15: -1.8, 16: -0.8}

C_SCALE = [p for p in range(55, 89) if (p % 12) in {0, 2, 4, 5, 7, 9, 11}]

def diatonic_shift(pitch, steps):
    if pitch not in C_SCALE:
        pitch = min(C_SCALE, key=lambda x: abs(x - pitch))
    idx = C_SCALE.index(pitch)
    new_idx = max(0, min(len(C_SCALE) - 1, idx + steps))
    return C_SCALE[new_idx]

SHORT_FORM_8 = [
    ("intro_v1",  "verse1",  [1, 8, 22, 17], None,      0, 0, False, 0.32, "low",  "soft",      False, False, []),
    ("verse1",    "verse1",  [6, 1, 15, 8],  "verse1",  1, 0, True,  0.40, "low",  "crescendo", False, False, ["bass", "strings"]),
    ("pre1",      "verse2",  [6, 8, 17, 22], None,      0, 0, False, 0.56, "mid",  "crescendo", True,  False, ["drums", "bass", "strings"]),
    ("chorus1",   "chorus1", [22, 6, 1, 8],  None,      0, 0, False, 0.76, "high", "loud",      False, False, ["drums", "bass", "strings", "arp"]),
    ("chorus1",   "chorus1", [6, 8, 17, 22], "chorus1", 1, 1, False, 0.78, "high", "loud",      False, False, ["drums", "bass", "pizz", "arp", "strings"]),
    ("climax",    "chorus2", [22, 6, 1, 8],  "chorus1", 1, 0, False, 0.84, "high", "loud",      False, True,  STEM_ORDER),
    ("climax",    "chorus2", [6, 8, 17, 22], "chorus1", 0, 1, True,  0.82, "high", "loud",      False, True,  STEM_ORDER),
    ("outro",     "verse1",  [1, 8, 22, 17], "verse1",  1, 0, True,  0.34, "low",  "decrescendo",False, True, ["strings"]),
]

KEY_SHIFTS_30 = [0, 2, 4, 5, 7, 9, -2, 0, 2, 5, 7, 3, 1, 4, 6, 8, 10, 11, 2, 0, 5, 7, 4, 9, 2, 0, 3, 5, 7, 2]

BPMS_30 = [88, 92, 96, 98, 102, 106, 94, 98, 100, 104, 90, 95, 98, 102, 96, 92, 100, 108, 94, 98, 92, 96, 102, 104, 98, 90, 96, 100, 105, 98]

THERMAL_POTENTIAL = [1.2, -2.0, 0.1, 0.9, 0.95, 0.3, -2.0, 1.15, 0.85, 0.9, 0.1, -1.2]

@torch.no_grad()
def gen_melody_full_constrained(m1, tok, sec, st_name, chords_4, anc_ev, prev_tail, device, seed, key_shift, lock_bars=0, seq_shift=0, res_ton=False, *, use_interval_bias=True, use_smooth_decoding=True):
    """Model 1 with: (1) Cross-phrase & chord consonance, (2) Rhythm & groove duration constraints, (3) Thermal potential field."""
    m1.set_adapter(st_name)
    gen = torch.Generator(device=device).manual_seed(seed)
    prefix = build_clean_prompt(tok, st_name, 0, chords_4, anc_ev, prev_tail)
    seq = torch.tensor([prefix], dtype=torch.long, device=device)

    offset = LLAMA_VOCAB_SIZE
    grid_ticks = [round(s * SIXTEENTH_SEC * RATE) for s in range(PHRASE_SLOTS)]
    dur_ticks = [round(d * SIXTEENTH_SEC * RATE) for d in range(1, 17)]
    maj_pcs = {0, 2, 4, 5, 7, 9, 11}
    n_lo, n_hi = (67, 81) if st_name.startswith("chorus") else (60, 75)

    emitted = []
    cur_slot = 0
    if lock_bars > 0 and anc_ev:
        lock_tick = round(lock_bars * 16 * SIXTEENTH_SEC * RATE)
        for t_t, d_t, n_t in anc_ev:
            if (t_t - v.TIME_OFFSET) < lock_tick:
                p_sh = diatonic_shift(int(n_t - v.NOTE_OFFSET), seq_shift) if seq_shift else int(n_t - v.NOTE_OFFSET)
                p_sh = max(n_lo, min(n_hi - 1, p_sh))
                emitted.append((t_t, d_t, v.NOTE_OFFSET + p_sh))
                seq = torch.cat([seq, torch.tensor([[offset + t_t, offset + d_t, offset + v.NOTE_OFFSET + p_sh]], device=device)], dim=1)
        if emitted:
            cur_slot = max(lock_bars * 16, min(lock_bars * 16 + 6, round((emitted[-1][0] - v.TIME_OFFSET) / (SIXTEENTH_SEC * RATE)) + 3))

    prev_tail_p = int(prev_tail[-1][2] - v.NOTE_OFFSET) if prev_tail else None
    stop_lim = 28 if lock_bars == 0 else 58

    def pick_mel_pitch(lg_n, slot_idx, d16, targ_p=None, is_final=False):
        n_lg = lg_n[offset + v.NOTE_OFFSET + n_lo : offset + v.NOTE_OFFSET + n_hi].clone()
        b_idx = min(3, slot_idx // 16)
        bar_pcs = chord_id_to_pcs_mel(chords_4[b_idx])
        is_strong = (slot_idx % 8) in (0, 1, 4)
        prev_p = int(emitted[-1][2] - v.NOTE_OFFSET) if emitted else prev_tail_p
        prev_prev_p = int(emitted[-2][2] - v.NOTE_OFFSET) if len(emitted) >= 2 else None

        for idx_p, mp in enumerate(range(n_lo, n_hi)):
            pc = mp % 12
            if pc not in maj_pcs:
                n_lg[idx_p] -= 14.0
            # Chord-triad harmony & avoid-note {1, 6, 11} constraint
            if pc in bar_pcs:
                n_lg[idx_p] += (3.0 if is_strong else 1.5)
            elif any((abs(pc - cp) % 12) in {1, 6, 11} for cp in bar_pcs) and (is_strong or d16 >= 4):
                n_lg[idx_p] -= 10.0
            if is_final and res_ton and pc in (0, 4, 7):
                n_lg[idx_p] += 4.0
            if targ_p is not None:
                n_lg[idx_p] += (2.8 if abs(mp - targ_p) <= 2 else -1.5)
            # Voice-leading & Thermal Potential Field
            if prev_p is not None:
                diff = abs(mp - prev_p)
                if use_smooth_decoding and diff > 5:
                    n_lg[idx_p] -= 4.8
                if use_smooth_decoding and mp == prev_p and prev_prev_p == prev_p:
                    n_lg[idx_p] -= 10.0
                if use_interval_bias:
                    w_pot = 1.0
                    n_lg[idx_p] += w_pot * THERMAL_POTENTIAL[(mp - prev_p) % 12]
        return n_lo + int(torch.multinomial(F.softmax(n_lg / 0.74, dim=-1), 1, generator=gen))

    for _ in range(18):
        if cur_slot >= stop_lim: break
        lg_t = m1(seq, use_cache=False, logits_to_keep=1).logits[0, -1, :].float()
        cands = [s for s in range(cur_slot, min(stop_lim, cur_slot + 4))]
        if not cands: break
        t_lg = lg_t[[offset + v.TIME_OFFSET + grid_ticks[s] for s in cands]].clone()
        # Rhythm / Groove onset alignment constraint
        for ci, s in enumerate(cands):
            if use_smooth_decoding and s % 4 == 0: t_lg[ci] += 1.2
            elif use_smooth_decoding and s % 4 == 2: t_lg[ci] += 0.7
        chosen_slot = cands[int(torch.multinomial(F.softmax(t_lg / 0.74, dim=-1), 1, generator=gen))]
        t_val = grid_ticks[chosen_slot]
        seq = torch.cat([seq, torch.tensor([[offset + v.TIME_OFFSET + t_val]], device=device)], dim=1)

        lg_d = m1(seq, use_cache=False, logits_to_keep=1).logits[0, -1, :].float()
        d_lg = lg_d[[offset + v.DUR_OFFSET + dt for dt in dur_ticks]].clone()
        if use_smooth_decoding:
            for d_i in range(16):
                d_lg[d_i] += GROOVE_DUR_WEIGHT.get(d_i + 1, 0.0)
            d_lg[:1] -= 3.5
            d_lg[10:] -= 5.0
        d_pick = int(torch.multinomial(F.softmax(d_lg / 0.74, dim=-1), 1, generator=gen))
        d_val = dur_ticks[d_pick]
        cur_slot = chosen_slot + max(2, d_pick + 1)
        seq = torch.cat([seq, torch.tensor([[offset + v.DUR_OFFSET + d_val]], device=device)], dim=1)

        lg_n = m1(seq, use_cache=False, logits_to_keep=1).logits[0, -1, :].float()
        p_val = pick_mel_pitch(lg_n, chosen_slot, d_pick + 1, is_final=(chosen_slot >= 50))
        seq = torch.cat([seq, torch.tensor([[offset + v.NOTE_OFFSET + p_val]], device=device)], dim=1)
        emitted.append((v.TIME_OFFSET + t_val, v.DUR_OFFSET + d_val, v.NOTE_OFFSET + p_val))

    if lock_bars == 0 and emitted:
        for mi, (mt, md, mn) in enumerate(list(emitted)):
            echo_slot = min(58, round((mt - v.TIME_OFFSET) / (SIXTEENTH_SEC * RATE)) + 32)
            if echo_slot >= 58: break
            t_val = grid_ticks[echo_slot]
            is_last = (mi == len(emitted) - 1)
            d16 = max(4, min(9, 64 - echo_slot)) if is_last else max(2, round((md - v.DUR_OFFSET) / (SIXTEENTH_SEC * RATE)))
            d_val = dur_ticks[d16 - 1]
            seq = torch.cat([seq, torch.tensor([[offset + v.TIME_OFFSET + t_val, offset + v.DUR_OFFSET + d_val]], device=device)], dim=1)
            lg_n = m1(seq, use_cache=False, logits_to_keep=1).logits[0, -1, :].float()
            targ_p = diatonic_shift(int(mn - v.NOTE_OFFSET), seq_shift)
            p_val = pick_mel_pitch(lg_n, echo_slot, d16, targ_p=targ_p, is_final=is_last)
            seq = torch.cat([seq, torch.tensor([[offset + v.NOTE_OFFSET + p_val]], device=device)], dim=1)
            emitted.append((v.TIME_OFFSET + t_val, v.DUR_OFFSET + d_val, v.NOTE_OFFSET + p_val))

    return emitted, [(tt, dt, nt + key_shift) for tt, dt, nt in emitted]

VARIANTS = {
    "full": (True, True),
    "without_interval_bias": (False, True),
    "without_smooth_decoding": (True, False),
}


def run_song(model, tokenizer, device, song_index, variant):
    use_bias, use_smooth = VARIANTS[variant]
    bpm = BPMS_30[song_index]
    base_shift = KEY_SHIFTS_30[song_index] % 12
    slot_seconds = 15 / bpm
    anchors, previous = {}, None
    midi = pretty_midi.PrettyMIDI(initial_tempo=bpm)
    lead = pretty_midi.Instrument(0, name="Stage 1 lead")
    for index, phrase in enumerate(SHORT_FORM_8):
        section, adapter, chords, anchor, lock, shift, resolve, energy, _, _, _, modulated, _ = phrase
        raw, shifted = gen_melody_full_constrained(
            model, tokenizer, section, adapter, chords, anchors.get(anchor), previous,
            device, 30000 + song_index * 100 + index * 7,
            (base_shift + 2 * modulated) % 12, lock, shift, resolve,
            use_interval_bias=use_bias, use_smooth_decoding=use_smooth,
        )
        if section == "intro_v1":
            anchors["verse1"] = raw
        if section == "chorus1":
            anchors.setdefault("chorus1", raw)
        previous = raw
        velocity = round(74 + 16 * energy ** .85)
        for onset, duration, pitch in shifted:
            start = (index * PHRASE_SLOTS + (onset - v.TIME_OFFSET) / 14) * slot_seconds
            span = max(42, duration - v.DUR_OFFSET) / 14 * slot_seconds
            lead.notes.append(pretty_midi.Note(velocity, pitch - v.NOTE_OFFSET, start, start + span))
    midi.instruments.append(lead)
    return midi


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--adapters", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--songs", type=int, default=30, choices=range(1, 31), metavar="1..30")
    parser.add_argument("--variant", action="append", choices=VARIANTS,
                        help="run only the specified configuration; repeat for multiple configurations")
    args = parser.parse_args()
    device = torch.device("cuda:0")
    tokenizer = AutoTokenizer.from_pretrained(args.model, local_files_only=True)
    base = AutoModelForCausalLM.from_pretrained(
        args.model, torch_dtype=torch.bfloat16, local_files_only=True
    )
    model = PeftModel.from_pretrained(base, args.adapters / "verse1", adapter_name="verse1")
    for adapter in ("verse2", "chorus1", "chorus2"):
        model.load_adapter(args.adapters / adapter, adapter_name=adapter)
    model.to(device).eval()
    for variant in args.variant or VARIANTS:
        folder = args.output / variant
        folder.mkdir(parents=True, exist_ok=True)
        for index in range(args.songs):
            path = folder / f"seed_{index:02d}.mid"
            if path.exists():
                continue
            start = time.perf_counter()
            midi = run_song(model, tokenizer, device, index, variant)
            partial = path.with_suffix(".part")
            midi.write(str(partial))
            partial.replace(path)
            print(f"{variant} {index + 1}/{args.songs} {time.perf_counter() - start:.1f}s", flush=True)


if __name__ == "__main__":
    main()
