"""Cut the raw Kokoro lines at their own silences, place them on the 75 s timeline, clean and level them.
  python -B -I voice_track.py PROMO_AUDIO_DIR      (needs numpy, scipy, soundfile)
Reads raw/line_N.wav and raw/tokens.json. Writes line_N.wav, voice.wav and the voice part of cues.json."""
import json, sys
from pathlib import Path
import numpy as np
import soundfile as sf
from scipy import signal

A = Path(sys.argv[1])
SR, TOTAL = 48000, 75.0
SCENE_END = [9.0, 13.0, 22.5, 29.0, 43.0, 54.5, 68.5, 75.0]
LATEST = [8.3, 12.8, 20.6, 28.6, 42.6, 54.2, 67.4, 74.3]
# Per line, its phrases: (start on the timeline, first word of the phrase, caption; None joins the caption before)
PLAN = [
    [(0.50, "This", "This payment is public."), (2.45, "Anyone", "Anyone can see who paid, who was paid, and when."), (5.85, "The", "The amount is sealed.")],
    [(9.30, "This", "This is payroll in Ledgerline, on Stellar testnet.")],
    [(14.00, "Olivia", "Olivia checks who gets paid, approves it,"), (16.75, "and", "and sends 250 test dollars.")],
    [(22.90, "It", "It lands in Ana's private balance,"), (25.35, "where", "where she can read it in full.")],
    [(29.60, "Ana", "Ana claims lunch."), (31.40, "The", "The receipt is read for her, but fixed rules decide."),
     (35.50, "This", "This one passes, and is paid automatically."), (39.20, "This", "This one doesn't add up, so a person decides.")],
    [(43.40, "Investing", "Investing is different."), (45.20, "Ana", "Ana first moves money out of her private balance."),
     (48.60, "From", "From there, amounts are public."), (51.00, "These", "These are test assets, with simulated prices.")],
    [(54.90, "Back", "Back to that first payment."), (57.50, "On", "On the chain, the amount is sealed."),
     (61.40, "With", "With the auditor's key, it opens: 250."), (63.70, "Two", None), (65.50, "It", "It matches the company's records.")],
    [(68.90, "Ledgerline", "Ledgerline."), (70.30, "Everyone", "Everyone can see the payment."), (72.40, "Not", "Not everyone can see the pay.")],
]
SPOKEN = [
    "This payment is public. Anyone can see who paid, who was paid, and when. The amount is sealed.",
    "This is payroll in Ledgerline, on Stellar testnet.",
    "Olivia checks who gets paid, approves it, and sends two hundred and fifty test dollars.",
    "It lands in Ana's private balance, where she can read it in full.",
    "Ana claims lunch. The receipt is read for her, but fixed rules decide. This one passes, and is paid automatically. This one doesn't add up, so a person decides.",
    "Investing is different. Ana first moves money out of her private balance. From there, amounts are public. These are test assets, with simulated prices.",
    "Back to that first payment. On the chain, the amount is sealed. With the auditor's key, it opens: two hundred and fifty. It matches the company's records.",
    "Ledgerline. Everyone can see the payment. Not everyone can see the pay.",
]
# Words STORYBOARD.md ties a picture to: (line, word, nth time it occurs in the line, storyboard time)
SYNC = [(1, "paid", 1, 3.8), (1, "paid", 2, 4.6), (1, "when", 1, 5.9), (1, "sealed", 1, 7.4), (3, "approves", 1, 16.6), (4, "read", 1, 27.0),
        (5, "read", 1, 31.6), (5, "fixed", 1, 33.5), (5, "paid", 1, 37.0), (5, "doesn't", 1, 40.0), (5, "person", 1, 41.0), (6, "moves", 1, 46.4),
        (6, "public", 1, None), (7, "sealed", 1, None), (7, "opens", 1, 62.8), (7, "matches", 1, 65.8), (8, "Ledgerline", 1, 68.9)]


def envelope_db(y, sr, hop=0.005):
    h = int(hop * sr)
    e = np.sqrt(np.add.reduceat(y**2, np.arange(0, len(y), h)) / h)
    return 20 * np.log10(e / e.max() + 1e-9), hop


def compress(y, thr=-20.0, ratio=2.2, att=0.006, rel=0.12):
    h = 48
    e = np.sqrt(np.add.reduceat(y**2, np.arange(0, len(y), h)) / h)
    want = -np.maximum(0, 20 * np.log10(e + 1e-9) - thr) * (1 - 1 / ratio)
    g, cur = np.zeros(len(want)), 0.0
    ka, kr = 1 - np.exp(-0.001 / att), 1 - np.exp(-0.001 / rel)
    for i, w in enumerate(want):
        cur += (w - cur) * (ka if w < cur else kr)
        g[i] = cur
    return y * 10 ** (np.interp(np.arange(len(y)), np.arange(len(g)) * h + h / 2, g) / 20)


