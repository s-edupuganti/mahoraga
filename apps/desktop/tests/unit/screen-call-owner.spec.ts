import { expect, test } from "@playwright/test";
import { checkDriveStatus, type ScreenBinding } from "../../contracts/screen-driver";
import { createScreenCallOwner } from "../../electron/mahoraga/screen-call-owner";

function sample(route: ScreenBinding["route"] = "direct") {
  return {
    driverId: "driver",
    route,
    threadId: "thread",
    requestId: "request",
    callId: "call",
    target: {
      port: 8765,
      build: "build",
      session: "session",
      generation: 2,
      mode: "drive" as const,
      maxAgeMs: 50,
    },
  };
}

function decision(binding: ScreenBinding, owner: ReturnType<typeof createScreenCallOwner>) {
  const { binding: current, unresolvedAction } = owner.current();
  const { port, build, session, generation, mode } = sample().target;
  return checkDriveStatus(
    {
      binding,
      port,
      elapsedMs: 5,
      unresolvedAction,
      request: { op: "status", probe: "probe" },
      reply: {
        value: {
          protocol: 1,
          capabilities: ["status"],
          probe: "probe",
          build,
          session,
          generation,
          mode,
          inputReady: true,
          takeoverReady: true,
          capture: "running",
          frameAgeMs: 3,
          activeJob: null,
          pendingConfirmation: false,
          blockedReason: null,
        },
      },
    },
    current,
  );
}

for (const route of ["raw", "direct", "delegated"] as const) {
  test(`${route} owns a frozen snapshot and rejects a late same-port reply`, () => {
    const owner = createScreenCallOwner();
    const identity = sample(route);
    const first = owner.begin(identity)!;
    const { binding } = first;
    const read = owner.current;
    expect(read().binding).toBe(binding);
    expect(Object.isFrozen(binding)).toBe(true);
    expect(Object.isFrozen(binding.target)).toBe(true);
    identity.target.generation++;
    identity.threadId = "changed";
    expect(binding).toMatchObject(sample(route));
    expect(decision(binding, owner)).toBe("check_permission");

    const next = owner.begin(sample(route))!;
    expect(first.signal.aborted).toBe(true);
    expect(next.binding.revision).toBeGreaterThan(binding.revision);
    owner.finish(binding);
    owner.finish({ ...next.binding });
    expect(next.signal.aborted).toBe(false);
    expect(decision(binding, owner)).toBe("stale");
    expect(decision(next.binding, owner)).toBe("check_permission");
    owner.finish(next.binding);
    expect(decision(next.binding, owner)).toBe("stale");
  });
}

test("invalidation precedes abort callbacks even if a callback starts another call", () => {
  for (const reason of [
    "stop",
    "disconnected",
    "replaced",
    "mode-changed",
    "target-changed",
    "superseded",
  ] as const) {
    const owner = createScreenCallOwner();
    const first = owner.begin(sample())!;
    let during: string | undefined;
    let newer: ScreenBinding | undefined;
    first.signal.addEventListener("abort", () => {
      during = decision(first.binding, owner);
      newer = owner.begin(sample("delegated"))?.binding;
      owner.finish(first.binding);
    });
    owner.retire(reason);
    expect(during).toBe("stale");
    expect(newer).toBeDefined();
    expect(owner.current().binding).toBe(newer);
  }
});

test("a superseding begin cannot override a newer call or Stop during abort", () => {
  for (const stop of [true, false]) {
    const owner = createScreenCallOwner();
    const first = owner.begin(sample())!;
    let newer: ScreenBinding | undefined;
    first.signal.addEventListener("abort", () => {
      if (stop) owner.retire("stop");
      else newer = owner.begin(sample("delegated"))?.binding;
    });
    expect(owner.begin(sample("raw"))).toBeUndefined();
    expect(owner.current().binding).toBe(newer);
    expect(newer?.route).toBe(stop ? undefined : "delegated");
  }
});

