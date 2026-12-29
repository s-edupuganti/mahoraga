import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { examples } from "./examples.mjs";

// A test oracle for the proposed Drive probe. No status result authorizes input.
function verdict({ target, request, port, elapsedMs, reply, unresolvedAction }) {
  if (unresolvedAction !== undefined) return "unverified";
  if (request?.op !== "status" || target?.mode !== "drive") return "unknown";
  const ids = [request.probe, target.session, target.build];
  if (!ids.every((id) => typeof id === "string" && id.trim())) return "unknown";
  if (!Number.isSafeInteger(target.generation) || target.generation < 1) return "unknown";
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port !== target.port)
    return "wrong_port";
  if (reply === null) return "disconnected";
  if (!reply || Object.keys(reply).length !== 1) return "unknown";
  if (reply.offline === true) return "offline";
  if (reply.error === "unknown operation") return "legacy";
  if (reply.error === "unauthorized") return "unauthorized";
  const { protocol, capabilities, frameAgeMs, ...status } = reply.value ?? {};
  if (protocol !== 1 || !isDeepStrictEqual(capabilities, ["status"])) return "unsupported";
  if (status.session !== target.session) return "wrong_session";
  if (status.generation !== target.generation || status.probe !== request.probe) return "stale";
  if (status.blockedReason === "permission_denied") return "denied";
  if (status.blockedReason === "held") return "held";
  if (status.pendingConfirmation === true) return "waiting";
  if (status.mode && status.mode !== target.mode) return "wrong_mode";

  // Bound the whole round trip on the caller's clock. No clock synchronization needed.
  const ages = [elapsedMs, frameAgeMs, target.maxAgeMs];
  if (!ages.every((n) => Number.isSafeInteger(n) && n >= 0)) return "unknown";
  if (elapsedMs + frameAgeMs > target.maxAgeMs) return "stale";
  return isDeepStrictEqual(status, {
    probe: request.probe,
    build: target.build,
    session: target.session,
    generation: target.generation,
    mode: target.mode,
    inputReady: true,
    takeoverReady: true,
    capture: "running",
    activeJob: null,
    pendingConfirmation: false,
    blockedReason: null,
  })
    ? "check_permission"
    : "unknown";
}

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
