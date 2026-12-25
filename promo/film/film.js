/*
 * The Ledgerline film. Everything is drawn on one canvas from the frame number alone: seek(frame) for 0..2249.
 * No timers, no transitions, no network beyond render.mjs on 127.0.0.1. Times, crops and words are in film.config.json;
 * captions and every moment tied to the sound come from promo/audio/cues.json.
 */
const W = 1920;
const H = 1080;
const query = new URLSearchParams(location.search);
const S = Number(query.get("scale") ?? 1);

const COL = {
  stage: "#0b0c0f", sheet: "#121318", card: "#16181d", lift: "#23262e",
  ink: "#edeef2", soft: "#a3a8b4", faint: "#808694",
  rule: "rgba(255,255,255,0.08)", edge: "rgba(255,255,255,0.14)", engrave: "rgba(255,255,255,0.30)", engraveStrong: "rgba(255,255,255,0.52)",
  violet: "#9a8cff", yellow: "#fdda24", ok: "#5bd69a", warn: "#f5b544",
};
const STYLE = {
  headline: { size: 72, lh: 76, weight: 500, track: -0.045 },
  side: { size: 48, lh: 54, weight: 500, track: -0.035 },
  row: { size: 40, lh: 56, weight: 400, track: 0 },
  label: { size: 26, lh: 34, weight: 400, track: 0, color: COL.soft },
  caption: { size: 36, lh: 46, weight: 500, track: -0.01 },
};

/* ---------- Small maths ---------- */

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const mix = (a, b, p) => a + (b - a) * p;
const range = (n) => Array.from({ length: n }, (_, i) => i);
/** cubic-bezier(x1, y1, x2, y2), solved by bisection so it needs no state. */
const bezier = (x1, y1, x2, y2) => (x) => {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const at = (a, b, u) => 3 * (1 - u) ** 2 * u * a + 3 * (1 - u) * u * u * b + u ** 3;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 30; i++) {
    const m = (lo + hi) / 2;
    if (at(x1, x2, m) < x) lo = m;
    else hi = m;
  }
  return at(y1, y2, (lo + hi) / 2);
};
const arrive = bezier(0.2, 0.8, 0.2, 1);
const leave = bezier(0.4, 0, 1, 1);
const glide = bezier(0.4, 0, 0.2, 1); // the long travels only: scene 2, Ana's page, the end card
const through = bezier(0.35, 0, 0.7, 0.7); // starts softly and does not slow down at the end
/** Eased progress of something that starts at `a` and lasts `d` seconds. */
const go = (t, a, d, ease = arrive) => (d <= 0 ? (t >= a ? 1 : 0) : ease(clamp((t - a) / d)));
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const mixColor = (a, b, p) => {
  const [x, y] = [rgb(a), rgb(b)];
  return `rgb(${x.map((v, i) => Math.round(mix(v, y[i], p))).join(",")})`;
};
const mixRect = (a, b, p) => ({ x: mix(a.x, b.x, p), y: mix(a.y, b.y, p), w: mix(a.w, b.w, p), h: mix(a.h, b.h, p) });

/* ---------- Inputs ---------- */

const getJson = async (url) => {
  const r = await fetch(url);
  return r.ok ? r.json() : null;
};
const [CFG, CLIPS, HERO, CUES] = await Promise.all([
  getJson("film.config.json"), getJson("/data/clips.json"), getJson("/data/hero.json"), getJson("/data/cues.json"),
]);
for (const [family, file] of [["Geist", "geist-latin-wght-normal.woff2"], ["Geist Mono", "geist-mono-latin-wght-normal.woff2"]]) {
  const face = new FontFace(family, `url(fonts/${file})`, { weight: "100 900" });
  document.fonts.add(await face.load());
}
const FPS = CFG.fps;
const END = CFG.frames / FPS;

/* ---------- Voice and sound cues ---------- */

const plain = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
if (!CUES) throw new Error("promo/audio/cues.json is missing");
/** The sound or the spoken word an event is tied to: the nth of its kind in its scene. */
const cueOf = (e) => {
  const list = e.sound ? CUES.interface_sounds.filter((s) => s.kind === e.sound)
    : e.word ? CUES.sync_words.filter((w) => plain(w.word) === plain(e.word)) : [];
  return list.filter((c) => c.scene === e.scene)[(e.nth ?? 1) - 1];
};
const EVENTS = Object.fromEntries(Object.entries(CFG.events).map(([name, e]) => {
  const cue = cueOf(e);
  if (!cue && (e.sound || e.word)) throw new Error(`cues.json has nothing for "${name}"`);
  return [name, cue?.time ?? e.at];
}));
/** How long an event's sound lasts. */
const lasts = (name) => {
  const { time, end } = cueOf(CFG.events[name]);
  return end - time;
};
/** 'sealed+0.6', 'sealed' or 12.5, in film seconds. */
const T = (v) => {
  if (typeof v === "number") return v;
  const m = /^([a-zA-Z]\w*)\s*(?:([+-])\s*([\d.]+))?$/.exec(v);
  if (!m || !(m[1] in EVENTS)) throw new Error(`Unknown time: ${v}`);
  return EVENTS[m[1]] + (m[3] ? Number(m[3]) * (m[2] === "-" ? -1 : 1) : 0);
};
/** Captions: words and times from cues.json only. The .srt is written from this same list. */
const CAPTIONS = CUES.captions.flatMap((c, i, all) => {
  const split = CFG.captionSplits.find((s) => s.parts.map((p) => p.text).join(" ") === c.text);
  if (split) return split.parts.map((p) => ({ text: p.text, from: p.from, to: split.to, line: c.text }));
  const readable = c.start + Math.max(CFG.captionMin, c.text.length / CFG.captionRate);
  return [{ text: c.text, from: c.start, to: Math.max(c.end, Math.min(readable, (all[i + 1]?.start ?? END) - 0.1)), line: c.text }];
});
if (CAPTIONS.length !== CUES.captions.length + CFG.captionSplits.reduce((n, s) => n + s.parts.length - 1, 0)) throw new Error("captionSplits no longer match cues.json");

/* ---------- Canvas helpers ---------- */

const stage = document.getElementById("stage");
stage.width = W * S;
stage.height = H * S;
const main = stage.getContext("2d", { willReadFrequently: true, alpha: false });

const layers = new Map();
/** A reusable off-screen layer of w x h stage pixels at `density` times the output size, cleared and ready to draw on. */
function layer(name, w, h, density = 1) {
  let l = layers.get(name);
  if (!l) {
    const c = document.createElement("canvas");
    c.width = Math.ceil(w * S * density);
    c.height = Math.ceil(h * S * density);
    l = { c, w, h, g: c.getContext("2d", { willReadFrequently: true }) };
    layers.set(name, l);
  }
  l.g.setTransform(1, 0, 0, 1, 0, 0);
  l.g.globalAlpha = 1;
  l.g.globalCompositeOperation = "source-over";
  l.g.clearRect(0, 0, l.c.width, l.c.height);
  l.g.setTransform(S * density, 0, 0, S * density, 0, 0);
  return l;
}
const withAlpha = (g, a, draw) => {
  if (a <= 0.001) return;
  g.save();
  g.globalAlpha *= clamp(a);
  draw();
  g.restore();
};
const box = (g, x, y, w, h, r) => {
  g.beginPath();
  g.roundRect(x, y, Math.max(0, w), Math.max(0, h), Math.max(0, Math.min(r, w / 2, h / 2)));
};
function setFont(g, { size, weight = 400, track = 0, mono = false }) {
  g.font = `${weight} ${size}px "${mono ? "Geist Mono" : "Geist"}"`;
  g.letterSpacing = `${track * size}px`;
  g.textRendering = "geometricPrecision";
  g.textBaseline = "alphabetic";
  g.textAlign = "left";
}
/** Baseline of a line of text whose line box starts at `top`. */
function baseline(g, top, lh) {
  const m = g.measureText("Hg");
  return top + (lh - (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent)) / 2 + m.fontBoundingBoxAscent;
}
/** One line of text in a line box at (x, top). `s` may hold runs such as "[ok|paid]". Returns its width. */
function text(g, s, x, top, style, { align = "left", color = style.color ?? COL.ink } = {}) {
  setFont(g, style);
  const runs = s.split(/(\[\w+\|[^\]]*\])/).filter(Boolean).map((part) => {
    const m = /^\[(\w+)\|([^\]]*)\]$/.exec(part);
    return m ? { s: m[2], c: COL[m[1]] } : { s: part, c: color };
  });
  const width = runs.reduce((w, r) => w + g.measureText(r.s).width, 0) - (style.track ?? 0) * style.size;
  let at = align === "right" ? x - width : align === "center" ? x - width / 2 : x;
  const y = baseline(g, top, style.lh ?? style.size * 1.2);
  for (const r of runs) {
    g.fillStyle = r.c;
    g.fillText(r.s, at, y);
    at += g.measureText(r.s).width;
  }
  return width;
}
/** In over 400 ms with a 12 px rise, out over 200 ms. */
const inOut = (t, from, to, { still = false, cutOut = false } = {}) => {
  const p = still ? 1 : go(t, from, 0.4);
  const out = cutOut ? (t >= to - 1e-6 ? 1 : 0) : go(t, to - 0.2, 0.2, leave);
  return { a: t < from - 1e-6 ? 0 : p * (1 - out), dy: 12 * (1 - p) };
};

