import { WorkletSynthesizer, Sequencer } from "spessasynth_lib";
import { t, applyI18n, toggleLang, onLangChange, LANG } from "./i18n.js";
import { demoGenerate } from "./demogen.js";

/* =========================================================================
 * 1. MIDI 解析（tick → 秒，含 tempo map）
 * ========================================================================= */

function readVarLen(dv, st) {
  let v = 0, b;
  for (let i = 0; i < 4; i++) {
    b = dv.getUint8(st.p++);
    v = (v << 7) | (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return v;
}

function parseMidi(arrayBuffer) {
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
  p += Math.max(0, hlen - 6);

  const rawTracks = [];
  const tempos = [];          // {tick, usq}
  let endTick = 0;

  for (let ti = 0; ti < ntrks && p + 8 <= dv.byteLength; ti++) {
    const t = tag(); p += 4;
    const tlen = dv.getUint32(p); p += 4;
    const tend = p + tlen;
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
          tempos.push({ tick, usq });
        } else if (type === 0x03) {
          let s = "";
          for (let i = 0; i < len; i++) s += String.fromCharCode(dv.getUint8(st.p + i));
          if (!name) name = s;
        }
        st.p += len;

      } else if (status === 0xf0 || status === 0xf7) {
        const len = readVarLen(dv, st);
        st.p += len;

      } else if (hi === 0x80 || hi === 0x90) {
        const pitch = dv.getUint8(st.p), vel = dv.getUint8(st.p + 1);
        st.p += 2;
        ch = status & 0x0f;
        if (ch === 9) drum = true;
        const key = pitch + ":" + ch;
        if (hi === 0x90 && vel > 0) {
          open.set(key, { pitch, vel, start: tick, ch });
        } else {
          const n = open.get(key);
          if (n) {
            open.delete(key);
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

    for (const n of open.values()) notes.push({ pitch: n.pitch, vel: n.vel, start: n.start, end: tick, ch: n.ch });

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
    drum: t.drum,
    notes: t.notes.map((n) => ({
      p: n.pitch, v: n.vel,
      t0: tickToSec(n.start), t1: tickToSec(n.end), ch: n.ch,
    })).sort((a, b) => a.t0 - b.t0),
  }));

  const duration = tickToSec(endTick);
  return { format, division, tracks, duration, tempoSegs: segs, bpm: 60 / (segs[0].usq / 1e6) };
}

/* =========================================================================
 * 2. 合成引擎
 * ========================================================================= */

const PALETTE = ["#db359e", "#8791a8", "#333a4a", "#7c6fa8", "#a86b8c", "#c07a5e", "#c49a4e", "#5f8fb0"];

const engine = {
  ctx: null, synth: null, seq: null, ready: null, ok: false, error: "",
};

function ensureEngine() {
  if (engine.ready) return engine.ready;
  engine.ready = (async () => {
    setEngineState(t("eng.boot"), "wait");
    const ctx = new AudioContext({ sampleRate: 48000 });
    await ctx.audioWorklet.addModule("assets/spessasynth_processor.min.js");

    const synth = new WorkletSynthesizer(ctx);
    synth.connect(ctx.destination);
    engine.ctx = ctx;
    engine.synth = synth;

    setEngineState(t("eng.font"), "wait");
    const res = await fetch("assets/TimGM6mb.sf2");
    if (!res.ok) throw new Error(t("eng.fontFail"));
    const sf = await res.arrayBuffer();
    await synth.soundBankManager.addSoundBank(sf, "gm");
    await synth.isReady;

    engine.seq = new Sequencer(synth);
    engine.seq.loopCount = 0;
    engine.ok = true;
    setEngineState(t("eng.ready"), "ok");
    return engine;
  })().catch((e) => {
    engine.ok = false;
    engine.error = String(e && e.message || e);
    setEngineState(t("eng.fail", { msg: engine.error }), "err");
    throw e;
  });
  return engine.ready;
}

function setEngineState(text, cls) {
  const el = document.getElementById("engineState");
  const dot = document.getElementById("dot");
  if (el) el.textContent = text;
  if (dot) dot.className = "dot " + (cls === "ok" ? "on" : cls === "wait" ? "busy" : "");
}

/* =========================================================================
 * 3. 状态
 * ========================================================================= */

const state = {
  songs: [],
  lib: [],            // 原始 34 首（离线演示的素材池），不含本地存档
  current: null,      // manifest entry
  parsed: null,       // 解析后的 MIDI
  playing: false,
  muted: new Set(),   // channel 集合
  solo: null,         // channel 或 null
  focus: null,        // track 序号：卷帘只看这一轨，null 为全部
  loop: false,
  rate: 1,
  filter: "all",
  query: "",
};

const $ = (id) => document.getElementById(id);

/* =========================================================================
 * 4. Piano Roll
 * ========================================================================= */

const roll = {
  canvas: null, ctx: null, dpr: 1, w: 0, h: 0,
  lo: 36, hi: 84,
  full: null,         // 整首的音域，退出单轨查看时回退到这里
  used: new Set(),
  playT: 0,
  raf: 0,
};

function setupRoll() {
  roll.canvas = $("roll");
  roll.ctx = roll.canvas.getContext("2d");
  const ro = new ResizeObserver(() => resizeRoll());
  ro.observe($("rollWrap"));
  resizeRoll();

  // 点 / 拖画布定位（左侧 34px 是音名，右侧 12px 留白，与 drawRoll 一致）
  const wrap = $("rollWrap");
  let scrubbing = false;

  const timeAt = (clientX) => {
    if (!state.parsed) return 0;
    const r = wrap.getBoundingClientRect();
    const gw = Math.max(1, r.width - 34 - 12);
    const t = ((clientX - r.left - 34) / gw) * state.parsed.duration;
    return Math.max(0, Math.min(state.parsed.duration, t));
  };

  wrap.addEventListener("pointerdown", (e) => {
    if (!state.parsed || e.button !== 0) return;
    scrubbing = true;
    wrap.setPointerCapture(e.pointerId);
    seekTo(timeAt(e.clientX));
  });
  wrap.addEventListener("pointermove", (e) => {
    if (!scrubbing) return;
    seekTo(timeAt(e.clientX));
  });
  const stop = (e) => {
    if (!scrubbing) return;
    scrubbing = false;
    try { wrap.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  };
  wrap.addEventListener("pointerup", stop);
  wrap.addEventListener("pointercancel", stop);
}

function resizeRoll() {
  const wrap = $("rollWrap");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = wrap.clientWidth, h = wrap.clientHeight;
  if (!w || !h) return;
  roll.dpr = dpr; roll.w = w; roll.h = h;
  roll.canvas.width = Math.round(w * dpr);
  roll.canvas.height = Math.round(h * dpr);
  roll.canvas.style.width = w + "px";
  roll.canvas.style.height = h + "px";
  drawRoll();
}

function computePitchRange(parsed) {
  let lo = 127, hi = 0, total = 0;
  const hist = new Map();
  for (const t of parsed.tracks) for (const n of t.notes) {
    if (n.p < lo) lo = n.p; if (n.p > hi) hi = n.p;
    hist.set(n.p, (hist.get(n.p) || 0) + 1);
    total++;
  }
  if (!total) return { lo: 48, hi: 72, used: new Set() };
  // 掐掉两端极少数离群音：它们会把整个卷帘撑出大片空白行
  const cut = Math.max(1, Math.floor(total * 0.01));
  let a = 0;
  while (lo < hi) {
    const c = hist.get(lo) || 0;
    if (a + c > cut) break;
    a += c; lo++;
  }
  a = 0;
  while (hi > lo) {
    const c = hist.get(hi) || 0;
    if (a + c > cut) break;
    a += c; hi--;
  }
  // 至少留一个八度，别把窄音域的曲子拉成一条线
  if (hi - lo < 12) {
    const mid = (hi + lo) / 2;
    lo = Math.round(mid - 6); hi = lo + 12;
  }
  const used = new Set();
  for (const p of hist.keys()) if (p >= lo && p <= hi) used.add(p);
  return { lo: Math.max(0, lo - 1), hi: Math.min(127, hi + 1), used };
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function drawRoll() {
  const c = roll.ctx;
  if (!c) return;
  const { w, h, dpr } = roll;
  const parsed = state.parsed;

  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);

  // 背景
  c.fillStyle = "#ffffff";
  c.fillRect(0, 0, w, h);

  if (!parsed) return;

  const left = 34, right = 12, top = 8, bottom = 16;
  const gw = w - left - right, gh = h - top - bottom;
  const lo = roll.lo, hi = roll.hi;
  const span = hi - lo + 1;
  const rowH = gh / span;
  const dur = parsed.duration || 1;
  const xOf = (t) => left + (t / dur) * gw;

  // 八度斑马纹：每 12 个半音交替一条极淡的底带，读谱时不容易串行
  for (let p = hi; p >= lo; p--) {
    if (Math.floor(p / 12) % 2 === 0) continue;
    const yb = top + (hi - p) * rowH;
    c.fillStyle = "rgba(30,58,138,0.018)";
    c.fillRect(left, yb, gw, rowH);
  }

  // 有音符的音高行铺一层极淡底色：空行多的时候，卷帘不会整片发白
  if (roll.used && roll.used.size) {
    c.fillStyle = "rgba(30,58,138,0.030)";
    for (const p of roll.used) {
      if (p < lo || p > hi) continue;
      c.fillRect(left, top + (hi - p) * rowH, gw, rowH);
    }
  }

  // 音高网格（每个 C 画一条线）
  for (let p = hi; p >= lo; p--) {
    const y = top + (hi - p) * rowH;
    if (p % 12 === 0) {
      c.fillStyle = "rgba(26,32,44,0.055)";
      c.fillRect(left, y + rowH - 0.5, gw, 0.5);
      // 左侧音名
      c.fillStyle = "rgba(160,174,192,1)";
      c.font = "8.5px ui-monospace, Menlo, monospace";
      c.textAlign = "right";
      c.textBaseline = "middle";
      c.fillText(NOTE_NAMES[0] + (p / 12 - 1), left - 7, y + rowH / 2);
    }
  }

  // 小节线
  const secPerBeat = 60 / (parsed.bpm || 100);
  const barSec = secPerBeat * 4;
  let bars = Math.floor(dur / barSec);
  const step = bars > 18 ? Math.ceil(bars / 12) : 1;
  c.textAlign = "left";
  c.textBaseline = "top";
  for (let b = 0; b <= bars; b += step) {
    const x = xOf(b * barSec);
    c.fillStyle = "rgba(26,32,44,0.045)";
    c.fillRect(x, top, 1, gh);
    c.fillStyle = "rgba(160,174,192,1)";
    c.font = "9px ui-monospace, Menlo, monospace";
    c.fillText(String(b + 1), x + 3, h - bottom + 3);
  }

  // 音符
  const focusTi = state.focus;
  const muteAll = state.solo !== null;
  for (let ti = 0; ti < parsed.tracks.length; ti++) {
    if (focusTi !== null && ti !== focusTi) continue;
    const tr = parsed.tracks[ti];
    const color = PALETTE[ti % PALETTE.length];
    const ch = tr.notes[0] ? tr.notes[0].ch : tr.ch;
    // 单轨查看时不再按静音变淡，否则点开一条已静音的轨就是一片灰
    const isMuted = focusTi !== null ? false : (muteAll ? state.solo !== ch : state.muted.has(ch));
    const active = !isMuted;

    for (const n of tr.notes) {
      const x = xOf(n.t0);
      const wid = Math.max(2, xOf(n.t1) - x);
      const rowTop = top + (hi - n.p) * rowH;
      const isLead = ti === 0;
      const isAcc = ti === 1;
      const hgt = Math.max(2.1, rowH * (focusTi !== null ? 0.62 : isLead ? 0.68 : isAcc ? 0.44 : 0.5));
      const y = rowTop + (rowH - hgt) / 2;

      const base = focusTi !== null ? 0.9 + (n.v / 127) * 0.1
                 : isLead ? 0.88 + (n.v / 127) * 0.12
                 : isAcc ? 0.46 + (n.v / 127) * 0.20
                 : 0.64 + (n.v / 127) * 0.28;
      c.globalAlpha = active ? base : base * 0.22;
      c.fillStyle = color;
      const rr = Math.min(1.2, hgt / 2, wid / 2);
      drawRoundRect(c, x, y, wid, hgt, rr);
      c.fill();
    }
    c.globalAlpha = 1;
  }

  // 播放头
  const px = xOf(Math.min(roll.playT, dur));
  c.fillStyle = "rgba(30,58,138,0.055)";
  c.fillRect(left, top, Math.max(0, px - left), gh);
  c.fillStyle = "#1e3a8a";
  c.fillRect(px - 0.75, top, 1.5, gh);
}

function drawRoundRect(c, x, y, w, h, r) {
  c.beginPath();
  if (c.roundRect) { c.roundRect(x, y, w, h, r); return; }
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

/* =========================================================================
 * 5. 播放控制
 * ========================================================================= */

function startRaf() {
  cancelAnimationFrame(roll.raf);
  const tick = () => {
    const seq = engine.seq;
    if (seq) {
      const t = seq.currentTime;
      roll.playT = t;
      updateTimeUI(t);
      drawRoll();
    }
    if (state.playing) roll.raf = requestAnimationFrame(tick);
  };
  roll.raf = requestAnimationFrame(tick);
}

function fmt(t) {
  t = Math.max(0, t || 0);
  const m = Math.floor(t / 60), s = Math.floor(t % 60);
  return m + ":" + String(s).padStart(2, "0");
}

function updateTimeUI(t) {
  const d = state.parsed ? state.parsed.duration : 0;
  $("curTime").textContent = fmt(t);
  $("totTime").textContent = fmt(d);
  const pct = d ? Math.min(100, (t / d) * 100) : 0;
  const seek = $("seek");
  seek.value = String(Math.round(pct * 10));
  seek.style.setProperty("--fill", pct + "%");
}

function setPlaying(on) {
  state.playing = on;
  document.body.classList.toggle("playing", on);
  if (on) startRaf();
  else { cancelAnimationFrame(roll.raf); drawRoll(); }
}

async function loadSong(song, autoplay = true) {
  state.current = song;
  renderSongList();
  renderSongHead(song);

  $("rollEmpty").classList.add("hide");

  try {
    await ensureEngine();
  } catch (e) { return; }

  const bin = await getBinary(song);
  const parsed = parseMidi(bin.slice(0));
  applyParsed(parsed);

  const seq = engine.seq;
  if (engine.ctx.state === "suspended") await engine.ctx.resume();
  seq.loadNewSongList([{ binary: bin.slice(0) }]);
  seq.loopCount = state.loop ? Infinity : 0;
  seq.playbackRate = state.rate;
  applyMuteState();
  seq.play();

  setPlaying(true);
}

/** 只加载解析数据用于预览，不碰音频 */
async function previewSong(song) {
  state.current = song;
  renderSongList();
  renderSongHead(song);
  const bin = await getBinary(song);
  applyParsed(parseMidi(bin.slice(0)));
  $("rollEmpty").classList.add("hide");
}

function applyParsed(parsed) {
  state.parsed = parsed;
  state.focus = null;
  roll.full = computePitchRange(parsed);
  roll.lo = roll.full.lo; roll.hi = roll.full.hi; roll.used = roll.full.used;
  roll.playT = 0;
  renderMixer(parsed);
  refreshMixerUI();
  drawRoll();
  updateTimeUI(0);
}

/** 只看某一轨（ti=null 看全部）：音域也收到这一轨自己的范围，音符才铺得开 */
function setFocus(ti) {
  const parsed = state.parsed;
  if (!parsed) return;
  const next = ti === null || !parsed.tracks[ti] ? null : ti;
  state.focus = next;
  const rng = next === null
    ? roll.full
    : computePitchRange({ tracks: [parsed.tracks[next]] });
  roll.lo = rng.lo; roll.hi = rng.hi; roll.used = rng.used;
  refreshMixerUI();
  drawRoll();
}

const binCache = new Map();
async function getBinary(song) {
  const id = typeof song === "string" ? song : song.id;
  if (binCache.has(id)) return binCache.get(id);
  const buf = (typeof song === "object" && song.buf)
    ? song.buf
    : await fetch("assets/mids/" + id).then((r) => r.arrayBuffer());
  binCache.set(id, buf);
  return buf;
}

async function togglePlay() {
  if (state.playing) {
    if (engine.seq) engine.seq.pause();
    setPlaying(false);
    return;
  }
  if (!state.parsed || !state.current) return;
  // 首次点播放：引擎还没起来，走 loadSong 顺手把它拉起来并开始播
  if (!engine.seq) {
    try {
      await loadSong(state.current);
    } catch (e) {
      toast(t("eng.playFail", { msg: (e && e.message) || e }), "err");
    }
    return;
  }
  if (engine.ctx && engine.ctx.state === "suspended") await engine.ctx.resume();
  engine.seq.play();
  setPlaying(true);
}

function seekTo(t) {
  const seq = engine.seq;
  if (!seq || !state.parsed) return;
  const at = Math.max(0, Math.min(t, state.parsed.duration));
  seq.currentTime = at;          // setter 走到 worker，读回可能是旧值，这里直接用 at
  roll.playT = at;
  updateTimeUI(at);
  drawRoll();
  applyMuteState();
}

function applyMuteState() {
  const synth = engine.synth;
  if (!synth || !state.parsed) return;
  const chans = new Set();
  for (const t of state.parsed.tracks) for (const n of t.notes) chans.add(n.ch);
  for (const ch of chans) {
    const muted = state.solo !== null ? state.solo !== ch : state.muted.has(ch);
    try { synth.controllerChange(ch, 7, muted ? 0 : 100); } catch (e) { /* ignore */ }
  }
}

/* =========================================================================
 * 6. 渲染 UI
 * ========================================================================= */

const FILTERS = [
  { id: "all", key: "f.all" },
  { id: "gen", key: "f.gen" },
  { id: "slow", key: "f.slow" },
  { id: "fast", key: "f.fast" },
];

function renderFilters() {
  const box = $("filters");
  if (!box) return;
  box.innerHTML = FILTERS.map((f) =>
    `<button type="button" class="${state.filter === f.id ? "on" : ""}" data-f="${f.id}">${t(f.key)}</button>`).join("");
}

function renderSongList() {
  const ul = $("songlist");
  const raw = state.query.trim().toLowerCase();
  const q = raw.replace(/\s+/g, "");
  const items = state.songs.filter((s) => {
    if (state.filter === "gen" && !s.generated) return false;
    if (state.filter === "slow" && s.bpm >= 95) return false;
    if (state.filter === "fast" && s.bpm < 105) return false;
    if (!q) return true;
    const hay = (s.title + " " + s.key + " " + fmtKey(s.key)).toLowerCase().replace(/\s+/g, "");
    return hay.includes(q);
  });

  if (!items.length) {
    ul.innerHTML = `<li class="list-empty">${q ? t("side.emptyQ") : t("side.empty")}</li>`;
    $("libStat").textContent = t("hdr.songs", { n: 0 });
    return;
  }

  ul.innerHTML = items.map((s) => {
    const on = state.current && state.current.id === s.id ? " on" : "";
    const nNotes = s.tracks.reduce((a, t2) => a + t2.notes, 0);
    return `<li class="song-item${on}" data-id="${s.id}">
      <span class="si-idx${s.generated ? " gen" : ""}">${s.badge || s.title.replace("No.", "")}</span>
      <span class="si-main">
        <span class="si-title">${Math.round(s.bpm)} BPM · ${fmtKey(s.key)}</span>
        <span class="si-sub">${t("song.tracks", { n: s.tracks.length })} · ${t("song.notes", { n: nNotes })}</span>
      </span>
      <span class="si-dur">${fmt(s.dur)}</span>
      ${s.generated ? `<button type="button" class="si-del" data-del="${s.id}" title="${t("song.del")}" aria-label="${t("song.delAria")}">×</button>` : ""}
    </li>`;
  }).join("");

  $("libStat").textContent = t("hdr.songs", { n: items.length });
}

function fmtKey(k) {
  const s = String(k || "").trim();
  if (!s) return "";
  const minor = /minor|小调/.test(s);
  const root = s.replace(/\s*(major|minor|大调|小调)\s*/gi, "").trim();
  return root + " " + t(minor ? "key.minor" : "key.major");
}

function songTitle(song) {
  if (song.generated && song.badge) {
    const n = String(song.badge).replace(/\D/g, "");
    return t(song.demo ? "gen.demoTitle" : "gen.songTitle", { n });
  }
  return song.title;
}

function renderSongHead(song) {
  $("songTitle").textContent = songTitle(song);
  const totalNotes = song.tracks.reduce((a, t2) => a + t2.notes, 0);
  $("songTags").innerHTML = [
    song.demo ? `<span class="tag demo">${t("st.demoTag")}</span>` : "",
    `<span class="tag hi">${fmtKey(song.key)}</span>`,
    `<span class="tag">${Math.round(song.bpm)} BPM</span>`,
    `<span class="tag">${fmt(song.dur)}</span>`,
    `<span class="tag">${t("song.tracks", { n: song.tracks.length })}</span>`,
    `<span class="tag">${t("song.notes", { n: totalNotes })}</span>`,
  ].join("");
  $("dlBtn").disabled = false;
}

const TRACK_SHORT = {
  "Lead (piano)": "Lead",
  "Piano Accompaniment": "Piano",
  "Finger Bass": "Bass",
  "Pizzicato Strings": "Pizz",
  "Acoustic Guitar / Arp": "Guitar",
  "String Ensemble": "Strings",
  "Solo Violin": "Violin",
};
function shortName(n) {
  return TRACK_SHORT[n] || String(n).split(/[\s/(]/)[0];
}

function renderMixer(parsed) {
  const box = $("mixer");
  box.innerHTML = parsed.tracks.map((tr, i) => {
    const color = PALETTE[i % PALETTE.length];
    const ch = tr.notes[0] ? tr.notes[0].ch : tr.ch;
    const off = state.muted.has(ch) ? " off" : "";
    const solo = state.solo === ch ? " solo" : "";
    const name = shortName(tr.name);
    const tip = t("st.trackTip", { name: tr.name, n: tr.notes.length });
    return `<button type="button" class="track${off}${solo}" style="--tc:${color}" data-ch="${ch}" data-ti="${i}" title="${tip}">` +
      `<span class="tr-mute" data-mute="${ch}" title="${t("st.mute")}" aria-label="${t("st.mute")}"></span>${name}</button>`;
  }).join("");
}

/* =========================================================================
 * 7. 事件绑定
 * ========================================================================= */

function bindUI() {
  // 曲目列表
  $("songlist").addEventListener("click", (e) => {
    const del = e.target.closest(".si-del");
    if (del) {
      e.stopPropagation();
      removeGen(del.dataset.del);
      return;
    }
    const li = e.target.closest(".song-item");
    if (!li) return;
    const song = state.songs.find((s) => s.id === li.dataset.id);
    if (song) loadSong(song);
  });

  $("search").addEventListener("input", (e) => {
    state.query = e.target.value;
    renderSongList();
  });

  renderFilters();
  $("filters").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-f]");
    if (!b) return;
    state.filter = b.dataset.f;
    renderFilters();
    renderSongList();
  });

  // 播放
  $("playBtn").addEventListener("click", togglePlay);

  // seek 滑块
  $("seek").addEventListener("input", (e) => {
    if (!state.parsed) return;
    const ratio = Number(e.target.value) / 1000;
    seekTo(ratio * state.parsed.duration);
  });

  // 循环
  $("loopBtn").addEventListener("click", () => {
    state.loop = !state.loop;
    $("loopBtn").classList.toggle("on", state.loop);
    if (engine.seq) engine.seq.loopCount = state.loop ? Infinity : 0;
  });

  // 速度
  $("rate").addEventListener("input", (e) => {
    state.rate = Number(e.target.value) / 100;
    $("rateVal").textContent = state.rate.toFixed(1) + "×";
    e.target.style.setProperty("--fill", ((Number(e.target.value) - 60) / 80 * 100) + "%");
    if (engine.seq) engine.seq.playbackRate = state.rate;
  });

  // 下载
  $("dlBtn").addEventListener("click", () => {
    if (!state.current) return;
    const a = document.createElement("a");
    let tmp = "";
    if (state.current.buf) {
      tmp = URL.createObjectURL(new Blob([state.current.buf], { type: "audio/midi" }));
      a.href = tmp;
    } else {
      a.href = "assets/mids/" + state.current.id;
    }
    a.download = state.current.id;
    a.click();
    if (tmp) setTimeout(() => URL.revokeObjectURL(tmp), 4000);
  });

  // mixer：单击轨名只看这一轨，点左侧圆点静音，双击独奏
  $("mixer").addEventListener("click", (e) => {
    const el = e.target.closest(".track");
    if (!el) return;
    const mute = e.target.closest(".tr-mute");
    if (mute) {
      e.stopPropagation();
      const ch = Number(mute.dataset.mute);
      if (state.muted.has(ch)) state.muted.delete(ch); else state.muted.add(ch);
      refreshMixerUI();
      applyMuteState();
      return;
    }
    if (e.detail > 1) return;          // 双击的第二下不再来回切
    const ti = Number(el.dataset.ti);
    setFocus(state.focus === ti ? null : ti);
  });

  $("mixer").addEventListener("dblclick", (e) => {
    const el = e.target.closest(".track");
    if (!el || e.target.closest(".tr-mute")) return;
    const ch = Number(el.dataset.ch);
    const ti = Number(el.dataset.ti);
    state.solo = state.solo === ch ? null : ch;
    if (state.solo !== null) {
      state.muted.delete(ch);
      setFocus(ti);                      // 独奏时顺手只看它，画面上对得上
    } else {
      setFocus(null);                    // 取消独奏，回到整首
    }
    refreshMixerUI();
    applyMuteState();
    drawRoll();
  });

  $("focusChip").addEventListener("click", () => setFocus(null));

  $("unmuteAll").addEventListener("click", () => {
    state.muted.clear();
    state.solo = null;
    refreshMixerUI();
    applyMuteState();
    drawRoll();
  });

  // 键盘
  window.addEventListener("keydown", (e) => {
    if (e.target.matches("input, textarea, [contenteditable]")) return;
    if (e.code === "Space") { e.preventDefault(); togglePlay(); }
    if (e.code === "ArrowRight") seekTo((engine.seq ? engine.seq.currentTime : 0) + 5);
    if (e.code === "ArrowLeft") seekTo((engine.seq ? engine.seq.currentTime : 0) - 5);
  });
}

function refreshMixerUI() {
  if (!state.parsed) return;
  const nodes = document.querySelectorAll("#mixer .track");
  nodes.forEach((el) => {
    const ch = Number(el.dataset.ch);
    const ti = Number(el.dataset.ti);
    el.classList.toggle("off", state.muted.has(ch));
    el.classList.toggle("solo", state.solo === ch);
    el.classList.toggle("focus", state.focus === ti);
    el.classList.toggle("dim", state.focus !== null && state.focus !== ti);
    el.setAttribute("aria-pressed", state.focus === ti ? "true" : "false");
  });
  // 「全部恢复」只在真的有东西被静音时才出现，平时不占位置
  const dirty = state.muted.size > 0 || state.solo !== null;
  const btn = $("unmuteAll");
  if (btn) btn.hidden = !dirty;

  // 单轨查看时挂一枚可点掉的标记，告诉用户现在只显示一条轨
  const fc = $("focusChip");
  if (fc) {
    const on = state.focus !== null && state.parsed.tracks[state.focus];
    fc.hidden = !on;
    if (on) {
      const tr = state.parsed.tracks[state.focus];
      $("focusChipText").textContent = t("st.focus", { name: shortName(tr.name) });
      fc.title = t("st.focusClear");
    }
  }
}

/* =========================================================================
 * 7.5 在线生成
 * ========================================================================= */

const GEN_KEYS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

const TIERS = [
  { id: "short",  n: 8 },
  { id: "medium", n: 12 },
  { id: "long",   n: 16 },
  { id: "full",   n: 24 },
];

const INSTRUMENTS = [
  { id: "drums",   color: "#2b2f38" },
  { id: "bass",    color: "#7c5fa8" },
  { id: "pizz",    color: "#8b3a6b" },
  { id: "arp",     color: "#b34a4b" },
  { id: "strings", color: "#c98a3f" },
  { id: "vln",     color: "#4d7ca8" },
];

const instName = (id) => t("inst." + id);
const tierName = (id) => t("tier." + id);

// 后端地址：?api=http://... 显式指定（会记住）；本地开发走 18000；线上同源相对路径
const API_BASE = (() => {
  const store = {
    get() { try { return localStorage.getItem("midi_api") || ""; } catch (e) { return ""; } },
    set(v) { try { localStorage.setItem("midi_api", v); } catch (e) { /* ignore */ } },
  };
  const q = new URLSearchParams(location.search).get("api");
  if (q) { const v = q.replace(/\/+$/, ""); store.set(v); return v; }
  const saved = store.get();
  if (saved) return saved.replace(/\/+$/, "");
  const h = location.hostname;
  return (h === "localhost" || h === "127.0.0.1" || h === "") ? "http://127.0.0.1:18000" : "";
})();
const api = (p) => (API_BASE || "") + p;
const newSeed = () => Math.floor(Math.random() * 99999) + 1;

const gen = {
  key: 0,
  tier: "short",
  insts: new Set(INSTRUMENTS.map((i) => i.id)),
  busy: false,
  poller: 0,
  timer: 0,
  t0: 0,
  count: 0,
  online: null,
  device: "",
  seedPinned: false,
  lastParams: null,
  hits: [],
};

/* ---------------------------------------------------------------- 本地存档 */
// 生成的曲子存进 localStorage，刷新后还在（每首 MIDI 约 6–15 KB）
const LS_KEY = "midi_gen_v1";
const LS_MAX = 12;

function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
  }
  return btoa(bin);
}

