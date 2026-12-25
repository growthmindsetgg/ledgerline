/**
 * Reading an uploaded PDF, in a thread of its own.
 *
 * A PDF of one kilobyte can unpack to gigabytes or keep pdf.js busy for minutes, and that only shows while it is being
 * read. The server does everything on one thread, so everybody else would have to wait. So the PDFs are read one at a
 * time in a second thread, each with a fixed time and a fixed amount of memory. One that needs more is given up on,
 * and a person looks at it.
 *
 * This file is also what that thread runs. It must not import extract.ts: the thread would load the Claude library too.
 */
import { existsSync } from "node:fs";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { getDocumentProxy, getResolvedPDFJS } from "unpdf";
import { readPdfText } from "./pdf.ts";

export interface PdfReading {
  /** pdf.js could open the file. */
  opened: boolean;
  /** The text layer without the parts that don't show on the page. Null when there is no usable one. */
  text: string | null;
  /** The lines of the text layer that nobody can see on the page. */
  unseen: string[];
  /** Why the file was not read in full, for the person who looks at it instead. */
  doubt: string | null;
}

const ZERO_WIDTH = /[\u200b-\u200f\u2060\ufeff\u00ad]/g;
/** One printed line: no zero-width characters, ordinary spaces, and at most 40 of them in a row (some patterns get very slow on more). */
export const tidy = (l: string) => l.replace(ZERO_WIDTH, "").replace(/[\u00a0\u2007\u202f\t]+/g, " ").replace(/\s{40,}/g, (gap) => gap.slice(0, 40)).trim();

// ----- text a person can't see ------------------------------------------------------

type Matrix = [number, number, number, number, number, number];
const times = (m: Matrix, n: Matrix): Matrix => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const matrix = (a: ArrayLike<number> | undefined): Matrix => (a ? [a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!] : [1, 0, 0, 1, 0, 0]);
type Rgb = [number, number, number];
type Point = [number, number];
/** Numbers that follow each step of a pdf.js path: move, line, curve, quadratic curve, close. The last two are the point it goes to. */
const PATH_STEPS = [2, 2, 6, 4, 0];
/** The outlines of a path, curves taken as straight lines. */
function outlines(path: ArrayLike<number>, ctm: Matrix): Point[][] {
  const out: Point[][] = [];
  for (let i = 0; i < path.length; ) {
    const step = path[i]!;
    const n = PATH_STEPS[step];
    if (n === undefined) return [];
    if (step === 0 || !out.length) out.push([]);
    if (n) out.at(-1)!.push([times(ctm, [1, 0, 0, 1, path[i + n - 1]!, path[i + n]!])[4], times(ctm, [1, 0, 0, 1, path[i + n - 1]!, path[i + n]!])[5]]);
    i += n + 1;
  }
  return out;
}
interface Shape {
  outlines: Point[][];
  box: [number, number, number, number];
  /** Made with the non-zero rule: where its parts overlap is inside too. */
  nonzero?: boolean;
}
function shapeOf(path: ArrayLike<number>, ctm: Matrix): Shape {
  const lines = outlines(path, ctm);
  const box: Shape["box"] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const o of lines) for (const [x, y] of o) (box[0] = Math.min(box[0], x)), (box[1] = Math.min(box[1], y)), (box[2] = Math.max(box[2], x)), (box[3] = Math.max(box[3], y));
  return { outlines: lines, box };
}
/** Is the point inside the shape? A frame's hole is not. */
function inside({ outlines: shape, box, nonzero }: Shape, [x, y]: Point, look: (n: number) => void): boolean {
  look(1);
  if (x < box[0] || y < box[1] || x > box[2] || y > box[3]) return false;
  let crossings = 0;
  let turns = 0;
  for (const o of shape) {
    look(o.length);
    o.forEach(([ax, ay], i) => {
      const [bx, by] = o[(i + 1) % o.length]!;
      if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) {
        crossings++;
        turns += by > ay ? 1 : -1;
      }
    });
  }
  return nonzero ? turns !== 0 : crossings % 2 === 1;
}

