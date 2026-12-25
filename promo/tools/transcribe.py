"""Transcribe WAVs with the Whisper large-v3-turbo already in voice-lab (offline). Run with voice-lab/venvs/eval:
  python -B -I transcribe.py OUT.json a.wav [b.wav ...]"""
import json, os, sys, warnings
warnings.filterwarnings("ignore")
os.environ["HF_HUB_OFFLINE"] = "1"
import numpy as np
import soundfile as sf
import torch
from scipy.signal import resample_poly
from transformers import pipeline

asr = pipeline("automatic-speech-recognition", model=r"C:\Stella Product\voice-lab\models\whisper", dtype=torch.float16, device="cuda")
res = {}
for f in sys.argv[2:]:
    y, sr = sf.read(f, dtype="float32", always_2d=True)
    y = resample_poly(y.mean(axis=1), 16000, sr).astype(np.float32)
    r = asr({"raw": y, "sampling_rate": 16000}, generate_kwargs={"language": "en", "task": "transcribe"}, return_timestamps=True)
    res[f] = r["text"].strip()
    print(f[-28:], "|", res[f], flush=True)
json.dump(res, open(sys.argv[1], "w", encoding="utf-8"), indent=1)