function b64ToBuf(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function saveGen(song) {
  try {
    const arr = JSON.parse(localStorage.getItem(LS_KEY) || "[]");
    const rec = {
      id: song.id, badge: song.badge, title: song.title, key: song.key,
      bpm: song.bpm, dur: song.dur, tracks: song.tracks,
      generated: true, demo: !!song.demo, tier: song.tier || "", prompt: song.prompt || "",
      b64: bufToB64(song.buf),
    };
    const next = [rec, ...arr.filter((x) => x.id !== rec.id)].slice(0, LS_MAX);
    localStorage.setItem(LS_KEY, JSON.stringify(next));
  } catch (e) {
    console.warn("[gen] 存档失败（可能是空间满）", e);
  }
}

function loadGen() {
  try {
    return JSON.parse(localStorage.getItem(LS_KEY) || "[]").map((o) => {
      const { b64, ...rest } = o;
      return { ...rest, buf: b64ToBuf(b64) };
    });
  } catch (e) {
    return [];
  }
}

// 删掉一首本地存档：列表、缓存、当前选中一起收尾
function removeGen(id) {
  try {
    const arr = JSON.parse(localStorage.getItem(LS_KEY) || "[]").filter((x) => x.id !== id);
    localStorage.setItem(LS_KEY, JSON.stringify(arr));
  } catch (e) { /* ignore */ }
  binCache.delete(id);
  const wasCurrent = state.current && state.current.id === id;
  state.songs = state.songs.filter((s) => s.id !== id);
  toast(t("gen.deleted"));

  if (!wasCurrent) { renderSongList(); return; }

  const next = state.songs.find((s) => !s.generated) || state.songs[0];
  if (next) { loadSong(next); return; }

  // 一首都不剩了，把舞台清空
  state.current = null;
  state.parsed = null;
  state.playing = false;
  $("songTitle").textContent = "—";
  $("songTags").innerHTML = "";
  $("dlBtn").disabled = true;
  $("curTime").textContent = "0:00";
  $("totTime").textContent = "0:00";
  $("mixer").innerHTML = "";
  $("rollEmpty").classList.remove("hide");
  renderSongList();
}

/* ---------------------------------------------------------------- Toast */
let toastTimer = 0;
function toast(msg, kind) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.className = "toast show" + (kind === "err" ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = "toast" + (kind === "err" ? " err" : ""); }, kind === "err" ? 5200 : 3200);
}

