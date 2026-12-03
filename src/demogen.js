/* =========================================================================
 * 离线演示生成器 —— 没有推理后端时，用仓库自带的 34 首预置 MIDI 当素材，
 * 按用户的参数（调性 / BPM / 时长档 / 配器 / 能量 / 种子）重排出一首新曲子。
 *
 * 这不是模型推理，产物是「素材重组」：移调 + 变速 + 按档位裁剪或循环 +
 * 按配器筛轨 + 按能量缩放力度。所以界面上必须标明演示身份。
 *
 * 纯前端，不依赖任何服务端；产生的 .mid 与真实输出同样可以试听和下载。
 * ========================================================================= */

const KEY_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

/** 确定性 PRNG：同一个种子永远重组出同一首，和真模型的复现语义一致 */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** 轨道 → 配器 id；返回 null 表示旋律 / 钢琴伴奏（这两条永远保留） */
function instOf(track) {
  if (track.drum || track.ch === 9) return "drums";
  const n = String(track.name || "").toLowerCase();
  if (/bass/.test(n)) return "bass";
  if (/pizz/.test(n)) return "pizz";
  if (/guitar|arp/.test(n)) return "arp";
  if (/violin|vln|solo/.test(n)) return "vln";
  if (/string/.test(n)) return "strings";
  return null;
}

function rootOf(key) {
  const s = String(key || "").replace(/\s*(major|minor|大调|小调)\s*/gi, "").trim();
  return KEY_NAMES.indexOf(s);
}

/** 候选打分：越贴合用户的参数分越低，取分数最高的几首再按种子挑一首 */
function scoreSong(song, p, wantInsts) {
  const targetDur = (p.phrases * 16 * 60) / p.bpm;         // 8 段 × 16 拍
  let s = Math.abs(Math.log((song.dur || targetDur) / targetDur)) * 2.2;
  s += Math.abs((song.bpm || p.bpm) - p.bpm) * 0.012;
  const r = rootOf(song.key);
  if (r >= 0) {
    let d = ((p.key - r) % 12 + 12) % 12;
    if (d > 6) d -= 12;
    s += Math.abs(d) * 0.09;                                // 移得越少越自然
  }
  const have = new Set((song.tracks || []).map((t) => instOf(t)).filter(Boolean));
  for (const id of wantInsts) s += have.has(id) ? -0.55 : 1.15;   // 缺件重罚
  for (const id of have) if (!wantInsts.includes(id)) s += 0.08;  // 多出来的无所谓
  if (p.energy > 1.1 && song.bpm < 100) s += 0.25;
  if (p.energy < 0.9 && song.bpm > 104) s += 0.25;
  return s;
}

/* ---------------------------------------------------------------- MIDI 写出 */

function vlq(n) {
  const out = [n & 0x7f];
  n >>>= 7;
  while (n > 0) { out.unshift((n & 0x7f) | 0x80); n >>>= 7; }
  return out;
}

function strBytes(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out.push(c < 128 ? c : 63);   // 非 ASCII 一律写成 '?'
  }
  return out;
}