meta = json.loads((A / "raw" / "tokens.json").read_text(encoding="utf-8"))
highpass = signal.butter(2, 80, "high", fs=SR, output="sos")
smooth = signal.butter(1, 20, "low", fs=SR, output="sos")
track = np.zeros(int(TOTAL * SR))
lines, captions, sync = [], [], []
for i, m in enumerate(meta):
    y, sr = sf.read(A / "raw" / f"line_{i+1}.wav")
    y = signal.resample_poly(y, SR, sr)
    db, hop = envelope_db(y, SR)
    loud = db > -40
    toks, k, starts = m["tokens"], 0, []
    for _, w, _ in PLAN[i]:
        while toks[k][0] != w:
            k += 1
        starts.append(toks[k][1])
        k += 1
    # Cut inside the last silence before each phrase, late in it, so the previous word keeps its tail.
    cuts = [0.0]
    for s in starts[1:]:
        a, b = int((s - 0.45) / hop), int((s + 0.12) / hop)
        sm = np.convolve(db[a:b], np.ones(6) / 6, "same")
        quiet = np.flatnonzero(sm < -40)
        j = int(quiet[-1]) if len(quiet) else int(np.argmin(sm))
        run = j
        while run > 0 and sm[run - 1] < -40:
            run -= 1
        cuts.append((a + run + 0.75 * (j - run)) * hop)
    cuts.append(len(y) / SR)
    clean = signal.sosfiltfilt(highpass, y)
    segs = []
    for j, (at, _, cap) in enumerate(PLAN[i]):
        a, b = cuts[j], cuts[j + 1]
        first = int(a / hop)
        hits = np.flatnonzero(loud[first:int(b / hop)])
        on, off = (first + hits[0]) * hop, (first + hits[-1] + 1) * hop
        p, q = max(a, on - 0.04), min(b, off + 0.14)
        x = clean[int(p * SR):int(q * SR)].copy()
        f, r = int(0.008 * SR), min(int(0.05 * SR), len(x) // 4)
        x[:f] *= np.linspace(0, 1, f)
        x[-r:] *= np.cos(np.linspace(0, np.pi / 2, r)) ** 2
        env = signal.sosfilt(smooth, np.abs(x))
        x *= 0.1 / np.sqrt(np.mean(x[env > 0.15 * env.max()] ** 2))  # every phrase equally loud, small print included
        x = compress(x)
        s0 = int(round((at - (on - p)) * SR))
        track[s0:s0 + len(x)] += x
        segs.append(dict(start=round(at, 3), end=round(at + off - on, 3), src=on, cap=cap))
    s, e = segs[0]["start"], segs[-1]["end"]
    lines.append(dict(scene=i + 1, start=s, end=e, text=SPOKEN[i], length=round(e - s, 3), latest_voice_out=LATEST[i], scene_end=SCENE_END[i],
                      raw_length=m["dur"], speed=m["speed"], phrases=[[g["start"], g["end"]] for g in segs]))
    for g in segs:
        if g["cap"] is None:
            captions[-1]["end"] = g["end"]
        else:
            captions.append(dict(n=len(captions) + 1, scene=i + 1, start=g["start"], end=g["end"], text=g["cap"]))
    for ln, w, nth, board in SYNC:
        if ln == i + 1:
            t = [t for t in toks if t[0] == w][nth - 1]
            g = [g for g in segs if g["src"] <= t[1] + 0.08][-1]
            sync.append(dict(scene=ln, word=w, time=round(g["start"] + max(0, t[1] - g["src"]), 2), storyboard_time=board))
    assert e <= LATEST[i], f"line {i+1} ends {e}, latest {LATEST[i]}"
    print(i + 1, s, e, "len", round(e - s, 2), "gaps", [round(segs[j + 1]["start"] - segs[j]["end"], 2) for j in range(len(segs) - 1)])

track *= 0.7 / np.abs(track).max()
sf.write(A / "voice.wav", track, SR, subtype="PCM_24")
for l in lines:  # each file starts 0.04 s before the first sound
    sf.write(A / f"line_{l['scene']}.wav", track[int((l["start"] - 0.04) * SR):int((l["end"] + 0.14) * SR)], SR, subtype="PCM_24")
cues = dict(duration=TOTAL, fps=30, voice="bf_emma (Kokoro-82M)", line_file_lead_in=0.04, lines=lines, captions=captions, sync_words=sync)
(A / "cues.json").write_text(json.dumps(cues, indent=1, ensure_ascii=False), encoding="utf-8")
for x in sync:
    print(x)
for c in captions:
    print(c["n"], c["start"], c["end"], c["text"])
