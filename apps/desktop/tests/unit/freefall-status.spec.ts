import { getEventListeners, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { ScreenBinding, ScreenStatusEvidence } from "../../contracts/screen-driver";
import { createDriveStatus } from "../../electron/freefall/status";

const port = 8765;
const target = Object.freeze({
  port,
  mode: "drive",
  generation: 2,
  session: "session",
  build: "build",
  maxAgeMs: 250,
} as const);
function pin(route: ScreenBinding["route"] = "direct"): ScreenBinding {
  return Object.freeze({
    driverId: "driver",
    revision: 1,
    route,
    threadId: "thread",
    requestId: "request",
    callId: "call",
    target,
  });
}
function ready(probe: string) {
  return {
    protocol: 1,
    capabilities: ["status"],
    probe,
    session: target.session,
    generation: target.generation,
    build: target.build,
    mode: target.mode,
    inputReady: true,
    takeoverReady: true,
    capture: "running",
    frameAgeMs: 20,
    activeJob: null,
    pendingConfirmation: false,
    blockedReason: null,
  };
}

type Answer = Pick<ScreenStatusEvidence, "port" | "reply">;

function fixture() {
  const state: { binding: ScreenBinding; unresolvedAction?: unknown } = { binding: pin() };
  const pending: { probe: string; signal: AbortSignal; resolve: (answer: Answer) => void }[] = [];
  let clock = 10;
  const status = createDriveStatus({
    current: () => state,
    now: () => clock,
    request: (destination, request, signal) => {
      expect(destination).toBe(port);
      return new Promise<Answer>((resolve) =>
        pending.push({ probe: request.probe, signal, resolve }),
      );
    },
  });
  function call(index: number) {
    const request = pending[index];
    if (!request) throw new Error("Missing status request");
    return request;
  }
  return { pending, call, state, status, advance: (ms: number) => (clock += ms) };
}

const signal = new AbortController().signal;

test("a new image-free request for each Pi route on just the pinned socket", async () => {
  const directory = await mkdtemp(join(tmpdir(), "probe-"));
  const path = join(directory, "control-" + port + ".sock");
  // This tests the wire shape. A slow CI host must not race the freshness clock.
  mock.timers.enable({ apis: ["setTimeout"] });
  const requests: unknown[] = [];
  const server = createServer((peer) => {
    let input = "";
    peer.setEncoding("utf8");
    peer.on("data", (chunk: string) => {
      input += chunk;
      if (!input.endsWith("\n")) return;
      const request = JSON.parse(input) as ScreenStatusEvidence["request"];
      requests.push(request);
      peer.end(JSON.stringify({ value: ready(request.probe) }) + "\n");
    });
  });
  try {
    server.listen(path);
    await once(server, "listening");
    for (const route of ["direct", "delegated", "raw"] as const) {
      const binding = pin(route);
      const status = createDriveStatus({
        current: () => ({ binding }),
        now: () => 1,
        request: async (destination, request, abort) => {
          const socket = createConnection({
            path: join(directory, "control-" + destination + ".sock"),
            signal: abort,
          });
          socket.setEncoding("utf8");
          let output = "";
          socket.on("data", (chunk: string) => (output += chunk));
          socket.write(JSON.stringify(request) + "\n");
          await once(socket, "end");
          return { port, reply: JSON.parse(output) as unknown };
        },
      });
      const receipt = await status(binding, signal);
      expect(receipt).toEqual({ binding, decision: "check_permission" });
      expect(receipt.binding).toBe(binding);
    }
    expect(requests).toEqual(Array(3).fill({ op: "status", probe: expect.any(String) }));
    expect(new Set(requests.map((row) => JSON.stringify(row))).size).toBe(3);
  } finally {
    mock.timers.reset();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("mutable pins, non-Drive modes and missing ports are held before connecting", async () => {
  const { state, status, pending } = fixture();
  for (const binding of [
    { ...pin() },
    Object.freeze({ ...pin(), target: { ...target } }),
    Object.freeze({ ...pin(), target: Object.freeze({ ...target, mode: "guide" as const }) }),
    Object.freeze({ ...pin(), target: Object.freeze({ ...target, port: undefined }) }),
  ]) {
    state.binding = binding;
    expect((await status(binding, signal)).decision).toBe(
      binding.target.port ? "unknown" : "wrong_port",
    );
  }
  expect(pending).toHaveLength(0);
});

test("a dropped connection returns only the binding and decision", async () => {
  const binding = pin();
  const status = createDriveStatus({
    current: () => ({ binding }),
    request: async () => {
      throw new Error("Private transport diagnostic");
    },
  });
  expect(await status(binding, signal)).toEqual({ binding, decision: "disconnected" });
});

test("same-port replacement and unresolved input block before and after the await", async () => {
  for (const issue of ["replacement", "uncertain"] as const) {
    const { status, state, pending, call } = fixture();
    const binding = state.binding;
    const result = status(binding, signal);
    if (issue === "replacement") state.binding = pin();
    else state.unresolvedAction = { ack: "lost" };
    call(0).resolve({ port, reply: { value: ready(call(0).probe) } });
    const decision = issue === "replacement" ? "stale" : "unverified";
    expect(await result).toEqual({ binding, decision });
    expect(await status(binding, signal)).toEqual({ binding, decision });
    expect(pending).toHaveLength(1);
  }
});

test("overlapping probes cannot borrow an earlier answer or redirect the latest call", async () => {
  const { status, state, call } = fixture();
  const old = state.binding;
  const first = status(old, signal);
  const current = (state.binding = pin("delegated"));
  const second = status(current, signal);
  expect(call(0).probe).not.toBe(call(1).probe);
  call(1).resolve({ port, reply: { value: ready(call(1).probe) } });
  expect(await second).toEqual({ binding: current, decision: "check_permission" });
  call(0).resolve({ port, reply: { value: ready(call(0).probe) } });
  expect(await first).toEqual({ binding: old, decision: "stale" });
  const third = status(current, signal);
  call(2).resolve({ port, reply: { value: ready(call(1).probe) } });
  expect((await third).decision).toBe("stale");
});

test("the budget includes connecting, rounds up fractions, and rejects a reversed clock", async () => {
  for (const [elapsed, expected] of [
    [230, "check_permission"],
    [230.01, "stale"],
    [-0.1, "unknown"],
  ] as const) {
    const { state, status, call, advance } = fixture();
    const result = status(state.binding, signal);
    advance(elapsed);
    call(0).resolve({ port, reply: { value: ready(call(0).probe) } });
    expect((await result).decision).toBe(expected);
  }
});

test("only the actual port and exact reply count, without discovery or fallback", async () => {
  const binding = pin();
  for (const [decision, answer] of [
    ["denied", { blockedReason: "permission_denied" }],
    ["held", { blockedReason: "held" }],
    ["waiting", { pendingConfirmation: true }],
    ["stale", { generation: 1 }],
    ["wrong_session", { session: "other" }],
    ["unknown", { extra: "unexpected" }],
    ["unknown", undefined],
    ["disconnected", null],
    ["legacy", { error: "unknown operation" }],
    ["wrong_port", {}],
  ] as const) {
    let calls = 0;
    const status = createDriveStatus({
      current: () => ({ binding }),
      request: async (_, request) => {
        calls++;
        const reply =
          answer == null || "error" in answer
            ? answer
            : { value: { ...ready(request.probe), ...answer } };
        return { port: decision === "wrong_port" ? port + 1 : port, reply };
      },
    });
    expect(await status(binding, signal)).toEqual({ binding, decision });
    expect(calls).toBe(1);
  }
});

test("a stalled probe times out even when transport ignores cancellation", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const [maxAgeMs, limit] of [
      [250, 250],
      [10_000, 5_000],
    ] as const) {
      const { state, status, pending, call } = fixture();
      state.binding = Object.freeze({ ...pin(), target: Object.freeze({ ...target, maxAgeMs }) });
      const result = status(state.binding, signal);
      mock.timers.tick(limit - 1);
      expect(call(0).signal.aborted).toBe(false);
      mock.timers.tick(1);
      expect(call(0).signal.aborted).toBe(true);
      expect((await result).decision).toBe("stale");
      call(0).resolve({ port, reply: { value: ready(call(0).probe) } });
      expect(pending).toHaveLength(1);
    }
  } finally {
    mock.timers.reset();
  }
});

test("abort rejects with the caller reason before connect or during a stalled request", async () => {
  const { status, state, pending, call } = fixture();
  const stop = new AbortController();
  const reason = new Error("Stopped");
  const result = status(state.binding, stop.signal);
  stop.abort(reason);
  await expect(result).rejects.toBe(reason);
  await expect(status(state.binding, stop.signal)).rejects.toBe(reason);
  expect(call(0).signal.aborted).toBe(true);
  call(0).resolve({ port, reply: { value: ready(call(0).probe) } });
  expect(pending).toHaveLength(1);
});

test("a synchronous abort while reading current ownership wins over a stale or held result", async () => {
  for (const state of [{ binding: pin() }, { unresolvedAction: true }]) {
    const stop = new AbortController();
    const reason = new Error("Stopped");
    let calls = 0;
    const status = createDriveStatus({
      current: () => {
        stop.abort(reason);
        return state;
      },
      request: async () => {
        calls++;
        return { port, reply: null };
      },
    });
    await expect(status(pin(), stop.signal)).rejects.toBe(reason);
    expect(calls).toBe(0);
  }
});

test("settled transports keep no abort listeners and are not cancelled", async () => {
  for (const outcome of ["reply", "reject", "throw"]) {
    const binding = pin();
    const caller = new AbortController();
    const retained: AbortSignal[] = [];
    const status = createDriveStatus({
      current: () => ({ binding }),
      request: (_, request, inner) => {
        retained.push(inner);
        if (outcome === "throw") throw new Error("Before connect");
        if (outcome === "reject") return Promise.reject(new Error("Connection lost"));
        return Promise.resolve({ port, reply: { value: ready(request.probe) } });
      },
    });
    expect((await status(binding, caller.signal)).decision).toBe(
      outcome === "reply" ? "check_permission" : "disconnected",
    );
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    expect(retained).toHaveLength(1);
    for (const inner of retained) {
      expect(getEventListeners(inner, "abort")).toHaveLength(0);
      expect(inner.aborted).toBe(false);
    }
  }
});

test("a newer denial supersedes a late healthy reply for the exact same binding", async () => {
  const { state, status, call } = fixture();
  const { binding } = state;
  const first = status(binding, signal);
  const last = status(binding, signal);
  call(1).resolve({
    port,
    reply: { value: { ...ready(call(1).probe), blockedReason: "permission_denied" } },
  });
  expect(await last).toEqual({ binding, decision: "denied" });
  call(0).resolve({ port, reply: { value: ready(call(0).probe) } });
  expect(await first).toEqual({ binding, decision: "stale" });
});