function chunk(tag, body) {
  const len = body.length;
  return [
    ...strBytes(tag),
    (len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff,
    ...body,
  ];
}

/** 单条轨道的事件流：tick 升序，同一 tick 上先关后开，避免叠音被吞 */
function trackBody(track) {
  const evts = [];
  for (const n of track.notes) {
    evts.push({ tick: n.t0, on: 1, p: n.p, v: n.v });
    evts.push({ tick: Math.max(n.t0 + 1, n.t1), on: 0, p: n.p, v: 0 });
  }
  evts.sort((a, b) => a.tick - b.tick || a.on - b.on);

  const body = [];
  const name = strBytes(String(track.name || "Track").slice(0, 40));
  body.push(0x00, 0xff, 0x03, name.length, ...name);
  if (!track.drum) body.push(0x00, 0xc0 | (track.ch & 0x0f), track.prog & 0x7f);

  let last = 0;
  for (const e of evts) {
    body.push(...vlq(e.tick - last));
    last = e.tick;
    const ch = track.ch & 0x0f;
    if (e.on) body.push(0x90 | ch, e.p & 0x7f, e.v & 0x7f);
    else body.push(0x80 | ch, e.p & 0x7f, 0x40);
  }
  body.push(0x00, 0xff, 0x2f, 0x00);
  return body;
}

function writeMidi(tracks, division, bpm, title) {
  const usPerQuarter = Math.round(60000000 / Math.max(20, bpm));
  const head = [
    0x00, 0xff, 0x51, 0x03,
    (usPerQuarter >> 16) & 0xff, (usPerQuarter >> 8) & 0xff, usPerQuarter & 0xff,
    0x00, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08,
  ];
  const nm = strBytes(String(title || "").slice(0, 40));
  head.unshift(0x00, 0xff, 0x03, nm.length, ...nm);
  head.push(0x00, 0xff, 0x2f, 0x00);

  const chunks = [chunk("MTrk", head)];
  for (const tr of tracks) chunks.push(chunk("MTrk", trackBody(tr)));

  const ntrk = chunks.length;
  const out = [
    ...strBytes("MThd"),
    0, 0, 0, 6,
    0, 1,                                  // format 1
    (ntrk >> 8) & 0xff, ntrk & 0xff,
    (division >> 8) & 0xff, division & 0xff,
    ...chunks.flat(),
  ];
  return new Uint8Array(out);
}

/* ---------------------------------------------------------------- 主流程 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {{bpm:number,key:number,seed:number,energy:number,tier:string,phrases:number,
 *          instruments:string[]|null, prompt:string}} p
 * @param {{songs:Array, parseMidi:Function, getBinary:Function,
 *          onProgress?:Function, onPick?:Function}} deps
 * @returns {Promise<{buffer:Uint8Array, source:object, bpm:number, duration:number}>}
 */
export async function demoGenerate(p, deps) {
  const rnd = mulberry32(p.seed >>> 0);
  const wantInsts = p.instruments === null
    ? ["drums", "bass", "pizz", "arp", "strings", "vln"]
    : p.instruments.filter((x) => x !== "_none");

  const pool = deps.songs.filter((s) => !s.generated && s.dur > 20);
  if (!pool.length) throw new Error("no material");

  const ranked = pool
    .map((s) => ({ s, k: scoreSong(s, p, wantInsts) }))
    .sort((a, b) => a.k - b.k)
    .slice(0, Math.min(6, pool.length));

  // 种子只在前几名里挑，偏向前面的：既保证贴合参数，又让重掷能听到不同的曲子
  const pick = ranked[Math.floor(Math.pow(rnd(), 1.55) * ranked.length)];
  const source = pick.s;
  if (deps.onPick) deps.onPick(source);

  const bin = await deps.getBinary(source.id);
  let parsed;
  try {
    parsed = deps.parseMidi(bin.slice(0));
  } catch (e) {
    throw new Error("bad source midi");
  }

  /* ---- 时间轴：秒 → 源曲 tick（源曲是恒速的，用 bpm 直接换算） ---- */
  const div = parsed.division || 480;
  const srcBpm = parsed.bpm || source.bpm || p.bpm;
  const toTick = (sec) => Math.round((sec * div * srcBpm) / 60);

  const barTicks = div * 4;                     // 4/4
  const phraseTicks = barTicks * 4;             // 每段 4 小节
  const targetTicks = phraseTicks * p.phrases;

  const srcEnd = parsed.tracks.reduce(
    (a, t) => t.notes.reduce((m, n) => Math.max(m, toTick(n.t1)), a), 0);

  /* ---- 按档位裁剪 / 循环：切点落在小节线上 ---- */
  // 循环时只取整小节，接缝才不别扭；够长就直接裁
  const periodTicks = Math.max(barTicks, Math.floor(srcEnd / barTicks) * barTicks);
  const loops = srcEnd >= targetTicks ? 1 : Math.ceil(targetTicks / periodTicks);

  /* ---- 移调：整体平移，必要时再挪一个八度避免出界 ---- */
  const r = rootOf(source.key);
  let delta = 0;
  if (r >= 0) {
    delta = p.key - r;
    delta = ((delta % 12) + 12) % 12;
    if (delta > 6) delta -= 12;
  }
  const leadNotes = parsed.tracks
    .filter((t) => instOf(t) === null && !t.drum)
    .flatMap((t) => t.notes.map((n) => n.p));
  if (leadNotes.length) {
    leadNotes.sort((a, b) => a - b);
    const med = leadNotes[leadNotes.length >> 1] + delta;
    if (med > 82) delta -= 12;
    else if (med < 45) delta += 12;
  }

  /* ---- 力度：能量 0.6–1.4 映射到 0.84–1.16 ---- */
  const vScale = 0.6 + 0.4 * p.energy;

  const keep = (id) => wantInsts.includes(id);   // null 的轨道不走这里
  const outTracks = [];

  for (const tr of parsed.tracks) {
    const kind = instOf(tr);
    if (kind && !keep(kind)) continue;

    const notes = [];
    for (let k = 0; k < loops; k++) {
      const off = k * periodTicks;
      if (off >= targetTicks) break;
      for (const n of tr.notes) {
        const t0 = toTick(n.t0) + off;
        if (t0 >= targetTicks) continue;
        const t1 = Math.min(toTick(n.t1) + off, targetTicks);
        if (t1 <= t0) continue;
        const pitch = Math.max(12, Math.min(120, n.p + delta));
        const vel = Math.max(1, Math.min(127, Math.round((n.v || 90) * vScale)));
        notes.push({ p: pitch, v: vel, t0, t1 });
      }
    }
    if (!notes.length) continue;
    notes.sort((a, b) => a.t0 - b.t0);
    outTracks.push({
      name: tr.name, ch: tr.ch, prog: tr.prog, drum: tr.drum, notes,
    });
  }

  if (!outTracks.length) throw new Error("empty arrangement");

  /* ---- 进度：按乐句推进，让界面的分段条动起来 ---- */
  const total = p.phrases;
  for (let i = 1; i <= total; i++) {
    if (deps.onProgress) deps.onProgress(i, total);
    await sleep(240 + Math.floor(rnd() * 90));
  }

  const buffer = writeMidi(outTracks, div, p.bpm, "MIDI Studio demo");
  const duration = (targetTicks / div) * (60 / p.bpm);
  return { buffer, source, bpm: p.bpm, duration };
}
