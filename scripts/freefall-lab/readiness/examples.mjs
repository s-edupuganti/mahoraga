// Proposed B1 examples only. The target and timing are local evidence, never wire fields.
const target = {
  port: 8765,
  build: "fixture-1",
  session: "fixture-3",
  generation: 4,
  mode: "drive",
  maxAgeMs: 250,
};
const request = { op: "status", probe: "fixture-2" };
const ready = {
  protocol: 1,
  capabilities: ["status"],
  probe: request.probe,
  build: target.build,
  session: target.session,
  generation: target.generation,
  mode: target.mode,
  inputReady: true,
  takeoverReady: true,
  capture: "running",
  frameAgeMs: 20,
  activeJob: null,
  pendingConfirmation: false,
  blockedReason: null,
};

function sample(name, expected, changes = {}, context = {}) {
  return {
    name,
    expected,
    target,
    request,
    port: target.port,
    elapsedMs: 10,
    reply: { value: { ...ready, ...changes } },
    ...context,
  };
}

const withoutMode = { ...ready };
delete withoutMode.mode;

export const examples = [
  sample("ready", "check_permission"),
  sample("legacy", "legacy", {}, { reply: { error: "unknown operation" } }),
  sample("missing-mode", "unknown", {}, { reply: { value: withoutMode } }),
  sample("changed-mode", "wrong_mode", { mode: "background" }),
  sample("unknown-capability", "unsupported", { capabilities: ["future"] }),
  sample("previous-generation", "stale", { generation: 3 }),
  sample("previous-probe", "stale", { probe: "fixture-1" }),
  sample("late-reply", "stale", {}, { elapsedMs: 240 }),
  sample("old-frame", "stale", { frameAgeMs: 500 }),
  sample("wrong-session", "wrong_session", { session: "fixture-2" }),
  sample("wrong-port", "wrong_port", {}, { port: 8766 }),
  sample("wrong-build", "unknown", { build: "fixture-2" }),
  sample("missing-permission", "denied", { inputReady: false, blockedReason: "permission_denied" }),
  sample("held", "held", { inputReady: false, blockedReason: "held" }),
  sample("confirmation", "waiting", { pendingConfirmation: true }),
  sample("busy", "unknown", { activeJob: "fixture-2" }),
  sample("capture-paused", "unknown", { capture: "paused" }),
  sample("takeover-unavailable", "unknown", { takeoverReady: false }),
  sample("inconsistent", "unknown", {}, { reply: { offline: true, value: ready } }),
  sample("offline", "offline", {}, { reply: { offline: true } }),
  sample("unauthorized", "unauthorized", {}, { reply: { error: "unauthorized" } }),
  sample("disconnected", "disconnected", {}, { reply: null }),
  sample(
    "lost-ack",
    "unverified",
    {},
    {
      unresolvedAction: {
        generation: target.generation,
        thread: "fixture-4",
        job: "fixture-5",
        revision: 2,
        action: "fixture-6",
        ack: "lost",
      },
    },
  ),
];