/* ---------------------------------------------------------------- 提示词解析 */
// 这套模型的条件通道只有 BPM / 调性 / 能量 / 段落结构 / 配器，
// 所以提示词能做的就是把自然语言映射到这五个维度，不做「随机许愿」。
const MOOD_RULES = [
  { re: /(温柔|温暖|抒情|安静|柔和|舒缓|soft|calm|gentle|warm|mellow|chill)/i, bpm: 82, energy: 0.86, tag: "mood.soft" },
  { re: /(悲伤|忧郁|哀伤|sad|melanchol|somber|dark)/i, bpm: 72, energy: 0.78, tag: "mood.sad" },
  { re: /(欢快|明快|开心|活泼|快乐|happy|bright|cheerful|upbeat|joyful)/i, bpm: 122, energy: 1.10, tag: "mood.bright" },
  { re: /(史诗|壮阔|激昂|激烈|燃|震撼|epic|intense|dramatic|powerful|cinematic)/i, bpm: 136, energy: 1.24, tag: "mood.epic" },
  { re: /(摇滚|rock|metal|金属|grunge)/i, bpm: 132, energy: 1.20, tag: "mood.rock" },
  { re: /(电子|edm|electronic|synth|舞曲|electro)/i, bpm: 126, energy: 1.14, tag: "mood.elec" },
  { re: /(古典|classical|巴洛克|交响|orchestr|chamber)/i, bpm: 88, energy: 0.96, tag: "mood.classical" },
  { re: /(爵士|jazz|swing|蓝调)/i, bpm: 108, energy: 0.94, tag: "mood.jazz" },
  { re: /(慢歌|慢板|ballad|slow)/i, bpm: 74, energy: 0.82, tag: "mood.ballad" },
  { re: /(快歌|快速|急促|fast|driving|uptempo)/i, bpm: 134, energy: 1.16, tag: "mood.fast" },
];