test("uncertain input remains visible after retirement even to a healthy replacement", () => {
  for (const event of ["finish", "stop", "superseded"]) {
    const owner = createScreenCallOwner();
    const first = owner.begin(sample())!;
    expect(owner.beginInput({ ...first.binding })).toBe(false);
    expect(owner.beginInput(first.binding)).toBe(true);
    expect(owner.beginInput(first.binding)).toBe(false);
    if (event === "finish") owner.finish(first.binding);
    if (event === "stop") owner.retire("stop");
    const replacement = owner.begin(sample())!;
    owner.finish(first.binding, "effect-verified");
    expect(owner.beginInput(replacement.binding)).toBe(false);
    expect(decision(replacement.binding, owner)).toBe("unverified");
    owner.finish(replacement.binding, "not-sent");
    expect(owner.current().unresolvedAction).toBe(true);
  }
});

test("only the current input can finish definitively", () => {
  for (const outcome of ["not-sent", "effect-verified"] as const) {
    const owner = createScreenCallOwner();
    const call = owner.begin(sample())!;
    expect(owner.beginInput(call.binding)).toBe(true);
    owner.finish({ ...call.binding }, outcome);
    expect(decision(call.binding, owner)).toBe("unverified");
    owner.finish(call.binding, outcome);
    expect(owner.current().binding).toBeUndefined();
    expect(owner.current().unresolvedAction).toBeUndefined();
  }
});

test("bad identities retire the previous call and cannot create a binding", () => {
  const target = sample().target;
  for (const invalid of [
    { threadId: "" },
    { driverId: " " },
    { requestId: undefined },
    { callId: 1 },
    { route: "other" },
    { target: null },
    ...[
      { session: "" },
      { build: " " },
      { mode: "invalid" },
      { generation: 0 },
      { generation: 1.2 },
      { maxAgeMs: -1 },
      { maxAgeMs: Infinity },
      { port: 0 },
      { port: 65536 },
    ].map((change) => ({ target: { ...target, ...change } })),
  ]) {
    const owner = createScreenCallOwner();
    const first = owner.begin(sample())!;
    expect(
      owner.begin({ ...sample(), ...invalid } as Omit<ScreenBinding, "revision">),
    ).toBeUndefined();
    expect(first.signal.aborted).toBe(true);
    expect(owner.current().binding).toBeUndefined();
  }
});

test("a portless driver pins only contract fields and cannot use socket status", () => {
  const owner = createScreenCallOwner();
  const source = {
    ...sample(),
    extra: "unrelated",
    target: { ...sample().target, port: undefined, extra: "unrelated" },
  };
  const call = owner.begin(source)!;
  expect(call.binding).not.toHaveProperty("extra");
  expect(call.binding.target).not.toHaveProperty("extra");
  expect(call.binding.target).not.toHaveProperty("port");
  expect(decision(call.binding, owner)).toBe("wrong_port");
});

test("a failed or reentrant identity read cannot leave an old binding or displace a newer one", () => {
  for (const fail of [true, false]) {
    const owner = createScreenCallOwner();
    const first = owner.begin(sample())!;
    let replacement: ScreenBinding | undefined;
    const identity = {
      ...sample(),
      get target() {
        if (fail) throw new Error("controller disconnected");
        replacement = owner.begin(sample("delegated"))?.binding;
        return sample().target;
      },
    };
    expect(owner.begin(identity)).toBeUndefined();
    expect(first.signal.aborted).toBe(true);
    expect(owner.current().binding).toBe(replacement);
  }
});

test("a fresh identity read cannot authorize or settle input for the old call", () => {
  for (const pending of [false, true]) {
    const owner = createScreenCallOwner();
    const first = owner.begin(sample())!;
    if (pending) expect(owner.beginInput(first.binding)).toBe(true);
    let aborted: boolean | undefined;
    let visible: ScreenBinding | undefined;
    let accepted: boolean | undefined;
    const replacement = owner.begin({
      ...sample(),
      get target() {
        aborted = first.signal.aborted;
        visible = owner.current().binding;
        accepted = owner.beginInput(first.binding);
        owner.finish(first.binding, "effect-verified");
        return sample().target;
      },
    });
    expect(aborted).toBe(true);
    expect(visible).toBeUndefined();
    expect(accepted).toBe(false);
    expect(replacement).toBeDefined();
    expect(decision(replacement!.binding, owner)).toBe(pending ? "unverified" : "check_permission");
  }
});
