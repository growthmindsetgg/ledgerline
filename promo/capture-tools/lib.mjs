/**
 * Films the local app in one headless, muted Chrome over the DevTools protocol. Node 24 and ffmpeg only, nothing to install.
 *
 * The computer may be too busy to take 30 pictures a second, so a clip is not a screen recording. It is built from
 * full-size screenshots on the film's own clock: a still page is one picture held for as long as needed, and a moving
 * page is stepped one film frame (1/30 s) at a time. Only the page's animation clock is held back (CSS animations,
 * requestAnimationFrame, and the 7 seconds a toast stays). Its data, other timers, network, signing and proofs run
 * in real time and are never touched, so every state in a clip is one the app really showed. Waiting time left out is
 * written down as a cut.
 */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const CAPTURE = resolve(HERE, "../capture");
export const WEB = process.env.FILM_WEB ?? "http://localhost:5191";
export const FPS = 30;
export const VIEW = { width: 1440, height: 810, scale: 2 };
/** Where the pointer waits when it is not on something: the empty foot of the page. */
const PARK = { x: 960, y: 806 };
/** The pointer rests on a button this long before it presses (8 film frames). */
export const LEAD = 8 / 30;
const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
/** Remembers our own Chrome (folder, port, process id) between commands. */
const STATE = join(CAPTURE, ".browser.json");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n, d = 3) => Number(n.toFixed(d));
const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);

/* ---------- Our own Chrome ---------- */

async function answers(port) {
  try {
    return await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) })).json();
  } catch {
    return null;
  }
}

export async function browserState() {
  const state = readJson(STATE);
  return state ? { ...state, up: !!(state.port && (await answers(state.port))) } : null;
}

/** Starts Chrome with its own profile folder (kept, so the test company's people stay signed in) or finds it running. */
export async function startBrowser(home) {
  const old = await browserState();
  if (old?.up) {
    if (home && resolve(home) !== resolve(old.home)) throw new Error(`Already running with ${old.home}. Stop it first.`);
    return old;
  }
  const dir = resolve(home ?? old?.home ?? join(tmpdir(), "ledgerline-film"));
  const profile = join(dir, "profile");
  mkdirSync(profile, { recursive: true });
  mkdirSync(CAPTURE, { recursive: true });
  const portFile = join(profile, "DevToolsActivePort");
  rmSync(portFile, { force: true });
  const child = spawn(
    CHROME,
    [
      "--headless=new", "--mute-audio", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
      "--disable-extensions", "--disable-sync", "--disable-background-networking", "--disable-component-update",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
      "--force-color-profile=srgb", "--lang=en-US", `--window-size=${VIEW.width},${VIEW.height}`, `--force-device-scale-factor=${VIEW.scale}`,
      "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank",
    ],
    { detached: true, stdio: "ignore", windowsHide: true },
  );
  child.unref();
  for (let i = 0; i < 600 && !existsSync(portFile); i++) await sleep(100);
  const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
  const state = { home: dir, port, pid: child.pid };
  writeFileSync(STATE, JSON.stringify(state));
  return { ...state, up: true };
}

/** Closes only the Chrome that startBrowser started, the tidy way, so its profile is written to disk. */
export async function stopBrowser() {
  const state = await browserState();
  if (!state?.up) return false;
  const cdp = await connect(await answers(state.port));
  await cdp.send("Browser.close").catch(() => {});
  for (let i = 0; i < 100 && (await answers(state.port)); i++) await sleep(200);
  writeFileSync(STATE, JSON.stringify({ home: state.home }));
  return true;
}

async function connect({ webSocketDebuggerUrl }) {
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((ok, no) => {
    ws.onopen = ok;
    ws.onerror = () => no(new Error("Chrome did not answer"));
  });
  let id = 0;
  const waiting = new Map();
  const listeners = new Set();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    const w = waiting.get(d.id);
    if (w) {
      waiting.delete(d.id);
      if (d.error) w.no(new Error(`${w.method}: ${d.error.message}`));
      else w.ok(d.result);
    } else if (d.method) for (const l of listeners) l(d);
  };
  ws.onclose = () => {
    for (const w of waiting.values()) w.no(new Error(`${w.method}: Chrome closed`));
    waiting.clear();
  };
  return {
    send: (method, params = {}, sessionId) =>
      new Promise((ok, no) => {
        waiting.set(++id, { ok, no, method });
        ws.send(JSON.stringify({ id, method, params, sessionId }));
      }),
    on: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    close: () => ws.close(),
  };
}