/* ---------- The graphic language: braid, spindle ---------- */

/** Fine lines twisted into one thread. `amp(x)` is its half height at x. */
function braid(g, x0, x1, y, amp, { phase = 0, strands = 5, color = COL.engrave, width = 1.4, wave = 34 } = {}) {
  if (x1 - x0 < 2) return;
  g.save();
  g.strokeStyle = color;
  g.lineWidth = width;
  for (let k = 0; k < strands; k++) {
    g.beginPath();
    for (let x = x0; ; x = Math.min(x1, x + 4)) {
      const yy = y + amp(x) * Math.sin(x / wave + (k / strands) * Math.PI * 2 + phase);
      if (x === x0) g.moveTo(x, yy);
      else g.lineTo(x, yy);
      if (x >= x1) break;
    }
    g.stroke();
  }
  g.restore();
}

const SPINDLE = { half: 132, height: 40 };
/** How much a braid closes up at distance d from a spindle's centre: 0 under the knot, 1 away from it. */
const pinch = (d, size = 1) => {
  const u = clamp((Math.abs(d) - SPINDLE.half * size * 0.86) / (SPINDLE.half * size * 0.9));
  return u * u * (3 - 2 * u);
};
/** The violet knot on the braid: a sealed amount. `open` 0..1 draws it out into a flat line. */
function spindle(g, cx, cy, { size = 1, color = COL.violet, phase = 0, open = 0, back = null } = {}) {
  const half = SPINDLE.half * size * (1 + open * 0.35);
  const high = SPINDLE.height * size * (1 - open);
  const env = (u) => Math.cos((u * Math.PI) / 2) ** 1.25;
  g.save();
  if (back) {
    g.fillStyle = back;
    g.beginPath();
    for (let i = 0; i <= 60; i++) g.lineTo(cx + (i / 30 - 1) * half, cy - high * env(i / 30 - 1));
    for (let i = 60; i >= 0; i--) g.lineTo(cx + (i / 30 - 1) * half, cy + high * env(i / 30 - 1));
    g.fill();
  }
  g.strokeStyle = color;
  g.lineJoin = "round";
  const strands = 9;
  for (let k = 0; k < strands; k++) {
    g.lineWidth = Math.max(1.1, 1.7 * Math.sqrt(size));
    g.beginPath();
    for (let i = 0; i <= 88; i++) {
      const u = i / 44 - 1;
      const y = cy + high * env(u) * Math.sin(u * 5.4 + (k / strands) * Math.PI * 2 + phase);
      if (i) g.lineTo(cx + u * half, y);
      else g.moveTo(cx + u * half, y);
    }
    g.stroke();
  }
  g.restore();
}

/* ---------- The sealed capsule ---------- */

function lock(g, x, y, size, color, shut = 1) {
  const k = size / 16;
  g.save();
  g.translate(x, y);
  g.scale(k, k);
  g.strokeStyle = color;
  g.lineWidth = 1.6;
  g.lineCap = "butt";
  g.beginPath();
  g.roundRect(3, 7, 10, 7, 1.6);
  g.stroke();
  const up = (1 - shut) * 2.4;
  g.beginPath();
  g.moveTo(5.5, 7 - (shut < 1 ? up : 0));
  g.lineTo(5.5, 5 - up);
  g.arc(8, 5 - up, 2.5, Math.PI, 0);
  g.lineTo(10.5, 7 - up);
  g.stroke();
  g.restore();
}

const CAP = { w: 288, h: 60 };
/** Lock, four dots, tUSDC. `p` closes it from left to right. Drawn at (x, y) with its left middle there; `k` scales it. */
function capsule(g, x, y, k = 1, p = 1) {
  g.save();
  g.translate(x, y - (CAP.h * k) / 2);
  g.scale(k, k);
  const edge = mix(0, CAP.w, p);
  // The blanks it closes over: never a figure.
  if (p < 1) {
    g.save();
    g.beginPath();
    g.rect(edge, 0, CAP.w, CAP.h);
    g.clip();
    g.fillStyle = "rgba(255,255,255,0.13)";
    for (let i = 0; i < 4; i++) {
      box(g, 4 + i * 70, 22, 56, 16, 8);
      g.fill();
    }
    g.restore();
  }
  if (p > 0) {
    const w = Math.max(CAP.h * 0.6, edge);
    withAlpha(g, clamp(p * 6), () => {
      box(g, 0, 0, w, CAP.h, CAP.h / 2);
      g.save();
      g.clip();
      g.fillStyle = COL.sheet;
      g.fillRect(0, 0, CAP.w, CAP.h);
      g.fillStyle = "rgba(154,140,255,0.13)";
      g.fillRect(0, 0, CAP.w, CAP.h);
      lock(g, 22, 15, 29, COL.violet, clamp((p - 0.72) / 0.28));
      g.fillStyle = COL.violet;
      for (let i = 0; i < 4; i++) {
        g.beginPath();
        g.arc(76 + i * 19, 31, 5.2, 0, 7);
        g.fill();
      }
      text(g, "tUSDC", 158, 0, { size: 34, lh: CAP.h, weight: 500 }, { color: COL.violet });
      g.restore();
      box(g, 0.75, 0.75, w - 1.5, CAP.h - 1.5, CAP.h / 2);
      g.strokeStyle = "rgba(154,140,255,0.55)";
      g.lineWidth = 1.5;
      g.stroke();
    });
  }
  g.restore();
}

/* ---------- The public record ---------- */

const REC = { x: 480, y: 250, w: 960, head: 98, row: 102, h: 98 + 8 + 4 * 102 + 14, valueX: 300 };
const shorten = (s, ok) => (ok.test(s ?? "") ? `${s.slice(0, 4)}…${s.slice(-4)}` : null);
const heroTime = () => {
  const d = HERO?.timeUtc ? new Date(HERO.timeUtc) : null;
  return d && !Number.isNaN(d.getTime()) ? `${d.toISOString().slice(0, 16).replace("T", " ")} UTC` : null;
};
/** Only real values reach the record; anything missing or malformed says so. */
const PAYMENT = {
  hash: shorten(HERO?.hash, /^[0-9a-f]{64}$/i),
  from: shorten(HERO?.from, /^[GCM][A-Z2-7]{55,}$/),
  to: shorten(HERO?.to, /^[GCM][A-Z2-7]{55,}$/),
  when: heroTime(),
};

/** A value printing from left to right, one character after another. */
function printed(g, value, x, top, style, p) {
  const s = value ?? CFG.record.placeholder;
  const color = value ? COL.ink : COL.faint;
  setFont(g, style);
  const y = baseline(g, top, style.lh);
  const step = g.measureText("0").width;
  g.fillStyle = color;
  [...s].forEach((ch, i) => {
    const a = clamp(p * (s.length + 3) - i, 0, 3) / 3;
    withAlpha(g, a, () => g.fillText(ch, x + i * step, y));
  });
}

