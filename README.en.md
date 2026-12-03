# MIDI Studio

**English** · [中文](README.md)

**Live demo**: <https://throuten.github.io/midi-studio/> — open and use, nothing to install; with no inference backend it runs in demo mode and rearranges the 34 bundled songs into new pieces.

An online workstation for a symbolic music generation system: one sentence in → three-stage LoRA produces a multi-track MIDI → play it back with a real SoundFont in the browser, watch the piano roll, download the `.mid` and keep editing in your DAW.

## Model

Base is Llama-3.2-1B (16 layers, hidden 2048), with the LLaMA vocabulary concatenated with anticipation's symbolic-music tokens. Three LoRA stages generate in sequence:

| Stage | Weights | Role |
| --- | --- | --- |
| Stage 1 | `mel_smooth_ckpt/*` | Melody (separate adapter per section: verse / pre / chorus / climax) |
| Stage 2 | `acc_mod_ckpt` | Piano accompaniment, constrained by the chord progression and key |
| Stage 3 | `model3_v6_mod_ckpt` + `vel_head` | Arrangement (drums / bass / strings / pizz / arp / violin) and velocity prediction |

Generation unfolds autoregressively **phrase by phrase**, 4 bars per phrase. The skeleton comes from the **24-phrase blueprint** in `gen_v14_mod_free_3090.py`, truncated by tier:

| Tier | Phrases | Structure | Length at 98 BPM |
| --- | --- | --- | --- |
| Short | 8 | intro → verse → pre → chorus×2 → climax×2 → outro | 1:18 |
| Medium | 12 | short skeleton + second verse/pre and a restated chorus | 1:57 |
| Long | 16 | full verse–chorus–bridge–climax | 2:36 |
| Full | 24 | the entire original blueprint | 3:55 |

After the bridge the whole piece shifts up two semitones (matching the D→E / G→A transposition in v14). Length follows BPM and is recomputed live in the UI.

## Interface

- **Prompt**: a single input box on the main screen that maps natural language onto the conditioning channels the model actually has — BPM, key, energy, length tier, instrumentation. Enter generates.
- **Parameters**: four length tiers, six instrument toggles, BPM, energy, 12 keys, seed. Every submission sends the current settings with the request. The seed rotates automatically after each submission (otherwise two identical clicks would return the exact same piece); once you edit the seed by hand or press ⟳ it stays pinned, which is how you reproduce a specific track.
- **Generation feedback**: everything stays on the main screen, no modals — the button spins, a per-phrase progress bar fills, a live timer runs, and a toast reports completion and auto-selects the new song.
- **Offline demo**: the online build is front-end only, with no inference backend, and "Demo" does not error out — it picks the closest of the 34 bundled songs, transposes it to your key, rewrites the tempo to your BPM, trims or loops it to your length tier (cutting on bar lines), filters tracks by your instrumentation and scales velocities by energy, producing a new `.mid`. The same seed always yields the same result, and the title carries a "Demo" tag so it is never mistaken for model output.
- **Piano roll**: hand-drawn on canvas — melody brightest, piano accompaniment as a muted grey-blue backing, other instruments colored by family; octave stripes, bar lines, playhead; click or drag anywhere to seek. The pitch range is cropped to the notes actually used, so stray extreme notes don't leave half the roll blank.
- **Playback**: spessasynth + AudioWorklet + the 6 MB TimGM6mb SoundFont (loaded on first play), per-track mute/solo, loop, 0.6–1.4× speed, download `.mid`. Spacebar plays/pauses.
- **Library**: 34 pre-rendered examples (4 long pieces at 2:19–4:10, 30 short ones at 1:11–1:28). Click to listen, use the `↓` on the right to download the `.mid` for your DAW. Songs you generate locally are stored in `localStorage` (up to 12), survive a refresh, can be played and downloaded, and each entry can be removed by hovering its right edge.

## Running locally