/**
 * How much comparing one PDF may cost. A file of thousands of boxes stops here after a moment, instead of holding the
 * thread until LIMITS.ms while other PDFs wait, and a person looks at it with its text still read.
 */
const MAX_LOOKS = 4_000_000;

/**
 * Text in a PDF's text layer that doesn't show on the page: the colour of what is behind it, transparent, drawn
 * without ink, painted over, cut off by a clip, too small to read, or off the page. The invisible text under a scan
 * (its OCR) is not reported. A line at a time; `checked` is false when the file could not be examined to the end.
 */
async function unseenPdfText(bytes: Buffer): Promise<{ lines: string[]; checked: boolean }> {
  const out: string[] = [];
  const found = () => out.map(tidy).filter((l) => l.replace(/\s/g, "").length >= 3);
  let looks = 0;
  const look = (n: number) => {
    if ((looks += n) > MAX_LOOKS) throw new Error("too much to compare");
  };
  try {
    const { OPS } = await getResolvedPDFJS();
    const FILLS = new Set([OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
    const IMAGES = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject]);
    const doc = await getDocumentProxy(new Uint8Array(bytes));
    for (let p = 1; p <= Math.min(doc.numPages, 10); p++) {
      const page = await doc.getPage(p);
      const [x0, y0, x1, y1] = page.view as [number, number, number, number];
      const { fnArray, argsArray } = await page.getOperatorList();
      let s = { ctm: matrix(undefined), fill: [0, 0, 0] as Rgb | null, alpha: 1, blend: "source-over", clips: [] as Shape[], mode: 0, size: 0, leading: 0 };
      const stack: (typeof s)[] = [];
      let line = matrix(undefined);
      // What has been painted so far. rgb null: a picture or a pattern. Not solid: what is under it shows through.
      const painted: { shape: Shape; clips: Shape[]; rgb: Rgb | null; picture: boolean; solid: boolean; alpha: number; multiply: boolean }[] = [];
      const covers = (b: (typeof painted)[number], at: Point) => inside(b.shape, at, look) && b.clips.every((c) => inside(c, at, look));
      /** The colour behind a point, seen through whatever lets light through. Null: a picture or a pattern. */
      const behind = (at: Point): Rgb | null => {
        const veils: typeof painted = [];
        let colour: Rgb | null = [255, 255, 255];
        for (let k = painted.length - 1; k >= 0; k--) {
          const b = painted[k]!;
          if (!covers(b, at)) continue;
          if (b.solid) {
            colour = b.rgb;
            break;
          }
          veils.push(b);
        }
        for (const b of veils.reverse()) {
          if (colour) colour = colour.map((c, k) => c * (1 - b.alpha) + (b.multiply ? (b.rgb![k]! * c) / 255 : b.rgb![k]!) * b.alpha) as Rgb;
        }
        return colour;
      };
      /** Is the point under one of the shapes painted from `from` on? */
      const under = (from: number, kind: (b: (typeof painted)[number]) => boolean, at: Point) => {
        for (let k = from; k < painted.length; k++) {
          look(1);
          if (kind(painted[k]!) && covers(painted[k]!, at)) return true;
        }
        return false;
      };
      const UNIT = [0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 4];
      const everywhere = shapeOf(UNIT, [x1 - x0, 0, 0, y1 - y0, x0, y0]);
      const runs: { text: string; at: Point; y: number; hidden: boolean; noInk: boolean; before: number }[] = [];
      let clipping: "nonzero" | "evenodd" | null = null;
      fnArray.forEach((fn: number, i: number) => {
        const a = argsArray[i] as any;
        if (fn === OPS.save) stack.push({ ...s });
        else if (fn === OPS.restore) s = stack.pop() ?? s;
        else if (fn === OPS.transform) s.ctm = times(s.ctm, matrix(a));
        else if (fn === OPS.paintFormXObjectBegin) {
          stack.push({ ...s });
          if (a?.[0]) s.ctm = times(s.ctm, matrix(a[0]));
        } else if (fn === OPS.paintFormXObjectEnd) s = stack.pop() ?? s;
        else if (fn === OPS.setFillRGBColor) {
          const hex = typeof a[0] === "string" ? parseInt(a[0].slice(1), 16) : null;
          s.fill = hex === null ? [a[0], a[1], a[2]] : [hex >> 16, (hex >> 8) & 255, hex & 255];
        } else if (fn === OPS.setFillColorN) s.fill = null;
        else if (fn === OPS.setGState) {
          for (const [k, v] of a[0]) k === "ca" ? (s.alpha = v) : k === "BM" && (s.blend = v);
        } else if (fn === OPS.setTextRenderingMode) s.mode = a[0];
        else if (fn === OPS.setFont) s.size = Math.abs(a[1]);
        else if (fn === OPS.setLeading) s.leading = a[0];
        else if (fn === OPS.beginText) line = matrix(undefined);
        else if (fn === OPS.setTextMatrix) line = matrix(a.length === 1 ? a[0] : a);
        else if (fn === OPS.moveText || fn === OPS.setLeadingMoveText) {
          line = times(line, [1, 0, 0, 1, a[0], a[1]]);
          if (fn === OPS.setLeadingMoveText) s.leading = -a[1];
        }
        else if (fn === OPS.nextLine) line = times(line, [1, 0, 0, 1, 0, -s.leading]); // down the page
        else if (fn === OPS.clip || fn === OPS.eoClip) clipping = fn === OPS.clip ? "nonzero" : "evenodd";
        else if (fn === OPS.constructPath) {
          const path = a[1]?.[0];
          const solid = s.alpha > 0.9 && s.blend === "source-over";
          const veil = !!s.fill && s.alpha > 0.02 && (s.blend === "source-over" || s.blend === "multiply");
          if (FILLS.has(a[0]) && path && (solid || veil)) painted.push({ shape: shapeOf(path, s.ctm), clips: s.clips, rgb: s.fill, picture: false, solid, alpha: s.alpha, multiply: s.blend === "multiply" });
          if (clipping && path) {
            const clip = shapeOf(path, s.ctm);
            look(s.clips.length); // the list is copied
            if (clip.outlines.length) s.clips = [...s.clips, { ...clip, nonzero: clipping === "nonzero" }];
          }
          clipping = null;
        } else if (fn === OPS.shadingFill) painted.push({ shape: everywhere, clips: s.clips, rgb: null, picture: false, solid: true, alpha: 1, multiply: false });
        else if (IMAGES.has(fn)) painted.push({ shape: shapeOf(UNIT, s.ctm), clips: s.clips, rgb: null, picture: true, solid: true, alpha: 1, multiply: false });
        else if (fn === OPS.showText) {
          const glyphs = a[0] as (number | { unicode?: string; width?: number })[];
          const text = glyphs.map((g) => (typeof g === "number" ? "" : (g.unicode ?? ""))).join("");
          const at = times(s.ctm, line);
          const height = s.size * Math.hypot(at[2], at[3]);
          const [x, y] = [at[4] + height * 0.2, at[5] + height * 0.3];
          const back = behind([x, y]);
          const sameColour = !!s.fill && !!back && s.fill.every((c, k) => Math.abs(c - back[k]!) <= 12);
          const noInk = s.mode === 3 || s.mode === 7;
          const offPage = x < x0 - 1 || x > x1 + 1 || y < y0 - 1 || y > y1 + 1;
          // Cut off: a clip leaves out its start, its middle and its end.
          const wide = (glyphs.reduce((w: number, g) => w + (typeof g === "number" ? -g : (g.width ?? 0)), 0) / 1000) * s.size;
          const along = [0, 0.5, 1].map((part): Point => [x + at[0] * wide * part, y + at[1] * wide * part]);
          const cutOff = !noInk && s.clips.some((c) => !along.some((q) => inside(c, q, look)));
          runs.push({ text, noInk, at: [x, y], before: painted.length, y: at[5], hidden: (s.mode < 3 && sameColour) || s.alpha < 0.05 || (height > 0 && height < 1.5) || offPage || cutOff });
        }
      });
      let open: { text: string; y: number } | null = null;
      for (const r of runs) {
        // The text of a scan lies under or over its picture, whichever is drawn first.
        r.hidden ||= r.noInk ? !under(0, (b) => b.picture, r.at) : under(r.before, (b) => b.solid && !!b.rgb, r.at);
        if (r.hidden && open && Math.abs(open.y - r.y) < 1) open.text += r.text;
        else if (r.hidden) out.push(...(open ? [open.text] : [])), (open = { text: r.text, y: r.y });
        else if (r.text.trim() && open) out.push(open.text), (open = null);
      }
      if (open) out.push(open.text);
    }
    return { lines: found(), checked: true };
  } catch {
    return { lines: found(), checked: false };
  }
}

