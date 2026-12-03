#!/usr/bin/env python3
"""
单曲生成入口（长序列 + 可选配器）。

基于 gen_v14_mod_free_3090.py 的 24 段 SONG_FORM 蓝图，支持：
  - 四档时长（按段落数截取，保证 intro 开头 / outro 结尾）
  - 只生成指定的几件乐器
  - 调性（大调 12 个）+ 中途上行移调（+2 个半音，与 v14 一致）

用法：
    python generate_song.py --out /tmp/a.mid --bpm 98 --key 5 --seed 1234 \
        --energy 1.0 --tier long --instruments drums,bass,strings
"""
import argparse
import json
import sys
import time
from pathlib import Path

WORK = Path("/data/liuyaokang_midillm/work/three_stage_20261123")
sys.path.insert(0, str(WORK))

import torch
import torch.nn as nn
import pretty_midi
from anticipation import vocab as v
from peft import PeftModel
from transformers import AutoModelForCausalLM, AutoTokenizer

from train_4stage_v2_3090 import KEY_NAMES, RATE
from reproduce_cfg import AMT_GPT2_BOS_ID
from train_melody_full_freedom_3090 import LLAMA_VOCAB_SIZE, SIXTEENTH_SEC
from infer_mel_catchy_hook_3090 import MODEL_PATH
from train_m2_mod_3090 import transpose_chord_label
from gen_v11_m3v5_coarrange_3090 import STEM_ORDER, step_tokens
from gen_v14_mod_free_3090 import (
    SONG_FORM, CHORD_ID_TO_C_NAME,
    gen_melody_natural, gen_accompaniment_natural, gen_m3_stem_natural,
)

# ---------------------------------------------------------------- 段落档位
# 索引对应 SONG_FORM。全部以 intro 起、outro 收，中间按流行曲结构裁剪。
TIERS = {
    "short":  [0, 2, 4, 6, 8, 15, 17, 22],                                  #  8 段
    "medium": [0, 2, 4, 5, 6, 7, 8, 15, 16, 18, 21, 22],                    # 12 段
    "long":   [0, 1, 2, 3, 4, 5, 6, 7, 8, 13, 15, 16, 17, 18, 21, 22],      # 16 段
    "full":   list(range(24)),                                             # 24 段
}
TIER_LABEL = {"short": "短", "medium": "中", "long": "长", "full": "完整"}

# 可开关的乐器（旋律和钢琴伴奏是主轨，不参与开关）
STEM_CHOICES = ["drums", "bass", "pizz", "arp", "strings", "vln"]
STEM_LABEL = {
    "drums": "鼓", "bass": "贝斯", "pizz": "拨弦",
    "arp": "吉他/琶音", "strings": "弦乐群", "vln": "独奏小提琴",
}


MIN_LEN = {"Lead (piano)": 0.45, "Piano Accompaniment": 0.5,
           "Finger Bass": 0.5, "Solo Violin": 0.5,
           "Acoustic Guitar / Arp": 0.55, "String Ensemble": 0.6,
           "Pizzicato Strings": 0.42}
MAX_LEN = {"Lead (piano)": 1.8, "Piano Accompaniment": 2.0,
           "Finger Bass": 2.0, "Solo Violin": 1.8,
           "Acoustic Guitar / Arp": 1.6, "String Ensemble": 2.4,
           "Pizzicato Strings": 1.2}


def apply_safe_legato(pm, total_sec):
    """可控延音：只延到「同音高下一个音」之前，且硬性封顶。

    原来的 apply_legato_sustain_per_track 在音符乱序时会算出几百秒的音符，
    把 get_end_time() 撑爆（表现为「78 秒的曲子显示 2 分 16 秒」）。这里重写。
    """
    for inst in pm.instruments:
        if not inst.notes or inst.is_drum:
            continue
        name = inst.name
        lo = MIN_LEN.get(name, 0.45)
        hi = MAX_LEN.get(name, 1.8)
        by_pitch = {}
        for n in inst.notes:
            by_pitch.setdefault(n.pitch, []).append(n)
        for arr in by_pitch.values():
            arr.sort(key=lambda n: n.start)
            for i, n in enumerate(arr):
                want = min(max(n.end - n.start, lo), hi)
                if i + 1 < len(arr):
                    want = min(want, arr[i + 1].start - 0.03)
                want = max(want, 0.08)
                n.end = n.start + want
        # 兜底：任何越界一律夹回
        for n in inst.notes:
            n.start = max(0.0, min(n.start, total_sec))
            n.end = max(n.start + 0.05, min(n.end, total_sec))


