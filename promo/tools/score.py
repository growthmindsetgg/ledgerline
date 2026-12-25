"""Original score and interface sounds for the 75 s promo, all synthesised here from sines and shaped noise.
  python -B -I score.py PROMO_AUDIO_DIR      (needs numpy, scipy, soundfile)
Writes music.wav and sfx.wav (stems, before ducking) and adds the sound times to cues.json. Never plays anything.
120 BPM grid, D minor until the amount opens at 62.8 s, D major after it. Times follow DIRECTION.md."""
import json, sys
from pathlib import Path
import numpy as np
import soundfile as sf
from scipy import signal

A = Path(sys.argv[1])
SR, TOTAL = 48000, 75.0
N = int(SR * TOTAL)
rng = np.random.default_rng(75)
dry, wet, fx, fxwet = (np.zeros((N + 6 * SR, 2)) for _ in range(4))
NOTE = {n: i for i, n in enumerate(["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"])}
hz = lambda n: 440.0 * 2 ** ((NOTE[n[:-1]] + 12 * (int(n[-1]) + 1) - 69) / 12)
T = lambda d: np.arange(int(d * SR)) / SR


def filt(x, lo=None, hi=None, order=2):
    if lo:
        x = signal.sosfilt(signal.butter(order, lo, "high", fs=SR, output="sos"), x)
    if hi:
        x = signal.sosfilt(signal.butter(order, hi, "low", fs=SR, output="sos"), x)
    return x


def put(bus, send, x, at, gain=1.0, pan=0.0, rev=0.3):
    i = int(round(at * SR))
    st = np.outer(x * gain, [np.cos((pan + 1) * np.pi / 4) * 1.414, np.sin((pan + 1) * np.pi / 4) * 1.414])
    bus[i:i + len(st)] += st
    send[i:i + len(st)] += st * rev


def pluck(f, decay=1.1, bright=1.0):
    """Sine with a little triangle; upper partials die first, and a short filtered tap gives the wood."""
    t = T(decay * 3.2)
    x = np.zeros(len(t))
    for h, a in ((1, 1.0), (2, 0.10), (3, 0.11), (5, 0.035)):
        if f * h < 9000:
            x += a * (bright if h > 1 else 1) * np.sin(2 * np.pi * f * h * (1 + 0.0002 * h * h) * t) * np.exp(-t * h**0.8 / decay * 2.2)
    tap = filt(rng.standard_normal(len(t)), 500, 1800) * np.exp(-t / 0.007) * 0.10
    return (x * (1 - np.exp(-t / 0.0025)) + tap) * np.minimum(1, (t[-1] - t) / 0.05)


def pad(freqs, dur, att, rel):
    """Slow stereo bed of near-sines, slightly detuned between the two sides."""
    t = T(dur)
    e = np.sin(np.clip(t / att, 0, 1) * np.pi / 2) ** 2 * np.sin(np.clip((dur - t) / rel, 0, 1) * np.pi / 2) ** 2
    out = np.zeros((len(t), 2))
    for k, f in enumerate(freqs):
        for c, d in ((0, -0.0011), (1, 0.0011)):
            ph = rng.uniform(0, 6.28)
            v = 1 + 0.12 * np.sin(2 * np.pi * (0.09 + 0.023 * k) * t + ph)
            for h, a in ((1, 1.0), (2, 0.16), (3, 0.06)):
                out[:, c] += a * v * np.sin(2 * np.pi * f * h * (1 + d) * t + ph * h) / (1 + k * 0.15)
    return out * e[:, None] / len(freqs)


def put_pad(freqs, at, dur, gain, att, rel, rev=0.35):
    x = pad(freqs, dur, att, rel) * gain
    i = int(at * SR)
    dry[i:i + len(x)] += x
    wet[i:i + len(x)] += x * rev


def felt():
    t = T(0.45)
    f = 62 + 26 * np.exp(-t / 0.02)
    return (np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t / 0.10) * (1 - np.exp(-t / 0.004))
            + filt(rng.standard_normal(len(t)), 120, 500) * np.exp(-t / 0.03) * 0.25)


def tick(fc=3200, decay=0.004):
    t = T(0.05)
    return filt(rng.standard_normal(len(t)), fc * 0.7, fc * 1.4) * np.exp(-t / decay) * (1 - np.exp(-t / 0.0004))


def paper(d=0.09):
    t = T(d)
    return filt(rng.standard_normal(len(t)), 900, 3800) * np.sin(np.pi * t / d) ** 2 * (0.6 + 0.4 * np.sin(2 * np.pi * 55 * t))


def click():
    t = T(0.12)
    return (np.sin(2 * np.pi * 420 * t) * np.exp(-t / 0.012) * 0.6 + np.sin(2 * np.pi * 190 * t) * np.exp(-t / 0.022) * 0.7
            + filt(rng.standard_normal(len(t)), 1200, 3500) * np.exp(-t / 0.003) * 0.35) * (1 - np.exp(-t / 0.0008))