const INST_RULES = [
  { re: /(鼓|打击|鼓组|drum|beat|percussion)/i, ids: ["drums"] },
  { re: /(贝斯|低音|bass)/i, ids: ["bass"] },
  { re: /(拨弦|pizz|拨奏|staccato)/i, ids: ["pizz"] },
  { re: /(吉他|guitar|琶音|arp)/i, ids: ["arp"] },
  { re: /(弦乐|弦乐群|string|strings)/i, ids: ["strings"] },
  { re: /(小提琴|提琴|violin)/i, ids: ["vln"] },
];

const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const EN_NUM = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

function parsePrompt(text) {
  const out = { bpm: null, energy: null, key: null, tier: null, insts: null, tag: null, sec: null };
  if (!text) return out;
  // 注意：这里不能叫 t，t() 是翻译函数
  const q = " " + text.toLowerCase() + " ";

  // 明确的 BPM
  const bm = q.match(/(\d{2,3})\s*(?:bpm|拍|beats?)/i);
  if (bm) {
    const v = Number(bm[1]);
    if (v >= 50 && v <= 200) out.bpm = v;
  }

  // 情绪 / 风格
  for (const r of MOOD_RULES) {
    if (r.re.test(q)) {
      if (out.bpm == null) out.bpm = r.bpm;
      out.energy = r.energy;
      out.tag = r.tag;
      break;
    }
  }

  // 时长
  const mm = q.match(/(\d+(?:\.\d+)?|[一二两三四五六七八九十])\s*(?:分钟|分整|分|min(?:ute)?s?)/i);
  const sm = q.match(/(\d+)\s*(?:秒钟|秒|sec(?:ond)?s?)/i);
  let secs = null;
  if (mm) {
    const raw = mm[1];
    const v = CN_NUM[raw] != null ? CN_NUM[raw] : Number(raw);
    if (v > 0 && v <= 12) secs = v * 60;
  }
  if (sm) {
    const v = Number(sm[1]);
    if (v > 0 && v <= 60) secs = (secs || 0) + v;
  }
  // 英文界面下的 "three minutes" 也要认（数字和中文数字上面已覆盖）
  if (!secs) {
    const em = q.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(?:min(?:ute)?s?|分)/);
    if (em) secs = EN_NUM[em[1]] * 60;
  }
  if (secs) out.sec = secs;

  // 调性（模型只有大调）
  const km = q.match(/([a-g])\s*#?\s*(?:大调|major|maj)/i) || q.match(/(?:in|key of)\s+([a-g])\s*#?/i);
  if (km) {
    const letter = km[1].toUpperCase();
    const sharp = /#/.test(km[0]);
    const base = GEN_KEYS.indexOf(letter);
    if (base >= 0) out.key = sharp ? (base + 1) % 12 : base;
  }

  // 配器
  const ids = new Set();
  for (const r of INST_RULES) if (r.re.test(q)) r.ids.forEach((x) => ids.add(x));
  if (ids.size) out.insts = Array.from(ids);

  return out;
}