/**
 * The text layer without the parts that don't show, so no field or sum rests on them. A part is found whatever blanks
 * stand between its letters, and the first place where it is all there is on its lines goes before any other.
 */
function withoutUnseen(text: string, unseen: string[]): string {
  let out = text;
  for (const u of unseen) {
    const part = u.replace(/\s/g, "");
    // The text without its blanks, and where each letter of it stands.
    let solid = "";
    const at: number[] = [];
    for (let i = 0; i < out.length; i++) if (!/\s/.test(out[i]!)) (solid += out[i]), at.push(i);
    let found: [number, number] | null = null;
    for (let k = solid.indexOf(part); k >= 0; k = solid.indexOf(part, k + 1)) {
      let [from, to] = [at[k]!, at[k + part.length - 1]! + 1];
      found ??= [from, to];
      while (/[ \t]/.test(out[from - 1] ?? "")) from--;
      while (/[ \t]/.test(out[to] ?? "")) to++;
      if (!/[^\n\r\u2028\u2029]/.test((out[from - 1] ?? "") + (out[to] ?? ""))) {
        found = [from, to];
        break;
      }
    }
    if (found) out = out.slice(0, found[0]) + out.slice(found[1]);
  }
  return out;
}

// ----- the thread -------------------------------------------------------------------

