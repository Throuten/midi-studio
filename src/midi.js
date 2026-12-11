import { t } from "./i18n.js";

function readVarLen(dv, st) {
  let v = 0, b;
  for (let i = 0; i < 4; i++) {
    b = dv.getUint8(st.p++);
    v = (v << 7) | (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return v;
}

export function parseMidi(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < 14) throw new Error(t("gen.badMidi"));
  const dv = new DataView(arrayBuffer);
  let p = 0;
  const tag = () => String.fromCharCode(dv.getUint8(p), dv.getUint8(p + 1),
    dv.getUint8(p + 2), dv.getUint8(p + 3));

  if (tag() !== "MThd") throw new Error(t("gen.badMidi"));
  p += 4;
  const hlen = dv.getUint32(p); p += 4;
  const format = dv.getUint16(p); p += 2;
  const ntrks = dv.getUint16(p); p += 2;
  const division = dv.getUint16(p); p += 2;
  if (hlen < 6 || hlen + 8 > dv.byteLength || !division || (division & 0x8000)) throw new Error(t("gen.badMidi"));
  p += Math.max(0, hlen - 6);
  let numerator = 4, denominator = 4, keySignature = null;

  const rawTracks = [];
  const tempos = [];          // {tick, usq}
  let endTick = 0;

  for (let ti = 0; ti < ntrks && p + 8 <= dv.byteLength; ti++) {
    const t = tag(); p += 4;
    const tlen = dv.getUint32(p); p += 4;
    const tend = p + tlen;
    if (tend > dv.byteLength) throw new Error(t("gen.badMidi"));
    if (t !== "MTrk") { p = tend; continue; }

    const st = { p };
    let tick = 0, running = 0;
    let name = "", ch = 0, prog = 0, drum = false, sawProg = false;
    const notes = [];
    const open = new Map();

    while (st.p < tend) {
      tick += readVarLen(dv, st);
      let status = dv.getUint8(st.p);
      if (status & 0x80) { st.p++; if (status < 0xf0) running = status; }
      else { status = running; if (!status) { st.p++; continue; } }

      const hi = status & 0xf0;
      if (status === 0xff) {
        const type = dv.getUint8(st.p++);
        const len = readVarLen(dv, st);
        if (type === 0x51 && len === 3) {
          const usq = (dv.getUint8(st.p) << 16) | (dv.getUint8(st.p + 1) << 8) | dv.getUint8(st.p + 2);
          if (usq > 0) tempos.push({ tick, usq });
        } else if (type === 0x58 && len >= 2) {
          numerator = dv.getUint8(st.p); denominator = 2 ** dv.getUint8(st.p + 1);
        } else if (type === 0x59 && len >= 2) {
          keySignature = { sf: dv.getInt8(st.p), minor: dv.getUint8(st.p + 1) !== 0 };
        } else if (type === 0x03) {
          const bytes = new Uint8Array(arrayBuffer, st.p, len);
          let decoded;
          try { decoded = new TextDecoder("utf-8", {fatal:true}).decode(bytes); }
          catch (e) { decoded = new TextDecoder("gb18030").decode(bytes); }
          if (!name) name = decoded;
        }
        if (st.p + len > tend) throw new Error(t("gen.badMidi"));
        st.p += len;

      } else if (status === 0xf0 || status === 0xf7) {
        const len = readVarLen(dv, st);
        if (st.p + len > tend) throw new Error(t("gen.badMidi"));
        st.p += len;

      } else if (hi === 0x80 || hi === 0x90) {
        const pitch = dv.getUint8(st.p), vel = dv.getUint8(st.p + 1);
        st.p += 2;
        ch = status & 0x0f;
        if (ch === 9) drum = true;
        const key = pitch + ":" + ch;
        if (hi === 0x90 && vel > 0) {
          if (!open.has(key)) open.set(key, []);
          open.get(key).push({ pitch, vel, start: tick, ch });
        } else {
          const queue = open.get(key);
          const n = queue?.shift();
          if (n) {
            if (!queue.length) open.delete(key);
            if (tick > n.start) notes.push({ pitch: n.pitch, vel: n.vel, start: n.start, end: tick, ch, key: n.key });
          }
        }

      } else if (hi === 0xa0 || hi === 0xb0 || hi === 0xe0) {
        st.p += 2;
      } else if (hi === 0xc0) {
        prog = dv.getUint8(st.p); st.p += 1; sawProg = true;
        ch = status & 0x0f;
        if (ch === 9) drum = true;

      } else if (hi === 0xd0) {
        st.p += 1;
      } else {
        st.p++;
      }
    }

    for (const queue of open.values()) for (const n of queue) notes.push({ pitch: n.pitch, vel: n.vel, start: n.start, end: tick, ch: n.ch });

    p = tend;
    if (tick > endTick) endTick = tick;
    if (notes.length) {
      rawTracks.push({ index: ti, name, ch, prog, drum, sawProg, notes });
    }
  }

  // ---- tick → 秒 ----
  tempos.sort((a, b) => a.tick - b.tick);
  const segs = [{ tick: 0, sec: 0, usq: 500000 }];
  let acc = 0, lastTick = 0, usq = 500000;
  for (const t of tempos) {
    acc += (t.tick - lastTick) / division * (usq / 1e6);
    lastTick = t.tick; usq = t.usq;
    segs.push({ tick: t.tick, sec: acc, usq });
  }
  // 文件里若在 tick 0 就给了真实速度，丢掉 120 BPM 占位段
  if (segs.length > 1 && segs[1].tick === 0) segs.shift();
  const tickToSec = (tick) => {
    let lo = 0, hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].tick <= tick) lo = mid; else hi = mid - 1;
    }
    const s = segs[lo];
    return s.sec + (tick - s.tick) / division * (s.usq / 1e6);
  };

  const tracks = rawTracks.map((t) => ({
    index: t.index,
    name: t.name || (t.drum ? "Drums" : `Track ${t.index}`),
    ch: t.ch,
    prog: t.prog,
    drum: t.notes.every(n => n.ch === 9),
    notes: t.notes.map((n) => ({
      p: n.pitch, v: n.vel, tick0: n.start, tick1: n.end,
      t0: tickToSec(n.start), t1: tickToSec(n.end), ch: n.ch,
    })).sort((a, b) => a.t0 - b.t0),
  }));

  const duration = tickToSec(endTick);
  return { format, division, tracks, duration, endTick, numerator, denominator, keySignature, tickToSec, tempoSegs: segs, bpm: 60 / (segs[0].usq / 1e6) };
}