function tierForSeconds(secs, bpm) {
  const n = (secs * bpm) / 960; // 每段 64 个 16 分音符
  let best = TIERS[0], bestD = Infinity;
  for (const t of TIERS) {
    const d = Math.abs(t.n - n);
    if (d < bestD) { bestD = d; best = t; }
  }
  return best.id;
}

function applyPrompt(p) {
  // hits 存的是「怎么渲染」而不是渲染好的字符串，切语言后要能重排一遍
  const hits = [];
  if (p.bpm != null) {
    const el = $("genBpm");
    el.value = String(Math.max(60, Math.min(160, Math.round(p.bpm / 2) * 2)));
    el.dispatchEvent(new Event("input"));
    hits.push({ raw: el.value + " BPM" });
  }
  if (p.energy != null) {
    const el = $("genEnergy");
    el.value = String(Math.max(60, Math.min(140, Math.round(p.energy * 100 / 5) * 5)));
    el.dispatchEvent(new Event("input"));
    hits.push({ k: "hits.energy", v: { v: (Number(el.value) / 100).toFixed(2) } });
  }
  if (p.key != null) {
    gen.key = p.key;
    $("genKeys").querySelectorAll(".key-chip").forEach((b) => {
      b.classList.toggle("on", Number(b.dataset.k) === p.key);
    });
    hits.push({ keyIdx: p.key });
  }
  if (p.insts) {
    // 只加不减：提示词里点到的乐器并入当前勾选，避免无意关掉手动配置
    p.insts.forEach((x) => gen.insts.add(x));
    syncInstUI();
    hits.push({ insts: true });
  }
  if (p.sec) {
    const bpm = Number($("genBpm").value);
    const tier = tierForSeconds(p.sec, bpm);
    setTier(tier);
    hits.push({ dur: fmt(p.sec), tierId: tier });
  } else if (p.bpm != null && p.bpm !== 98) {
    // 只调了速度时，保持档位不变
  }
  return hits;
}