/** The record, at stage pixels with its own top left at 0,0. `flat` folds it down to its bottom line, `drop` opens it from its top line. */
function drawRecord(g, { hash = 1, from = 1, to = 1, when = 1, blanks = 1, seal = 1, content = 1, flat = 0, unfold = 1 } = {}) {
  const top = REC.h * flat;
  const bottom = mix(0.75, REC.h, unfold);
  const h = Math.max(1.5, bottom - top);
  box(g, 0, top, REC.w, h, 16 * Math.min(1, h / 60));
  g.fillStyle = COL.sheet;
  if (h > 3) g.fill();
  box(g, 0.75, top + 0.75, REC.w - 1.5, Math.max(0, h - 1.5), 15 * Math.min(1, h / 60));
  g.strokeStyle = `rgba(255,255,255,${mix(0.14, 0.5, Math.max(flat, 1 - unfold))})`;
  g.lineWidth = 1.5;
  g.stroke();
  withAlpha(g, content, () => {
    g.save();
    g.beginPath();
    g.rect(0, top, REC.w, h);
    g.clip();
    const mono = { ...STYLE.row, mono: true };
    const rowTop = (i) => REC.head + 8 + i * REC.row;
    const inRow = (REC.row - STYLE.row.lh) / 2;
    text(g, "Transaction", 48, (REC.head - 56) / 2 + 2, STYLE.row, { color: COL.soft });
    printed(g, PAYMENT.hash, REC.valueX, (REC.head - 56) / 2 + 2, mono, hash);
    // One thread under the heading: a payment.
    braid(g, 48, REC.w - 48, REC.head + 4, (x) => 5 * clamp(Math.min(x - 48, REC.w - 48 - x) / 60), { wave: 11, width: 1.1, strands: 4, color: "rgba(255,255,255,0.34)" });
    ["From", "To", "When", "Amount"].forEach((label, i) => {
      if (i) {
        g.fillStyle = COL.rule;
        g.fillRect(48, rowTop(i), REC.w - 96, 1);
      }
      text(g, label, 48, rowTop(i) + inRow, STYLE.row, { color: COL.soft });
    });
    printed(g, PAYMENT.from, REC.valueX, rowTop(0) + inRow, mono, from);
    printed(g, PAYMENT.to, REC.valueX, rowTop(1) + inRow, mono, to);
    printed(g, PAYMENT.when, REC.valueX, rowTop(2) + inRow, mono, when);
    withAlpha(g, blanks, () => capsule(g, REC.valueX, rowTop(3) + REC.row / 2, 1, seal));
    g.restore();
  });
}
/** Draws the record through a double-density layer, so the slow push never makes the type shimmer and both scenes match. */
function placeRecord(state, scale = 1, about = [960, 540]) {
  const pad = 20;
  const l = layer("record", REC.w + pad * 2, REC.h + pad * 2 + 90, 2);
  l.g.translate(pad, pad);
  drawRecord(l.g, state);
  if (state.label) withAlpha(l.g, state.label, () => text(l.g, CFG.texts.find((x) => x.withRecord).lines[0], 0, CFG.texts.find((x) => x.withRecord).y - REC.y, STYLE.label));
  main.save();
  main.imageSmoothingQuality = "high";
  main.translate(about[0], about[1]);
  main.scale(scale, scale);
  main.translate(-about[0], -about[1]);
  main.drawImage(l.c, REC.x - pad, REC.y - pad, l.w, l.h);
  main.restore();
}

/* ---------- App plates ---------- */

const APP = { w: 1440, h: 810 };
const bitmaps = new Map();
let wanted = new Set();
/** The decoded footage frame, or null after asking for it: seek() loads what was asked for and draws again. */
function footage(shot, seconds) {
  const clip = CLIPS[shot];
  if (!clip?.file) return null;
  const n = Math.round(clamp(seconds, 0, Math.max(0, clip.duration - 1.5 / FPS)) * FPS);
  const key = `/clip/${shot}/${n}`;
  if (!bitmaps.has(key)) wanted.add(key);
  return bitmaps.get(key) ?? null;
}
/** A named moment of a clip, in clip seconds: the end of a typed text or a click, by its label, or a mark. */
function moment(shot, name) {
  const { typing = [], clicks = [], marks = [] } = CLIPS[shot] ?? {};
  const list = [...typing.map((x) => ({ ...x, t: x.until })), ...clicks, ...marks];
  const hit = list.find((c) => plain(c.label ?? c.name) === plain(name)) ?? list.find((c) => plain(c.label ?? c.name).startsWith(plain(name)));
  return hit ?? null;
}
const boxOf = (b) => ({ ...b, ...(CLIPS[b.shot]?.boxes?.[b.name] ?? {}) });

function clipTime(seg, t) {
  const m = seg.sync && !seg.useIn ? moment(seg.shot, seg.sync.event) : null;
  return m ? m.t + (t - T(seg.sync.at)) : seg.in + (t - T(seg.from));
}
function cropAt(seg, t, rect) {
  let c = CFG.crops[seg.crop];
  for (const m of seg.moves ?? []) {
    const p = go(t, T(m.at), m.dur, m.ease === "glide" ? glide : arrive);
    const b = CFG.crops[m.crop];
    c = { x: mix(c.x, b.x, p), y: mix(c.y, b.y, p), w: mix(c.w, b.w, p) };
  }
  const h = Math.min(APP.h, (c.w * rect.h) / rect.w);
  return { x: clamp(c.x, 0, APP.w - c.w), y: clamp(c.y, 0, APP.h - h), w: c.w, h };
}
function rectAt(plate, t) {
  let r = null;
  for (const l of plate.layout) {
    const p = r ? go(t, T(l.at), l.dur ?? 0) : 1;
    r = r ? mixRect(r, CFG.layouts[l.to], p) : CFG.layouts[l.to];
  }
  return r;
}
const segmentAt = (plate, t) => plate.segments.findLastIndex((s) => t >= T(s.from) - 1e-6);
/** The part of a plate that shows the app: all of it, or what is above its strip. */
const viewOf = (plate, rect) => (plate.strip ? { ...rect, h: rect.h - plate.strip.h } : rect);

function drawSource(g, seg, t, rect) {
  const crop = cropAt(seg, t, rect);
  const k = rect.w / crop.w;
  const img = footage(seg.shot, clipTime(seg, t));
  if (img) {
    const px = img.width / APP.w;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    g.drawImage(img, crop.x * px, crop.y * px, crop.w * px, crop.h * px, rect.x, rect.y, rect.w, rect.h);
    return;
  }
  // No footage yet: a plain panel that says so, with a quiet grid in app coordinates so crops can be judged.
  g.fillStyle = COL.sheet;
  g.fillRect(rect.x, rect.y, rect.w, rect.h);
  g.strokeStyle = "rgba(255,255,255,0.045)";
  g.lineWidth = 1;
  g.beginPath();
  for (let x = 0; x <= APP.w; x += 90) {
    g.moveTo(rect.x + (x - crop.x) * k, rect.y);
    g.lineTo(rect.x + (x - crop.x) * k, rect.y + rect.h);
  }
  for (let y = 0; y <= APP.h; y += 90) {
    g.moveTo(rect.x, rect.y + (y - crop.y) * k);
    g.lineTo(rect.x + rect.w, rect.y + (y - crop.y) * k);
  }
  g.stroke();
  const mid = rect.y + rect.h / 2;
  text(g, seg.shot, rect.x + rect.w / 2, mid - 62, STYLE.headline, { align: "center", color: COL.soft });
  text(g, "Placeholder: footage to be filmed", rect.x + rect.w / 2, mid + 22, STYLE.label, { align: "center", color: COL.faint });
}

/** Where an app point is on the stage right now. */
function onStage(plate, t, pt, rect = viewOf(plate, rectAt(plate, t))) {
  const seg = plate.segments[Math.max(0, segmentAt(plate, t))];
  const c = cropAt(seg, t, rect);
  const k = rect.w / c.w;
  return { x: rect.x + (pt.x - c.x) * k, y: rect.y + (pt.y - c.y) * k, k };
}