/**
 * What one PDF may use before it is given up on, and how long it waits for others. A scan of ten large pages, the most
 * that is read, took 6 seconds and 215 MB on a busy PC.
 */
const LIMITS = { ms: 20_000, bytes: 512 * 1024 ** 2, waitMs: 60_000 };
const GIVEN_UP: PdfReading = { opened: true, text: null, unseen: [], doubt: "the PDF takes too long or too much memory to read" };
/** For a PDF that only waited too long: nothing is known against it. */
const NOT_OPENED: PdfReading = { ...GIVEN_UP, doubt: "the server was busy with other PDFs and didn't open this one (uploading it again can help)" };
/** More hidden text than this is not looked through: the file goes to a person as it is. */
const MAX_UNSEEN = { lines: 200, letters: 20_000 };
/** Where readPdfText stops. */
const MAX_TEXT = 20_000;
/** Signs of a picture or a packed part in the file. Names can be spelled in codes that start with #. */
const PACKED = /Filter|Image|#|\bBI\b/;

async function examine(bytes: Buffer): Promise<PdfReading> {
  const { opened, text } = await readPdfText(bytes);
  if (text === null) return { opened, text, unseen: [], doubt: null };
  // Text in the PDF that nobody can see on the page: reported, and kept out of the fields.
  const { lines: unseen, checked } = await unseenPdfText(bytes);
  if (unseen.length > MAX_UNSEEN.lines || unseen.join("").length > MAX_UNSEEN.letters) return { opened, text: null, unseen: [], doubt: "the PDF has too much text that can't be seen on the page" };
  const seen = withoutUnseen(text, unseen);
  const doubts = checked ? [] : ["the PDF could not be checked for text that can't be seen"];
  // A text that was cut must not pass for a whole one because its hidden parts are gone.
  if (text.length >= MAX_TEXT && seen.length < MAX_TEXT) doubts.push("the receipt is too long to read in full");
  return { opened, text: seen, unseen, doubt: doubts.join("; ") || null };
}

if (workerData?.reads === "pdf") {
  // What pdf.js has to say about a broken file: a bad one says it a million times, and the server would have to print it.
  console.warn = () => {};
  parentPort!.on("message", async (bytes: Uint8Array) => {
    const file = Buffer.from(bytes);
    const reading = await examine(file);
    // pdf.js goes on unpacking pictures after its answer, and it keeps a part of every file. So this thread only reads
    // another PDF when there was nothing to unpack in this one, and while it is small. Otherwise a new one starts.
    const { heapUsed, external } = process.memoryUsage();
    parentPort!.postMessage({ reading, worn: PACKED.test(file.toString("latin1")) || heapUsed + external > 100e6 });
  });
}

