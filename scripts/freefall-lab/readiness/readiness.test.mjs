import assert from "node:assert/strict";
import test from "node:test";
import { verdict } from "./verdict.mjs";
import { examples } from "./examples.mjs";

for (const example of examples) {
  test(example.name, () => {
    assert.equal(verdict(example), example.expected);
  });
}

test("a missing or unknown field cannot increase access", () => {
  const ready = examples.find(({ name }) => name === "ready");
  const { value } = ready.reply;
  const cannotProceed = (reply) =>
    assert.notEqual(verdict({ ...ready, reply }), "check_permission");
  for (const field of Object.keys(value)) {
    const partial = { ...value };
    delete partial[field];
    cannotProceed({ value: partial });
    cannotProceed({ value: { ...value, [field]: "unknown" } });
  }
  cannotProceed({ value, offline: true });
  cannotProceed({ value: { ...value, extra: true } });
  cannotProceed({ value: { ...value, capabilities: ["status", "future"] } });
  cannotProceed(undefined);
});

test("missing caller evidence or a different operation cannot pass the Drive check", () => {
  const ready = examples.find(({ name }) => name === "ready");
  for (const field of ["target", "request", "port", "elapsedMs"]) {
    assert.notEqual(verdict({ ...ready, [field]: undefined }), "check_permission", field);
  }
  for (const field of Object.keys(ready.target)) {
    const target = { ...ready.target };
    delete target[field];
    assert.notEqual(verdict({ ...ready, target }), "check_permission", field);
  }
  const target = { ...ready.target, session: null };
  const reply = { value: { ...ready.reply.value, session: null } };
  assert.notEqual(verdict({ ...ready, target, reply }), "check_permission");
  const request = { ...ready.request, op: "tasks" };
  assert.notEqual(verdict({ ...ready, request }), "check_permission");
});

test("a fresh status after an acknowledgement was lost cannot replay the action", () => {
  const lost = examples.find(({ name }) => name === "lost-ack");
  assert.equal(lost.unresolvedAction.ack, "lost");
  assert.equal(verdict({ ...lost, unresolvedAction: undefined }), "check_permission");
  assert.equal(verdict(lost), "unverified");
  assert.equal(verdict({ ...lost, unresolvedAction: {} }), "unverified");
});

test("only synthetic identifiers, control fields and fixed words are shared", () => {
  const keys = new Set(
    `target port session generation mode build maxAgeMs elapsedMs request op probe
    reply value error offline protocol capabilities frameAgeMs capture activeJob inputReady
    takeoverReady pendingConfirmation blockedReason unresolvedAction thread job revision action ack`.split(
      /\s+/,
    ),
  );
  const words = new Set([
    "status",
    "drive",
    "background",
    "running",
    "paused",
    "permission_denied",
    "held",
    "unauthorized",
    "lost",
    "future",
    "unknown operation",
  ]);
  function check(value) {
    if (Array.isArray(value)) return value.forEach(check);
    if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        assert.ok(keys.has(key), "unexpected control field");
        check(child);
      }
    } else if (typeof value === "string")
      assert.ok(words.has(value) || /^fixture-[1-9]$/.test(value), "unexpected control text");
    else assert.ok(value === null || typeof value === "boolean" || Number.isSafeInteger(value));
  }
  for (const { name, expected, ...pair } of examples) {
    assert.match(name, /^[a-z-]+$/);
    assert.match(expected, /^[a-z_]+$/);
    check(pair);
  }
});
