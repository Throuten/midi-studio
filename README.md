# MIDI Studio

[English](README.en.md) · **中文**

**在线体验**：<https://throuten.github.io/midi-studio/> —— 打开即用，不需要安装；没有推理后端时走「演示」模式，用仓库自带的 34 首重排成新曲。

符号音乐生成系统的在线工作站：一句话描述 → 三阶段 LoRA 生成多轨 MIDI → 浏览器内实时合成试听、看 piano roll、下载 `.mid` 进 DAW 继续编辑。

## 模型

基座 Llama-3.2-1B（16 层，hidden 2048），词表为 LLaMA 原生词表 + anticipation 的符号音乐词表拼接。三阶段 LoRA 逐级生成：

| 阶段 | 权重 | 职责 |
| --- | --- | --- |
| Stage 1 | `mel_smooth_ckpt/*` | 旋律（按 verse / pre / chorus / climax 分节段，各自独立 adapter） |
| Stage 2 | `acc_mod_ckpt` | 钢琴伴奏，受和弦进行与调性约束 |
| Stage 3 | `model3_v6_mod_ckpt` + `vel_head` | 编配（鼓 / 贝斯 / 弦乐 / 拨弦 / 琶音 / 小提琴）与力度预测 |

生成以「乐句」为单位自回归展开，每段 4 小节。骨架取自 `gen_v14_mod_free_3090.py` 的 **24 段蓝图**，按档位截取：

| 档位 | 段数 | 结构 | 98 BPM 下时长 |
| --- | --- | --- | --- |
| 短 | 8 | intro → verse → pre → chorus×2 → climax×2 → outro | 1:18 |
| 中 | 12 | 短曲骨架 + 第二遍 verse/pre 与 restated chorus | 1:57 |
| 长 | 16 | 完整主歌-副歌-桥段-高潮 | 2:36 |
| 完整 | 24 | 原蓝图全段 | 3:55 |

桥段之后整体上行两个半音（与 v14 的 D→E / G→A 移调一致）。时长随 BPM 变化，界面上实时换算。

## 界面

- **提示词**：主界面一个输入框，把自然语言映射到模型真正具备的条件通道——BPM、调性、能量、段落档位、配器。回车即生成。
- **参数**：时长四档、六件乐器开关、BPM、能量、12 个调性、种子。每次提交会把当前设置一并送进推理。种子默认每次提交后自动换新（否则同样参数连点两次会出一模一样的曲子）；手动改过种子或点 ⟳ 之后就固定下来，用于复现某一首。
- **生成反馈**：全部落在主界面，不弹窗——按钮转圈、分段进度条、实时计时、完成后 toast 提示并自动选中播放。
- **离线演示**：线上站是纯前端、没有推理后端，点「生成演示」不会报错——它从仓库自带的 34 首里挑出最贴合当前参数的一首，按调性移调、按 BPM 重写速度、按时长档裁剪或循环（切点落在小节线）、按配器筛轨、按能量缩放力度，重排出一首新的 `.mid`。同一个种子结果完全一致；曲目标题带「演示」标签，与真模型的输出区分开。
- **钢琴卷**：canvas 自绘，旋律最亮、钢琴伴奏压成灰蓝底衬、其余乐器按族分色；八度斑马纹、小节线、播放头；点或拖动画布任意定位。音高范围按实际用到的音自动裁剪，离群的极高/极低音不会把卷帘撑出大片空白。
- **播放**：spessasynth + AudioWorklet + 6 MB TimGM6mb SoundFont（首次点播放才加载），逐轨静音/独奏、循环、0.6–1.4× 变速、下载 `.mid`。空格键播放/暂停。
- **曲库**：34 首预置案例（4 首长曲 2:19–4:10，30 首短曲 1:11–1:28），点开即听，右侧 `↓` 直接下载 `.mid` 拿去 DAW 编辑；本地生成的曲目会存进 `localStorage`（最多 12 首），刷新不丢，同样能播放、下载，鼠标悬停右侧可删掉单条存档。

## 本地运行

只试听不需要后端，起个静态服务就行（AudioWorklet 不支持 `file://`）：

```bash
python -m http.server 8765
# 打开 http://127.0.0.1:8765
```

### 想自己生成

线上那 34 首是预先生成好的案例，仓库里只有 `.mid` 成品，没有权重。要自己生成需要另外三样东西，都没有随仓库发布：

