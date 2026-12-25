"""Mix voice.wav, music.wav and sfx.wav into mix.wav: music ducked under the voice, -14 LUFS, true peak under -1 dBTP.
  python -B -I mix.py PROMO_AUDIO_DIR      (needs numpy, scipy, soundfile, pyloudnorm)
Writes files only. Also writes the per-line voice-to-music gap to levels.json."""
import json, sys
from pathlib import Path
import numpy as np
import pyloudnorm as pyln
import soundfile as sf
from scipy import signal
from scipy.ndimage import minimum_filter1d, uniform_filter1d

A = Path(sys.argv[1])
UNDER, LIFT, SFX_DB, TARGET, CEIL = 19.0, 4.0, 1.5, -14.0, -1.4
cues = json.loads((A / "cues.json").read_text(encoding="utf-8"))
voice, SR = sf.read(A / "voice.wav")
music, _ = sf.read(A / "music.wav")
sfx, _ = sf.read(A / "sfx.wav")
N = len(music)
voice = np.repeat(voice[:N, None], 2, 1)
meter = pyln.Meter(SR)
db = lambda g: 10 ** (g / 20)
tt = np.arange(N) / SR


def kweight(x):
    for f in meter._filters.values():
        x = np.stack([f.apply_filter(x[:, c]) for c in range(2)], 1)
    return x


def level(xk, a, b):
    s = xk[int(a * SR):int(b * SR)]
    return -0.691 + 10 * np.log10((s**2).mean(0).sum() + 1e-12)


phrases = [p for l in cues["lines"] for p in l["phrases"]]
vk, mk = kweight(voice), kweight(music)
v_lev = np.mean([level(vk, *p) for p in phrases])
m_lev = np.mean([level(mk, *p) for p in phrases])
base = v_lev - UNDER - m_lev
# Lift the music about 4 dB in gaps longer than a second, and after the last word.
pts = [(0.0, 0.0)]
edges = [0.0] + [x for p in phrases for x in p] + [75.0]
for a, b in zip(edges[0::2], edges[1::2]):
    if b - a > 1.0:
        up = LIFT if a > 0 else 0
        pts += [(a + 0.05, 0.0), (min(a + 0.55, (a + b) / 2), up), (max(b - 0.40, (a + b) / 2 + 0.01), up), (b - 0.05 if b < 75 else 75.0, 0.0 if b < 75 else up)]
duck = np.interp(tt, *zip(*pts))
# DIRECTION.md: music 18 to 20 dB under the voice. Hold every phrase, the build included, to at least 18.
for l in cues["lines"]:
    for a, b in l["phrases"]:
        over = level(mk, a, b) + base - (v_lev - 18.0)
        if over > 0:
            duck -= over * np.interp(tt, [a - 0.35, a, b, b + 0.35], [0, 1, 1, 0])
music_m = music * db(base + duck)[:, None]
sfx_m = sfx * db(base + SFX_DB)


def limit(x, ceil):
    """Look-ahead limiter working on the 4x oversampled peak, so it holds true peak."""
    up = np.abs(signal.resample_poly(x, 4, 1, axis=0)).max(1)
    pk = up[: len(x) * 4].reshape(-1, 4).max(1)
    need = np.minimum(1, db(ceil) / np.maximum(pk, 1e-9))
    w = int(0.004 * SR)
    g = uniform_filter1d(minimum_filter1d(need, 2 * w + 1), w)
    slow = signal.lfilter([1 - np.exp(-1 / (0.06 * SR))], [1, -np.exp(-1 / (0.06 * SR))], g - 1) + 1
    return x * np.minimum(g, uniform_filter1d(minimum_filter1d(slow, w), w))[:, None]


bed = voice + music_m + sfx_m
gain = TARGET - meter.integrated_loudness(bed)
for _ in range(5):
    out = limit(bed * db(gain), CEIL)
    now = meter.integrated_loudness(out)
    gain += TARGET - now
out[-1] = 0
sf.write(A / "mix.wav", out, SR, subtype="PCM_24")

rows = []
xk = kweight(sfx_m)
for l in cues["lines"]:
    g = [level(vk, a, b) - level(kweight(music_m), a, b) for a, b in l["phrases"]]
    rows.append(dict(scene=l["scene"], voice_lufs=round(float(np.mean([level(vk, a, b) for a, b in l["phrases"]]) + gain), 1),
                     voice_over_music_db=round(float(np.mean(g)), 1), lowest_phrase_db=round(float(min(g)), 1)))
    print(rows[-1])
nearest = []
for e in cues["interface_sounds"]:
    a = e["time"]
    s, m = level(xk, a, a + 0.4), level(kweight(music_m[int(max(0, a - 0.5) * SR):int((a + 1) * SR)]), 0, 1.4)
    nearest.append((a, e["kind"], round(float(s - m), 1)))
print("sound level minus music level:", nearest)
print("gain", round(float(gain), 2), "lufs", round(float(now), 2), "samples", len(out), "peak dBFS", round(float(20 * np.log10(np.abs(out).max())), 2), "last 0.1 s peak", np.abs(out[-4800:]).max())
(A / "levels.json").write_text(json.dumps(rows, indent=1), encoding="utf-8")
