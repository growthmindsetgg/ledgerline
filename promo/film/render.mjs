/*
 * Renders the film with one headless, muted Chrome and ffmpeg. Installs nothing.
 *
 *   node render.mjs --still 1980            one PNG (or several: --still 60,240,360)
 *   node render.mjs --from 0 --to 389       a range of frames, both ends included
 *   node render.mjs --scale 0.5             half size, for drafts
 *   node render.mjs --audio ../audio/mix.wav   mux a sound file (cut to the same range)
 *   node render.mjs --out name.mp4          file name inside promo/out, or a full path
 *   node render.mjs --check                 the clips the edit needs and what is there, the "Waiting time cut" labels, the sounds
 *   node render.mjs --time 330,2000         milliseconds to draw, read and send those frames
 *   node render.mjs --srt                   ledgerline-promo.srt, next to this file, from the captions on screen
 *   node render.mjs --serve                 a page with a scrub bar, until Ctrl+C
 *
 * The finished film: node render.mjs --audio ../audio/mix.wav
 *
 * Videos go to promo/out (ignored by git; FILM_VIDEO changes it). Stills, footage frames and Chrome's profile go to
 * FILM_OUT (default: promo/out/work). Footage is read from promo/capture (FILM_CAPTURE changes it).
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { constants, setPriority } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { crc32, deflateSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROMO = dirname(HERE);
const OUT = process.env.FILM_OUT ?? join(PROMO, "out", "work");
const VIDEO = process.env.FILM_VIDEO ?? join(PROMO, "out");
const CAPTURE = process.env.FILM_CAPTURE ?? join(PROMO, "capture");
const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const CFG = JSON.parse(readFileSync(join(HERE, "film.config.json"), "utf8"));
const run = promisify(execFile);

const { values: opt } = parseArgs({
  options: {
    from: { type: "string", default: "0" }, to: { type: "string", default: String(CFG.frames - 1) },
    scale: { type: "string", default: "1" }, still: { type: "string" }, audio: { type: "string" }, out: { type: "string" },
    check: { type: "boolean" }, time: { type: "string" }, srt: { type: "boolean" }, serve: { type: "boolean" },
  },
});
const scale = Number(opt.scale);
const [W, H] = [1920 * scale, 1080 * scale];
if (!(scale > 0 && scale <= 1) || W % 2 || H % 2) throw new Error("--scale must give an even width and height, such as 0.5");
mkdirSync(OUT, { recursive: true });

/* ---------- Footage ---------- */

const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);

async function findClips() {
  const clips = {};
  for (const [shot, c] of Object.entries(CFG.clips)) {
    let file = null;
    for (const name of [shot, c.sameTakeAs].filter(Boolean)) {
      file ??= [".mp4", ".webm", ".mkv"].map((e) => join(CAPTURE, name + e)).find(existsSync) ?? null;
    }
    const own = readJson(join(CAPTURE, `${shot}.json`));
    const shared = c.sameTakeAs ? readJson(join(CAPTURE, `${c.sameTakeAs}.json`)) : null;
    const meta = own ?? shared ?? {};
    let duration = 0;
    if (file) {
      const probe = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).catch(() => null);
      duration = Number(probe?.stdout.trim());
      if (!(duration > 0)) {
        console.warn(`${file} cannot be read yet, so its placeholder stays`);
        [file, duration] = [null, 0];
      }
    }
    clips[shot] = { file, duration, clicks: Array.isArray(meta) ? meta : meta.clicks ?? [], marks: meta.marks ?? [], typing: meta.typing ?? [], boxes: meta.boxes ?? {}, cuts: meta.cuts ?? [] };
  }
  return clips;
}
const clips = await findClips();

const CHUNK = 30;
// Straight to RGB: a JPEG in between rounds the colours twice and tints the dark panels green.
const FRAMES = "fps=30,scale=in_color_matrix=bt709:in_range=tv:flags=lanczos+accurate_rnd+full_chroma_int+full_chroma_inp,format=rgb24";
const jobs = new Map();
/** Path of one footage frame. Frames are taken out of the clip a second at a time and kept until the clip changes. */
async function clipFrame(shot, n) {
  const { file } = clips[shot];
  const st = statSync(file);
  const dir = join(OUT, "frames", `${shot}-${st.size}-${Math.round(st.mtimeMs)}`);
  const first = Math.floor(n / CHUNK) * CHUNK;
  const path = (i) => join(dir, `${String(i).padStart(6, "0")}.png`);
  if (!existsSync(path(n))) {
    const key = `${dir}/${first}`;
    if (!jobs.has(key)) {
      mkdirSync(dir, { recursive: true });
      jobs.set(key, run("ffmpeg", ["-v", "error", "-y", "-threads", "2", "-ss", String(first / 30), "-i", file, "-an", "-vf", FRAMES, "-frames:v", String(CHUNK),
        "-compression_level", "1", "-pred", "sub", "-start_number", String(first), join(dir, "%06d.png")], { windowsHide: true }));
    }
    await jobs.get(key);
  }
  for (let i = n; i >= first; i--) if (existsSync(path(i))) return path(i); // the clip's last frame
  throw new Error(`${shot} has no frame ${n}`);
}