class SongGenerator:
    """常驻内存的三阶段生成器。模型只加载一次。"""

    def __init__(self, device="cuda:0", log=print):
        self.log = log
        self.device = torch.device(device)
        t0 = time.time()
        log("[gen] 加载 tokenizer + 基座…")
        self.tok = AutoTokenizer.from_pretrained(MODEL_PATH, local_files_only=True)

        b1 = AutoModelForCausalLM.from_pretrained(
            MODEL_PATH, torch_dtype=torch.bfloat16, local_files_only=True).to(self.device)
        self.m1 = PeftModel.from_pretrained(b1, str(WORK / "mel_smooth_ckpt/verse1"), adapter_name="verse1").to(self.device)
        for st in ("chorus1", "verse2", "chorus2"):
            self.m1.load_adapter(str(WORK / "mel_smooth_ckpt" / st), adapter_name=st)
        self.m1.eval()

        log("[gen] 加载伴奏阶段…")
        b2 = AutoModelForCausalLM.from_pretrained(
            MODEL_PATH, torch_dtype=torch.bfloat16, local_files_only=True).to(self.device)
        self.m2 = PeftModel.from_pretrained(b2, str(WORK / "acc_mod_ckpt")).merge_and_unload().to(self.device)
        self.m2.eval()

        log("[gen] 加载编配阶段…")
        b3 = AutoModelForCausalLM.from_pretrained(
            MODEL_PATH, torch_dtype=torch.bfloat16, local_files_only=True).to(self.device)
        self.m3 = PeftModel.from_pretrained(b3, str(WORK / "model3_v6_mod_ckpt")).merge_and_unload().to(self.device)
        self.m3.eval()
        self.vel_head = nn.Linear(b3.config.hidden_size, 6).to(self.device)
        self.vel_head.load_state_dict(
            torch.load(str(WORK / "model3_v6_mod_ckpt/vel_head.pt"), map_location=self.device))
        self.vel_head.eval()

        self.offset = LLAMA_VOCAB_SIZE
        self.sep_id = LLAMA_VOCAB_SIZE + v.SEPARATOR
        log(f"[gen] 就绪，耗时 {time.time() - t0:.1f}s")

    @torch.no_grad()
    def generate(self, bpm=98, key_shift=0, seed=12345, energy=1.0,
                 tier="short", instruments=None, log=None):
        log = log or self.log
        device = self.device
        t_start = time.time()

        base_sh = key_shift % 12
        mod_sh = (base_sh + 2) % 12          # 与 v14 一致：高潮处上行两个半音
        slot_sec = (60.0 / float(bpm)) / 4.0
        ph_sec_out = 64 * slot_sec

        allow = set(STEM_CHOICES if not instruments else
                    [s for s in instruments if s in STEM_CHOICES])
        plan_idx = TIERS.get(tier, TIERS["short"])
        form = [SONG_FORM[i] for i in plan_idx]
        n_ph = len(form)

        pm = pretty_midi.PrettyMIDI(initial_tempo=float(bpm))
        mel_inst = pretty_midi.Instrument(program=0, name="Lead (piano)")
        piano_inst = pretty_midi.Instrument(program=0, name="Piano Accompaniment")
        drum_inst = pretty_midi.Instrument(program=0, is_drum=True, name="Drums")
        bass_inst = pretty_midi.Instrument(program=33, name="Finger Bass")
        pizz_inst = pretty_midi.Instrument(program=45, name="Pizzicato Strings")
        arp_inst = pretty_midi.Instrument(program=25, name="Acoustic Guitar / Arp")
        str_inst = pretty_midi.Instrument(program=48, name="String Ensemble")
        vln_inst = pretty_midi.Instrument(program=40, name="Solo Violin")
        stem_insts = {128: drum_inst, 33: bass_inst, 45: pizz_inst,
                      46: arp_inst, 48: str_inst, 40: vln_inst}

        anchors, prev_tail_c = {}, None
        prev_e, prev_ev, prev_stems, prev_dec_bar3 = "none", 0.0, [], []
        prev_key = f"{KEY_NAMES[base_sh]} major"

        for ph_idx, row in enumerate(form):
            (sec, st_name, c4, anc_key, lock_b, seq_sh, res_ton,
             e_val, e_lbl, dyn_lbl, is_fill, use_mod, stems_plan) = row

            cur_sh = mod_sh if use_mod else base_sh
            cur_key = f"{KEY_NAMES[cur_sh]} major"
            base_t = ph_idx * ph_sec_out
            pct = int(round(100.0 * ph_idx / max(1, n_ph - 1)))
            e_val = max(0.15, min(0.95, e_val * energy))

            # 1. 旋律
            anc_ev = anchors.get(anc_key) if anc_key else None
            raw_c_mel, mel_amt = gen_melody_natural(
                self.m1, self.tok, sec, st_name, c4, anc_ev, prev_tail_c, device,
                seed=29000 + seed * 100 + ph_idx * 19,
                key_shift=cur_sh, lock_bars=lock_b, seq_shift=seq_sh, res_ton=res_ton)
            if sec == "intro_v1" and "verse1" not in anchors:
                anchors["verse1"] = raw_c_mel
            elif sec == "pre1" and "pre1" not in anchors:
                anchors["pre1"] = raw_c_mel
            elif sec == "chorus1" and "chorus1" not in anchors:
                anchors["chorus1"] = raw_c_mel
            prev_tail_c = raw_c_mel

            chords_8 = []
            for cid in c4:
                cname = transpose_chord_label(CHORD_ID_TO_C_NAME[cid], cur_sh)
                chords_8.extend([cname, cname])

            # 2. 钢琴伴奏
            acc_amt = gen_accompaniment_natural(
                self.m2, self.tok, mel_amt, chords_8, cur_key, e_lbl, device,
                seed=33000 + seed * 100 + ph_idx)

            mel_v = max(64, min(92, int(round(74.0 + 16.0 * (e_val ** 0.85)))))
            acc_v = max(42, min(62, int(round(52.0 + 9.0 * (e_val ** 0.85)))))
            for tt, dt, nt in mel_amt:
                t_tick = tt - v.TIME_OFFSET
                d_tick = max(42, dt - v.DUR_OFFSET)
                s_t = base_t + (t_tick / RATE / SIXTEENTH_SEC) * slot_sec
                d_s = (d_tick / RATE / SIXTEENTH_SEC) * slot_sec
                mel_inst.notes.append(pretty_midi.Note(
                    velocity=mel_v, pitch=int(nt - v.NOTE_OFFSET), start=s_t, end=s_t + d_s))
            for tt, dt, nt in acc_amt:
                t_tick = tt - v.TIME_OFFSET
                d_tick = max(46, dt - v.DUR_OFFSET)
                s_t = base_t + (t_tick / RATE / SIXTEENTH_SEC) * slot_sec
                d_s = (d_tick / RATE / SIXTEENTH_SEC) * slot_sec
                piano_inst.notes.append(pretty_midi.Note(
                    velocity=acc_v, pitch=int(nt - v.NOTE_OFFSET), start=s_t, end=s_t + d_s))

            # 3. 编配（只生成被勾选的乐器）
            stems_plan = [s for s in stems_plan if s in allow]
            if stems_plan:
                ctx_ev = sorted(mel_amt[:32] + acc_amt[:28], key=lambda x: x[0])
                in_instr = {"task": "macro_stembar_coarrange_v5", "bpm": bpm, "key": cur_key,
                            "prev_key": prev_key, "progress_pct": pct,
                            "prev_energy": prev_e, "prev_energy_val": prev_ev,
                            "prev_instruments": prev_stems}
                prefix = (self.tok.encode(json.dumps(in_instr) + " ") + [self.offset + AMT_GPT2_BOS_ID]
                          + [self.offset + t for tri in ctx_ev for t in tri] + [self.sep_id]
                          + [self.offset + t for t, d, n, _ in prev_dec_bar3 for t in (t, d, n)]
                          + [self.offset + v.ANTICIPATE])
                out = self.m3(torch.tensor([prefix], dtype=torch.long, device=device), use_cache=True)
                pkv, next_logits = out.past_key_values, out.logits[0, -1, :].float()
                gen_p = torch.Generator(device=device).manual_seed(37000 + seed * 100 + ph_idx)
                for _ in range(64):
                    comb = torch.cat([next_logits[:self.offset],
                                      next_logits[self.sep_id:self.sep_id + 1]], dim=0)
                    pick = int(torch.multinomial(torch.softmax(comb / 0.55, dim=-1), 1,
                                                 generator=gen_p).item())
                    if pick == self.offset:
                        pkv_plan, _, _ = step_tokens(self.m3, pkv, [self.sep_id], device)
                        break
                    pkv, next_logits, _ = step_tokens(self.m3, pkv, [pick], device)
                else:
                    pkv_plan = pkv

                ordered_stems = [s for s in STEM_ORDER if s in set(stems_plan)]
                pkv_chain, kick_slots, new_bar3 = pkv_plan, set(), []
                for si, sname in enumerate(ordered_stems):
                    notes, pkv_chain = gen_m3_stem_natural(
                        self.m3, self.vel_head, self.tok, device, pkv_chain, sname, sec, e_val,
                        dyn_lbl, is_fill, ph_idx, chords_8, cur_sh, kick_slots,
                        seed=41000 + seed * 100 + ph_idx * 19 + si)
                    for t_tick, d_tick, prog, p, vel, t_tok, d_tok, n_tok in notes:
                        s_t = base_t + (t_tick / RATE / SIXTEENTH_SEC) * slot_sec
                        d_s = (d_tick / RATE / SIXTEENTH_SEC) * slot_sec
                        if prog == 128:
                            if p == 36:
                                kick_slots.add(round((t_tick / RATE) / SIXTEENTH_SEC))
                            stem_insts[128].notes.append(
                                pretty_midi.Note(velocity=vel, pitch=p, start=s_t,
                                                 end=s_t + (1.40 if p == 49 else 0.22)))
                        else:
                            stem_insts[prog].notes.append(
                                pretty_midi.Note(velocity=vel, pitch=p, start=s_t, end=s_t + d_s))
                        if t_tick >= 672 and len(new_bar3) < 24:
                            new_bar3.append((v.TIME_OFFSET + (t_tick - 672), d_tok, n_tok, prog))
                prev_e, prev_ev, prev_stems = e_lbl, e_val, ordered_stems
                prev_dec_bar3 = sorted(new_bar3, key=lambda x: x[0])[:16]
            prev_key = cur_key

            log(f"[gen] 乐句 {ph_idx + 1}/{n_ph} 完成 ({time.time() - t_start:.1f}s)")

        pm.instruments.extend([mel_inst, piano_inst])
        for inst in (drum_inst, bass_inst, pizz_inst, arp_inst, str_inst, vln_inst):
            if inst.notes:
                pm.instruments.append(inst)
        apply_safe_legato(pm, n_ph * ph_sec_out)
        log(f"[gen] 全部完成，{time.time() - t_start:.1f}s，"
            f"{n_ph} 段 / {pm.get_end_time():.1f}s")
        return pm


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--bpm", type=float, default=98)
    ap.add_argument("--key", type=int, default=0)
    ap.add_argument("--seed", type=int, default=12345)
    ap.add_argument("--energy", type=float, default=1.0)
    ap.add_argument("--tier", default="short", choices=list(TIERS))
    ap.add_argument("--instruments", default="", help="逗号分隔，留空=全部")
    ap.add_argument("--device", default="cuda:0")
    a = ap.parse_args()

    insts = [s.strip() for s in a.instruments.split(",") if s.strip()] or None
    g = SongGenerator(device=a.device)
    pm = g.generate(bpm=a.bpm, key_shift=a.key, seed=a.seed, energy=a.energy,
                    tier=a.tier, instruments=insts)
    pm.write(a.out)
    print("written", a.out, "phrases", len(TIERS[a.tier]))


if __name__ == "__main__":
    main()