1. **模型权重** —— 三阶段 LoRA（`mel_smooth_ckpt/*`、`acc_mod_ckpt`、`model3_v6_mod_ckpt` + `vel_head`），基座 Llama-3.2-1B
2. **训练侧模块** —— `generate_song.py` 直接 import 的 `gen_v14_mod_free_3090`、`train_4stage_v2_3090`、`infer_mel_catchy_hook_3090` 等脚本
3. **GPU** —— 实测 RTX 3090，bf16，权重常驻约 2 GB 显存

`server/generate_song.py` 顶部的 `WORK` 是这些模块所在目录，换成自己的路径：

```python
WORK = Path("/data/liuyaokang_midillm/work/three_stage_20261123")
```

然后分开起两个进程：

```bash
cd server
python serve.py --port 8000 --device cuda:0
```

```bash
python -m http.server 8765
# 浏览器打开 http://127.0.0.1:8765/?api=http://127.0.0.1:8000
```

实测耗时（模型常驻后）：

| 档位 | 段数 | 生成耗时 | 成曲时长（98 BPM） |
| --- | --- | --- | --- |
| 短 | 8 | 20–36 s | 1:18 |
| 长 | 16 | 87 s | 2:36 |
| 完整 | 24 | 约 130 s | 3:55 |

配器开得越多越慢：8 段全开约 36 s，只留弦乐+小提琴约 36 s 内可完成。

### 后端地址怎么定

前端按这个顺序找 API：

1. URL 参数 `?api=https://xxx` —— 会写进 localStorage，下次不用再带
2. localStorage 里存过的地址
3. `localhost` / `127.0.0.1` 访问时默认 `http://127.0.0.1:18000`
4. 其它情况走同源相对路径 `/api/...`

服务端自带 CORS（`Access-Control-Allow-Origin: *`），跨端口直接能调。

### 接口

```
GET  /api/health
POST /api/generate
     {"bpm":98, "key":0, "seed":2026, "energy":1.0,
      "tier":"short|medium|long|full",
      "instruments":["drums","bass","pizz","arp","strings","vln"]}
     instruments 传 null 或全量即全开；空数组 = 伴奏全不要（只有旋律 + 钢琴）
GET  /api/job/<id>     {"status","progress","total","duration","secs","midi"}
GET  /api/midi/<id>
```

## 部署到 GitHub Pages

```bash
git init && git add . && git commit -m "MIDI Studio"
git remote add origin git@github.com:<用户名>/<仓库名>.git
git push -u origin main
```

仓库 Settings → Pages → Source 选 `Deploy from a branch` → `main` / `/ (root)`。

`.nojekyll` 已就位，避免 Jekyll 处理 `assets/`。

## 源码结构

```
index.html
assets/
  app.js                 打包产物（esbuild bundle）
  style.css
  manifest.json          曲目元数据（调性 / BPM / 时长 / 轨道）
  mids/*.mid             34 首预置结果
  TimGM6mb.sf2           GM 音源
  spessasynth_processor.min.js   AudioWorklet
src/app.js               源码：MIDI 解析 + piano roll + 播放器 + 生成面板
src/i18n.js              源码：中英文案与切换
src/demogen.js           源码：离线演示生成器（素材重排 + MIDI 写出）
server/
  generate_song.py       常驻生成器（SongGenerator）
  serve.py               标准库 HTTP 服务 + 任务队列
```

改完 `src/app.js` 后重新打包：

```bash
npx esbuild src/app.js --bundle --format=iife --outfile=assets/app.js --minify --target=es2020
```

## 说明

模型权重未随仓库发布，所以线上站跑不了真模型：能试听、下载 34 首预生成案例，也能点「生成演示」让前端把素材重排出一首新的。生成所需的前置条件见上文「想自己生成」。

模型跑在 2×RTX 3090 那台机器上（`cuda:1`），需要 torch / transformers / peft 栈，浏览器里跑不动。

**那台机器没有外网**，所以：

- 挂到 GitHub Pages 的站默认走「演示」路径：重排仓库自带的 34 首素材，而不是跑模型
- 想让人在线生成，得从**有外网的机器**做隧道，例如 `cloudflared tunnel --url http://127.0.0.1:18000`，拿到 `https://xxx.trycloudflare.com`，再让页面带上 `?api=https://xxx.trycloudflare.com`
- 隧道断了生成不可用，试听不受影响

字体走系统栈（Georgia + 系统无衬线），不依赖 Google Fonts，墙内直接可用。

服务端任务只存在内存 + `out/` 目录（最多 40 个，超出淘汰最旧的）；前端的本地存档是浏览器行为，清缓存会丢。
