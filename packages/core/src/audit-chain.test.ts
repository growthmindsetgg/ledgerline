/** The audit log's hash chain: the exact bytes hashed, since hashes already stamped on Stellar must keep matching. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { AUDIT_GENESIS, chainHash, type AuditEventBody } from "./audit-chain.ts";

const event = (seq: number, data: unknown): AuditEventBody => ({ seq, workspaceId: "ws", actor: "u1", action: "member.approved", subject: "u2", data, at: "2026-12-25T10:00:00.000Z" });

test("each hash is sha256 of the one before it and the event with its keys in order", () => {
  const written = '{"action":"member.approved","actor":"u1","at":"2026-12-25T10:00:00.000Z","data":{"a":"Zoë","b":1},"seq":1,"subject":"u2","workspaceId":"ws"}';
  const first = chainHash(AUDIT_GENESIS, event(1, { b: 1, a: "Zoë" }));
  assert.equal(first, createHash("sha256").update(AUDIT_GENESIS + written, "utf8").digest("hex"));
  assert.equal(first, chainHash(AUDIT_GENESIS, event(1, { a: "Zoë", b: 1 })));
});

test("changing an earlier event changes every hash after it", () => {
  const head = (note: string) => chainHash(chainHash(AUDIT_GENESIS, event(1, { note })), event(2, {}));
  assert.notEqual(head("as written"), head("edited"));
});

test("a damaged hash before it shows up as a mismatch, not as a crash", () => {
  const good = "a".repeat(64);
  for (const bad of ["", "a".repeat(63), "A".repeat(64)]) assert.notEqual(chainHash(bad, event(2, {})), chainHash(good, event(2, {})));
});