Listening needs no backend — just serve the static files (AudioWorklet doesn't work over `file://`):

```bash
python -m http.server 8765
# open http://127.0.0.1:8765
```

### Generating your own

The 34 songs online are pre-generated examples; the repository ships only the finished `.mid` files, not the weights. Generating needs three more things, none of which are published here:

1. **Model weights** — the three LoRA stages (`mel_smooth_ckpt/*`, `acc_mod_ckpt`, `model3_v6_mod_ckpt` + `vel_head`) on top of Llama-3.2-1B
2. **Training-side modules** — the scripts `generate_song.py` imports directly: `gen_v14_mod_free_3090`, `train_4stage_v2_3090`, `infer_mel_catchy_hook_3090`, etc.
3. **A GPU** — measured on an RTX 3090, bf16, about 2 GB of VRAM resident

`WORK` at the top of `server/generate_song.py` is the directory holding those modules — point it at your own path:

```python
WORK = Path("/data/liuyaokang_midillm/work/three_stage_20261123")
```

Then start two processes:

```bash
cd server
python serve.py --port 8000 --device cuda:0
```

```bash
python -m http.server 8765
# open http://127.0.0.1:8765/?api=http://127.0.0.1:8000
```

Measured timings (with the model already resident):

| Tier | Phrases | Generation time | Song length (98 BPM) |
| --- | --- | --- | --- |
| Short | 8 | 20–36 s | 1:18 |
| Long | 16 | 87 s | 2:36 |
| Full | 24 | ~130 s | 3:55 |

More instruments means slower: 8 phrases with everything on is about 36 s, and strings + violin alone still finishes within roughly 36 s.

### How the frontend finds the backend

The frontend resolves the API in this order:

1. The `?api=https://xxx` URL parameter — it is written to localStorage so you don't need it next time
2. An address previously saved in localStorage
3. When served from `localhost` / `127.0.0.1`, it defaults to `http://127.0.0.1:18000`
4. Otherwise it uses the same-origin relative path `/api/...`

The server sends CORS headers (`Access-Control-Allow-Origin: *`), so cross-port calls work directly.

### API

```
GET  /api/health
POST /api/generate
     {"bpm":98, "key":0, "seed":2026, "energy":1.0,
      "tier":"short|medium|long|full",
      "instruments":["drums","bass","pizz","arp","strings","vln"]}
     instruments: null or the full list enables everything; an empty array means
     no accompaniment at all (melody + piano only)
GET  /api/job/<id>     {"status","progress","total","duration","secs","midi"}
GET  /api/midi/<id>
```

## Deploying to GitHub Pages

```bash
git init && git add . && git commit -m "MIDI Studio"
git remote add origin git@github.com:<user>/<repo>.git
git push -u origin main
```

In the repository: Settings → Pages → Source = `Deploy from a branch` → `main` / `/ (root)`.

`.nojekyll` is already in place so Jekyll leaves `assets/` alone.

## Source layout

```
index.html
assets/
  app.js                 build output (esbuild bundle)
  style.css
  manifest.json          song metadata (key / BPM / duration / tracks)
  mids/*.mid             34 pre-rendered results
  TimGM6mb.sf2           GM SoundFont
  spessasynth_processor.min.js   AudioWorklet
src/
  app.js                 source: MIDI parsing + piano roll + player + generation panel
  i18n.js                zh/en dictionary and language switching
  demogen.js             source: offline demo generator (material rearrangement + MIDI writer)
server/
  generate_song.py       resident generator (SongGenerator)
  serve.py               stdlib HTTP server + job queue
```

Rebuild after editing `src/app.js`:

```bash
npx esbuild src/app.js --bundle --format=iife --outfile=assets/app.js --minify --target=es2020
```

## Notes

The model weights are not published with this repository, so the online build cannot run the real model: you can listen to and download the 34 pre-generated examples, and "Demo" makes the frontend rearrange that material into a new piece. Prerequisites for real generation are under "Generating your own" above.

The model runs on a machine with 2×RTX 3090 (`cuda:1`) and needs the torch / transformers / peft stack — it cannot run in the browser.

**That machine has no outbound internet access**, so:

- The GitHub Pages build defaults to the demo path: it rearranges the 34 bundled songs instead of running the model
- To let others generate online, tunnel from a machine **that does have internet**, e.g. `cloudflared tunnel --url http://127.0.0.1:18000`, take the `https://xxx.trycloudflare.com` URL, and have the page carry `?api=https://xxx.trycloudflare.com`
- If the tunnel drops, generation stops working but playback is unaffected

Fonts come from the system stack (Georgia + system sans-serif) with no Google Fonts dependency, so the site works behind the firewall.

Server jobs live only in memory plus the `out/` directory (max 40, oldest evicted); the frontend archive is browser state, so clearing cache loses it.
