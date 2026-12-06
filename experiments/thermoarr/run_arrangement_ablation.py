"""Paired three-stage ThermoArr inference with one GPU-resident model at a time."""

import argparse
import json
import math
import time
from pathlib import Path

import pretty_midi
import torch
import torch.nn as nn
from anticipation import config as c, vocab as v
from peft import PeftModel
from transformers import AutoModelForCausalLM, AutoTokenizer

from run_stage1_ablation import (
    AMT_GPT2_BOS_ID, BPMS_30, KEY_NAMES, KEY_SHIFTS_30, LLAMA_VOCAB_SIZE,
    RATE, SHORT_FORM_8, SIXTEENTH_SEC, STEM_ORDER, gen_melody_full_constrained,
)

MAJOR_PCS = {0, 2, 4, 5, 7, 9, 11}
TARGET_BPM = 98

PROG_TO_NAME = {128: "drums", 33: "bass", 46: "arp", 45: "pizz", 48: "strings", 40: "violin"}

NAME_TO_PROG = {val: k for k, val in PROG_TO_NAME.items()}

NOTE_TO_PC = {"C":0,"C#":1,"Db":1,"D":2,"D#":3,"Eb":3,"E":4,"F":5,"F#":6,"Gb":6,"G":7,"G#":8,"Ab":8,"A":9,"A#":10,"Bb":10,"B":11}

def chord_root_and_triad(lbl: str):
    if not lbl or lbl in ("N", "AUTO"):
        return 0, {0, 4, 7}
    main = lbl.split("/")[0]
    root_s, qual = main.split(":", 1) if ":" in main else (main, "maj")
    r = NOTE_TO_PC.get(root_s, 0)
    return (r, {r, (r + 3) % 12, (r + 7) % 12}) if "min" in qual else (r, {r, (r + 4) % 12, (r + 7) % 12})

VEL_CENTERS = [36, 54, 70, 86, 102, 118]

def evs_16th_to_amt(evs):
    out = []
    for s, p, d in evs:
        t_tick = max(0, min(895, round(s * SIXTEENTH_SEC * RATE)))
        d_tick = max(14, min(c.MAX_DUR, round(d * SIXTEENTH_SEC * RATE)))
        out.append((v.TIME_OFFSET + t_tick, v.DUR_OFFSET + d_tick, v.NOTE_OFFSET + int(p)))
    return out

def transpose_chord_label(lbl: str, shift: int) -> str:
    if not lbl or lbl in ("N", "AUTO"):
        return lbl
    NOTE_TO_PC = {"C":0,"C#":1,"Db":1,"D":2,"D#":3,"Eb":3,"E":4,"F":5,"F#":6,"Gb":6,"G":7,"G#":8,"Ab":8,"A":9,"A#":10,"Bb":10,"B":11}
    main = lbl.split("/")[0]
    root_s, qual = main.split(":", 1) if ":" in main else (main, "maj")
    r = NOTE_TO_PC.get(root_s, 0)
    new_r = KEY_NAMES[(r + shift) % 12]
    return f"{new_r}:{qual}" if ":" in main else new_r

def full_sounding_overlaps(active_intervals, t_tick, d_tick):
    """
    True full-duration overlap check across ALL sounding tracks!
    `active_intervals` holds (start_tick, end_tick, pitch) for every pitched note already placed in the phrase.
    """
    s1, e1 = t_tick, t_tick + d_tick
    out = []
    for s2, e2, p2 in active_intervals:
        if min(e1, e2) - max(s1, s2) > 4:
            out.append(p2)
    return out

def build_smooth_buildup_fill(section):
    """
    Gentle, flowing 2-beat pickup into Chorus (slots 56..63, vel 42->56)
    so Buildup -> Chorus feels like a natural breath rather than a harsh break.
    """
    notes = []
    slot_ticks = [round(s * SIXTEENTH_SEC * RATE) for s in range(64)]
    def add_hit(slot_idx, dp, vel):
        tt = slot_ticks[slot_idx]
        dt = 24
        notes.append((tt, dt, 128, dp, int(vel), v.TIME_OFFSET + tt, v.DUR_OFFSET + dt, v.NOTE_OFFSET + 128 * 128 + dp))

    if section == "pre1":
        for s_i, dp, vl in [(56, 38, 42), (58, 45, 45), (60, 38, 49), (62, 43, 52), (63, 38, 54)]:
            add_hit(s_i, dp, vl)
        add_hit(56, 36, 46)
    elif section == "pre2_riser":
        for s_i, dp, vl in [(54, 42, 42), (56, 38, 46), (58, 45, 49), (60, 38, 52), (61, 38, 53), (62, 43, 55), (63, 38, 57)]:
            add_hit(s_i, dp, vl)
        add_hit(56, 36, 50)
        add_hit(60, 36, 54)
    return notes