/* ---------- The page's side ---------- */

/** Runs in every page before the app's own scripts: the animation clock, and finding things the way a person reads them. */
const IN_PAGE = `(() => {
  if (window.__film) return;
  const realNow = performance.now.bind(performance);
  const realRaf = window.requestAnimationFrame.bind(window);
  const realCaf = window.cancelAnimationFrame.bind(window);
  let lag = 0, held = null, next = 1;
  const native = new Map(), queue = new Map(), began = new Map();
  const now = () => (held === null ? realNow() - lag : held);
  performance.now = now;
  const ask = (id, cb) => native.set(id, realRaf((ts) => {
    native.delete(id);
    if (held === null) cb(ts - lag); else queue.set(id, cb);
  }));
  window.requestAnimationFrame = (cb) => { const id = next++; if (held === null) ask(id, cb); else queue.set(id, cb); return id; };
  window.cancelAnimationFrame = (id) => { if (native.has(id)) realCaf(native.get(id)); native.delete(id); queue.delete(id); };
  // The app puts a toast away after 7 s. Filming a second takes longer than a second, so that time counts on the
  // same clock. No other timer of the app has this length.
  const realTimeout = window.setTimeout.bind(window);
  window.setTimeout = (fn, ms, ...args) => {
    if (ms !== 7000) return realTimeout(fn, ms, ...args);
    const end = now() + ms;
    const look = () => (now() < end ? realTimeout(look, 100) : fn(...args));
    return realTimeout(look, 100);
  };
  const running = () => document.getAnimations().filter((a) => a.effect && a.playState !== "finished" && a.playState !== "idle");
  const endOf = (a) => a.effect.getComputedTiming().endTime;
  const show = () => {
    for (const a of running()) {
      if (!began.has(a)) { began.set(a, held - (a.currentTime ?? 0)); a.pause(); }
      const at = held - began.get(a);
      if (at >= endOf(a)) { a.finish(); began.delete(a); } else a.currentTime = at;
    }
  };
  const seen = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };
  const plain = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
  const words = (el) => plain(el.getAttribute("aria-label") ?? (el.labels?.length ? el.labels[0].innerText : el.innerText));
  window.__film = {
    hold() { if (held === null) { held = now(); show(); } },
    step(ms) {
      held += ms;
      const run = [...queue.values()];
      queue.clear();
      for (const cb of run) cb(held);
      show();
    },
    letGo() {
      if (held === null) return;
      lag = realNow() - held;
      held = null;
      for (const a of began.keys()) if (a.playState === "paused") a.play();
      began.clear();
      const run = [...queue];
      queue.clear();
      for (const [id, cb] of run) ask(id, cb);
    },
    /** Something is still on its way to rest (a loop such as a spinner never rests, so it does not count). */
    moving() { return queue.size > 0 || running().some((a) => endOf(a) !== Infinity); },
    looping() { return running().some((a) => endOf(a) === Infinity); },
    /** The visible element whose words are, start with or contain \`text\`, in that order. An open sheet comes before the page behind it. */
    find(selector, text) {
      const sheet = [...document.querySelectorAll("dialog[open]")].filter(seen).pop();
      for (const root of sheet ? [sheet, document] : [document]) {
        const all = [...root.querySelectorAll(selector)].filter(seen);
        if (text === undefined || text === null) { if (all[0]) return all[0]; continue; }
        const hit = all.find((e) => words(e) === text) ?? all.find((e) => words(e).startsWith(text)) ?? all.filter((e) => words(e).includes(text)).pop();
        if (hit) return hit;
      }
      return null;
    },
    box(el) { const r = el.getBoundingClientRect(); const n = (v) => Math.round(v * 10) / 10; return { x: n(r.x), y: n(r.y), w: n(r.width), h: n(r.height) }; },
    words,
  };
})()`;

/**
 * Signs that a page is still filling in. Nothing is filmed while one is on screen, unless the shot is about the waiting.
 * The app ends every line about work under way with "…" ("Checking…", "Reading the payments…"), so that is what is looked for.
 */