/** The one-file server on Vercel has the thread's code in a file next to it (scripts/build-vercel.ts). */
const THREAD = new URL(import.meta.url.endsWith(".ts") ? import.meta.url : "./pdf-thread.mjs", import.meta.url);
let thread: Worker | null = null;

/** Async, so that a thread that can't be started is a refusal its caller can catch. */
async function inThread(bytes: Buffer, limits: typeof LIMITS): Promise<PdfReading> {
  if (!thread) {
    // A thread that reaches the limit of its JavaScript heap can take the whole program down with it. So that limit is
    // far above LIMITS.bytes, which is watched from here.
    const started = new Worker(THREAD, { workerData: { reads: "pdf" }, resourceLimits: { maxOldGenerationSizeMb: 4096 } });
    started.unref(); // an idle thread must not keep the program from ending
    started.on("error", (e) => console.warn("[pdf] the reading thread stopped:", e.message));
    started.on("exit", () => (thread = thread === started ? null : thread));
    thread = started;
  }
  const mine = thread;
  return new Promise((resolve) => {
    const memory = process.memoryUsage.rss();
    const done = ({ reading, worn }: { reading: PdfReading; worn: boolean }) => {
      clearInterval(watch);
      mine.off("message", done).off("exit", giveUp);
      if (worn) {
        thread = null; // the next PDF gets a new one
        void mine.terminate();
      }
      resolve(reading);
    };
    const giveUp = () => done({ reading: GIVEN_UP, worn: true });
    // Counted in steps, not by the clock: when the server is busy with something else, the answer can't come in either.
    let steps = 0;
    const watch = setInterval(() => {
      if (++steps * 50 > limits.ms || process.memoryUsage.rss() - memory > limits.bytes) giveUp();
    }, 50);
    mine.on("message", done).on("exit", giveUp);
    mine.postMessage(bytes);
  });
}

interface Waiting {
  by: string;
  bytes: Buffer;
  limits: typeof LIMITS;
  asked: number;
  answer: (reading: PdfReading) => void;
}
let waiting: Waiting[] = [];
let busy = false;

/**
 * Reads the waiting PDFs one at a time. The account that has had the least reading time goes first, so somebody who
 * sends many slow PDFs mostly waits for himself. The times are forgotten as soon as nobody waits.
 */
async function readWaiting(): Promise<void> {
  if (busy) return;
  busy = true;
  const had = new Map<string, number>();
  while (waiting.length) {
    const late = waiting.filter((w) => performance.now() - w.asked > w.limits.waitMs);
    for (const w of late) w.answer(NOT_OPENED);
    waiting = waiting.filter((w) => !late.includes(w));
    if (!waiting.length) break;
    const next = waiting.reduce((a, b) => ((had.get(b.by) ?? 0) < (had.get(a.by) ?? 0) ? b : a));
    waiting = waiting.filter((w) => w !== next);
    const t0 = performance.now();
    next.answer(await inThread(next.bytes, next.limits).catch(() => GIVEN_UP));
    had.set(next.by, (had.get(next.by) ?? 0) + performance.now() - t0);
    // The invoice check asks for its next PDF once it has this one: let it ask before the next is chosen.
    await new Promise((r) => setImmediate(r));
  }
  busy = false;
}

/** Reads a PDF when its turn comes. `by` is the account that sent it. Never throws. */
export function readPdf(bytes: Buffer, by = "", limits: Partial<typeof LIMITS> = {}): Promise<PdfReading> {
  if (!existsSync(THREAD)) {
    console.warn("[pdf] pdf-thread.mjs is missing from this build, so a slow PDF keeps everybody waiting");
    return examine(bytes);
  }
  return new Promise((answer) => {
    waiting.push({ by, bytes, limits: { ...LIMITS, ...limits }, asked: performance.now(), answer });
    void readWaiting();
  });
}
