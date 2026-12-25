/**
 * The proving library as the browser gets it (scripts/copy-bbjs.mjs): its public parameters come from our own site,
 * and there are enough of them for every circuit we use.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Barretenberg } from "@aztec/bb.js";

const bbjs = join(import.meta.dirname, "..", "public", "bbjs");

test("the proving library loads its parameters from our own site", () => {
  const lib = readFileSync(join(bbjs, "index.js"), "utf8");
  for (const file of ["g1.dat", "g2.dat"]) {
    assert.ok(!lib.includes(`crs.aztec.network/${file}`), `${file} is still fetched from outside`);
    assert.ok(lib.includes(`new URL("./crs/${file}", import.meta.url)`), `${file} is not loaded from /bbjs/crs`);
    assert.deepEqual(readFileSync(join(bbjs, "crs", file)), readFileSync(join(import.meta.dirname, "..", "crs", file)));
  }
});

test("the parameters we serve are long enough for every circuit", { timeout: 60_000 }, async () => {
  const have = readFileSync(join(bbjs, "crs", "g1.dat")).length / 64;
  const circuits = dirname(createRequire(import.meta.url).resolve("stellar-confidential-token-sdk/circuits/register.json"));
  const api = await Barretenberg.new({ threads: 1 });
  try {
    for (const file of readdirSync(circuits).filter((f) => f.endsWith(".json") && f !== "manifest.json")) {
      const { bytecode } = JSON.parse(readFileSync(join(circuits, file), "utf8")) as { bytecode: string };
      const [, size] = await api.acirGetCircuitSizes(new Uint8Array(gunzipSync(Buffer.from(bytecode, "base64"))), false, true);
      // bb.js asks for one point more than the circuit's size.
      assert.ok(size + 1 <= have, `${file} needs ${size + 1} points, apps/web/crs/g1.dat has ${have}`);
    }
  } finally {
    await api.destroy();
  }
});