/** The inside of a plate at time t: the footage, a dissolve or slide from the shot before, and the spotlight. */
function plateContent(g, plate, t, rect) {
  const i = segmentAt(plate, t);
  if (i < 0) return;
  const seg = plate.segments[i];
  const before = plate.segments[i - 1];
  if (seg.enter === "slideUp" && t < T(seg.from) + seg.dur) {
    const p = go(t, T(seg.from), seg.dur);
    drawSource(g, before, t, { ...rect, y: rect.y - rect.h * p });
    drawSource(g, seg, t, { ...rect, y: rect.y + rect.h * (1 - p) });
  } else if (seg.dissolve && t < T(seg.from) + seg.dissolve) {
    drawSource(g, before, t, rect);
    withAlpha(g, (t - T(seg.from)) / seg.dissolve, () => drawSource(g, seg, t, rect));
  } else {
    drawSource(g, seg, t, rect);
  }
  const spot = plate.spotlight;
  if (spot && t > T(spot.at)) {
    g.save();
    g.beginPath();
    g.rect(rect.x, rect.y, rect.w, rect.h);
    for (const b of spot.boxes.map(boxOf)) {
      const p = onStage(plate, t, b, rect);
      // A table row is lit across the whole plate, so its own end leaves no edge in a close crop.
      if (spot.across) g.rect(rect.x, p.y, rect.w, b.h * p.k);
      else g.roundRect(p.x, p.y, b.w * p.k, b.h * p.k, 10);
    }
    g.globalAlpha = (1 - spot.level) * go(t, T(spot.at), T(spot.until) - T(spot.at), glide);
    g.fillStyle = COL.stage;
    g.fill("evenodd");
    g.restore();
  }
}

/** Traces the plate's outline from the middle of its right edge, both ways round, to the middle of its left edge. */
function outlineFrom(g, r, y, p) {
  const len = r.w + r.h;
  g.save();
  g.lineWidth = 1.5;
  g.strokeStyle = "rgba(255,255,255,0.5)";
  for (const dir of [-1, 1]) {
    const edge = dir < 0 ? r.y : r.y + r.h;
    g.beginPath();
    g.moveTo(r.x + r.w, y);
    g.arcTo(r.x + r.w, edge, r.x, edge, 16);
    g.arcTo(r.x, edge, r.x, y, 16);
    g.lineTo(r.x, y);
    const side = Math.abs(edge - y) * 2 + r.w;
    g.setLineDash([side * p, len * 4]);
    g.stroke();
  }
  g.restore();
}

/** The plain words at the foot of scene 6's plate: below the app, so they never cover it. */
function plateStrip(g, strip, view) {
  const y = view.y + view.h;
  g.fillStyle = COL.card;
  g.fillRect(view.x, y, view.w, strip.h);
  g.fillStyle = COL.edge;
  g.fillRect(view.x, y, view.w, 1);
  const style = { size: 30, lh: strip.h, weight: 500, track: -0.01 };
  const w = text(g, strip.strong, view.x + 36, y, style);
  text(g, strip.rest, view.x + 36 + w + 14, y, { ...style, weight: 400 }, { color: COL.soft });
}

function drawPlate(g, plate, t, { alpha = 1, dy = 0 } = {}) {
  const rect = { ...rectAt(plate, t) };
  rect.y += dy;
  const shown = plate.contentIn ? go(t, T(plate.contentIn.at), plate.contentIn.dur) : 1;
  withAlpha(g, alpha * shown, () => {
    g.save();
    box(g, rect.x, rect.y, rect.w, rect.h, 16);
    g.clip();
    const view = viewOf(plate, rect);
    plateContent(g, plate, t, view);
    if (plate.strip) plateStrip(g, plate.strip, view);
    g.restore();
    box(g, rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1, 15.5);
    g.strokeStyle = COL.edge;
    g.lineWidth = 1;
    g.stroke();
  });
}

/* ---------- Cursor ---------- */

function drawCursor(g, c, t) {
  const at = T(c.at);
  const plate = plateById(c.plate);
  const real = moment(c.shot, c.event);
  if (c.onlyWithFootage && !real) return;
  // It rests on the button from the word in `reach`, or from just before the footage lights the button up (8 frames ahead of the press).
  const there = c.reach ? T(c.reach) : at - 0.3;
  const begin = there - c.travel;
  const index = segmentAt(plate, at);
  const next = plate.segments[index + 1];
  // A cut takes the pointer with it; otherwise it fades.
  const cuts = (plate.segments[index].moves ?? []).filter((m) => !m.dur).map((m) => T(m.at));
  if (next && !next.dissolve) cuts.push(T(next.from));
  const end = Math.min(at + 0.75, next ? T(next.from) : Infinity, ...cuts.filter((x) => x > at));
  const fade = cuts.includes(end) ? 1 : 1 - go(t, end - 0.2, 0.2, leave);
  if (t < begin || t >= end || plate.segments[segmentAt(plate, t)]?.shot !== c.shot) return;
  // `dx` and `dy` keep the tip on the same button but off its words.
  const target = { x: (real?.x ?? c.x) + (c.dx ?? 0), y: (real?.y ?? c.y) + (c.dy ?? 0) };
  const p = go(t, begin, c.travel, glide);
  const bend = { x: target.x + c.fromDx * 0.25, y: target.y + c.fromDy * 0.85 };
  const q = (a) => (1 - p) ** 2 * (target[a] + (a === "x" ? c.fromDx : c.fromDy)) + 2 * (1 - p) * p * bend[a] + p * p * target[a];
  // Once it has pressed it stays put on the stage, whatever the app does under it.
  const s = onStage(plate, Math.min(t, at), { x: q("x"), y: q("y") });
  const ring = (t - at) / 0.3;
  if (ring >= 0 && ring < 1) {
    withAlpha(g, 1 - leave(ring), () => {
      g.beginPath();
      g.arc(s.x, s.y, mix(12, 44, arrive(ring)), 0, 7);
      g.strokeStyle = "rgba(11,12,15,0.6)"; // a thin dark edge, so the ring also shows on a yellow button
      g.lineWidth = 6;
      g.stroke();
      g.strokeStyle = c.ring === "yellow" ? COL.yellow : COL.ink;
      g.lineWidth = 2.5;
      g.stroke();
    });
  }
  withAlpha(g, go(t, begin, 0.2) * fade, () => {
    g.translate(s.x, s.y);
    g.beginPath();
    [[0, 0], [0, 27], [6.4, 21.2], [11, 32], [15.6, 30], [11.2, 19.6], [19.6, 19.2]].forEach(([x, y]) => g.lineTo(x, y));
    g.closePath();
    g.lineJoin = "round";
    g.strokeStyle = "rgba(11,12,15,0.9)";
    g.lineWidth = 4;
    g.stroke();
    g.fillStyle = "#ffffff";
    g.fill();
  });
}

/* ---------- Scene 2: the thread, and the plate it draws ---------- */

const PUSH = { scale: 1.04, about: [960, 540] };
const lineAfterPush = PUSH.about[1] + (REC.y + REC.h - PUSH.about[1]) * PUSH.scale;

