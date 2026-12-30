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