/* ---------- Server: this folder, the data files and a sink for frames ---------- */

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".woff2": "font/woff2", ".png": "image/png" };
let sink = async () => {};
const send = (res, code, type, body) => res.writeHead(code, { "content-type": type, "cache-control": "no-store" }).end(body);
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST") {
      const parts = [];
      for await (const c of req) parts.push(c);
      await sink(Buffer.concat(parts), url);
      return send(res, 200, "text/plain", "ok");
    }
    if (url.pathname === "/data/clips.json") return send(res, 200, TYPES[".json"], JSON.stringify(clips));
    if (url.pathname === "/data/hero.json" || url.pathname === "/data/cues.json") {
      const file = url.pathname.endsWith("hero.json") ? join(CAPTURE, "hero.json") : join(PROMO, "audio", "cues.json");
      return existsSync(file) ? send(res, 200, TYPES[".json"], readFileSync(file)) : send(res, 404, "text/plain", "not there yet");
    }
    const clip = /^\/clip\/(\w+)\/(\d+)$/.exec(url.pathname);
    if (clip) return send(res, 200, TYPES[".png"], readFileSync(await clipFrame(clip[1], Number(clip[2]))));
    const file = resolve(HERE, `.${url.pathname === "/" ? "/index.html" : url.pathname}`);
    if (!file.startsWith(HERE + sep)) return send(res, 404, "text/plain", "not found");
    let body;
    try {
      body = readFileSync(file);
    } catch {
      return send(res, 404, "text/plain", "not found");
    }
    return send(res, 200, TYPES[extname(file)] ?? "application/octet-stream", body);
  } catch (e) {
    return send(res, 500, "text/plain", String(e?.message ?? e));
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}`;

if (opt.serve) {
  console.log(`${base}/?preview`);
  await new Promise(() => {});
}

/* ---------- One headless, muted Chrome of our own ---------- */

async function openChrome(url) {
  const profile = mkdtempSync(join(OUT, "chrome-"));
  const child = spawn(CHROME, [
    "--headless=new", "--mute-audio", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-extensions", "--disable-gpu", "--force-color-profile=srgb",
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1", "about:blank",
  ], { stdio: "ignore", windowsHide: true });
  const portFile = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 600 && !existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 200));
  const port = readFileSync(portFile, "utf8").split("\n")[0].trim();
  const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, no) => {
    ws.onopen = ok;
    ws.onerror = no;
  });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    const done = waiting.get(m.id);
    if (typeof done === "function") done(m);
    waiting.delete(m.id);
  };
  const call = (method, params = {}) => new Promise((ok, no) => {
    const n = ++id;
    waiting.set(n, (m) => (m.error ? no(new Error(m.error.message)) : ok(m.result)));
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const close = async () => {
    const gone = new Promise((r) => child.once("exit", r));
    call("Browser.close").catch(() => {});
    await Promise.race([gone, new Promise((r) => setTimeout(r, 8000))]);
    if (child.exitCode === null) await run("taskkill", ["/PID", String(child.pid), "/T", "/F"]).catch(() => {});
    // Chrome can hold its files for some seconds after it has gone, longer on a busy machine.
    for (let i = 0; existsSync(profile); i++) {
      try {
        rmSync(profile, { recursive: true, force: true });
      } catch {
        if (i === 40) {
          console.error(`Could not delete the temporary profile ${profile}`);
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  };
  try {
    await call("Page.navigate", { url });
    for (let i = 0; ; i++) {
      if (await evaluate("window.filmReady === true").catch(() => false)) break;
      if (i > 300) throw new Error(`The page did not start: ${await evaluate(`import("/film.js?again").then(() => "no error", (e) => e.stack)`).catch(String)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  } catch (e) {
    await close();
    throw e;
  }
  return { evaluate, close };
}

/* ---------- ffmpeg ---------- */