function scene2(t) {
  const s = CFG.scene2;
  const start = CFG.sceneStarts[1];
  const pan = s.pan * go(t, start, s.panDur);
  const far = T("payrollIn");
  const plate = CFG.plates[0];
  const r = CFG.layouts.page;
  const y = mix(lineAfterPush, s.lineY, go(t, start, 0.7));
  const half = mix((REC.w * PUSH.scale) / 2, W, go(t, start, 0.8));
  const grown = go(t, start + 0.15, 0.9);
  // The knot travels at an even pace, touches the plate's edge as the outline starts, and passes into it.
  const knotIn = go(t, start + 0.35, 0.5);
  const edge = r.x + r.w;
  const x = mix(330, edge + SPINDLE.half + 10, go(t, start + 0.35, (far - start - 0.35) / 0.845, through));
  // The loose end is pulled in to the edge first: from there it draws the outline.
  const end = mix(W, edge, go(t, far - 0.3, 0.3, glide));
  const amp = (sx) => {
    const settle = mix(1, clamp((edge - sx) / 220), go(t, far - 0.6, 0.6));
    return 26 * grown * settle * mix(1, pinch(sx - x), knotIn);
  };
  const braidOut = 1 - go(t, far + 0.35, 0.35, leave);
  withAlpha(main, braidOut, () => {
    main.save();
    main.beginPath();
    main.rect(960 - half, 0, half * 2, H);
    main.clip();
    main.translate(-pan, 0);
    braid(main, Math.max(0, 960 - half) + pan, Math.min(end, 960 + half) + pan, y, (wx) => amp(wx - pan), {
      phase: -(t - start) * 0.9, color: `rgba(255,255,255,${mix(0.5, 0.34, grown)})`,
    });
    main.restore();
  });
  withAlpha(main, knotIn, () => {
    main.beginPath();
    main.rect(0, 0, edge, H);
    main.clip();
    spindle(main, x, y, { phase: (t - start) * 1.3, size: mix(0.7, 1, knotIn), back: COL.stage });
  });
  const words = inOut(t, T(s.textFrom), T(s.textTo));
  withAlpha(main, words.a, () => {
    main.translate(s.pan - pan, words.dy);
    text(main, s.headline, s.x, s.headlineY, STYLE.headline);
    text(main, s.label, s.x, s.labelY, STYLE.label);
  });
  if (t >= far) withAlpha(main, 1 - go(t, far + 0.8, 0.3), () => outlineFrom(main, r, s.lineY, go(t, far, plate.outlineIn, glide)));
}

/* ---------- Spindles that carry an amount out of, or into, a plate ---------- */

const plateById = (id) => CFG.plates.find((p) => p.id === id);

function leaveRow(t) {
  const s = CFG.spindles.leaveRow;
  const [a, b] = [T(s.from), T(s.to)];
  if (t < a || t >= b) return;
  const bx = boxOf(s.box);
  // It runs along the row's own bottom line, so no strand crosses the name. `along` says how far into the row it starts.
  const at = onStage(plateById(s.plate), t, { x: bx.x + bx.w * s.along, y: bx.y + bx.h });
  const x = mix(at.x, W + 160, go(t, a + 0.1, b - a - 0.1, leave));
  withAlpha(main, go(t, a, 0.25), () => {
    braid(main, at.x, x, at.y, (sx) => 9 * pinch(sx - x, 0.6) * clamp((sx - at.x) / 120), { wave: 20, phase: -t, color: "rgba(255,255,255,0.4)" });
    spindle(main, x, at.y, { size: 0.6, phase: t * 1.6, back: COL.stage });
  });
}

function enterCard(t) {
  const s = CFG.spindles.enterCard;
  const a = T(s.from);
  const stop = a + s.travel + s.hold;
  if (t < a || t > stop + 0.3) return;
  const bx = boxOf(s.box);
  const at = onStage(plateById(s.plate), t, { x: bx.x, y: bx.y + bx.h / 2 });
  const x = mix(s.fromX, at.x - s.before, go(t, a, s.travel)); // `before` keeps its tip off the figure
  withAlpha(main, 1 - go(t, stop, 0.3, leave), () => {
    braid(main, 0, x, at.y, (sx) => 9 * pinch(sx - x, 0.6), { wave: 20, phase: -t, color: "rgba(255,255,255,0.34)" });
    spindle(main, x, at.y, { size: 0.6, phase: t * 1.6, back: COL.stage });
  });
}

/** The withdrawn amount leaves from the number in the field: violet inside the plate, white once it is out, then an ordinary figure. */
function drain(t) {
  const s = CFG.spindles.drain;
  const a = T(s.at);
  if (t < a || t >= T(s.until)) return;
  const plate = plateById(s.plate);
  const edge = CFG.layouts.detail.x;
  const bx = boxOf(s.box);
  const inField = (x) => onStage(plate, Math.min(t, T("public") - 0.05), { x, y: bx.y + bx.h / 2 });
  const from = inField(bx.x + bx.w - 22); // the number stands at the field's right end
  // What was typed in the clip, so the figure can't differ from the app's.
  const figure = Number(moment(s.box.shot, s.typed)?.text ?? s.figure).toFixed(2);
  const style = { size: 104, lh: 112, weight: 500, track: -0.045 };
  const figureY = 330;
  setFont(main, style);
  const width = main.measureText(figure).width;
  const rest = { x: s.figureX + SPINDLE.half + 6, y: figureY + style.lh / 2 };
  const out = T(s.opens);
  const p = go(t, a + 0.1, out - a - 0.1, glide);
  const x = mix(from.x, rest.x, p);
  const open = go(t, out, s.open);
  // Level through the empty field, so it crosses no words, then up to the figure's height.
  const end = inField(bx.x).x;
  const up = clamp((end - x) / (end - rest.x));
  // Drawn out flat, the thread drops to the figure's foot, so nothing crosses the figure.
  const y = mix(mix(from.y, rest.y, up * up * (3 - 2 * up)), figureY + style.lh + 8, open);
  const drained = clamp((edge + 90 - x) / 180);
  // It grows out of the number: its right tip never leaves the field, so the button beside it stays free.
  const room = (inField(bx.x + bx.w).x - 8 - x) / SPINDLE.half;
  withAlpha(main, go(t, a, 0.2) * (1 - go(t, out + 0.1, s.open * 0.6, leave)), () =>
    spindle(main, x, y, { size: Math.min(mix(0.8, 1, p), room), phase: t * 1.6, color: mixColor(COL.violet, COL.ink, drained), open, back: open ? null : COL.stage }));
  const shown = go(t, out + 0.08, s.open);
  if (shown <= 0) return;
  // The figure opens from its middle, with a soft edge so no digit is ever cut in two.
  const soft = 130;
  const l = layer("figure", width + 40, style.lh, 1);
  text(l.g, figure, 20, 0, style);
  const half = (width / 2 + 20 + soft) * shown;
  const mask = l.g.createLinearGradient(20 + width / 2 - half, 0, 20 + width / 2 + half, 0);
  const edgeAt = Math.min(0.5, soft / (2 * half));
  mask.addColorStop(0, "rgba(0,0,0,0)");
  mask.addColorStop(edgeAt, "#000");
  mask.addColorStop(1 - edgeAt, "#000");
  mask.addColorStop(1, "rgba(0,0,0,0)");
  l.g.globalCompositeOperation = "destination-in";
  l.g.fillStyle = mask;
  l.g.fillRect(0, 0, width + 40, style.lh);
  withAlpha(main, shown * inOut(t, a, T(s.until)).a, () => main.drawImage(l.c, s.figureX - 20, figureY, width + 40, style.lh));
}

/* ---------- Receipts ---------- */

function receiptPath(g, w, h) {
  const tooth = w / 24;
  g.beginPath();
  g.moveTo(0, 0);
  g.lineTo(w, 0);
  g.lineTo(w, h);
  for (let i = 0; i < 12; i++) {
    g.lineTo(w - tooth * (i * 2 + 1), h - 11);
    g.lineTo(w - tooth * (i * 2 + 2), h);
  }
  g.closePath();
}