/** 把一条命中记录渲染成当前语言的文字 */
function fmtHit(h) {
  if (h.raw != null) return h.raw;
  if (h.insts) {
    return t("hits.inst", {
      list: INSTRUMENTS.filter((i) => gen.insts.has(i.id)).map((i) => instName(i.id)).join("+"),
    });
  }
  if (h.dur != null) return t("hits.dur", { dur: h.dur, tier: tierName(h.tierId) });
  if (h.keyIdx != null) return t("hits.key", { k: GEN_KEYS[h.keyIdx] });
  return t(h.k, h.v);
}

/* ---------------------------------------------------------------- 生成面板 */
function setTier(id) {
  gen.tier = id;
  $("tierGroup").querySelectorAll("button").forEach((b) => {
    b.classList.toggle("on", b.dataset.tier === id);
  });
  updateTierTimes();
}

function updateTierTimes() {
  const bpm = Number($("genBpm").value) || 98;
  const nodes = $("tierGroup").querySelectorAll("button");
  nodes.forEach((b) => {
    const tier = TIERS.find((x) => x.id === b.dataset.tier);
    if (!tier) return;
    const s = Math.round((tier.n * 960) / bpm);
    const lab = b.querySelector("b");
    const note = b.querySelector("i");
    const sEl = b.querySelector(".tlen");
    if (lab) lab.textContent = tierName(tier.id);
    if (note) note.textContent = t("tier.n", { n: tier.n });
    if (sEl) sEl.textContent = fmt(s);
  });
  const cur = TIERS.find((x) => x.id === gen.tier) || TIERS[0];
  // 每段 4 小节；右边这个提示说清结构，别再重复按钮上的段数/时长
  $("tierHint").textContent = t("c.tierHint", { bars: cur.n * 4 });
}

function syncInstUI() {
  $("instGroup").querySelectorAll(".inst").forEach((b) => {
    b.classList.toggle("on", gen.insts.has(b.dataset.id));
    b.textContent = instName(b.dataset.id);
  });
  const n = gen.insts.size;
  $("instHint").textContent = n === INSTRUMENTS.length
    ? t("c.instAll")
    : n === 0
      ? t("c.instNone")
      : t("c.instSome", { n });
}

function buildGenUI() {
  // 调性
  $("genKeys").innerHTML = GEN_KEYS.map((k, i) =>
    `<button type="button" class="key-chip${i === 0 ? " on" : ""}" data-k="${i}">${k}</button>`).join("");
  $("genKeys").addEventListener("click", (e) => {
    const b = e.target.closest(".key-chip");
    if (!b) return;
    gen.key = Number(b.dataset.k);
    $("genKeys").querySelectorAll(".key-chip").forEach((n) => n.classList.toggle("on", n === b));
  });

  // 时长档
  $("tierGroup").querySelectorAll("button").forEach((b) => {
    b.addEventListener("click", () => setTier(b.dataset.tier));
  });
  setTier(gen.tier);

  // 乐器
  $("instGroup").innerHTML = INSTRUMENTS.map((i) =>
    `<button type="button" class="inst on" data-id="${i.id}" style="--tc:${i.color}">${instName(i.id)}</button>`).join("");
  $("instGroup").addEventListener("click", (e) => {
    const b = e.target.closest(".inst");
    if (!b) return;
    const id = b.dataset.id;
    if (gen.insts.has(id)) gen.insts.delete(id); else gen.insts.add(id);
    syncInstUI();
  });
  syncInstUI();

  // 快捷提示词
  renderQuickChips();
  $("quickChips").addEventListener("click", (e) => {
    const b = e.target.closest(".quick");
    if (!b || gen.busy) return;
    $("prompt").value = b.textContent;
    autoGrow();
    $("prompt").focus();
  });

  // 参数展开
  $("paramToggle").addEventListener("click", (e) => {
    const open = $("params").classList.toggle("hide") === false;
    e.currentTarget.setAttribute("aria-expanded", open ? "true" : "false");
  });

  // 滑块
  const bindRange = (id, valId, fmtv, pct) => {
    const el = $(id), out = $(valId);
    const upd = () => {
      const v = Number(el.value);
      out.textContent = fmtv(v);
      el.style.setProperty("--fill", pct(v) + "%");
    };
    el.addEventListener("input", upd);
    upd();
  };
  bindRange("genBpm", "genBpmVal", (v) => v, (v) => ((v - 60) / 100) * 100);
  bindRange("genEnergy", "genEnergyVal", (v) => (v / 100).toFixed(2), (v) => ((v - 60) / 80) * 100);
  $("genBpm").addEventListener("input", updateTierTimes);

  // 骰子：换一个随机种子。按骰子等于「我要随机」，所以不锁种子
  $("genDice").addEventListener("click", () => {
    gen.seedPinned = false;
    $("genSeed").value = String(newSeed());
  });
  // 手动输入 = 想要可复现，锁住这个种子，之后不自动轮换
  $("genSeed").addEventListener("input", () => { gen.seedPinned = true; });

  // 提交
  $("promptForm").addEventListener("submit", (e) => {
    e.preventDefault();
    submitGen();
  });
  $("prompt").addEventListener("input", autoGrow);
  $("prompt").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitGen();
    }
  });

  // 进度条按档位预置
  renderSegs(TIERS.find((t) => t.id === gen.tier).n);
  checkHealth();
}

function autoGrow() {
  const el = $("prompt");
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 88) + "px";
}

function renderSegs(n) {
  $("genSegs").innerHTML = Array.from({ length: Math.max(1, n) }, () => `<span class="seg"></span>`).join("");
}

/* ---------------------------------------------------------------- 健康检查 */
async function checkHealth() {
  const note = $("genNote");
  if (gen.online === true) {
    note.innerHTML = t("gen.online", { dev: gen.device || "cuda" });
    return;
  }
  try {
    const r = await fetch(api("/api/health"), { cache: "no-store" });
    const d = await r.json();
    gen.device = d.device || "";
    if (d.ready) {
      gen.online = true;
      note.innerHTML = d.queue
        ? t("gen.onlineQueue", { dev: d.device, q: d.queue })
        : t("gen.online", { dev: d.device });
      $("genGoText").textContent = genLabel();
    } else if (d.loading) {
      note.textContent = t("gen.loading");
    } else {
      note.innerHTML = `<span class="err">${t("gen.err", { msg: d.error || t("gen.notReady") })}</span>`;
    }
  } catch (e) {
    gen.online = false;
    note.innerHTML = offlineNote();
    $("genGoText").textContent = genLabel();
  }
}