const raw = (w, h) => ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${w}x${h}`];
function encoder(args) {
  const child = spawn("ffmpeg", ["-v", "error", "-y", ...args], { stdio: ["pipe", "inherit", "inherit"], windowsHide: true });
  try {
    setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
  } catch { /* the default priority will do */ }
  const done = new Promise((ok, no) => child.once("exit", (code) => (code ? no(new Error(`ffmpeg stopped with code ${code}`)) : ok())));
  done.catch(() => {});
  child.stdin.on("error", () => {});
  return {
    write: (buf) => (child.stdin.write(buf) ? Promise.resolve() : Promise.race([new Promise((r) => child.stdin.once("drain", r)), done])),
    end: () => {
      child.stdin.end();
      return done;
    },
  };
}

/** An RGB PNG from raw RGBA, without starting another program. */
function png(rgba, w, h) {
  const rows = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0, o = 0, i = 0; y < h; y++) {
    rows[o++] = 0;
    for (let x = 0; x < w; x++, i += 4) {
      rows[o++] = rgba[i];
      rows[o++] = rgba[i + 1];
      rows[o++] = rgba[i + 2];
    }
  }
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("sRGB", Buffer.from([0])), chunk("IDAT", deflateSync(rows, { level: 4 })), chunk("IEND", Buffer.alloc(0))]);
}

const stamp = (s) => {
  const ms = Math.round(s * 1000);
  const two = (n) => String(n).padStart(2, "0");
  return `${two(Math.floor(ms / 3600000))}:${two(Math.floor(ms / 60000) % 60)}:${two(Math.floor(ms / 1000) % 60)},${String(ms % 1000).padStart(3, "0")}`;
};

const chrome = await openChrome(`${base}/?scale=${scale}`);
try {
  if (opt.check) {
    console.table(await chrome.evaluate("filmReport()"));
    console.table(await chrome.evaluate("filmWaits.map((w) => ({ ...w, from: +w.from.toFixed(3), to: +w.to.toFixed(3) }))"));
    console.table(await chrome.evaluate("filmSounds()"));
    console.log(JSON.stringify(await chrome.evaluate("filmEvents")));
  } else if (opt.time) {
    console.table(await chrome.evaluate(`(async () => {
      const out = [];
      for (const f of [${opt.time}]) for (let i = 0; i < 3; i++) {
        const a = performance.now();
        await seek(f);
        const b = performance.now();
        await push("/frame");
        out.push({ frame: f, draw: Math.round(b - a), readAndSend: Math.round(performance.now() - b) });
      }
      return out;
    })()`));
  } else if (opt.srt) {
    const cues = await chrome.evaluate("filmCaptions");
    const file = join(HERE, "ledgerline-promo.srt");
    writeFileSync(file, `${cues.map((c, i) => `${i + 1}\n${stamp(c.from)} --> ${stamp(c.to)}\n${c.text}\n`).join("\n")}`);
    console.log(file);
  } else if (opt.still) {
    for (const f of opt.still.split(",").map(Number)) {
      const file = join(OUT, `still-${String(f).padStart(4, "0")}.png`);
      sink = async (buf) => writeFileSync(file, png(buf, W, H));
      await chrome.evaluate(`seek(${f}).then(() => push("/frame"))`);
      console.log(file);
    }
  } else {
    const [from, to] = [Number(opt.from), Math.min(Number(opt.to), CFG.frames - 1)];
    mkdirSync(VIDEO, { recursive: true });
    const file = resolve(VIDEO, opt.out ?? (scale === 1 ? "ledgerline-promo.mp4" : "ledgerline-draft.mp4"));
    const e = CFG.encode;
    const seconds = String((to - from + 1) / 30);
    const sound = opt.audio ? ["-ss", String(from / 30), "-i", resolve(opt.audio)] : [];
    const video = encoder([
      ...raw(W, H), "-r", "30", "-i", "-", ...sound, "-map", "0:v", ...(opt.audio ? ["-map", "1:a", "-c:a", "aac", "-b:a", e.audioBitrate, "-ar", "48000", "-af", "apad"] : []),
      "-t", seconds, "-vf", "scale=out_color_matrix=bt709:out_range=tv:flags=lanczos+accurate_rnd+full_chroma_int+full_chroma_inp,format=yuv420p,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709", "-c:v", "libx264", "-profile:v", "high", "-crf", String(e.crf),
      "-preset", scale === 1 ? e.preset : "veryfast", "-r", "30", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv", "-movflags", "+faststart", file,
    ]);
    sink = (buf) => video.write(buf);
    const started = Date.now();
    for (let f = from; f <= to; f += 15) {
      await chrome.evaluate(`(async () => { for (let f = ${f}; f <= ${Math.min(f + 14, to)}; f++) { await seek(f); await push("/frame"); } })()`);
      const n = Math.min(f + 15, to + 1) - from;
      if ((f - from) % 150 === 0) console.log(`${n} of ${to - from + 1} frames, ${(n / ((Date.now() - started) / 1000)).toFixed(1)} a second`);
    }
    await video.end();
    console.log(file);
  }
} finally {
  await chrome.close();
  server.close();
  server.closeAllConnections();
}
