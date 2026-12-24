import assert from "node:assert/strict";
import { test } from "node:test";
import { isHeic } from "./heic.ts";

const file = (brand: string, box = "ftyp") => new Uint8Array(Buffer.from(`\0\0\0\x18${box}${brand}\0\0\0\0`, "latin1"));

test("an iPhone photo is known by its bytes", () => {
  for (const brand of ["heic", "heix", "hevc", "mif1"]) assert.equal(isHeic(file(brand)), true, brand);
});

test("other files are not mistaken for one", () => {
  for (const brand of ["isom", "mp42", "avif"]) assert.equal(isHeic(file(brand)), false, brand);
  assert.equal(isHeic(file("heic", "free")), false);
  assert.equal(isHeic(new Uint8Array(Buffer.from("Paid to heic cafe, total 12.00"))), false);
  assert.equal(isHeic(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), false);
  assert.equal(isHeic(new Uint8Array(0)), false);
});