// 本机跑着后端、和挂在公网上的静态站，说人话要不一样
function isLocalHost() {
  const h = location.hostname;
  return location.protocol === "file:" || h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "";
}

function offlineNote() {
  const addr = API_BASE || (LANG === "zh" ? "同源" : "same origin");
  return isLocalHost()
    ? t("gen.offlineLocal", { addr })
    : t("gen.demoNote");
}

/* ---------------------------------------------------------------- 进度 */
// 提交时下方的提示行：有时间就报解析结果，没时间就按真实在线状态说话
function genNoteIdle(hits) {
  const note = $("genNote");
  gen.hits = hits && hits.length ? hits.slice() : [];
  if (hits && hits.length) {
    note.innerHTML = t("gen.hint") + hits.map(fmtHit).join(" · ");
  } else if (gen.online === true) {
    note.innerHTML = t("gen.online", { dev: gen.device || "cuda" });
  } else if (gen.online === false) {
    note.innerHTML = offlineNote();
  } else {
    note.textContent = t("gen.connecting");
  }
}

function paintProgress(d, elapsed) {
  const total = d.total || (TIERS.find((x) => x.id === gen.tier) || TIERS[0]).n;
  const segs = $("genSegs").children;
  if (segs.length !== total) renderSegs(total);
  const cur = d.progress || 0;
  for (let i = 0; i < $("genSegs").children.length; i++) {
    const el = $("genSegs").children[i];
    el.classList.toggle("done", i < cur);
    el.classList.toggle("now", i === cur && d.status === "running");
  }
  if (d.status === "queued") {
    $("genStatus").textContent = t("c.queued");
  } else if (d.status === "running") {
    let eta = "";
    if (cur > 0 && elapsed > 3000) {
      const remain = (elapsed / cur) * (total - cur) / 1000;
      const left = remain >= 60
        ? t("gen.etaMin", { m: Math.floor(remain / 60), s: Math.round(remain % 60) })
        : t("gen.etaSec", { s: Math.round(remain) });
      eta = t("gen.eta", { t: left });
    }
    $("genStatus").textContent = t("gen.running", { cur, total }) + eta;
  }
  $("genTimer").textContent = (elapsed / 1000).toFixed(1) + "s";
}

/* ---------------------------------------------------------------- 提交 */
async function submitGen() {
  if (gen.busy) return;
  // 还没探过后端就先探一次，免得把演示当正片
  if (gen.online === null) await checkHealth();

  const raw = $("prompt").value.trim();
  let hits = [];
  if (raw) {
    const p = parsePrompt(raw);
    hits = applyPrompt(p);
  }

  const bpm = Number($("genBpm").value);
  const energy = Number($("genEnergy").value) / 100;
  const seed = Math.max(1, Math.abs(parseInt($("genSeed").value, 10) || 1));
  // 全开 → null（后端不过滤）；一件都没选 → 占位名，后端过滤后只剩旋律+钢琴伴奏
  const instruments = gen.insts.size === INSTRUMENTS.length
    ? null
    : (gen.insts.size === 0 ? ["_none"] : Array.from(gen.insts));

  if (!$("params").classList.contains("hide")) {
    $("params").classList.add("hide");
    $("paramToggle").setAttribute("aria-expanded", "false");
  }

  gen.busy = true;
  gen.t0 = performance.now();
  const btn = $("genGo");
  btn.disabled = true;
  btn.classList.add("busy");
  $("genGoText").textContent = t("c.genBusy");
  $("genGoText").dataset.state = "busy";
  $("genStrip").classList.remove("hide");
  const st = $("genStatus");
  st.className = "gen-status";
  st.textContent = t("gen.submitting");
  genNoteIdle(hits);
  const nPh = (TIERS.find((x) => x.id === gen.tier) || TIERS[0]).n;
  renderSegs(nPh);
  paintProgress({ status: "queued", progress: 0, total: nPh }, 0);

  clearInterval(gen.timer);
  gen.timer = setInterval(() => {
    $("genTimer").textContent = ((performance.now() - gen.t0) / 1000).toFixed(1) + "s";
  }, 100);

  // 没有推理后端就走离线演示：不报错，用仓库自带的素材重排一首出来
  if (gen.online !== true) {
    await runDemo({ bpm, energy, seed, instruments, prompt: raw, hits });
    return;
  }

  try {
    const r = await fetch(api("/api/generate"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bpm, key: gen.key, seed, energy, tier: gen.tier, instruments }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || ("HTTP " + r.status));
    gen.lastParams = { bpm, key: gen.key, seed, energy, tier: gen.tier, instruments, prompt: raw };
    // 没锁种子时，换下一颗：否则同样参数连点两次会生成一模一样的曲子
    if (!gen.seedPinned) $("genSeed").value = String(newSeed());
    pollJob(d.id);
  } catch (e) {
    failGen(e.message || String(e));
  }
}

/* ---------------------------------------------------------------- 离线演示 */
/**
 * 没有后端时的生成：拿仓库自带的 34 首当素材，按当前参数（调性 / BPM / 档位 /
 * 配器 / 能量 / 种子）重排出一首。界面上标注「演示」，不冒充模型输出。
 */
async function runDemo(p) {
  const st = $("genStatus");
  const nPh = (TIERS.find((x) => x.id === gen.tier) || TIERS[0]).n;
  st.className = "gen-status";
  st.textContent = t("gen.demoRun", { cur: 0, total: nPh });
  $("genGoText").textContent = t("c.genBusy");
  $("genGoText").dataset.state = "busy";

  const params = {
    bpm: p.bpm, key: gen.key, seed: p.seed, energy: p.energy,
    tier: gen.tier, phrases: nPh, instruments: p.instruments, prompt: p.prompt,
  };
  gen.lastParams = params;

  try {
    const res = await demoGenerate(params, {
      songs: state.lib,
      parseMidi,
      getBinary: (id) => getBinary(id),
      onProgress: (cur, total) => {
        paintProgress({ status: "running", progress: cur, total }, performance.now() - gen.t0);
        st.textContent = t("gen.demoRun", { cur, total });
      },
    });

    const u8 = res.buffer;
    const bin = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    const parsed = parseMidi(bin.slice(0));
    const song = publishSong(bin, parsed, params, { demo: true });
    if (!gen.seedPinned) $("genSeed").value = String(newSeed());

    st_done(song, true);

    try {
      await loadSong(song);
    } catch (e) {
      console.warn("[demo] autoplay failed", e);
      autoPlayFailed = true;
      toast(t("gen.autoFail", { badge: song.badge, dur: fmt(song.dur) }));
    }
  } catch (e) {
    clearInterval(gen.timer);
    gen.busy = false;
    const btn = $("genGo");
    btn.disabled = false;
    btn.classList.remove("busy");
    $("genGoText").textContent = t("c.retry");
    $("genGoText").dataset.state = "retry";
    st.className = "gen-status err";
    st.textContent = t("gen.demoFail", { msg: e.message || String(e) });
    toast(t("gen.demoFail", { msg: e.message || String(e) }), "err");
    console.warn("[demo]", e);
  }
}