function drawReceipt(t, r) {
  const { x, y, w } = CFG.receipts;
  const pad = 28;
  const lh = 40;
  const body = 26;
  const mono = { size: body, lh, mono: true };
  const sans = { size: body, lh };
  const top = 78;
  const lines = r.items.length + r.sums.length;
  const h = 520;
  const p = go(t, T(r.from), 0.4);
  const arriving = r === CFG.receipts.A;
  main.save();
  main.translate(x, y + (arriving ? 12 * (1 - p) : 0));
  if (arriving) main.globalAlpha = p;
  receiptPath(main, w, h);
  main.fillStyle = COL.sheet;
  main.fill();
  // Engraved band along the top, as on a printed slip.
  main.save();
  receiptPath(main, w, h);
  main.clip();
  for (let k = 0; k < 7; k++) {
    main.beginPath();
    for (let i = 0; i <= w; i += 4) {
      const yy = 6 + k * 6 + 3.6 * Math.sin(i / 15 + k * 0.62);
      if (i) main.lineTo(i, yy);
      else main.moveTo(i, yy);
    }
    main.strokeStyle = "rgba(255,255,255,0.24)";
    main.lineWidth = 1.2;
    main.stroke();
  }
  main.restore();
  receiptPath(main, w, h);
  main.strokeStyle = COL.engraveStrong;
  main.lineWidth = 1.5;
  main.lineJoin = "round";
  main.stroke();

  const vw = text(main, r.vendor, pad, top - 10, { size: 30, lh: 42, weight: 500, track: -0.015 });
  text(main, r.note, pad, top + 32, sans, { color: COL.soft });
  const dw = text(main, r.date, w - pad, top + 32, mono, { color: COL.soft, align: "right" });
  const rule = (yy, c = COL.edge) => {
    main.fillStyle = c;
    main.fillRect(pad, yy, w - pad * 2, 1.5);
  };
  rule(top + 88);
  let yy = top + 104;
  const nameLine = [];
  const priceLine = [];
  for (const [name, price] of r.items) {
    nameLine.push({ x: pad, w: text(main, name, pad, yy, sans), y: yy + 37 });
    const pw = text(main, price, w - pad, yy, mono, { align: "right" });
    priceLine.push({ x: w - pad - pw, w: pw, y: yy + 37 });
    yy += lh + (lines > 3 ? 0 : 12);
  }
  if (r.sums.length) {
    yy += 12;
    rule(yy);
    yy += 12;
    for (const [name, price] of r.sums) {
      text(main, name, pad, yy, sans, { color: COL.soft });
      text(main, price, w - pad, yy, mono, { align: "right", color: COL.soft });
      yy += lh;
    }
  }
  const totalY = h - 92;
  rule(totalY - 14, COL.engraveStrong);
  const big = { size: 34, lh: 50, weight: 600, track: -0.015 };
  text(main, "Total", pad, totalY, big);
  const tw = text(main, r.total, w - pad, totalY, { ...big, mono: true, weight: 500, track: 0 }, { align: "right" });
  const total = { x: w - pad - tw, w: tw, y: totalY + 47 };
  if (r.reads) {
    // What the reader takes from the slip, in the order of the form's fields: vendor, amount, date, category.
    main.fillStyle = COL.engraveStrong;
    [[{ x: pad, w: vw, y: top + 29 }], [total], [{ x: w - pad - dw, w: dw, y: top + 68 }], nameLine].forEach((marks, i) => {
      for (const l of marks) main.fillRect(l.x, l.y, l.w * go(t, T(r.reads[i]), 0.3), 2.5);
    });
  }
  if (r.flagAt) {
    // Amber under the items, then under the printed total: the two that don't agree.
    const at = T(r.flagAt);
    main.fillStyle = COL.warn;
    for (const l of priceLine) main.fillRect(l.x, l.y, l.w * go(t, at, 0.3), 3);
    main.fillRect(total.x, total.y, total.w * go(t, at + lasts(r.flagAt), 0.3), 4);
  }
  main.restore();
}

/* ---------- Scene 7: the lens and the two views ---------- */

function scene7(t) {
  const start = CFG.sceneStarts[6];
  const lens = CFG.lens;
  const grow = T(lens.growAt);
  const g = go(t, grow, lens.grow);
  const complete = { ...RECORD_DONE, unfold: go(t, start, 0.5), content: go(t, start + 0.12, 0.4) };
  const plate = plateById("audit");
  if (g < 1) placeRecord(complete);
  texts(t, true);
  const slideIn = T(plate.from);
  if (t < slideIn) return;
  if (g < 1) {
    const r0 = lens.diameter / 2;
    const s = go(t, slideIn, lens.slide);
    const cx = mix(mix(W + r0 + 20, lens.x, s), W / 2, g);
    const cy = mix(lens.y, 512, g);
    const r = mix(r0, 1180, g);
    // The record leaves before the Audit page comes, so the two never show through each other.
    const kept = 1 - clamp((t - grow) / 0.18);
    const inside = clamp((t - grow - 0.16) / 0.3);
    main.save();
    main.beginPath();
    main.arc(cx, cy, r, 0, 7);
    main.clip();
    main.fillStyle = COL.stage;
    main.fillRect(0, 0, W, H);
    if (kept > 0) withAlpha(main, kept, () => placeRecord(complete, mix(1, lens.magnify, s), [cx, cy]));
    if (inside > 0) {
      withAlpha(main, inside, () => {
        main.fillStyle = COL.stage;
        main.fillRect(0, 0, W, H);
        drawPlate(main, plate, t);
      });
    }
    main.restore();
    main.strokeStyle = COL.violet;
    main.lineWidth = 6;
    main.beginPath();
    main.arc(cx, cy, r, 0, 7);
    main.stroke();
    main.globalAlpha = 0.35;
    main.lineWidth = 1.5;
    main.beginPath();
    main.arc(cx, cy, r - 11, 0, 7);
    main.stroke();
    main.globalAlpha = 1;
    return;
  }
  const drop = go(t, T(plate.drop.at), plate.drop.dur, leave);
  if (t < T(plate.to)) drawPlate(main, plate, t, { alpha: 1 - drop, dy: 90 * drop });
  twoViews(t);
}

function twoViews(t) {
  const v = CFG.twoViews;
  const a = T("twoViews");
  if (t < a) return;
  const end = CFG.sceneStarts[7];
  const p = go(t, a, 0.7);
  const out = go(t, end, 0.2, leave);
  const s = { ...v.strip, y: mix(-v.strip.h - 20, v.strip.y, p) };
  // At the end the strip closes to its own bottom line, which the end card picks up.
  const thin = go(t, end + 0.05, 0.25);
  const top = mix(s.y, s.y + s.h - 1.5, thin);
  if (t < T(CFG.endCard.closeAt)) {
    box(main, s.x, top, s.w, s.y + s.h - top, 16 * (1 - thin));
    main.fillStyle = thin > 0.98 ? "rgba(255,255,255,0.5)" : COL.sheet;
    main.fill();
    box(main, s.x + 0.75, top + 0.75, s.w - 1.5, Math.max(0, s.y + s.h - top - 1.5), 15 * (1 - thin));
    main.strokeStyle = `rgba(255,255,255,${mix(0.14, 0.5, thin)})`;
    main.lineWidth = 1.5;
    main.stroke();
  }
  withAlpha(main, 1 - out, () => {
    main.save();
    const mono = { size: 32, lh: 44, mono: true };
    const mid = s.y + s.h / 2;
    let x = s.x + 36;
    for (const [label, value] of [["From", PAYMENT.from], ["To", PAYMENT.to]]) {
      x += text(main, label, x, mid - 22, { size: 28, lh: 44 }, { color: COL.soft }) + 18;
      x += text(main, value ?? CFG.record.placeholder, x, mid - 22, mono, { color: value ? COL.ink : COL.faint }) + 52;
    }
    capsule(main, s.x + s.w - 24 - CAP.w * 0.93, mid, 0.93);
    main.restore();
  });
  const side = inOut(t, a + 0.35, end + 0.2);
  const pair = (label, y) => {
    text(main, label, v.labelX, y, { ...STYLE.label, weight: 500 }, { color: COL.ink });
    text(main, PAYMENT.hash ?? CFG.record.placeholder, v.labelX, y + 36, { ...STYLE.label, mono: true }, { color: PAYMENT.hash ? COL.soft : COL.faint });
  };
  withAlpha(main, side.a, () => {
    main.translate(0, side.dy);
    pair(v.publicLabel, v.strip.y + v.strip.h / 2 - 35);
    const row = boxOf(v.heroRow);
    const plate = plateById("audit");
    pair(v.auditorLabel, onStage(plate, end - 0.1, { x: row.x, y: row.y + row.h / 2 }, CFG.layouts.twoViews).y - 35);
  });
}

/* ---------- Scene 8: the end card ---------- */

