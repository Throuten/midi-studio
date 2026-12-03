"""Render MIDI on Windows and compute the paper's VGGish and log-mel distances."""

import argparse
import json
import subprocess
import sys
import tempfile
from fractions import Fraction
from importlib.machinery import ModuleSpec
from pathlib import Path
from types import ModuleType

import numpy as np
import torch
from scipy.io import wavfile
from scipy.signal import resample_poly
def read_wav_float(path):
    sr, d = wavfile.read(str(path))
    a = d.astype(np.float32) / 32768.0
    if a.ndim == 2:
        a = a.mean(axis=1)
    return a

def fad_score(ref, gen):
    ma = np.cov(ref, rowvar=False, dtype=np.float64)
    mb = np.cov(gen, rowvar=False, dtype=np.float64)
    vals, vecs = np.linalg.eigh(ma)
    sqrt_a = (vecs * np.sqrt(vals.clip(min=0))) @ vecs.T
    prod = sqrt_a @ mb @ sqrt_a
    cross = np.sqrt(np.linalg.eigvalsh((prod + prod.T) / 2).clip(min=0)).sum()
    d = ref.mean(axis=0, dtype=np.float64) - gen.mean(axis=0, dtype=np.float64)
    return float(max(0, d @ d + np.trace(ma) + np.trace(mb) - 2 * cross))

def _mel_filterbank(sr=16000, n_fft=512, n_mels=40, fmin=50.0, fmax=7600.0):
    def hz_to_mel(f): return 2595.0 * np.log10(1.0 + f / 700.0)
    def mel_to_hz(m): return 700.0 * (10.0 ** (m / 2595.0) - 1.0)
    mels = np.linspace(hz_to_mel(fmin), hz_to_mel(fmax), n_mels + 2)
    hzs = mel_to_hz(mels)
    bins = np.floor((n_fft + 1) * hzs / sr).astype(int)
    fb = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for m in range(1, n_mels + 1):
        f_l, f_c, f_r = bins[m - 1], bins[m], bins[m + 1]
        for k in range(f_l, f_c):
            if f_c > f_l: fb[m - 1, k] = (k - f_l) / (f_c - f_l)
        for k in range(f_c, f_r):
            if f_r > f_c: fb[m - 1, k] = (f_r - k) / (f_r - f_c)
    return fb

_MEL_FB = _mel_filterbank()

def extract_logmel_emb(audio_48k):
    aud = resample_poly(audio_48k, 1, 3).astype(np.float32)
    n_fft, hop = 512, 320  # 32ms win, 20ms hop at 16kHz
    if len(aud) < n_fft:
        return np.zeros((1, 80), dtype=np.float32)
    win = np.hanning(n_fft).astype(np.float32)
    frames = np.lib.stride_tricks.sliding_window_view(aud, n_fft)[::hop]
    spec = np.abs(np.fft.rfft(frames * win, axis=1)) ** 2
    mel = np.log(np.maximum(1e-6, spec @ _MEL_FB.T))
    delta = np.diff(mel, axis=0, prepend=mel[:1])
    feat = np.concatenate([mel, delta], axis=1)
    # Subsample 10Hz frames to keep covariance fast & clean
    return feat[::5]
def render_spectral(path, synthesizer, soundfont):
    with tempfile.TemporaryDirectory() as temp:
        output = Path(temp) / "sample.wav"
        command = [str(synthesizer), "-ni", "-g", "0.5", "-r", "48000", "-F",
                   str(output), str(soundfont), str(path)]
        subprocess.run(command, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        audio = read_wav_float(output)[:30 * 48000]
    if len(audio) < 30 * 48000:
        audio = np.pad(audio, (0, 30 * 48000 - len(audio)))
    return audio


@torch.inference_mode()
def collect(folder, model, synth, font, device):
    mel, embeddings, exclusions = [], [], []
    for path in sorted(folder.glob("*.mid")):
        try:
            audio = render_spectral(path, synth, font)
            mel_features = extract_logmel_emb(audio)
            vgg_features = model(resample_poly(audio, 1, 3), fs=16000).cpu().numpy()
        except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
            exclusions.append({"file": path.name, "reason": str(exc)})
            continue
        mel.append(mel_features)
        embeddings.append(vgg_features)
    if not embeddings:
        raise ValueError(f"No audio features extracted from {folder}: {exclusions[:2]}")
    return np.concatenate(mel), np.concatenate(embeddings), len(mel), exclusions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--reference", type=Path, action="append", required=True)
    parser.add_argument("--fluidsynth", type=Path, required=True)
    parser.add_argument("--assets", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    # VGGish receives 16 kHz audio. Its optional fallback uses the same
    # polyphase resampler already used by this script on Windows.
    try:
        import resampy
    except ModuleNotFoundError:
        resampy = ModuleType("resampy")
        resampy.__spec__ = ModuleSpec("resampy", None)

        def resample(audio, input_rate, output_rate):
            ratio = Fraction(output_rate, input_rate)
            return resample_poly(audio, ratio.numerator, ratio.denominator)

        resampy.resample = resample
        sys.modules["resampy"] = resampy
    try:
        import soundfile
    except ModuleNotFoundError:
        soundfile = ModuleType("soundfile")
        soundfile.__spec__ = ModuleSpec("soundfile", None)

        def read_audio(path, **kwargs):
            rate, pcm = wavfile.read(path)
            return pcm.astype(np.float32) / 32768, rate

        soundfile.read = read_audio
        sys.modules["soundfile"] = soundfile
    torch.set_num_threads(4)
    torch.hub.set_dir(str(args.assets / "torchhub"))
    model = torch.hub.load(str(args.assets / "torchvggish-master"), "vggish",
                           source="local", postprocess=False)
    device = torch.device("cpu")
    model.embeddings = torch.nn.Sequential(*list(model.embeddings.children())[:-1])
    model = model.eval().to(device)
    model.device = device
    font = args.assets / "synth/usr/share/sounds/sf2/FluidR3_GM.sf2"
    refs = {}
    for folder in args.reference:
        refs[folder.name] = collect(folder, model, args.fluidsynth, font, device)
        print(f"Reference {folder.name}: {refs[folder.name][2]} rendered", flush=True)
    results = {"audio_seconds": 30, "sample_rate": 48000,
               "references": {k: {"n_audio": v[2], "excluded": v[3]} for k, v in refs.items()},
               "groups": {}}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    for folder in sorted(args.data.iterdir()):
        if not folder.is_dir():
            continue
        mel, vgg, count, excluded = collect(folder, model, args.fluidsynth, font, device)
        scores = {name: {"FAD": fad_score(ref_vgg, vgg), "FD_Mel": fad_score(ref_mel, mel)}
                  for name, (ref_mel, ref_vgg, _, _) in refs.items()}
        results["groups"][folder.name] = {"n_audio": count, "excluded": excluded, **scores}
        args.output.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
        print(folder.name, count, scores, flush=True)


if __name__ == "__main__":
    main()