async function pollJob(id) {
  try {
    const r = await fetch(api("/api/job/" + id), { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    if (d.status === "error") throw new Error(d.error || t("gen.failed"));
    if (d.status === "done") { await finishGen(id, d); return; }
    paintProgress(d, performance.now() - gen.t0);
    gen.poller = setTimeout(() => pollJob(id), 800);
  } catch (e) {
    failGen(e.message || String(e));
  }
}

/** 把一份 MIDI（真模型产的或离线演示重组的）落成一个曲目对象并推到界面最前面 */
function publishSong(bin, parsed, p, opts) {
  const demo = !!(opts && opts.demo);
  gen.count += 1;
  const song = {
    id: (opts && opts.id) || ("demo_" + Date.now().toString(36) + ".mid"),
    badge: (demo ? "D" : "G") + gen.count,
    title: t(demo ? "gen.demoTitle" : "gen.songTitle", { n: gen.count }),
    key: GEN_KEYS[p.key || 0] + " major",
    bpm: p.bpm || parsed.bpm || 98,
    dur: parsed.duration,
    tracks: parsed.tracks.map((t) => ({
      i: t.index, name: t.name, prog: t.prog, ch: t.ch, drum: t.drum, notes: t.notes.length,
    })),
    buf: bin,
    generated: true,
    demo,
    prompt: p.prompt || "",
    tier: p.tier,
    insts: p.instruments,
  };
  binCache.set(song.id, bin);
  state.songs.unshift(song);
  saveGen(song);

  // 先把视觉落下来，绝不因为音频没就绪就白屏
  state.current = song;
  renderSongList();
  renderSongHead(song);
  applyParsed(parsed);
  $("rollEmpty").classList.add("hide");
  const ul = $("songlist");
  if (ul) ul.scrollTop = 0;
  return song;
}

async function finishGen(id, d) {
  clearInterval(gen.timer);
  paintProgress(d, performance.now() - gen.t0);

  let bin;
  try {
    bin = await fetch(api(d.midi)).then((r) => r.arrayBuffer());
  } catch (e) {
    failGen(t("gen.fetchFail", { msg: e.message || e }));
    return;
  }

  let parsed;
  try {
    parsed = parseMidi(bin.slice(0));
  } catch (e) {
    failGen(t("gen.parseFail", { msg: e.message || e }));
    return;
  }

  const p = gen.lastParams || {};
  const song = publishSong(bin, parsed, p, { demo: false, id: "gen_" + id + ".mid" });

  st_done(song, false);

  // 再尝试起播（失败也不影响上面的显示）
  try {
    await loadSong(song);
  } catch (e) {
    console.warn("[gen] autoplay failed", e);
    autoPlayFailed = true;
    toast(t("gen.autoFail", { badge: song.badge, dur: fmt(song.dur) }));
  }
}

let autoPlayFailed = false;

function st_done(song, demo) {
  gen.busy = false;
  const btn = $("genGo");
  btn.disabled = false;
  btn.classList.remove("busy");
  $("genGoText").textContent = t("c.genAgain");
  $("genGoText").dataset.state = "again";
  setTimeout(() => {
    if (gen.busy) return;
    $("genGoText").textContent = genLabel();
    $("genGoText").dataset.state = "gen";
  }, 4200);
  const segs = $("genSegs").children;
  for (let i = 0; i < segs.length; i++) segs[i].classList.add("done");
  const st = $("genStatus");
  st.className = "gen-status ok";
  st.textContent = t(demo ? "gen.demoDone" : "gen.done", { badge: song.badge, dur: fmt(song.dur) }) +
    (gen.lastParams ? t("gen.seedTag", { s: gen.lastParams.seed }) : "");
  setTimeout(() => { $("genStrip").classList.add("hide"); }, 6000);
  if (!autoPlayFailed) {
    toast(demo
      ? t("gen.demoToast", { badge: song.badge, dur: fmt(song.dur), n: song.tracks.length })
      : t("gen.toast", { badge: song.badge, dur: fmt(song.dur), n: song.tracks.length }));
  }
  autoPlayFailed = false;
}

/** 按钮文字：离线时如实写成「生成演示」，别让人以为真在跑模型 */
function genLabel() {
  const el = $("genGoText");
  if (gen.busy) return t("c.genBusy");
  if (el && el.dataset.state === "again") return t("c.genAgain");
  if (el && el.dataset.state === "retry") return t("c.retry");
  return gen.online === false ? t("c.genDemo") : t("c.gen");
}

function failGen(msg) {
  clearInterval(gen.timer);
  gen.busy = false;
  const btn = $("genGo");
  btn.disabled = false;
  btn.classList.remove("busy");
  $("genGoText").textContent = t("c.retry");
  $("genGoText").dataset.state = "retry";
  $("genStrip").classList.remove("hide");
  const st = $("genStatus");
  st.className = "gen-status err";
  st.textContent = t("gen.fail", { msg });
  toast(t("gen.failToast", { msg }), "err");
  // 网络层失败（连不上后端）顺手把联网状态刷新成真实值，别让下面那行继续撒谎
  if (/Failed to fetch|NetworkError|load failed|fetch failed/i.test(msg)) {
    gen.online = false;
    checkHealth();
  }
}

/* =========================================================================
 * 8. 语言切换
 * ========================================================================= */

function renderQuickChips() {
  const box = $("quickChips");
  if (!box) return;
  box.innerHTML = [1, 2, 3, 4].map((i) =>
    `<button type="button" class="quick">${t("quick." + i)}</button>`).join("");
}

/** 切语言后，把 JS 动态渲染过的部分整体重画一遍 */
function relocalize() {
  // 引擎徽标按真实状态重说一遍，别硬写成「就绪」
  if (engine.ok) setEngineState(t("eng.ready"), "ok");
  else if (engine.error) setEngineState(t("eng.fail", { msg: engine.error }), "err");
  else if (!engine.ready) setEngineState(t("hdr.engineIdle"), "");

  renderFilters();
  renderSongList();
  if (state.current) renderSongHead(state.current);
  if (state.parsed) {
    renderMixer(state.parsed);   // 轨名 tooltip / 静音按钮文案跟着语言走
    refreshMixerUI();
  }

  setTier(gen.tier);
  syncInstUI();
  renderQuickChips();

  if (gen.hits.length) genNoteIdle(gen.hits);
  else if (gen.online === null) genNoteIdle([]);
  else checkHealth();

  if (state.songs.length) {
    $("rollEmpty").innerHTML = state.current ? t("st.empty") : t("st.emptyAlt");
  }

  // 用户已经打进去的搜索词不覆盖，空着才跟着语言变
  const sp = $("search");
  if (sp && !sp.value) sp.setAttribute("placeholder", t("side.search"));

  const btn = $("genGoText");
  if (btn) {
    btn.textContent = genLabel();
  }
}

function setupLang() {
  const btn = $("langBtn");
  if (btn) btn.addEventListener("click", toggleLang);
  onLangChange(relocalize);
}

/* =========================================================================
 * 9. 启动
 * ========================================================================= */

async function boot() {
  applyI18n();
  setupLang();
  setupRoll();
  bindUI();
  buildGenUI();

  let songs = [];
  try {
    songs = await fetch("assets/manifest.json", { cache: "no-store" }).then((r) => r.json());
  } catch (e) {
    console.error(e);
    $("songlist").innerHTML = `<li class="list-empty">${t("boot.fail")}</li>`;
    $("genNote").innerHTML = `<span class="err">${t("boot.failNote", { msg: e.message || e })}</span>`;
    return;
  }

  const saved = loadGen();
  saved.forEach((s) => binCache.set(s.id, s.buf));
  state.lib = songs;
  state.songs = [...saved, ...songs];
  gen.count = saved.length;
  renderSongList();

  if (state.songs.length) {
    try { await previewSong(state.songs[0]); }
    catch (e) { console.error(e); }
    $("rollEmpty").innerHTML = t("st.emptyAlt");
  }
}

boot();