const STILL_LOADING = `(() => {
  const on = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight; };
  const bits = [...document.querySelectorAll('.skeleton, [class*="animate-pulse"], [class*="animate-spin"], [aria-busy="true"]')].filter(on).map((e) => e.className || e.tagName);
  const text = document.body.innerText.split("\\n").map((l) => l.trim()).filter((l) => l.endsWith("…") || /^(Loading|Decrypting|Just a moment)\\b/.test(l)).map((l) => l.slice(0, 60));
  if (!document.querySelector("h1, h2")) bits.push("no heading yet");
  return [...bits, ...text].map(String);
})()`;

/** Opens (or takes back) the one tab of our Chrome, set up as the camera: size, dark theme, motion on, UTC. */
export async function openPage() {
  const state = await browserState();
  if (!state?.up) throw new Error("Start Chrome first: node promo/capture-tools/browser.mjs start");
  const cdp = await connect(await answers(state.port));
  const { targetInfos } = await cdp.send("Target.getTargets");
  const targetId = targetInfos.find((t) => t.type === "page")?.targetId ?? (await cdp.send("Target.createTarget", { url: "about:blank" })).targetId;
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);
  const on = (method, fn) => cdp.on((d) => d.sessionId === sessionId && d.method === method && fn(d.params));
  await Promise.all(["Page.enable", "Runtime.enable", "DOM.enable", "Animation.enable"].map((m) => send(m)));
  await send("Emulation.setDeviceMetricsOverride", { width: VIEW.width, height: VIEW.height, deviceScaleFactor: VIEW.scale, mobile: false });
  await send("Emulation.setScrollbarsHidden", { hidden: true });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "no-preference" }] });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
  await send("Emulation.setLocaleOverride", { locale: "en-US" });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: IN_PAGE });
  await send("Page.setInterceptFileChooserDialog", { enabled: true });
  return new Page({ send, on, close: cdp.close, home: state.home });
}

class Page {
  constructor(cdp) {
    Object.assign(this, cdp);
    this.mouse = { ...PARK };
  }