# ── music ──────────────────────────────────────────────────────────────────────────────────
# Drone: already sounding at 0, holds to the end card, resolves and fades there.
t = T(72.5)
swell = np.interp(t, [0, 8, 13, 42.8, 43.2, 54.4, 55.5, 61, 62.8, 68.5, 72.5], [0.55, 0.7, 0.8, 0.9, 0.7, 0.75, 0.6, 0.6, 1.0, 1.0, 0])
swell *= np.minimum(1, t / 0.05 + 0.3)
for f, a, w in ((73.42, 0.8, 0.0), (110.0, 0.28, 0.4), (146.83, 0.46, 0.6), (220.0, 0.15, 0.8)):  # the upper two carry it on small speakers
    for c in (0, 1):
        s = 1 if c else -1
        lfo = 1 + 0.10 * np.sin(2 * np.pi * (0.07 + f * 0.0003) * t + s * w)
        x = np.sin(2 * np.pi * f * (1 + s * w * 0.0007) * t + s * w) * a * lfo * swell * 0.11
        dry[:len(t), c] += x
        wet[:len(t), c] += x * 0.1

CH = {  # low note, then the notes that may be plucked, low to high
    "Dm": ["D3", "A3", "D4", "F4", "A4"], "Bb": ["Bb2", "F3", "D4", "F4", "Bb4"], "F": ["F3", "C4", "F4", "A4", "C5"],
    "Gm": ["G3", "D4", "G4", "Bb4", "D5"], "C": ["C3", "G3", "E4", "G4", "C5"], "A7": ["A2", "E3", "G4", "A4", "D5"],
    "D": ["D3", "A3", "D4", "Gb4", "A4"], "Bm": ["B2", "Gb3", "D4", "Gb4", "B4"], "G": ["G2", "D3", "B3", "D4", "B4"],
    "As": ["A2", "E3", "D4", "E4", "A4"], "Dend": ["D3", "A3", "D4", "Gb4", "A4", "D5", "Gb5"]}


def broken(ch, at, pattern, gain=0.10):
    for beat, k in pattern:
        n = CH[ch][k]
        g = gain * rng.uniform(0.85, 1.05) * (1.0 if beat == 0 else 0.8)
        put(dry, wet, pluck(hz(n), 1.25 if k < 2 else 1.0), at + beat * 0.5 + rng.uniform(0, 0.006), g, (k - 2) * 0.16, 0.42)


SPARSE = [(0, 0), (1, 2), (2.5, 3)]
WALK = [(0, 0), (1, 1), (2, 3), (3, 2)]
MOVE = [(0, 0), (1, 2), (1.5, 3), (2.5, 4), (3, 2)]
for at, ch, pat in [
    (9.0, "Dm", [(0, 0), (0.5, 1), (1, 2), (1.5, 3)]), (11.0, "Bb", SPARSE),
    (13, "Dm", WALK), (15, "Bb", WALK), (17, "Gm", SPARSE), (19, "F", [(0, 0), (1.5, 1), (2.5, 3)]), (21, "C", [(0, 0), (1, 2)]),
    (22.5, "Dm", [(0, 0), (1.5, 2), (2.5, 3)]), (24.5, "Bb", WALK), (26.5, "F", WALK), (28, "C", [(0, 1), (1, 2)]),
    (29, "Dm", MOVE), (31, "Bb", MOVE), (33, "F", MOVE), (35, "Gm", MOVE), (37, "F", [(0, 0), (1.5, 1), (2.5, 3), (3, 2)]),
    (39, "Bb", [(0, 0), (1, 1)]), (41, "A7", [(0, 0), (1.5, 2), (2.5, 1)]),
    (43.5, "Dm", [(0, 0), (3, 3)]), (46, "Gm", [(0, 0)]), (48.0, "Bb", [(0, 0), (2.5, 2)]), (50.5, "C", [(0, 0), (2, 2)]), (52.5, "A7", [(0, 0)]),
]:
    broken(ch, at, pat)
for at, ch, d in [(9, "Dm", 4.6), (13, "Dm", 2.6), (15, "Bb", 2.6), (17, "Gm", 2.6), (19, "F", 2.6), (21, "C", 2.1), (22.5, "Dm", 2.6), (24.5, "Bb", 2.6),
                  (26.5, "F", 2.1), (28, "C", 1.6), (29, "Dm", 2.6), (31, "Bb", 2.6), (33, "F", 2.6), (35, "Gm", 2.6), (37, "F", 2.6), (39, "Bb", 2.6),
                  (41, "A7", 2.1)]:
    put_pad([hz(n) for n in CH[ch][:4]], at - 0.1, d, 0.075, 0.6, 0.6)