// The app's rosette (engraving.tsx): radius, wave height, waves around, copies out of phase, degrees a second.
const RINGS = [
  { r: 452, a: 46, waves: 36, copies: 6, speed: 2.4 },
  { r: 330, a: 84, waves: 18, copies: 9, speed: -2.4 },
  { r: 178, a: 74, waves: 12, copies: 9, speed: 2.4 },
  { r: 66, a: 40, waves: 8, copies: 6, speed: -2.4 },
];

function endCard(t) {
  const e = CFG.endCard;
  if (t < e.lineAt) return;
  const k = e.size / 1000;
  const R = RINGS[0].r * k;
  // The strip's line bends round until its ends meet.
  const close = go(t, e.closeAt, e.closeDur, glide);
  const bloom = (i) => go(t, e.bloomAt + i * 0.12, e.bloomDur - 0.36);
  if (t >= e.closeAt && bloom(0) < 1) {
    const strip = CFG.twoViews.strip;
    const length = mix(strip.w, Math.PI * 2 * R, close);
    const bend = close / R;
    const y0 = mix(strip.y + strip.h - 1, e.cy - R, close);
    withAlpha(main, 1 - bloom(0), () => {
      main.beginPath();
      for (let i = 0; i <= 240; i++) {
        const s = (i / 240 - 0.5) * length;
        main.lineTo(e.cx + (bend < 1e-5 ? s : Math.sin(bend * s) / bend), y0 + (bend < 1e-5 ? 0 : (1 - Math.cos(bend * s)) / bend));
      }
      main.strokeStyle = "rgba(255,255,255,0.5)";
      main.lineWidth = 1.5;
      main.stroke();
    });
  }
  if (bloom(0) > 0) {
    const l = layer("rosette", 1000, 1000, 1);
    const g = l.g;
    g.save();
    g.translate(500, 500);
    // Turning slows to rest by `restAt`: the integral of a speed that falls evenly to zero.
    const rest = e.restAt - e.bloomAt;
    const s = clamp(t - e.bloomAt, 0, rest);
    const turned = s - (s * s) / (2 * rest);
    g.lineWidth = 1.15;
    const gold = [-255, -285];
    const glow = mix(0.62, 0.34, go(t, T(e.urlAt), 0.4)); // it dims as the yellow underline arrives
    RINGS.forEach((ring, i) => {
      const b = bloom(i);
      if (b <= 0) return;
      const r = mix(RINGS[0].r, ring.r, b) * k;
      const a = ring.a * b * k;
      for (let c = 0; c < ring.copies; c++) {
        const turn = (((c * 360) / ring.waves / ring.copies) * b + turned * ring.speed * (c % 2 ? -0.45 : 1)) * (Math.PI / 180);
        g.save();
        g.rotate(turn);
        const lx = gold[0] * Math.cos(turn) + gold[1] * Math.sin(turn);
        const ly = gold[1] * Math.cos(turn) - gold[0] * Math.sin(turn);
        const light = g.createRadialGradient(lx, ly, 0, lx, ly, 190);
        light.addColorStop(0, `rgba(253,218,36,${glow})`);
        light.addColorStop(1, "rgba(255,255,255,0.18)");
        g.strokeStyle = light;
        g.globalAlpha = b;
        g.beginPath();
        const n = ring.waves * 16;
        for (let j = 0; j <= n; j++) {
          const th = (j / n) * Math.PI * 2;
          const rr = r + a * Math.sin(ring.waves * th);
          g.lineTo(rr * Math.cos(th), rr * Math.sin(th));
        }
        g.stroke();
        g.restore();
      }
    });
    g.restore();
    // The print is worn away behind the words, so they read cleanly.
    g.globalCompositeOperation = "destination-out";
    g.filter = `blur(${26 * S}px)`;
    g.fillStyle = "rgba(0,0,0,0.93)";
    box(g, 500 - 380, 500 - 205, 760, 410, 190);
    g.fill();
    // The descriptor is as wide as the inside of the outer ring, so its own line is cleared a little further out.
    g.filter = `blur(${16 * S}px)`;
    box(g, 500 - 408, 477 - 32, 816, 64, 32);
    g.fill();
    g.filter = "none";
    main.drawImage(l.c, e.cx - 500, e.cy - 500, 1000, 1000);
  }
  const line = (at, draw) => {
    const s = inOut(t, T(at), 1e9);
    withAlpha(main, s.a, () => {
      main.translate(0, s.dy);
      draw();
    });
  };
  const top = e.cy - 176;
  line(e.nameAt, () => {
    const name = { size: 88, lh: 96, weight: 600, track: -0.02 };
    setFont(main, name);
    const width = 96 + 26 + main.measureText(e.name).width;
    const x = e.cx - width / 2;
    main.save();
    main.translate(x, top);
    main.scale(4, 4);
    for (const [bx, by, bw, bh, r, c] of [[0, 0, 24, 24, 6, COL.lift], [5.5, 7.5, 13, 2.2, 1.1, COL.ink], [5.5, 14.3, 9, 2.2, 1.1, COL.violet]]) {
      box(main, bx, by, bw, bh, r);
      main.fillStyle = c;
      main.fill();
    }
    main.restore();
    text(main, e.name, x + 96 + 26, top - 1, name);
  });
  line(e.descriptorAt, () => text(main, e.descriptor, e.cx, top + 128, { size: 40, lh: 50, weight: 400, track: -0.02 }, { align: "center" }));
  line(e.urlAt, () => {
    const w = text(main, e.url, e.cx, top + 216, { size: 32, lh: 44, mono: true }, { align: "center" });
    main.fillStyle = COL.yellow;
    main.fillRect(e.cx - w / 2, top + 265, w, 2);
  });
  line(e.legalAt, () => text(main, e.legal, e.cx, top + 318, STYLE.label, { align: "center" }));
}

/* ---------- Words over everything ---------- */

function texts(t, underLens) {
  for (const x of CFG.texts) {
    if (x.withRecord || !!x.underLens !== underLens) continue;
    const s = inOut(t, T(x.from), T(x.to), x);
    withAlpha(main, s.a, () => {
      main.translate(0, s.dy);
      const style = STYLE[x.style];
      x.lines.forEach((l, i) => text(main, l, x.x, x.y + i * style.lh, style));
    });
  }
}

/**
 * "Waiting time cut" shows where the film skips a wait that the clips' JSON records (`cuts`). A wait inside the part that is shown gets the
 * label at its own frame, or with the picture cut when that is less than a quarter second before it. A wait after that part is skipped by
 * the edit, so the label comes with the next segment. No time is typed: the labels follow the footage when it is filmed again.
 */
const WAITS = CFG.plates.flatMap((plate) => {
  const { hold, shortest, at } = CFG.waiting;
  const near = 0.5 / FPS;
  const end = T(plate.to);
  const starts = plate.segments.flatMap((seg, i, all) => {
    const next = all[i + 1];
    const from = T(seg.from);
    const to = next ? T(next.from) : end;
    const first = clipTime(seg, from);
    return (CLIPS[seg.shot]?.cuts ?? []).flatMap((c) => {
      const when = from + c.t - first;
      if (c.cutSeconds < shortest || when < from - near) return [];
      if (when < to - near) return when - from < 0.25 ? from : when;
      const later = next?.shot === seg.shot && c.t > clipTime(next, to) - near; // still to come, in the next segment
      return next && !later ? to : [];
    });
  });
  const take = (seg) => CFG.clips[seg.shot].sameTakeAs ?? seg.shot;
  const labels = [];
  for (const start of starts.sort((a, b) => a - b)) {
    if (start < (labels.at(-1)?.to ?? 0)) continue; // the label of the wait before is still there
    // It never stays on over a straight cut to another take.
    const on = plate.segments.findLast((s) => T(s.from) < start + near);
    const cut = Math.min(end, ...plate.segments.filter((s) => T(s.from) > start + near && !s.dissolve && take(s) !== take(on)).map((s) => T(s.from)));
    const until = Math.min(start + hold, cut);
    const layout = plate.layout.findLast((l) => T(l.at) < until).to;
    labels.push({ shown: on.shot, from: start, to: until, cutOut: until === cut && !(plate.fadeOut && cut === end), ...(at[layout] ?? at.page) });
  }
  return labels;
});
/** Drawn over the plates, so its words are whole from the first frame even while a plate is still moving out of its place. */
function waitLabel(t) {
  for (const w of WAITS) {
    const s = inOut(t, w.from, w.to, w);
    withAlpha(main, s.a, () => text(main, CFG.waiting.text, w.x, w.y + s.dy, STYLE.label));
  }
}

