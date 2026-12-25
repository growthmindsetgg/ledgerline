"""Render the promo's voice lines with the local Kokoro-82M (Apache-2.0). Writes files only; never plays sound.

Run with voice-lab/venvs/kokoro (that folder is only read):
  python -B -I voice_render.py OUT_DIR VOICE[:SPEED] [VOICE[:SPEED] ...]
Writes OUT_DIR/VOICE/line_N.wav (24 kHz) and OUT_DIR/VOICE/tokens.json (word times and phonemes).
"""
import json, os, sys
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = "1"
LAB = Path(r"C:\Stella Product\voice-lab")
os.environ["HF_HOME"] = str(LAB / "hf")
import numpy as np
import soundfile as sf
import torch
from kokoro import KModel, KPipeline

MD = LAB / "models" / "kokoro"
# Kokoro reads [word](/phonemes/) as an exact pronunciation. American, then British.
SAY = {
    "Ledgerline": {"a": "lˈɛʤəɹlˌIn", "b": "lˈɛʤəlˌIn"},
    "Stellar": {"a": "stˈɛləɹ", "b": "stˈɛlə"},
    "testnet": {"a": "tˈɛstnˌɛt", "b": "tˈɛstnˌɛt"},
    "Olivia": {"a": "əlˈɪviə", "b": "əlˈɪviə"},
    "Ana's": {"a": "ˈɑnəz", "b": "ˈɑːnəz"},
    "Ana": {"a": "ˈɑnə", "b": "ˈɑːnə"},
}
# Same words as SCRIPT.md. Two spoken-only changes: "opens: two" is read as two sentences, to get the pause
# DIRECTION.md asks for, and "||" renders the two parts separately, so the name gets its own falling ending.
LINES = [
    "This payment is public. Anyone can see who paid, who was paid, and when. The amount is sealed.",
    "This is payroll in Ledgerline, on Stellar testnet.",
    "Olivia checks who gets paid, approves it, and sends two hundred and fifty test dollars.",
    "It lands in Ana's private balance, where she can read it in full.",
    "Ana claims lunch. The receipt is read for her, but fixed rules decide. This one passes, and is paid automatically. This one doesn't add up, so a person decides.",
    "Investing is different. Ana first moves money out of her private balance. From there, amounts are public. These are test assets, with simulated prices.",
    "Back to that first payment. On the chain, the amount is sealed. With the auditor's key, it opens. Two hundred and fifty. It matches the company's records.",
    "Ledgerline. || Everyone can see the payment. Not everyone can see the pay.",
]


def mark(text, lang):
    out = []
    for w in text.split(" "):
        core = w.rstrip(".,:")
        out.append(f"[{core}](/{SAY[core][lang]}/){w[len(core):]}" if core in SAY else w)
    return " ".join(out)


if __name__ == "__main__":
    out = Path(sys.argv[1])
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    torch.set_num_threads(2)
    model = KModel(repo_id="hexgrad/Kokoro-82M", config=str(MD / "config.json"), model=str(MD / "kokoro-v1_0.pth")).to(dev).eval()
    pipes = {}
    for spec in sys.argv[2:]:
        voice, _, sp = spec.partition(":")
        lang, speed = voice[0], float(sp or 1.0)
        if lang not in pipes:
            pipes[lang] = KPipeline(lang_code=lang, repo_id="hexgrad/Kokoro-82M", model=model)
        d = out / voice
        d.mkdir(parents=True, exist_ok=True)
        meta = []
        for i, text in enumerate(LINES, 1):
            torch.manual_seed(1234)
            wav, toks, ph, off = [], [], [], 0.0
            for part in text.split(" || "):
                for r in pipes[lang](mark(part, lang), voice=str(MD / "voices" / f"{voice}.pt"), speed=speed):
                    a = r.audio.cpu().numpy()
                    for t in r.tokens or []:
                        if t.start_ts is not None:
                            toks.append([t.text, round(off + t.start_ts, 3), round(off + t.end_ts, 3)])
                    wav.append(a); ph.append(r.phonemes); off += len(a) / 24000
            wav = np.concatenate(wav)
            sf.write(str(d / f"line_{i}.wav"), wav, 24000, subtype="FLOAT")
            meta.append(dict(line=i, text=text, speed=speed, phonemes=" ".join(ph), dur=round(len(wav) / 24000, 3), tokens=toks))
            print(voice, i, meta[-1]["dur"], meta[-1]["phonemes"], flush=True)
        (d / "tokens.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    print("device", dev)
