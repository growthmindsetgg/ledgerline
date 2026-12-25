/**
 * Makes a clip again from the pictures of its last take, without filming or paying again:
 *
 *   node promo/capture-tools/again.mjs X1        the whole take
 *   node promo/capture-tools/again.mjs X1 8.0    only its first 8 seconds
 */
import { Film, browserState } from "./lib.mjs";

const [shot, end] = process.argv.slice(2);
if (!shot) throw new Error("Say which shot, for example X1");
const { home } = await browserState();
const film = Film.again(home, shot);
if (end) film.endAt(Number(end));
const j = await film.save();
console.log(`${j.file}: ${j.duration} s, ${j.frames} frames`);
for (const s of j.states) console.log(`  ${s.t}  ${s.png}`);
