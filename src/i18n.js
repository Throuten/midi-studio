/* =========================================================================
 * 国际化：所有面向用户的文案集中在这里，HTML 用 data-i18n，JS 用 t()
 * zh = 默认；en = 完整对照。新增文案两边都要写，缺一边会回落到中文。
 * ========================================================================= */

const DICT = {
  zh: {
    "app.title": "MIDI Studio · 三阶段符号音乐生成",
    "app.desc": "基于 Llama-3.2-1B + 三阶段 LoRA 的符号音乐生成系统，一句话生成多轨 MIDI，在线试听、可视化与下载。",

    "hdr.src": "源码",
    "hdr.srcTitle": "源码 · 本地部署说明",
    "hdr.songs": "{n} 首",
    "hdr.engineIdle": "点播放启用音频",
    "hdr.langLabel": "EN",
    "hdr.langTitle": "Switch to English",

    "c.ph": "描述你想要的音乐…",
    "c.gen": "生成",
    "c.genDemo": "生成演示",
    "c.genBusy": "生成中",
    "c.genAgain": "再生成",
    "c.retry": "重试",
    "c.try": "试试",
    "c.params": "参数",
    "c.len": "时长",
    "c.tierHint": "4 小节/段 · 共 {bars} 小节",
    "c.inst": "配器",
    "c.instAll": "6 件全开 · 旋律与钢琴伴奏始终生成",
    "c.instNone": "仅旋律 + 钢琴伴奏",
    "c.instSome": "{n} 件 · 旋律与钢琴伴奏始终生成",
    "c.tempo": "速度",
    "c.energy": "能量",
    "c.seed": "种子",
    "c.diceTitle": "随机",
    "c.key": "调性",
    "c.keyNote": "高潮段自动 +2 半音",
    "c.queued": "排队中…",
    "c.checking": "推理服务检测中…",

    "tier.short": "短",
    "tier.medium": "中",
    "tier.long": "长",
    "tier.full": "完整",
    "tier.n": "{n} 段",

    "side.search": "搜索曲目 / 调性",
    "side.emptyQ": "没找到匹配的曲目",
    "side.empty": "还没有曲目",
    "f.all": "全部",
    "f.gen": "生成的",
    "f.slow": "慢速",
    "f.fast": "快速",

    "st.download": "下载 .mid",
    "st.demoTag": "演示",
    "st.rollSub": "Llama-3.2-1B · GM 8 轨 · BF16",
    "st.foot": "点击画布可跳转",
    "st.tracksLabel": "显示",
    "st.unmute": "全部恢复",
    "st.mute": "静音",
    "st.focus": "只看 {name}",
    "st.focusClear": "显示全部音轨",
    "st.trackTip": "{name} · {n} 个音符 · 单击只看这一轨，双击独奏",
    "st.empty": "输入一句话生成，或从左侧挑一首",
    "st.emptyAlt": "按空格播放，或输入一句话生成新曲",
    "st.play": "播放",
    "st.loop": "循环",

    "song.tracks": "{n} 轨",
    "song.notes": "{n} 音符",
    "song.del": "删除这首",
    "song.delAria": "删除",
    "key.major": "大调",
    "key.minor": "小调",

    "eng.boot": "启动合成引擎…",
    "eng.font": "加载音源 6 MB…",
    "eng.ready": "音频引擎就绪",
    "eng.fail": "引擎启动失败：{msg}",
    "eng.fontFail": "音源下载失败",
    "eng.playFail": "音频引擎启动失败：{msg}",

    "gen.hint": "提示词解析 → ",
    "gen.online": "推理服务在线 · <code>{dev}</code> · 关闭页面不中断已提交任务",
    "gen.onlineQueue": "推理服务在线 · <code>{dev}</code> · 排队 {q}",
    "gen.loading": "推理服务启动中，模型加载约 5 秒…",
    "gen.err": "服务异常：{msg}",
    "gen.notReady": "模型未就绪",
    "gen.offlineLocal": "未连上推理服务 <code>{addr}</code> · 本地先跑 <code>python start.py</code>，或用 <code>?api=https://…</code> 指定地址",
    "gen.offlineWeb": "在线版只有预生成案例（点开即听、可下载）· 想自己生成需要模型权重和 GPU，见 <a href=\"https://github.com/Throuten/midi-studio\" target=\"_blank\" rel=\"noopener\">GitHub 说明</a>，或加 <code>?api=你的地址</code> 指向自己的推理服务",
    "gen.demoNote": "这个站是纯前端，没有推理后端 · 点「生成演示」会用仓库自带的 34 首素材，按你选的调性 / 速度 / 时长 / 配器重排出一首新曲，照样能试听和下载 · 真模型需要权重和 GPU，见 <a href=\"https://github.com/Throuten/midi-studio\" target=\"_blank\" rel=\"noopener\">GitHub 说明</a>",
    "gen.demoRun": "演示重排 {cur}/{total} 段",
    "gen.demoDone": "演示曲 {badge} 就绪 · {dur}",
    "gen.demoToast": "演示曲 {badge} · {dur} · {n} 轨（预置素材重排，非模型生成）",
    "gen.demoTitle": "演示曲 D{n}",
    "gen.demoFail": "演示重排失败：{msg}",
    "gen.connecting": "正在连接推理服务…",
    "gen.retrying": "未连上推理服务 <code>{addr}</code> · 正在尝试连接…",
    "gen.eta": " · 约剩 {t}",
    "gen.etaMin": "{m} 分 {s} 秒",
    "gen.etaSec": "{s} 秒",
    "gen.running": "生成中 {cur}/{total} 段",
    "gen.submitting": "提交中…",
    "gen.done": "完成 · {badge} · {dur}",
    "gen.seedTag": " · 种子 {s}",
    "gen.fail": "失败：{msg}",
    "gen.failToast": "生成失败：{msg}",
    "gen.failed": "生成失败",
    "gen.fetchFail": "曲子已生成，但取回失败：{msg}",
    "gen.parseFail": "解析 MIDI 失败：{msg}",
    "gen.songTitle": "生成曲 G{n}",
    "gen.toast": "已生成 {badge} · {dur} · {n} 轨",
    "gen.autoFail": "已生成 {badge} · {dur}（音频引擎未就绪，点播放重试）",
    "gen.deleted": "已删除这首存档",
    "gen.badMidi": "不是合法的 MIDI 文件",

    "hits.energy": "能量 {v}",
    "hits.inst": "配器 {list}",
    "hits.dur": "时长 {dur} → {tier}档",
    "hits.durEn": "时长 {dur} → {tier}",
    "hits.key": "{k} 大调",

    "mood.soft": "柔和",
    "mood.sad": "沉郁",
    "mood.bright": "明快",
    "mood.epic": "史诗",
    "mood.rock": "摇滚",
    "mood.elec": "电子",
    "mood.classical": "古典",
    "mood.jazz": "爵士",
    "mood.ballad": "慢板",
    "mood.fast": "快板",

    "inst.drums": "鼓",
    "inst.bass": "贝斯",
    "inst.pizz": "拨弦",
    "inst.arp": "吉他",
    "inst.strings": "弦乐",
    "inst.vln": "小提琴",

    "quick.1": "温柔的大提琴与钢琴，慢速，两分钟",
    "quick.2": "史诗感弦乐，激烈，三分钟",
    "quick.3": "轻快吉他流行曲，带鼓和贝斯",
    "quick.4": "安静的钢琴独奏小品，90 BPM",

    "boot.fail": "曲库读取失败<br>请用 http 打开（<code>python start.py</code>）",
    "boot.failNote": "曲库读取失败：{msg}",
  },

  en: {
    "app.title": "MIDI Studio · Three-Stage Symbolic Music Generation",
    "app.desc": "A symbolic music generation system built on Llama-3.2-1B with three-stage LoRA. One sentence in, a multi-track MIDI out — listen, visualize, download.",

    "hdr.src": "Source",
    "hdr.srcTitle": "Source code · local setup guide",
    "hdr.songs": "{n} songs",
    "hdr.engineIdle": "Click play to enable audio",
    "hdr.langLabel": "中文",
    "hdr.langTitle": "切换到中文",

    "c.ph": "Describe the music…",
    "c.gen": "Generate",
    "c.genDemo": "Demo",
    "c.genBusy": "Generating",
    "c.genAgain": "Generate again",
    "c.retry": "Retry",
    "c.try": "Try",
    "c.params": "Params",
    "c.len": "Length",
    "c.tierHint": "4 bars per phrase · {bars} bars total",
    "c.inst": "Instruments",
    "c.instAll": "All 6 on · melody and piano are always generated",
    "c.instNone": "Melody + piano only",
    "c.instSome": "{n} on · melody and piano are always generated",
    "c.tempo": "Tempo",
    "c.energy": "Energy",
    "c.seed": "Seed",
    "c.diceTitle": "Randomize",
    "c.key": "Key",
    "c.keyNote": "Climax auto +2 semitones",
    "c.queued": "Queued…",
    "c.checking": "Checking inference service…",

    "tier.short": "Short",
    "tier.medium": "Medium",
    "tier.long": "Long",
    "tier.full": "Full",
    "tier.n": "{n} phrases",

    "side.search": "Search songs or keys",
    "side.emptyQ": "No matching songs",
    "side.empty": "No songs yet",
    "f.all": "All",
    "f.gen": "Generated",
    "f.slow": "Slow",
    "f.fast": "Fast",

    "st.download": "Download .mid",
    "st.demoTag": "Demo",
    "st.rollSub": "Llama-3.2-1B · 8 GM tracks · BF16",
    "st.foot": "Click the canvas to seek",
    "st.tracksLabel": "Tracks",
    "st.unmute": "Unmute all",
    "st.mute": "Mute",
    "st.focus": "Only {name}",
    "st.focusClear": "Show all tracks",
    "st.trackTip": "{name} · {n} notes · click to view alone, double-click to solo",
    "st.empty": "Type a prompt to generate, or pick a song on the left",
    "st.emptyAlt": "Press space to play, or type a prompt for a new song",
    "st.play": "Play",
    "st.loop": "Loop",

    "song.tracks": "{n} tracks",
    "song.notes": "{n} notes",
    "song.del": "Delete this song",
    "song.delAria": "Delete",
    "key.major": "major",
    "key.minor": "minor",

    "eng.boot": "Starting synth engine…",
    "eng.font": "Loading 6 MB SoundFont…",
    "eng.ready": "Audio engine ready",
    "eng.fail": "Engine failed: {msg}",
    "eng.fontFail": "SoundFont download failed",
    "eng.playFail": "Audio engine failed to start: {msg}",

    "gen.hint": "Prompt parsed → ",
    "gen.online": "Inference service online · <code>{dev}</code> · closing the page won't cancel submitted jobs",
    "gen.onlineQueue": "Inference service online · <code>{dev}</code> · {q} in queue",
    "gen.loading": "Starting inference service, model loads in about 5s…",
    "gen.err": "Service error: {msg}",
    "gen.notReady": "model not ready",
    "gen.offlineLocal": "No inference service at <code>{addr}</code> · run <code>python start.py</code> locally, or point it with <code>?api=https://…</code>",
    "gen.offlineWeb": "This online build only ships pre-generated examples (click to listen, download freely) · generating your own needs the model weights and a GPU — see <a href=\"https://github.com/Throuten/midi-studio\" target=\"_blank\" rel=\"noopener\">the GitHub notes</a>, or add <code>?api=your-url</code> to point at your own service",
    "gen.demoNote": "This site is front-end only, with no inference backend · “Demo” rearranges the 34 bundled songs into a new piece using your key / tempo / length / instrumentation — still playable and downloadable · the real model needs weights and a GPU, see <a href=\"https://github.com/Throuten/midi-studio\" target=\"_blank\" rel=\"noopener\">the GitHub notes</a>",
    "gen.demoRun": "Rearranging {cur}/{total} phrases",
    "gen.demoDone": "Demo {badge} ready · {dur}",
    "gen.demoToast": "Demo {badge} · {dur} · {n} tracks (rearranged from bundled songs, not model output)",
    "gen.demoTitle": "Demo D{n}",
    "gen.demoFail": "Demo rearrangement failed: {msg}",
    "gen.connecting": "Connecting to inference service…",
    "gen.retrying": "No inference service at <code>{addr}</code> · retrying…",
    "gen.eta": " · ~{t} left",
    "gen.etaMin": "{m}m {s}s",
    "gen.etaSec": "{s}s",
    "gen.running": "Generating {cur}/{total} phrases",
    "gen.submitting": "Submitting…",
    "gen.done": "Done · {badge} · {dur}",
    "gen.seedTag": " · seed {s}",
    "gen.fail": "Failed: {msg}",
    "gen.failToast": "Generation failed: {msg}",
    "gen.failed": "generation failed",
    "gen.fetchFail": "Song generated but the download failed: {msg}",
    "gen.parseFail": "Failed to parse the MIDI: {msg}",
    "gen.songTitle": "Generated G{n}",
    "gen.toast": "Generated {badge} · {dur} · {n} tracks",
    "gen.autoFail": "Generated {badge} · {dur} (audio engine not ready — press play to retry)",
    "gen.deleted": "Archive entry deleted",
    "gen.badMidi": "Not a valid MIDI file",

    "hits.energy": "energy {v}",
    "hits.inst": "instruments {list}",
    "hits.dur": "length {dur} → {tier}",
    "hits.durEn": "length {dur} → {tier}",
    "hits.key": "{k} major",

    "mood.soft": "soft",
    "mood.sad": "somber",
    "mood.bright": "bright",
    "mood.epic": "epic",
    "mood.rock": "rock",
    "mood.elec": "electronic",
    "mood.classical": "classical",
    "mood.jazz": "jazz",
    "mood.ballad": "ballad",
    "mood.fast": "uptempo",

    "inst.drums": "Drums",
    "inst.bass": "Bass",
    "inst.pizz": "Pizz",
    "inst.arp": "Guitar",
    "inst.strings": "Strings",
    "inst.vln": "Violin",

    "quick.1": "Gentle cello and piano, slow, two minutes",
    "quick.2": "Epic strings, intense, three minutes",
    "quick.3": "Light guitar pop with drums and bass",
    "quick.4": "Quiet solo piano piece, 90 BPM",

    "boot.fail": "Failed to load the library<br>Open it over http (<code>python start.py</code>)",
    "boot.failNote": "Library load failed: {msg}",
  },
};