# Pulse: every second beat from scene 3, every beat from scene 5, stops for "Investing is different."
for b in np.arange(13, 29, 1.0):
    put(dry, wet, felt(), b, 0.15, 0, 0.05)
for b in np.arange(29, 43, 0.5):
    put(dry, wet, felt(), b, 0.15 if b % 1 == 0 else 0.095, 0, 0.05)

# The lens: a slow swell on the open fifth, then D major and a build to the end card.
put_pad([146.83, 220.0, 293.66, 440.0], 60.6, 3.0, 0.20, 2.2, 0.7, 0.6)
put_pad([hz(n) for n in ("D3", "A3", "D4", "Gb4", "A4")], 62.75, 3.6, 0.21, 0.25, 1.2, 0.6)
put_pad([hz(n) for n in ("B2", "Gb3", "D4", "Gb4")], 65.4, 1.9, 0.18, 0.6, 0.6, 0.6)
put_pad([hz(n) for n in ("G2", "D3", "B3", "D4", "G4")], 66.7, 1.4, 0.20, 0.5, 0.4, 0.6)
put_pad([hz(n) for n in ("A2", "E3", "A3", "D4", "E4", "A4")], 67.6, 1.3, 0.24, 0.5, 0.35, 0.6)
put_pad([hz(n) for n in ("D3", "A3", "D4", "Gb4", "A4", "D5")], 68.45, 5.4, 0.26, 0.12, 4.6, 0.6)
for at, ch, pat in [(64.0, "D", [(0, 0), (1, 1), (2, 2)]), (65.5, "Bm", [(0, 0), (1.5, 1), (2, 2)]), (66.75, "G", [(0, 0), (0.5, 1), (1, 2), (1.5, 3)]),
                    (67.75, "As", [(0, 0), (0.5, 1), (1, 3)])]:
    broken(ch, at, pat, 0.115)
for j, n in enumerate(CH["Dend"]):  # the broken D major chord on the end card
    put(dry, wet, pluck(hz(n), 1.9), 68.5 + j * 0.125, 0.15 - j * 0.008, (j - 3) * 0.14, 0.55)
put(dry, wet, pluck(73.42, 2.0), 68.5, 0.16, 0, 0.2)
for at, n in ((70.0, "A3"), (70.5, "D4"), (71.0, "Gb4"), (71.5, "D5")):  # last notes, then only ring-out
    put(dry, wet, pluck(hz(n), 1.4), at, 0.085, 0, 0.6)

# ── interface sounds ───────────────────────────────────────────────────────────────────────
events = []


def ev(t, kind, scene, what, end=None):
    events.append(dict(time=round(t, 3), **({"end": round(end, 3)} if end else {}), kind=kind, scene=scene, what=what))


cues = json.loads((A / "cues.json").read_text(encoding="utf-8"))
word = {(s["scene"], s["word"], s["storyboard_time"]): s["time"] for s in cues["sync_words"]}


def closing(at, g):
    put(fx, fxwet, pluck(hz("A4"), 0.9), at, 0.14 * g, -0.1, 0.5)
    put(fx, fxwet, pluck(hz("D4"), 1.2), at + 0.22, 0.15 * g, 0.1, 0.5)
    put(fx, fxwet, paper(), at + 0.2, 0.08 * g, 0, 0.15)


def opening(at, g, rev=0.5):
    put(fx, fxwet, pluck(hz("D4"), 1.0), at, 0.14 * g, -0.1, rev)
    put(fx, fxwet, pluck(hz("A4"), 1.4), at + 0.22, 0.15 * g, 0.1, rev)


row_words = [(0.5, "hash prints"), (word[(1, "paid", 3.8)], "From prints"), (word[(1, "paid", 4.6)], "To prints"), (word[(1, "when", 5.9)], "When prints")]
for at, what in row_words:
    for k in range(7):
        put(fx, fxwet, tick(2600 + 200 * (k % 3)), at + k * 0.055 + rng.uniform(0, 0.008), 0.15 * rng.uniform(0.7, 1), -0.25 + 0.08 * k, 0.05)
    ev(at, "ticks", 1, what, at + 0.38)