def apply_legato_sustain_per_track(pm):
    """
    Eliminate choppy/electronic note cutoffs ('电音的尾音'):
    1. Lead Melody: extend each note smoothly up to (next_note.start - 0.02s), minimum 0.45s,
       preserving natural piano singing legato!
    2. Finger Bass & Solo Violin: monophonic legato sustain up to next note (min 0.50s) so zero abrupt gaps!
    3. Acoustic Guitar / Arp & Piano Accompaniment: let chords/arpeggios ring naturally (min 0.55s,
       capped only before same-pitch re-strike or bar boundary + 0.15s)!
    4. Pizzicato Strings: minimum 0.42s natural acoustic decay tail.
    """
    bar_sec = 4.0 * 60.0 / float(TARGET_BPM)

    # 1. Lead (piano) -> smooth singing legato!
    lead = pm.instruments[0]
    lead.notes.sort(key=lambda n: n.start)
    for i, n in enumerate(lead.notes):
        if i + 1 < len(lead.notes):
            gap = lead.notes[i + 1].start - n.start
            if gap > 0.06:
                target_end = n.start + max(min(gap - 0.02, 1.80), min(0.45, gap - 0.015))
                n.end = max(n.end, target_end)
        else:
            n.end = max(n.end, n.start + 1.20)

    if len(pm.instruments) < 2:
        return

    # 2. Piano Accompaniment -> add gentle sustain-pedal overlap inside each bar (min 0.55s)
    acc = pm.instruments[1]
    acc.notes.sort(key=lambda n: (n.start, n.pitch))
    for i, n in enumerate(acc.notes):
        bar_end = (int(n.start // bar_sec) + 1) * bar_sec
        same_next = [m.start for m in acc.notes[i + 1:] if m.pitch == n.pitch]
        max_allow = min(bar_end - 0.02, (same_next[0] - 0.03) if same_next else (bar_end - 0.02))
        n.end = min(max(n.end, n.start + 0.55), max(n.start + 0.35, max_allow))

    # 3. Added Stems
    for inst in pm.instruments[2:]:
        if inst.is_drum or not inst.notes:
            continue
        inst.notes.sort(key=lambda n: (n.start, n.pitch))
        if inst.program in (33, 40):  # Bass / Violin: true monophonic legato!
            for i, n in enumerate(inst.notes):
                if i + 1 < len(inst.notes):
                    nxt = inst.notes[i + 1].start - 0.02
                    if nxt > n.start + 0.12:
                        n.end = min(max(n.end, n.start + 0.52), nxt)
                else:
                    n.end = max(n.end, n.start + 1.00)
        elif inst.program == 25:  # Acoustic Guitar: let arpeggio strings ring across the bar!
            for i, n in enumerate(inst.notes):
                bar_end = (int(n.start // bar_sec) + 1) * bar_sec
                same_next = [m.start for m in inst.notes[i + 1:] if m.pitch == n.pitch]
                max_allow = min(bar_end - 0.02, (same_next[0] - 0.03) if same_next else (bar_end - 0.02))
                n.end = min(max(n.end, n.start + 0.72), max(n.start + 0.40, max_allow))
        elif inst.program == 45:  # Pizzicato: natural warm pluck decay
            for n in inst.notes:
                n.end = max(n.end, n.start + 0.42)

def step_tokens(model, pkv, token_list, device, need_hidden=False):
    inp = torch.tensor([token_list], dtype=torch.long, device=device)
    out = model(inp, past_key_values=pkv, output_hidden_states=need_hidden, use_cache=True)
    h = out.hidden_states[-1][0, -1, :].float() if need_hidden else None
    return out.past_key_values, out.logits[0, -1, :].float(), h

CHORD_ID_TO_C_NAME = {1: "C:maj", 6: "F:maj", 8: "G:maj", 15: "D:min", 17: "E:min", 22: "A:min"}

SONG_FORM = [
    ("intro_v1",   "verse1",  [1, 8, 22, 17],  None,      0,  0, False, 0.30, "low",  "soft",        False, False, []),
    ("intro_v1",   "verse1",  [6, 1, 15, 8],   "verse1",  1,  0, True,  0.34, "low",  "soft",        False, False, ["strings"]),
    ("verse1",     "verse1",  [1, 8, 22, 17],  "verse1",  2,  0, False, 0.38, "low",  "soft",        False, False, ["bass"]),
    ("verse1",     "verse1",  [6, 1, 15, 8],   "verse1",  1,  0, True,  0.42, "low",  "crescendo",   False, False, ["bass", "strings"]),
    ("pre1",       "verse2",  [6, 8, 17, 22],  None,      0,  0, False, 0.52, "mid",  "crescendo",   False, False, ["drums", "bass"]),
    ("pre1",       "verse2",  [15, 6, 1, 8],   "pre1",    1,  1, False, 0.62, "mid",  "crescendo",   True,  False, ["drums", "bass", "strings"]),
    ("chorus1",    "chorus1", [22, 6, 1, 8],   None,      0,  0, False, 0.74, "high", "loud",        False, False, ["drums", "bass", "strings", "arp"]),
    ("chorus1",    "chorus1", [22, 6, 1, 8],   "chorus1", 2,  0, True,  0.76, "high", "loud",        False, False, ["drums", "bass", "strings", "arp"]),
    ("chorus1",    "chorus1", [6, 8, 17, 22],  "chorus1", 1,  1, False, 0.76, "high", "loud",        False, False, ["drums", "bass", "strings", "arp"]),
    ("chorus1",    "chorus1", [22, 6, 1, 8],   "chorus1", 2,  0, True,  0.70, "high", "decrescendo", False, False, ["drums", "bass", "strings", "arp"]),
    ("verse2_drop","verse2",  [1, 8, 22, 17],  "verse1",  1,  0, False, 0.34, "low",  "soft",        False, False, []),
    ("verse2_drop","verse2",  [6, 1, 15, 8],   "verse1",  0,  0, True,  0.38, "low",  "soft",        False, False, ["bass"]),
    ("verse2_pkt", "verse2",  [1, 8, 22, 17],  "verse1",  1,  1, False, 0.46, "mid",  "crescendo",   False, False, ["drums", "bass"]),
    # Section 5+: Modulate smoothly to `mod_key_shift` (e.g. D->E or G->A)!
    ("bridge",     "verse2",  [6, 8, 17, 22],  None,      0,  0, False, 0.56, "mid",  "crescendo",   False, True,  ["drums", "bass", "strings"]),
    ("pre2_riser", "chorus1", [15, 6, 1, 8],   "pre1",    0,  1, False, 0.66, "mid",  "crescendo",   True,  True,  ["drums", "bass", "strings", "arp"]),
    ("climax",     "chorus2", [22, 6, 1, 8],   "chorus1", 2,  0, False, 0.80, "high", "loud",        False, True,  STEM_ORDER),
    ("climax",     "chorus2", [22, 6, 1, 8],   "chorus1", 1,  1, True,  0.82, "high", "loud",        False, True,  STEM_ORDER),
    ("climax_pk",  "chorus2", [6, 8, 17, 22],  "chorus1", 0,  1, False, 0.84, "high", "loud",        False, True,  STEM_ORDER),
    ("climax",     "chorus2", [22, 6, 1, 8],   "chorus1", 2,  0, False, 0.82, "high", "loud",        False, True,  STEM_ORDER),
    ("climax_end", "chorus2", [22, 6, 1, 8],   "chorus1", 1,  0, True,  0.76, "high", "decrescendo", False, True,  STEM_ORDER),
    ("outro",      "verse1",  [1, 8, 22, 17],  "verse1",  2,  0, False, 0.42, "low",  "decrescendo", False, True,  ["strings"]),
    ("outro",      "verse1",  [6, 1, 15, 8],   "verse1",  1,  0, True,  0.34, "low",  "decrescendo", False, True,  ["strings"]),
    ("outro_fade", "verse1",  [1, 8, 22, 17],  "verse1",  1,  0, False, 0.28, "low",  "soft",        False, True,  ["strings"]),
    ("outro_fade", "verse1",  [1, 8, 22, 17],  "verse1",  0, -1, True,  0.24, "low",  "soft",        False, True,  ["strings"]),
]

@torch.no_grad()
def gen_m2_harmonious(m2, tok, mel_amt, chords_8, key_str, key_shift, density, device, seed, *, harmony=True):
    offset = LLAMA_VOCAB_SIZE
    grid_16 = [v.TIME_OFFSET + round(s * SIXTEENTH_SEC * RATE) for s in range(64)]
    dur_lo, dur_hi = v.DUR_OFFSET + 32, v.DUR_OFFSET + 196
    note_lo, note_hi = v.NOTE_OFFSET + 28, v.NOTE_OFFSET + 74
    key_pcs = {(pc + key_shift) % 12 for pc in MAJOR_PCS}

    c_root, c_triad = chord_root_and_triad(chords_8[0])
    r_low = 36 + (c_root % 12)
    r_mid = r_low + 12
    p5_low = r_low + 7
    third = [pc for pc in sorted(c_triad) if pc != c_root][0]
    p3_mid = 60 + third
    if p3_mid < r_mid + 3: p3_mid += 12
    ctx_acc = evs_16th_to_amt([[0, r_low, 10], [4, p5_low, 8], [8, r_mid, 6], [12, p3_mid, 4]])

    instr = {"task": "synced_clean_accompaniment_infill", "key": key_str, "density": density, "chords_8": chords_8, "masked_bars": [1, 2, 3]}
    prefix = (tok.encode(json.dumps(instr) + " ") + [offset + AMT_GPT2_BOS_ID]
              + [offset + t for tri in mel_amt for t in tri] + [offset + v.SEPARATOR]
              + [offset + t for tri in ctx_acc for t in tri] + [offset + v.ANTICIPATE])
    gen = torch.Generator(device=device).manual_seed(seed)
    infill_grid = [t for t in grid_16 if (t - v.TIME_OFFSET) >= 224]
    max_gen = 18 if density == "low" else (28 if density == "mid" else 36)
    min_t, gen_acc, used_at_t = infill_grid[0], [], {}
    mel_iv = [(mt - v.TIME_OFFSET, (mt - v.TIME_OFFSET) + max(34, md - v.DUR_OFFSET), int(mn - v.NOTE_OFFSET)) for mt, md, mn in mel_amt]

    out = m2(torch.tensor([prefix], dtype=torch.long, device=device), use_cache=True)
    pkv, next_logits = out.past_key_values, out.logits[0, -1, :].float()
    for _ in range(max_gen):
        valid_t = [t for t in infill_grid if min_t <= t <= min_t + 84 and len(used_at_t.get(t, set())) < 3] or [t for t in infill_grid if t > min_t]
        if not valid_t: break
        t_tok = valid_t[torch.multinomial(torch.softmax(torch.tensor([next_logits[offset + t].item() for t in valid_t], device=device) / 0.72, dim=-1), 1, generator=gen).item()]
        out = m2(torch.tensor([[offset + t_tok]], device=device), past_key_values=pkv, use_cache=True); pkv = out.past_key_values
        t_tick = t_tok - v.TIME_OFFSET
        rem_bar = max(32, ((t_tick // 224) + 1) * 224 - t_tick)
        d_hi_c = min(dur_hi, v.DUR_OFFSET + rem_bar)
        d_tok = dur_lo + torch.multinomial(torch.softmax(out.logits[0, -1, offset + dur_lo : offset + d_hi_c + 1].float() / 0.72, dim=-1), 1, generator=gen).item()
        out = m2(torch.tensor([[offset + d_tok]], device=device), past_key_values=pkv, use_cache=True); pkv = out.past_key_values
        logits_n = out.logits[0, -1, offset + note_lo : offset + note_hi + 1].float()

        d_tick = d_tok - v.DUR_OFFSET
        hb = max(0, min(7, int(t_tick // 112)))
        _, c_tri, _ = (None, chord_root_and_triad(chords_8[hb])[1], None)
        ov_mel = full_sounding_overlaps(mel_iv, t_tick, max(36, d_tick))
        for idx_p, ap in enumerate(range(28, 75)):
            if ap in used_at_t.get(t_tok, set()): logits_n[idx_p] -= 25.0
            if harmony and (ap % 12) not in key_pcs: logits_n[idx_p] -= 12.0
            elif harmony and (ap % 12) in c_tri: logits_n[idx_p] += 2.2
            if harmony and any((abs(mp - ap) % 12) in {1, 6, 11} for mp in ov_mel): logits_n[idx_p] -= 14.0
        n_tok = note_lo + int(torch.multinomial(torch.softmax(logits_n / 0.70, dim=-1), 1, generator=gen).item())
        used_at_t.setdefault(t_tok, set()).add(int(n_tok - v.NOTE_OFFSET))
        out = m2(torch.tensor([[offset + n_tok]], device=device), past_key_values=pkv, use_cache=True)
        pkv, next_logits = out.past_key_values, out.logits[0, -1, :].float()
        gen_acc.append((t_tok, d_tok, n_tok))
        min_t = t_tok
        if t_tok >= infill_grid[-2]: break
    return sorted(ctx_acc + gen_acc, key=lambda x: x[0])

@torch.no_grad()
def gen_m3_harmonious(m3, vel_head, tok, device, pkv, sname, sec, e_val, dyn, is_fill, ph_idx, chords_8, key_shift, active_iv, kick_slots, seed, *, cross_track_clash=True):
    offset = LLAMA_VOCAB_SIZE
    sep_id = offset + v.SEPARATOR
    pkv, next_logits, _ = step_tokens(m3, pkv, tok.encode(f"<stem:{sname}>", add_special_tokens=False), device)

    grid_16 = [v.TIME_OFFSET + round(s * SIXTEENTH_SEC * RATE) for s in range(64)]
    prog = NAME_TO_PROG[sname]
    key_pcs = {(pc + key_shift) % 12 for pc in MAJOR_PCS}
    if prog == 128: allowed_p = [36, 38, 42, 51] if sec.startswith("climax") else [36, 38, 42]
    elif prog == 33: allowed_p = list(range(28, 52))
    elif prog == 45: allowed_p = list(range(48, 66))
    elif prog == 46: allowed_p = list(range(56, 77))
    elif prog == 48: allowed_p = list(range(50, 77))
    else: allowed_p = list(range(62, 83))
    allowed_toks = [v.NOTE_OFFSET + 128 * prog + p for p in allowed_p]

    if prog == 128: bar_budgets = [5, 5, 6, 4] if is_fill else ([7, 7, 7, 8] if sec == "chorus1" else [8, 8, 8, 9])
    elif prog == 33: bar_budgets = [2, 2, 2, 2] if e_val < 0.44 else ([3, 3, 3, 4] if e_val < 0.68 else [4, 4, 4, 4])
    elif prog == 48: bar_budgets = [2, 2, 2, 2]
    elif prog == 45: bar_budgets = [2, 2, 2, 2] if e_val < 0.50 else [3, 3, 3, 3]
    elif prog == 46: bar_budgets = [3, 3, 3, 3] if e_val < 0.68 else [4, 4, 4, 4]
    else: bar_budgets = [1, 2, 1, 2]

    gen = torch.Generator(device=device).manual_seed(seed)
    out_notes = []
    temp = 0.70
    if prog == 128 and ph_idx in (6, 15):
        out_notes.append((0, 60, 128, 49, 56, v.TIME_OFFSET, v.DUR_OFFSET + 60, v.NOTE_OFFSET + 128 * 128 + 49))

    dur_lo = v.DUR_OFFSET + (168 if prog == 48 else (56 if prog in (33, 40) else 42))
    dur_hi = v.DUR_OFFSET + (224 if prog == 48 else 210)

    for bar_i in range(4):
        b_budget = bar_budgets[bar_i]
        s_lo = bar_i * 16
        s_hi = (bar_i * 16 + 8) if (prog == 128 and is_fill and bar_i == 3) else ((bar_i + 1) * 16)
        bar_grid = grid_16[s_lo:s_hi]
        if not bar_grid: continue
        min_t = bar_grid[0]
        span = max(1, s_hi - s_lo)
        step_min = 0 if prog == 128 else max(2, (span - 2) // max(1, b_budget))
        used_at_t = {}

        for step_k in range(b_budget):
            ideal_slot = s_lo + int(round(step_k * float(span) / max(1, b_budget)))
            win_hi = grid_16[min(s_hi - 1, max(ideal_slot + 4, s_lo + int(round((step_k + 1) * float(span) / max(1, b_budget))) + 2))]
            valid_t = [t for t in bar_grid if min_t <= t <= win_hi and len(used_at_t.get(t, set())) < (2 if prog == 128 else 1)] or [t for t in bar_grid if t >= min_t and len(used_at_t.get(t, set())) < (2 if prog == 128 else 1)]
            if not valid_t: break

            t_logits = torch.tensor([next_logits[offset + t].item() for t in valid_t], device=device)
            if prog == 33:
                for ti, t in enumerate(valid_t):
                    if round(((t - v.TIME_OFFSET) / RATE) / SIXTEENTH_SEC) in kick_slots: t_logits[ti] += 2.5
            t_tok = valid_t[torch.multinomial(torch.softmax(t_logits / temp, dim=-1), 1, generator=gen).item()]
            pkv, logits_d, _ = step_tokens(m3, pkv, [offset + t_tok], device)

            t_tick = t_tok - v.TIME_OFFSET
            rem_bar = max(42, (bar_i + 1) * 224 - t_tick - 2)
            d_hi_c = min(dur_hi, v.DUR_OFFSET + rem_bar)
            d_lo_c = min(dur_lo, d_hi_c)
            d_tok = d_lo_c + torch.multinomial(torch.softmax(logits_d[offset + d_lo_c : offset + d_hi_c + 1].float() / temp, dim=-1), 1, generator=gen).item()
            pkv, logits_n, _ = step_tokens(m3, pkv, [offset + d_tok], device)

            d_tick = d_tok - v.DUR_OFFSET
            slot = round((t_tick / RATE) / SIXTEENTH_SEC)
            hb = max(0, min(7, int(t_tick // 112)))
            c_root, c_triad = chord_root_and_triad(chords_8[hb])
            ov_all = full_sounding_overlaps(active_iv, t_tick, max(36, d_tick))

            cand_scores = torch.tensor([logits_n[offset + nt].item() for nt in allowed_toks], device=device)
            if prog != 128:
                for ci, p in enumerate(allowed_p):
                    if (p % 12) not in key_pcs: cand_scores[ci] -= 12.0
                    elif (p % 12) in c_triad: cand_scores[ci] += 2.5
                    if prog == 33 and (p % 12) == c_root: cand_scores[ci] += 2.0
                    if cross_track_clash and any((abs(op - p) % 12) in {1, 6, 11} for op in ov_all): cand_scores[ci] -= 18.0
            else:
                for ap in used_at_t.get(t_tok, set()):
                    if ap in allowed_p: cand_scores[allowed_p.index(ap)] -= 25.0

            pick_n = torch.multinomial(torch.softmax(cand_scores / temp, dim=-1), 1, generator=gen).item()
            n_tok = allowed_toks[pick_n]
            p = allowed_p[pick_n]
            used_at_t.setdefault(t_tok, set()).add(p)

            pkv, next_logits, h_note = step_tokens(m3, pkv, [offset + n_tok], device, need_hidden=True)
            vb = int(torch.multinomial(torch.softmax(vel_head(h_note) / 0.85, dim=-1), 1, generator=gen).item())
            vel = int(round(0.45 * min(78, VEL_CENTERS[vb]) + 0.55 * (44.0 + 18.0 * (e_val ** 0.85))))
            if prog == 48: vel = max(26, min(38, int(vel * 0.65)))
            elif prog == 128: vel = max(40, min(58, vel))
            elif prog == 33: vel = max(44, min(60, int(vel * 0.90)))
            else: vel = max(38, min(52, int(vel * 0.80)))

            out_notes.append((t_tick, d_tick, prog, p, vel, t_tok, d_tok, n_tok))
            if prog != 128: active_iv.append((t_tick, t_tick + d_tick, p))
            if prog == 128:
                min_t = (t_tok + 14) if len(used_at_t[t_tok]) >= 2 else t_tok
            else:
                nxt = min(63, slot + step_min)
                min_t = grid_16[nxt] if nxt < s_hi else (bar_grid[-1] + 14)

    if prog == 128 and is_fill:
        out_notes.extend(build_smooth_buildup_fill(sec))
        out_notes.sort(key=lambda x: x[0])

    pkv, _, _ = step_tokens(m3, pkv, [sep_id], device)
    return out_notes, pkv

@torch.no_grad()
def generate_song(resident, vel_head, tok, device, song_i, variant, form):
    offset, sep_id = LLAMA_VOCAB_SIZE, LLAMA_VOCAB_SIZE + v.SEPARATOR
    base_sh = KEY_SHIFTS_30[song_i] % 12
    mod_sh = (base_sh + 2) % 12
    bpm = BPMS_30[song_i]
    slot_sec = (60.0 / float(bpm)) / 4.0
    ph_sec_out = 64 * slot_sec

    pm = pretty_midi.PrettyMIDI(initial_tempo=float(bpm))
    mel_inst = pretty_midi.Instrument(program=0, name="Lead (piano)")
    piano_inst = pretty_midi.Instrument(program=0, name="Piano Accompaniment")
    drum_inst = pretty_midi.Instrument(program=0, is_drum=True, name="Drums")
    bass_inst = pretty_midi.Instrument(program=33, name="Finger Bass")
    pizz_inst = pretty_midi.Instrument(program=45, name="Pizzicato Strings")
    arp_inst = pretty_midi.Instrument(program=25, name="Acoustic Guitar / Arp")
    str_inst = pretty_midi.Instrument(program=48, name="String Ensemble")
    vln_inst = pretty_midi.Instrument(program=40, name="Solo Violin")
    stem_insts = {128: drum_inst, 33: bass_inst, 45: pizz_inst, 46: arp_inst, 48: str_inst, 40: vln_inst}

    anchors, prev_tail_c = {}, None
    prev_e, prev_ev, prev_stems, prev_dec_bar3, prev_key = "none", 0.0, [], [], f"{KEY_NAMES[base_sh]} major"

    for ph_idx, (sec, st_name, c4, anc_key, lock_b, seq_sh, res_ton, e_val, e_lbl, dyn_lbl, is_fill, use_mod, stems_plan) in enumerate(form):
        cur_sh = mod_sh if use_mod else base_sh
        cur_key = f"{KEY_NAMES[cur_sh]} major"
        base_t = ph_idx * ph_sec_out
        pct = int(round(100.0 * ph_idx / (len(form) - 1)))

        anc_ev = anchors.get(anc_key) if anc_key else None
        raw_c_mel, mel_amt = gen_melody_full_constrained(
            resident('m1'), tok, sec, st_name, c4, anc_ev, prev_tail_c, device,
            seed=30000 + song_i * 100 + ph_idx * 7, key_shift=cur_sh, lock_bars=lock_b, seq_shift=seq_sh, res_ton=res_ton, use_smooth_decoding=variant != 'without_m1_smoothing'
        )
        if sec == "intro_v1" and "verse1" not in anchors: anchors["verse1"] = raw_c_mel
        elif sec == "chorus1" and "chorus1" not in anchors: anchors["chorus1"] = raw_c_mel
        elif sec == "pre1" and "pre1" not in anchors: anchors["pre1"] = raw_c_mel
        prev_tail_c = raw_c_mel

        chords_8 = []
        for cid_c in c4:
            cname = transpose_chord_label(CHORD_ID_TO_C_NAME[cid_c], cur_sh)
            chords_8.extend([cname, cname])

        acc_amt = []
        if variant != "stage1_only":
            acc_amt = gen_m2_harmonious(
                resident("m2"), tok, mel_amt, chords_8, cur_key, cur_sh, e_lbl,
                device, seed=35000 + song_i * 100 + ph_idx,
                harmony=variant != "without_m2_harmony",
            )

        active_iv = []
        mel_v = max(64, min(92, int(round(74.0 + 16.0 * (e_val ** 0.85)))))
        acc_v = max(42, min(62, int(round(52.0 + 9.0 * (e_val ** 0.85)))))
        for tt, dt, nt in mel_amt:
            t_tick, d_tick, p = tt - v.TIME_OFFSET, max(42, dt - v.DUR_OFFSET), int(nt - v.NOTE_OFFSET)
            s_t, d_s = base_t + (t_tick / RATE / SIXTEENTH_SEC) * slot_sec, (d_tick / RATE / SIXTEENTH_SEC) * slot_sec
            mel_inst.notes.append(pretty_midi.Note(velocity=mel_v, pitch=p, start=s_t, end=s_t + d_s))
            active_iv.append((t_tick, t_tick + d_tick, p))
        for tt, dt, nt in acc_amt:
            t_tick, d_tick, p = tt - v.TIME_OFFSET, max(46, dt - v.DUR_OFFSET), int(nt - v.NOTE_OFFSET)
            s_t, d_s = base_t + (t_tick / RATE / SIXTEENTH_SEC) * slot_sec, (d_tick / RATE / SIXTEENTH_SEC) * slot_sec
            piano_inst.notes.append(pretty_midi.Note(velocity=acc_v, pitch=p, start=s_t, end=s_t + d_s))
            active_iv.append((t_tick, t_tick + d_tick, p))

        if stems_plan and variant not in ('stage1_only', 'stage1_stage2'):
            m3 = resident('m3')
            ctx_ev = sorted(mel_amt[:32] + acc_amt[:28], key=lambda x: x[0])
            in_instr = {"task": "macro_stembar_coarrange_v5", "bpm": bpm, "key": cur_key, "prev_key": prev_key,
                        "progress_pct": pct, "prev_energy": prev_e, "prev_energy_val": prev_ev, "prev_instruments": prev_stems}
            prefix = (tok.encode(json.dumps(in_instr) + " ") + [offset + AMT_GPT2_BOS_ID]
                      + [offset + t for tri in ctx_ev for t in tri] + [sep_id]
                      + [offset + t for t, d, n, _ in prev_dec_bar3 for t in (t, d, n)] + [offset + v.ANTICIPATE])
            out = m3(torch.tensor([prefix], dtype=torch.long, device=device), use_cache=True)
            pkv, next_logits = out.past_key_values, out.logits[0, -1, :].float()
            gen_p = torch.Generator(device=device).manual_seed(40000 + song_i * 100 + ph_idx)
            for _ in range(64):
                comb = torch.cat([next_logits[:offset], next_logits[sep_id : sep_id + 1]], dim=0)
                pick = int(torch.multinomial(torch.softmax(comb / 0.55, dim=-1), 1, generator=gen_p).item())
                if pick == offset:
                    pkv_plan, _, _ = step_tokens(m3, pkv, [sep_id], device); break
                pkv, next_logits, _ = step_tokens(m3, pkv, [pick], device)
            else:
                pkv_plan = pkv

            ordered_stems = [s for s in STEM_ORDER if s in set(stems_plan)]
            pkv_chain, kick_slots, new_bar3 = pkv_plan, set(), []
            for si, sname in enumerate(ordered_stems):
                notes, pkv_chain = gen_m3_harmonious(
                    m3, vel_head, tok, device, pkv_chain, sname, sec, e_val, dyn_lbl, is_fill, ph_idx,
                    chords_8, cur_sh, active_iv, kick_slots, seed=45000 + song_i * 100 + ph_idx * 10 + si,
                    cross_track_clash=variant != 'without_m3_cross_track_clash'
                )
                for t_tick, d_tick, prog, p, vel, t_tok, d_tok, n_tok in notes:
                    s_t, d_s = base_t + (t_tick / RATE / SIXTEENTH_SEC) * slot_sec, (d_tick / RATE / SIXTEENTH_SEC) * slot_sec
                    if prog == 128:
                        if p == 36: kick_slots.add(round((t_tick / RATE) / SIXTEENTH_SEC))
                        stem_insts[128].notes.append(pretty_midi.Note(velocity=vel, pitch=p, start=s_t, end=s_t + (1.40 if p == 49 else 0.22)))
                    else:
                        stem_insts[prog].notes.append(pretty_midi.Note(velocity=vel, pitch=p, start=s_t, end=s_t + d_s))
                    if t_tick >= 672 and len(new_bar3) < 24:
                        new_bar3.append((v.TIME_OFFSET + (t_tick - 672), d_tok, n_tok, prog))
            prev_e, prev_ev, prev_stems, prev_dec_bar3, prev_key = e_lbl, e_val, ordered_stems, sorted(new_bar3, key=lambda x: x[0])[:16], cur_key

    pm.instruments.append(mel_inst)
    if piano_inst.notes:
        pm.instruments.append(piano_inst)
    for inst in (drum_inst, bass_inst, pizz_inst, arp_inst, str_inst, vln_inst):
        if inst.notes: pm.instruments.append(inst)
    apply_legato_sustain_per_track(pm)
    return pm

VARIANTS = (
    "full", "stage1_only", "stage1_stage2", "without_m1_smoothing",
    "without_m2_harmony", "without_m3_cross_track_clash",
)


class ModelBank:
    def __init__(self, models, device):
        self.models = models
        self.device = device
        self.name = None

    def __call__(self, name):
        if name != self.name:
            if self.name is not None:
                self.models[self.name].to("cpu")
            self.models[name].to(self.device)
            self.name = name
        return self.models[name]


def song_is_complete(midi_path):
    return all(path.is_file() and path.stat().st_size for path in (midi_path, midi_path.with_suffix(".json")))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--stage1", type=Path, required=True)
    parser.add_argument("--arrangement", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--songs", type=int, choices=range(1, 31), default=30)
    parser.add_argument("--variant", choices=VARIANTS, action="append")
    parser.add_argument("--group-name", help="Output group name for a single decoding variant")
    parser.add_argument("--form", choices=("thirty_seconds", "short", "long"), default="short")
    args = parser.parse_args()
    if args.group_name and (
        len(args.variant or []) != 1 or not args.group_name.replace("_", "").isalnum()
    ):
        parser.error("--group-name requires one --variant and an alphanumeric or underscore name")
    variants = args.variant or VARIANTS
    if all(
        song_is_complete(args.output / (args.group_name or variant) / f"seed_{i:02d}.mid")
        for variant in variants for i in range(args.songs)
    ):
        print("All requested outputs already exist", flush=True)
        return
    torch.set_num_threads(4)
    device = torch.device("cuda:0")
    tok = AutoTokenizer.from_pretrained(args.model, local_files_only=True)

    def load_base():
        return AutoModelForCausalLM.from_pretrained(
            args.model, dtype=torch.bfloat16, local_files_only=True
        )

    m1 = PeftModel.from_pretrained(load_base(), args.stage1 / "verse1", adapter_name="verse1")
    for name in ("verse2", "chorus1", "chorus2"):
        m1.load_adapter(args.stage1 / name, adapter_name=name)
    m2 = PeftModel.from_pretrained(load_base(), args.arrangement / "acc_mod_ckpt").merge_and_unload()
    stage3 = args.arrangement / "model3_v6_mod_ckpt"
    m3 = PeftModel.from_pretrained(load_base(), stage3).merge_and_unload()
    vel_head = nn.Linear(m3.config.hidden_size, 6).to(device)
    vel_head.load_state_dict(torch.load(stage3 / "vel_head.pt", map_location=device, weights_only=True))
    vel_head.eval()
    resident = ModelBank({"m1": m1.eval(), "m2": m2.eval(), "m3": m3.eval()}, device)
    form = SHORT_FORM_8 if args.form == "short" else SONG_FORM
    for variant in variants:
        group = args.group_name or variant
        folder = args.output / group
        folder.mkdir(parents=True, exist_ok=True)
        for i in range(args.songs):
            midi_path = folder / f"seed_{i:02d}.mid"
            measurement = midi_path.with_suffix(".json")
            if song_is_complete(midi_path):
                continue
            torch.cuda.synchronize()
            torch.cuda.reset_peak_memory_stats()
            start = time.perf_counter()
            song_form = form
            if args.form == "thirty_seconds":
                phrase_length = 64 * 15 / BPMS_30[i]
                song_form = form[:math.ceil(30 / phrase_length)]
            pm = generate_song(resident, vel_head, tok, device, i, variant, song_form)
            torch.cuda.synchronize()
            elapsed = time.perf_counter() - start
            if args.form == "thirty_seconds":
                for track in pm.instruments:
                    track.notes = [note for note in track.notes if note.start < 30]
                    for note in track.notes:
                        note.end = min(note.end, 30)
            report = {
                "seconds": elapsed,
                "peak_cuda_allocated_mib": torch.cuda.max_memory_allocated() / 2 ** 20,
                "peak_cuda_reserved_mib": torch.cuda.max_memory_reserved() / 2 ** 20,
                "midi_duration_seconds": pm.get_end_time(),
                "form": args.form,
                "device": torch.cuda.get_device_name(),
                "includes_model_transfer": True,
            }
            temp = midi_path.with_suffix(".part")
            pm.write(str(temp))
            temp.replace(midi_path)
            measurement.write_text(json.dumps(report) + "\n", encoding="utf-8")
            print(group, i + 1, report, flush=True)


if __name__ == "__main__":
    main()