  /** Runs a function (or an expression) in the page and returns its value. */
  async eval(what, ...args) {
    const expression = typeof what === "string" ? what : `(${what})(...${JSON.stringify(args)})`;
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  async goto(route) {
    const loaded = new Promise((ok) => {
      const off = this.on("Page.loadEventFired", () => (off(), ok()));
    });
    await this.send("Page.navigate", { url: new URL(route, WEB).href });
    await loaded;
  }

  /** Waits until `what` returns something truthy in the page, and returns it. */
  async until(what, { label = String(what).slice(0, 80), timeout = 60, every = 150, args = [] } = {}) {
    const end = Date.now() + timeout * 1000;
    let last;
    for (;;) {
      try {
        const v = await this.eval(what, ...args);
        if (v) return v;
      } catch (e) {
        last = e; // the page may be between two documents
      }
      if (Date.now() > end) throw new Error(`Waited ${timeout} s for: ${label}${last ? ` (${last.message})` : ""}`);
      await sleep(every);
    }
  }
  has = (selector, text) => this.eval((s, t) => !!window.__film?.find(s, t), selector, text);
  /** Waits for an element with these words and returns its box and words. */
  async locate(selector, text, opts = {}) {
    const find = (s, t) => {
      const el = window.__film?.find(s, t);
      return el ? { ...window.__film.box(el), words: window.__film.words(el), disabled: !!el.disabled } : null;
    };
    const r = await this.until(find, { label: `${selector} "${text ?? ""}"`, args: [selector, text], ...opts });
    return { ...r, cx: round(r.x + r.w / 2, 1), cy: round(r.y + r.h / 2, 1) };
  }
  text = () => this.eval(() => document.body.innerText);

  /** Waits until nothing on screen is loading and nothing moves, for half a second in a row. */
  async ready({ timeout = 90, ignore = [] } = {}) {
    const end = Date.now() + timeout * 1000;
    for (let calm = 0; calm < 3; ) {
      const busy = (await this.eval(STILL_LOADING).catch(() => ["no page yet"])).filter((b) => !ignore.some((i) => b.includes(i)));
      const moving = await this.eval("window.__film ? __film.moving() : true").catch(() => true);
      calm = busy.length || moving ? 0 : calm + 1;
      if (Date.now() > end) throw new Error(`Still loading after ${timeout} s: ${busy.join(" | ") || "something is moving"}`);
      await sleep(180);
    }
  }

  async move(x, y) {
    this.mouse = { x, y };
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }
  park = () => this.move(PARK.x, PARK.y);
  press = (type) => this.send("Input.dispatchMouseEvent", { type, ...this.mouse, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
  /** Throws unless a click on this spot would land on the element. */
  async reachable(selector, text, r) {
    const ok = await this.eval((s, t, x, y) => {
      const el = window.__film.find(s, t);
      const top = document.elementFromPoint(x, y);
      return !!top && (el === top || el.contains(top) || top.contains(el));
    }, selector, text, r.cx, r.cy);
    if (!ok) throw new Error(`${selector} "${text ?? ""}" is covered or off screen`);
    if (r.disabled) throw new Error(`${selector} "${text ?? ""}" is disabled`);
  }
  /** An off-camera click. */
  async click(selector, text, opts = {}) {
    await this.until((s, t) => { const el = window.__film?.find(s, t); return !!el && !el.disabled; }, { label: `${selector} "${text ?? ""}" to be ready`, args: [selector, text], ...opts });
    await this.eval((s, t) => window.__film.find(s, t).scrollIntoView({ block: "nearest" }), selector, text);
    const r = await this.locate(selector, text);
    await this.reachable(selector, text, r);
    await this.move(r.cx, r.cy);
    await this.press("mousePressed");
    await this.press("mouseReleased");
    return r;
  }
  async key(ch) {
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", text: ch, key: ch, unmodifiedText: ch });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
  }
  async type(text) {
    for (const ch of text) await this.key(ch);
  }
  /** A key that types nothing, such as the down arrow in a list. */
  async tap(key, code) {
    for (const type of ["rawKeyDown", "keyUp"]) await this.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code });
  }
  /** Answers the next file chooser with this file. Call it before the click that opens the chooser. */
  answerFileChooser(file) {
    return new Promise((ok, no) => {
      const off = this.on("Page.fileChooserOpened", ({ backendNodeId }) => {
        off();
        this.send("DOM.setFileInputFiles", { files: [resolve(file)], backendNodeId }).then(ok, no);
      });
    });
  }

  /**
   * Keeps back the requests that match, as a slow line would, until the function it returns is called. Neither the
   * request nor its answer is read or changed. For a waiting state that must stay on screen long enough to be filmed.
   */
  async holdBack(urlPattern) {
    const kept = [];
    const off = this.on("Fetch.requestPaused", ({ requestId }) => kept.push(requestId));
    await this.send("Fetch.enable", { patterns: [{ urlPattern }] });
    return async () => {
      off();
      for (const requestId of kept) await this.send("Fetch.continueRequest", { requestId }).catch(() => {});
      await this.send("Fetch.disable");
    };
  }

  /** One full-size picture of the screen, lossless. */
  async picture() {
    const { data } = await this.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true });
    return Buffer.from(data, "base64");
  }

  /** Becomes another person of the test company through the "Acting as" menu, and puts away what a new page offers. */
  async actAs(name) {
    if (!(await this.has("button", `Acting as ${name}`))) {
      await this.click("button", "Acting as");
      await this.click('[role="menuitemradio"]:not([aria-label])', name);
      await this.locate("button", `Acting as ${name}`);
    }
    await this.tidy();
  }
  /** Closes what covers a page, the way a person would: the guided demo (folded up or open), the tour's prompt and any toast. */
  async tidy() {
    await sleep(600);
    for (const label of ["Show the guided demo", "Close the guided demo", "Dismiss the tour prompt", "Dismiss"]) {
      for (let i = 0; i < 4 && (await this.has("button", label)); i++) {
        await this.click("button", label);
        await sleep(200);
      }
    }
    await this.park();
  }
}

/* ---------- The film ---------- */

export class Film {
  constructor(page, shot, about = {}) {
    this.page = page;
    this.shot = shot;
    this.about = about;
    this.dir = join(page.home, "frames", shot);
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
    this.pictures = []; // { file, n }: one picture, shown for n film frames
    this.count = 0;
    Object.assign(this, { filmedAt: new Date().toISOString(), clicks: [], typing: [], marks: [], cuts: [], boxes: {}, states: [], last: null, clock: null });
  }
  get t() {
    return round(this.count / FPS);
  }