c1 = word[(1, "sealed", 7.4)] + 0.04
closing(c1, 1.0); ev(c1, "closing", 1, "amount seals, on the word 'sealed' (storyboard said 7.4)")
ev(9.0, "chord", 2, "first plucked chord, D minor")
put(fx, fxwet, click(), 14.2, 0.26, 0, 0.08); ev(14.2, "click", 3, "Pay 1 person")
put(fx, fxwet, click(), 17.2, 0.28, 0, 0.08); put(fx, fxwet, pluck(73.42, 1.6), 17.2, 0.17, 0, 0.2); put(fx, fxwet, pluck(146.83, 1.4), 17.2, 0.08, 0, 0.3)
ev(17.2, "click", 3, "Pay 250.00 tUSDC, with a low D")
put(fx, fxwet, pluck(hz("F4"), 1.3), 19.0, 0.17, 0, 0.5); ev(19.0, "paid", 3, "run reads Paid, F pluck")
put(fx, fxwet, pluck(hz("A4"), 1.1, 0.6), 22.5, 0.13, -0.3, 0.5); ev(22.5, "arrive", 4, "spindle arrives, A pluck")
for k, at in enumerate((31.6, 32.15, 32.7, 33.2)):
    put(fx, fxwet, tick(2400 + 250 * k, 0.006), at, 0.26, 0.15, 0.08); ev(at, "tick", 5, f"form field {k + 1} fills")
put(fx, fxwet, pluck(hz("F4"), 1.3), 37.0, 0.17, 0, 0.5); ev(37.0, "paid", 5, "claim reads paid, same F pluck")
put(fx, fxwet, pluck(hz("A4"), 0.8, 0.5), 40.0, 0.10, -0.1, 0.4); put(fx, fxwet, pluck(hz("Bb4"), 0.9, 0.5), 40.3, 0.10, 0.1, 0.4)
ev(40.0, "mismatch", 5, "two quiet plucks a semitone apart, A then B-flat", 40.3)
opening(46.9, 0.62, 0.08); ev(46.9, "opening", 6, "withdrawn amount becomes public, dry and quiet")
put(fx, fxwet, click(), 52.8, 0.24, 0, 0.08); ev(52.8, "click", 6, "Buy")
ev(61.0, "swell", 7, "slow swell under the lens", 62.8)
opening(62.8, 1.35, 0.7); put(fx, fxwet, pluck(hz("D5"), 1.6, 0.6), 63.02, 0.06, 0.2, 0.7); put(fx, fxwet, pluck(146.83, 1.8), 62.8, 0.12, 0, 0.4)
ev(62.8, "opening", 7, "amount opens, chord turns to D major")
put(fx, fxwet, pluck(hz("Gb4"), 1.4), 65.8, 0.16, 0, 0.55); ev(65.8, "matches", 7, "F-sharp pluck")
ev(68.5, "chord", 8, "broken D major chord")
ev(71.0, "ring_out", 8, "last notes ring out, silence by the final frame", 74.9)
for at, sc in ((18.8, 3), (29.0, 5), (35.2, 5), (38.5, 5), (43.0, 6), (44.8, 6), (48.8, 6), (51.2, 6), (66.0, 7)):
    put(fx, fxwet, paper(0.07), at - 0.02, 0.09, 0, 0.1); ev(at, "cut", sc, "very light paper tap on the picture cut")

# ── room for the music only, made from shaped noise ────────────────────────────────────────
t = T(2.4)
ir = np.stack([filt(rng.standard_normal(len(t)), 220, 4200, 1) * np.exp(-t / 0.42) * (1 - np.exp(-t / 0.012)) for _ in range(2)], 1)
ir /= np.sqrt((ir**2).sum(0))
room = lambda b: np.stack([signal.fftconvolve(b[:, c], ir[:, c])[:len(b)] for c in (0, 1)], 1)
# Everything has stopped but the drone from 54.5: fade the earlier notes' tails quickly there. Silent by the last frame.
tt = np.arange(N) / SR
end = np.interp(tt, [0, 72.2, 74.85, 75], [1, 1, 0, 0]) ** 1.6
music = (dry + room(wet) * 0.9)[:N] * end[:, None]
effects = (fx + room(fxwet) * 0.9)[:N] * end[:, None]
music = np.stack([filt(music[:, c], 32, 9000) for c in (0, 1)], 1)
sf.write(A / "music.wav", music, SR, subtype="PCM_24")
sf.write(A / "sfx.wav", effects, SR, subtype="PCM_24")
cues["interface_sounds"] = sorted(events, key=lambda e: e["time"])
cues["music"] = dict(bpm=120, key="D minor, D major from 62.8", drone_from=0.0, pulse=[[13.0, 29.0, "every second beat"], [29.0, 43.0, "every beat"]],
                     build=[65.5, 68.5], silent_by=74.85)
(A / "cues.json").write_text(json.dumps(cues, indent=1, ensure_ascii=False), encoding="utf-8")
print("music peak", np.abs(music).max(), "sfx peak", np.abs(effects).max())
rms = lambda x: 20 * np.log10(np.sqrt(np.mean(x**2)) + 1e-9)
for a in range(0, 75, 3):
    print(f"{a:3d} music {rms(music[a*SR:(a+3)*SR]):6.1f}  sfx {rms(effects[a*SR:(a+3)*SR]):6.1f}")