const LS_LANG = "midi_lang";

function detect() {
  try {
    const q = new URLSearchParams(location.search).get("lang");
    if (q === "zh" || q === "en") return { lang: q, persist: false };
  } catch (e) { /* ignore */ }
  try {
    const saved = localStorage.getItem(LS_LANG);
    if (saved === "zh" || saved === "en") return { lang: saved, persist: false };
  } catch (e) { /* ignore */ }
  const nav = (navigator.language || "zh").toLowerCase();
  return { lang: nav.startsWith("zh") ? "zh" : "en", persist: false };
}

const initial = detect();
export let LANG = initial.lang;
const listeners = [];

export function t(key, vars) {
  let s = DICT[LANG] ? DICT[LANG][key] : undefined;
  if (s == null) s = DICT.zh[key];
  if (s == null) return key;
  if (vars) {
    s = s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m));
  }
  return s;
}

/** 只替换 HTML 里声明过的静态文案 */
export function applyI18n(root) {
  const scope = root || document;
  scope.querySelectorAll("[data-i18n]").forEach((el) => {
    el.innerHTML = t(el.dataset.i18n);
  });
  scope.querySelectorAll("[data-i18n-ph]").forEach((el) => {
    el.setAttribute("placeholder", t(el.dataset.i18nPh));
  });
  scope.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.setAttribute("title", t(el.dataset.i18nTitle));
  });
  scope.querySelectorAll("[data-i18n-aria]").forEach((el) => {
    el.setAttribute("aria-label", t(el.dataset.i18nAria));
  });
  applyMeta();
}

function applyMeta() {
  document.documentElement.lang = LANG === "zh" ? "zh-CN" : "en";
  document.title = t("app.title");
  const md = document.querySelector('meta[name="description"]');
  if (md) md.setAttribute("content", t("app.desc"));
}

export function onLangChange(fn) {
  listeners.push(fn);
}

export function setLang(lang) {
  if (lang !== "zh" && lang !== "en") return;
  if (lang === LANG) return;
  LANG = lang;
  try { localStorage.setItem(LS_LANG, lang); } catch (e) { /* ignore */ }
  // 手动点过切换之后把 URL 里的 ?lang= 摘掉，否则刷新又会被它覆盖回去
  try {
    const u = new URL(location.href);
    if (u.searchParams.has("lang")) {
      u.searchParams.delete("lang");
      history.replaceState(null, "", u.pathname + u.search + u.hash);
    }
  } catch (e) { /* ignore */ }
  applyI18n();
  listeners.forEach((fn) => { try { fn(lang); } catch (e) { console.error(e); } });
}

export function toggleLang() {
  setLang(LANG === "zh" ? "en" : "zh");
}