  /** Holds the page's animation clock. From here on it moves only when a frame is taken. */
  async begin() {
    await this.page.send("Animation.setPlaybackRate", { playbackRate: 0 });
    await this.page.eval("__film.hold()");
  }
  async end() {
    await this.page.eval("__film.letGo()");
    await this.page.send("Animation.setPlaybackRate", { playbackRate: 1 });
  }

  #show(png, n) {
    if (this.last && this.last.equals(png)) this.pictures.at(-1).n += n;
    else {
      const file = join(this.dir, `${String(this.pictures.length).padStart(5, "0")}.png`);
      writeFileSync(file, png);
      this.pictures.push({ file, n });
      this.last = png;
    }
    this.count += n;
  }

  /** Holds the screen as it is. A field being typed in keeps its blinking caret, half a second on and half a second off. */
  async hold(seconds) {
    let left = Math.round(seconds * FPS);
    const first = await this.page.picture();
    const typing = await this.page.eval(() => !!document.activeElement?.matches("input:not([type=file]):not([type=checkbox]), textarea"));
    let other = null;
    for (let i = 0; typing && i < 8 && !other; i++) {
      await sleep(270);
      const p = await this.page.picture();
      if (!p.equals(first)) other = p;
    }
    if (!other) return this.#show(first, left);
    for (let i = 0; left > 0; i++) {
      const n = Math.min(left, FPS / 2);
      this.#show(i % 2 ? other : first, n);
      left -= n;
    }
  }
  /**
   * Films motion: one picture for each film frame. With `until` (a function that runs in the page) it stops before the
   * first frame that would show that, and returns true: a mark or a cut made next stands on that very frame.
   */
  async play(seconds, until) {
    const there = async () => !!until && !!(await this.page.eval(until));
    for (let i = Math.round(seconds * FPS); i > 0; i--) {
      if (await there()) return true;
      await this.page.eval(`__film.step(${1000 / FPS})`);
      const png = await this.page.picture();
      if (await there()) return true; // it came while this picture was being taken, which may show either
      this.#show(png, 1);
    }
    return false;
  }
  /**
   * Holds a busy state: films one turn of its spinner and repeats that turn, however long the app is really busy.
   * A turn in which the page's words changed is shown once, as it happened, and the next turn is filmed instead.
   * What is still on its way to rest, such as a button fading to grey, is filmed first, so that no turn repeats it.
   * `until` ends it early, as in play().
   */
  async loop(seconds, { turn = 1, until } = {}) {
    const end = this.count + Math.round(seconds * FPS);
    while (this.count < end) {
      if (await this.page.eval("__film.moving()")) {
        if (await this.play(1 / FPS, until)) break;
        continue;
      }
      const words = await this.page.text();
      this.last = null;
      const from = this.pictures.length;
      if (await this.play(Math.min(turn, (end - this.count) / FPS), until)) break;
      if ((await this.page.text()) !== words) continue;
      const files = this.pictures.slice(from).flatMap((p) => Array(p.n).fill(p.file));
      for (let i = 0; this.count < end; i++, this.count++) this.pictures.push({ file: files[i % files.length], n: 1 });
    }
    this.last = null;
  }
  /** Holds the screen until this moment of the clip. */
  async holdUntil(t) {
    if (t > this.t) await this.hold(t - this.t);
  }
  /** Films until everything has come to rest (2 s at most). `until` ends it early, as in play(). */
  async settle(until) {
    for (let i = 0; i < 2 * FPS; i++) {
      if (await this.play(1 / FPS, until)) return;
      if (!(await this.page.eval("__film.moving()"))) return;
    }
  }

  /** Waits off camera. The page's clock stands still meanwhile, so whatever appears is filmed from its first frame. */
  wait = (what, opts) => this.page.until(what, { timeout: 180, ...opts });

  /** Something real starts now (a payment, a reading). `cut` later says how much of it the film leaves out. */
  start() {
    this.clock = { real: Date.now(), film: this.count, before: 0 };
  }
  /** Carries that clock over from the shot before, when one process runs through two shots. */
  carryFrom(film) {
    this.clock = { real: film.clock.real, film: 0, before: (film.count - film.clock.film) / FPS + film.clock.before };
  }
  cut(what) {
    const realSeconds = (Date.now() - this.clock.real) / 1000;
    const filmSeconds = (this.count - this.clock.film) / FPS + this.clock.before;
    this.cuts.push({ t: this.t, cutSeconds: round(Math.max(0, realSeconds - filmSeconds), 1), realSeconds: round(realSeconds, 1), what });
  }

  /** A click on camera: the pointer arrives a moment before the press, so the button lights up first. `dx`: this far from the left edge instead of the middle. */
  async click(selector, text, { label = text, lead = LEAD, dx } = {}) {
    const r = await this.page.locate(selector, text);
    if (dx) r.cx = round(r.x + dx, 1);
    await this.page.reachable(selector, text, r);
    await this.page.move(r.cx, r.cy);
    await this.play(lead);
    this.clicks.push({ t: this.t, x: r.cx, y: r.cy, label, box: { x: r.x, y: r.y, w: r.w, h: r.h }, ...(r.words !== label ? { words: r.words } : {}) });
    await this.page.press("mousePressed");
    await this.play(2 / FPS);
    await this.page.press("mouseReleased");
  }
  /** Typing on camera, one character every 90 ms or so, as a person types. */
  async type(text, label) {
    const r = await this.page.eval(() => window.__film.box(document.activeElement));
    const from = this.t;
    for (const [i, ch] of [...text].entries()) {
      await this.page.key(ch);
      await this.play((i % 3 === 1 ? 2 : 3) / FPS);
    }
    this.typing.push({ t: from, until: this.t, x: round(r.x + r.w / 2, 1), y: round(r.y + r.h / 2, 1), label, text, box: r });
  }
  /** Scrolls the app's panel to `top` in film time. */
  async scroll(top, seconds = 0.9) {
    const from = await this.page.eval(() => document.getElementById("panel").scrollTop);
    const n = Math.round(seconds * FPS);
    for (let i = 1; i <= n; i++) {
      const p = i / n;
      const e = p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2;
      await this.page.eval((y) => { document.getElementById("panel").scrollTop = y; }, from + (top - from) * e);
      await this.play(1 / FPS);
    }
  }

  /** Names this moment. With an element, also where it is. */
  async mark(name, selector, text) {
    const r = selector ? await this.page.locate(selector, text, { timeout: 5 }) : null;
    this.marks.push({ t: this.t, name, label: name, ...(r ? { x: r.cx, y: r.cy } : {}) });
  }
  async box(name, selector, text) {
    const { x, y, w, h } = await this.page.locate(selector, text, { timeout: 5 });
    this.boxes[name] = { x, y, w, h };
  }
  /** Saves the picture on screen now as a key state. */
  state(name) {
    const png = `${this.shot}-${name}.png`;
    copyFileSync(this.pictures.at(-1).file, join(CAPTURE, png));
    this.states.push({ t: this.t, name, png });
  }

  /** The same take as another shot, from `from` seconds on, with its own names. */
  part(shot, from) {
    const dir = join(dirname(this.dir), shot);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const film = Object.assign(Object.create(Film.prototype), this, { shot, dir, pictures: [], count: 0 });
    let skip = Math.round(from * FPS);
    for (const p of this.pictures) {
      const drop = Math.min(skip, p.n);
      skip -= drop;
      if (p.n > drop) film.pictures.push({ file: p.file, n: p.n - drop });
    }
    film.count = film.pictures.reduce((a, p) => a + p.n, 0);
    const later = (list) => list.filter((e) => e.t >= from).map((e) => ({ ...e, t: round(e.t - from) }));
    for (const k of ["clicks", "typing", "marks", "cuts"]) film[k] = later(this[k]);
    film.states = [];
    film.about = { ...this.about, sameTakeAs: this.shot, takeFrom: from };
    return film;
  }

  /** A kept take, to make its clip again without a browser. */
  static again(home, shot) {
    const dir = join(home, "frames", shot);
    const take = readJson(join(dir, `take-${shot}.json`));
    if (!take) throw new Error(`No kept take of ${shot} in ${dir}`);
    return Object.assign(Object.create(Film.prototype), take, { dir });
  }
  /** Ends the clip at `t` seconds. A key state after that moves to where the clip last shows its picture. */
  endAt(t) {
    const end = Math.round(t * FPS);
    const list = this.pictures.flatMap((p) => Array(p.n).fill(p.file));
    const kept = list.slice(0, end);
    this.states = this.states.map((s) => (Math.round(s.t * FPS) <= end ? s : { ...s, t: round((kept.lastIndexOf(list[Math.round(s.t * FPS) - 1]) + 1) / FPS) }));
    if (this.states.some((s) => s.t === 0)) throw new Error("A key state would no longer be in the clip");
    for (const k of ["clicks", "typing", "marks", "cuts"]) this[k] = this[k].filter((e) => e.t < t);
    this.pictures = [];
    for (const file of kept) {
      if (this.pictures.at(-1)?.file === file) this.pictures.at(-1).n++;
      else this.pictures.push({ file, n: 1 });
    }
    this.count = kept.length;
  }

  /** Writes the take down beside its pictures, so that a clip can be made again without filming (or paying) again. */
  keep() {
    const { shot, about, filmedAt, pictures, count, clicks, typing, marks, cuts, boxes, states } = this;
    writeFileSync(join(this.dir, `take-${shot}.json`), JSON.stringify({ shot, about, filmedAt, pictures, count, clicks, typing, marks, cuts, boxes, states }));
  }

  /** Writes <shot>.mp4 and <shot>.json. */
  async save() {
    this.keep();
    const file = join(CAPTURE, `${this.shot}.mp4`);
    await encode(this.pictures, file);
    const probe = await run("ffprobe", ["-v", "error", "-count_packets", "-select_streams", "v:0", "-show_entries", "stream=codec_name,pix_fmt,width,height,r_frame_rate,nb_read_packets,duration", "-of", "json", file]);
    const s = JSON.parse(probe).streams[0];
    if (Number(s.nb_read_packets) !== this.count || s.width !== VIEW.width * VIEW.scale || s.height !== VIEW.height * VIEW.scale) throw new Error(`${this.shot}.mp4 is not what was filmed: ${probe}`);
    const events = [
      ...this.clicks.map((e) => ({ t: e.t, kind: "click", x: e.x, y: e.y, label: e.label })),
      ...this.typing.map((e) => ({ t: e.t, kind: "typing", x: e.x, y: e.y, label: e.label, text: e.text, until: e.until })),
      ...this.marks.map((e) => ({ t: e.t, kind: "state", x: e.x ?? null, y: e.y ?? null, label: e.label })),
      ...this.cuts.map((e) => ({ t: e.t, kind: "cut", x: null, y: null, label: e.what })),
    ].sort((a, b) => a.t - b.t);
    const json = {
      shot: this.shot, file: `${this.shot}.mp4`, ...this.about,
      duration: Number(s.duration), fps: FPS, frames: this.count, size: { width: s.width, height: s.height }, viewport: VIEW,
      codec: s.codec_name, pixelFormat: s.pix_fmt, filmedAt: this.filmedAt,
      events, clicks: this.clicks, typing: this.typing, marks: this.marks, cuts: this.cuts, boxes: this.boxes, states: this.states,
    };
    writeFileSync(join(CAPTURE, `${this.shot}.json`), `${JSON.stringify(json, null, 2)}\n`);
    return json;
  }
}