function tag(t) {
  const s = inOut(t, CFG.tag.from, CFG.tag.to);
  withAlpha(main, s.a, () => text(main, CFG.tag.text, 1824, 32, STYLE.label, { align: "right" }));
}

function caption(t) {
  const [first, second] = CAPTIONS.filter((c) => t >= c.from - 1e-6 && t < c.to);
  if (!first) return;
  const appear = (c) => clamp((t - c.from) / 0.1 + 0.34);
  const joined = second ? appear(second) : 0;
  withAlpha(main, Math.min(appear(first), clamp((first.to - t) / 0.1)), () => {
    setFont(main, STYLE.caption);
    const wide = (s) => main.measureText(s).width - STYLE.caption.track * STYLE.caption.size;
    // The whole line is measured from the start, so its first part stays put when the second arrives.
    const all = wide(first.line);
    const left = 960 - all / 2;
    box(main, left - 20, 973, mix(wide(first.text), all, joined) + 40, 70, 8);
    main.fillStyle = "rgba(11,12,15,0.8)";
    main.fill();
    text(main, first.text, left, 985, STYLE.caption, { color: "#ffffff" });
    if (second) withAlpha(main, joined, () => text(main, second.text, left + all - wide(second.text), 985, STYLE.caption, { color: "#ffffff" }));
  });
}

/* ---------- The film ---------- */

const RECORD_DONE = { hash: 1, from: 1, to: 1, when: 1, blanks: 1, seal: 1 };

function scene1(t) {
  const print = (e) => clamp((t - T(e)) / lasts(e));
  const end = CFG.sceneStarts[1];
  placeRecord(
    {
      hash: print("hash"), from: print("whoPaid"), to: print("wasPaid"), when: print("when"),
      blanks: go(t, Math.min(T("when") + 0.6, T("sealed") - 0.4), 0.4), seal: go(t, T("sealed"), 0.6),
      content: 1 - go(t, end - 0.6, 0.2, leave), flat: go(t, end - 0.5, 0.5), label: 1 - go(t, end - 0.8, 0.2, leave),
    },
    mix(1, PUSH.scale, clamp((t - 2) / 6.4)), PUSH.about,
  );
}

function draw(t) {
  main.setTransform(S, 0, 0, S, 0, 0);
  main.globalAlpha = 1;
  main.fillStyle = COL.stage;
  main.fillRect(0, 0, W, H);
  const [, s2, , , , , s7, s8] = CFG.sceneStarts;
  if (t < s2 - 1e-6) scene1(t);
  else if (t < T("payrollIn") + 1.2) scene2(t);

  for (const plate of CFG.plates) {
    if (plate.throughLens || t < T(plate.from) - 1e-6 || t >= T(plate.to) - 1e-6) continue;
    const out = plate.fadeOut ? go(t, T(plate.to) - plate.fadeOut, plate.fadeOut, leave) : 0;
    drawPlate(main, plate, t, { alpha: 1 - out });
    if (out) {
      // What is left of scene 6 is one hairline: the record's top edge. It shows once the app's own lines are dim.
      withAlpha(main, clamp(out * 2 - 1), () => {
        main.fillStyle = "rgba(255,255,255,0.5)";
        main.fillRect(REC.x + 8, REC.y, REC.w - 16, 1.5);
      });
    }
  }
  for (const r of [CFG.receipts.A, CFG.receipts.B]) if (t >= T(r.from) - 1e-6 && t < T(r.to) - 1e-6) drawReceipt(t, r);
  leaveRow(t);
  enterCard(t);
  drain(t);
  for (const c of CFG.cursors) drawCursor(main, c, t);
  if (t >= s7 - 1e-6 && t < s8 + 0.6) scene7(t);
  if (t >= s8 - 1e-6) endCard(t);
  waitLabel(t);
  texts(t, false);
  tag(t);
  caption(t);
}

/** Draws one frame. Resolves when it is on the canvas, footage included. */
async function seek(frame) {
  const t = clamp(Math.round(frame), 0, CFG.frames - 1) / FPS;
  for (let tries = 0; tries < 4; tries++) {
    wanted = new Set();
    draw(t);
    if (!wanted.size) return frame;
    if (bitmaps.size > 6) {
      for (const b of bitmaps.values()) b.close();
      bitmaps.clear();
    }
    await Promise.all([...wanted].map(async (key) => {
      const r = await fetch(key);
      if (!r.ok) throw new Error(`${key}: ${await r.text()}`);
      bitmaps.set(key, await createImageBitmap(await r.blob(), { colorSpaceConversion: "none" }));
    }));
  }
  throw new Error(`Frame ${frame}: footage did not load`);
}

/** Sends the frame on the canvas to render.mjs as raw RGBA. */
async function push(path) {
  const { data } = main.getImageData(0, 0, stage.width, stage.height);
  const r = await fetch(path, { method: "POST", body: data });
  // Read every time: Chrome keeps a request, and the frame in it, in memory until its answer has been read.
  const answer = await r.text();
  if (!r.ok) throw new Error(answer);
}

/** What the edit uses of every clip, for checking the footage against the timeline. */
function report() {
  return CFG.plates.flatMap((p) => p.segments.map((s, i) => {
    const from = Math.max(T(p.from), T(s.from));
    const to = p.segments[i + 1] ? T(p.segments[i + 1].from) : T(p.to);
    const clip = CLIPS[s.shot];
    const need = [clipTime(s, from), clipTime(s, to)];
    return {
      shot: s.shot, scene: p.id, film: `${from.toFixed(2)}-${to.toFixed(2)}`, clip: need.map((n) => n.toFixed(2)).join("-"),
      sync: s.sync ? `${s.sync.event} @ ${T(s.sync.at).toFixed(2)}${moment(s.shot, s.sync.event) ? "" : " (not in JSON, using `in`)"}` : "",
      crop: (s.moves?.at(-1)?.crop ?? s.crop),
      cuts: (clip?.cuts ?? []).filter((c) => c.t > need[0] - 0.01 && c.t < need[1] - 0.01).map((c) => `${(from + c.t - need[0]).toFixed(2)} (${c.cutSeconds} s)`).join(", "),
      state: !clip?.file ? "MISSING" : need[0] < -0.001 ? "starts too late" : need[1] > clip.duration + 0.05 ? "ends too early (holds last frame)" : "ok",
    };
  }));
}

/** Every interface sound, with the picture change nearest to it. */
function sounds() {
  const changes = [
    ...Object.entries(EVENTS), ...CFG.sceneStarts.map((s, i) => [`scene ${i + 1} starts`, s]),
    ...CFG.plates.flatMap((p) => p.segments.map((s) => [`${s.shot} cuts in`, T(s.from)])), ["rosette at rest", CFG.endCard.restAt],
  ];
  return CUES.interface_sounds.map((s) => {
    const [picture, at] = changes.reduce((a, b) => (Math.abs(b[1] - s.time) < Math.abs(a[1] - s.time) ? b : a));
    return { sound: s.kind, what: s.what, at: s.time, picture, off: Number((at - s.time).toFixed(3)) };
  });
}

Object.assign(window, { seek, push, filmReport: report, filmSounds: sounds, filmEvents: EVENTS, filmCaptions: CAPTIONS, filmWaits: WAITS });

if (query.has("preview")) {
  document.body.classList.add("preview");
  const scrub = document.getElementById("scrub");
  const show = async () => {
    document.getElementById("at").textContent = `${scrub.value}  ${(scrub.value / FPS).toFixed(2)} s`;
    await seek(Number(scrub.value));
  };
  scrub.addEventListener("input", show);
  await show();
}
window.filmReady = true;
