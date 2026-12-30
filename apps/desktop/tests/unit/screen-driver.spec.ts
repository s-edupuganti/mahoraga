import { expect, test } from "@playwright/test";
import {
  checkDriveStatus,
  type ScreenBinding,
  type ScreenDriver,
  type ScreenStatusEvidence,
} from "../../contracts/screen-driver";

function sample(route: ScreenBinding["route"]) {
  const target = {
    port: 8765,
    session: "session",
    generation: 1,
    mode: "drive",
    build: "build",
    maxAgeMs: 50,
  } as const;
  const binding: ScreenBinding = {
    driverId: "driver",
    revision: 1,
    route,
    threadId: "thread",
    requestId: "request",
    callId: "call",
    target,
  };
  const request = { op: "status", probe: "nonce" } as const;
  const value = {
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
  return {
    binding,
    request,
    port: target.port,
    elapsedMs: 30,
    reply: { value },
  } satisfies ScreenStatusEvidence;
}

for (const route of ["raw", "direct", "delegated"] as const) {
  test(`Drive on ${route} only advances a current probe to the normal policy check`, () => {
    const evidence = sample(route);
    const { binding } = evidence;
    expect(checkDriveStatus(evidence, binding)).toBe("check_permission");
    // Stop retires the active binding. A new call on the same port cannot
    // claim the old probe, even when every visible identifier is reused.
    expect(checkDriveStatus(evidence, undefined)).toBe("stale");
    expect(checkDriveStatus(evidence, { ...binding })).toBe("stale");
    expect(checkDriveStatus(evidence, { ...binding, requestId: "next" })).toBe("stale");
    expect(checkDriveStatus({ ...evidence, unresolvedAction: { ack: "lost" } }, binding)).toBe(
      "unverified",
    );
    expect(checkDriveStatus({ ...evidence, elapsedMs: 31 }, binding)).toBe("stale");
  });
}

test("Drive fails closed on bad clocks, unsupported modes and mismatched controller evidence", () => {
  const evidence = sample("direct");
  const {
    binding,
    reply: { value },
  } = evidence;
  for (const elapsedMs of [-1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(checkDriveStatus({ ...evidence, elapsedMs }, binding)).toBe("unknown");
  }
  for (const change of [
    { session: "other" },
    { generation: 2 },
    { build: "wrong" },
    { mode: "guide" },
    { pendingConfirmation: true },
    { frameAgeMs: -1 },
    { inputReady: "true" },
  ]) {
    expect(
      checkDriveStatus({ ...evidence, reply: { value: { ...value, ...change } } }, binding),
    ).not.toBe("check_permission");
  }
});

test("a replacement driver can be ready without a command or a port", () => {
  const ready: ReturnType<ScreenDriver<unknown>["state"]> = { status: "ready" };
  expect(ready).toEqual({ status: "ready" });
  const evidence = sample("direct");
  const { port, ...target } = evidence.binding.target;
  const binding: ScreenBinding = { ...evidence.binding, target };
  // A portless driver must supply its own status proof. The current adapter
  // cannot accept a reply from an arbitrary port.
  expect(port).toBe(evidence.port);
  expect(checkDriveStatus({ ...evidence, binding }, binding)).toBe("wrong_port");
});

test("the desktop status check agrees with all offline readiness examples", async () => {
  // Use the same checked-in evidence as the disposable socket tests. Only this
  // test imports the lab. The production contract has no dependency on it.
  type Example = Omit<ScreenStatusEvidence, "binding"> & {
    name: string;
    expected: string;
    target: ScreenBinding["target"];
  };
  const { examples } =
    (await import("../../../../scripts/freefall-lab/readiness/examples.mjs")) as {
      examples: Example[];
    };
  expect(examples.length).toBeGreaterThanOrEqual(23);
  for (const { name, expected, target, ...probe } of examples) {
    const binding = { ...sample("direct").binding, target };
    expect(checkDriveStatus({ ...probe, binding }, binding), name).toBe(expected);
  }
});

for (const [blockedReason, decision] of [
  ["permission_denied", "denied"],
  ["held", "held"],
] as const) {
  test(`a current ${decision} reply explains why even when no fresh frame exists`, () => {
    const probe = sample("direct");
    const { binding } = probe;
    const blocked = { ...probe.reply.value, inputReady: false, blockedReason };
    for (const frameAgeMs of [20, 500, null]) {
      const reply = { value: { ...blocked, frameAgeMs } };
      expect
        .soft(checkDriveStatus({ ...probe, reply }, binding), String(frameAgeMs))
        .toBe(decision);
    }
    const { frameAgeMs: _, ...withoutFrame } = blocked;
    expect(checkDriveStatus({ ...probe, reply: { value: withoutFrame } }, binding)).toBe(decision);
  });

  test(`a ${decision} report must still come from the current controller in time`, () => {
    const probe = sample("direct");
    const { binding } = probe;
    const value = { ...probe.reply.value, inputReady: false, blockedReason, frameAgeMs: null };
    const evidence = { ...probe, reply: { value } };
    const limit = binding.target.maxAgeMs;
    expect(checkDriveStatus({ ...evidence, elapsedMs: limit }, binding)).toBe(decision);
    expect(checkDriveStatus({ ...evidence, elapsedMs: limit + 1 }, binding)).toBe("stale");
    expect(checkDriveStatus({ ...evidence, elapsedMs: 12.4 }, binding)).toBe("unknown");
    expect(checkDriveStatus({ ...evidence, port: probe.port + 1 }, binding)).toBe("wrong_port");
    expect(checkDriveStatus(evidence, undefined)).toBe("stale");
    for (const [change, expected] of [
      [{ generation: 2 }, "stale"],
      [{ probe: "old" }, "stale"],
      [{ session: "other" }, "wrong_session"],
      [{ build: "other" }, "unknown"],
      [{ mode: "guide" }, "wrong_mode"],
      [{ capabilities: [] }, "unsupported"],
    ] as const) {
      const reply = { value: { ...value, ...change } };
      expect(checkDriveStatus({ ...probe, reply }, binding)).toBe(expected);
    }
  });
}

test("an old or absent frame cannot sustain a pending confirmation", () => {
  const probe = sample("direct");
  for (const [frameAgeMs, expected] of [
    [20, "waiting"],
    [500, "stale"],
    [null, "unknown"],
  ] as const) {
    const reply = { value: { ...probe.reply.value, pendingConfirmation: true, frameAgeMs } };
    expect(checkDriveStatus({ ...probe, reply }, probe.binding)).toBe(expected);
  }
});