/* ---------- ffmpeg ---------- */

export function run(cmd, args, feed) {
  return new Promise((ok, no) => {
    const p = spawn(cmd, args, { windowsHide: true, stdio: [feed ? "pipe" : "ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", no);
    p.on("close", (code) => (code === 0 ? ok(out) : no(new Error(`${cmd} failed: ${err.slice(-2000)}`))));
    if (feed) {
      p.stdin.on("error", () => {}); // ffmpeg's own message says why it stopped
      void feed(p.stdin).finally(() => p.stdin.end());
    }
  });
}

/** Pictures to H.264, constant 30 fps, 8-bit 4:2:0 in BT.709. */
const encode = (pictures, file) =>
  run(
    "ffmpeg",
    ["-v", "error", "-y", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "png", "-i", "-", "-an",
      "-vf", "scale=flags=lanczos+accurate_rnd:out_color_matrix=bt709:out_range=tv,format=yuv420p",
      "-c:v", "libx264", "-preset", "slow", "-crf", "14", "-g", String(FPS), "-r", String(FPS), "-threads", "6",
      "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv", "-movflags", "+faststart", file],
    async (pipe) => {
      for (const p of pictures) {
        const png = readFileSync(p.file);
        for (let i = 0; i < p.n; i++) if (!pipe.write(png)) await new Promise((r) => pipe.once("drain", r));
      }
    },
  );
