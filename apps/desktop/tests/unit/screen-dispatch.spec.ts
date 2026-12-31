import { getEventListeners } from "node:events";
import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { ScreenStep } from "../../contracts/screen-driver";
import { createScreenCallOwner } from "../../electron/mahoraga/screen-call-owner";
import { createScreenDispatch } from "../../electron/mahoraga/screen-dispatch";

test.beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout"] });
});
test.afterEach(() => {
  mock.timers.reset();
});

type Hooks = Parameters<typeof createScreenDispatch>[2];
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}
function fixture(route: "direct" | "delegated") {
  const owner = createScreenCallOwner();
  const identity = {
    driverId: "driver",
    route,
    threadId: "thread",
    requestId: "request",
    callId: "call",
    target: {
      build: "build",
      session: "session",
      generation: 3,
      mode: "drive" as const,
      maxAgeMs: 200,
    },
  };
  const call = owner.begin(identity)!;
  const { binding } = call;
  const step: ScreenStep = {
    binding,
    lines: ["first", "second"],
    deadlineMs: 110,
    targetRef: "target",
    observationRef: "frame",
  };
  const caller = new AbortController();
  const sent: ScreenStep[] = [];
  const entered = gate();
  const state = { time: 10, allowed: true };
  const revoke = new AbortController();
  const capture = { freshness: "newer", frameId: "next", capturedAtMs: 12 } as const;
  const make = (overrides: Partial<Hooks> = {}, active = call) =>
    createScreenDispatch(owner, active, {
      now: () => state.time,
      revoked: revoke.signal,
      allowed: () => state.allowed,
      approve: async () => true,
      ...overrides,
      dispatch: async (input, signal, line) => {
        sent.push(input);
        entered.open();
        if (overrides.dispatch) return overrides.dispatch(input, signal, line);
        line(input.binding, 0, "acknowledged");
        line(input.binding, 1, "acknowledged");
        return { binding: input.binding, capture };
      },
    });
  return {
    owner,
    call,
    identity,
    binding,
    step,
    caller,
    sent,
    entered,
    state,
    capture,
    revoke,
    make,
  };
}

for (const route of ["direct", "delegated"] as const) {
  test(`${route} approves an immutable snapshot and reserves it just once`, async () => {
    const f = fixture(route);
    const lines: [string, string] = ["first", "second"];
    let approved: ScreenStep | undefined;
    const send = f.make({
      approve: async (step) => {
        approved = step;
        lines[0] = "changed";
        return true;
      },
    });
    const result = await send({ ...f.step, lines }, f.caller.signal);
    expect(f.sent).toEqual([f.step]);
    expect(f.sent[0]).toBe(approved);
    expect(Object.isFrozen(approved?.lines)).toBe(true);
    expect(result.receipt).toEqual({
      binding: f.binding,
      dispatch: "sent",
      lines: ["acknowledged", "acknowledged"],
      lastCompletedIndex: 1,
      capture: f.capture,
      effect: "unverified",
    });
    expect(f.owner.current().unresolvedAction).toBe(true);
    await f.make()(f.step, f.caller.signal);
    expect(f.sent).toHaveLength(1);
  });

  test(`${route} withholds changed, denied, expired or already reserved input`, async () => {
    for (const change of [
      "clone",
      "deny",
      "revoke",
      "reserved",
      "replace",
      "expired",
      "clock-back",
      "reenter",
    ]) {
      const f = fixture(route);
      let approved = false;
      const send = f.make({
        approve: async () => {
          approved = true;
          if (change === "revoke") f.state.allowed = false;
          if (change === "reserved") f.owner.beginInput(f.binding);
          if (change === "replace") f.owner.begin(f.identity);
          if (change === "expired") f.state.time = 110;
          if (change === "clock-back") f.state.time = 9;
          return change !== "deny";
        },
        allowed: () => {
          if (change === "reenter" && approved) f.owner.begin(f.identity);
          return f.state.allowed;
        },
      });
      const candidate = change === "clone" ? { ...f.step, binding: { ...f.binding } } : f.step;
      const result = send(candidate, f.caller.signal);
      expect((await result).receipt.dispatch, change).toBe("not-sent");
      expect(f.sent, change).toEqual([]);
    }
  });

  test(`${route} cancellation before input rejects with the exact reason`, async () => {
    for (const phase of ["initial", "approval", "final policy"]) {
      const f = fixture(route);
      const reason = new Error("withdrawn");
      const cancel = () => f.caller.abort(reason);
      if (phase === "initial") cancel();
      let approved = false;
      const send = f.make({
        approve: async () => {
          approved = true;
          if (phase === "approval") {
            cancel();
            await gate().wait;
          }
          return true;
        },
        allowed: () => {
          if (approved && phase === "final policy") cancel();
          return true;
        },
      });
      await expect(send(f.step, f.caller.signal)).rejects.toBe(reason);
      expect(f.sent).toEqual([]);
      expect(f.owner.current().unresolvedAction).toBeUndefined();
    }
  });

  test(`${route} an already cancelled call consumes only its matching attempt`, async () => {
    for (const matches of [true, false]) {
      const f = fixture(route);
      const reason = new Error("withdrawn");
      f.caller.abort(reason);
      let payloadReads = 0;
      let approvals = 0;
      const candidate = {
        ...f.step,
        binding: matches ? f.binding : { ...f.binding },
        get lines() {
          payloadReads++;
          return f.step.lines;
        },
      };
      const approve = async () => {
        approvals++;
        return true;
      };
      await expect(f.make({ approve })(candidate, f.caller.signal)).rejects.toBe(reason);
      expect(payloadReads).toBe(0);
      expect(approvals).toBe(0);
      const next = await f.make({ approve })(f.step, new AbortController().signal);
      expect(next.receipt.dispatch).toBe(matches ? "not-sent" : "sent");
      expect(approvals).toBe(matches ? 0 : 1);
      expect(f.sent).toHaveLength(matches ? 0 : 1);
    }
  });

  test(`${route} a rejected approval still observes the deadline before the timer fires`, async () => {
    for (const late of [false, true]) {
      const f = fixture(route);
      let approvalSignal: AbortSignal | undefined;
      const send = f.make({
        approve: async (_step, until) => {
          approvalSignal = until;
          f.state.time = f.step.deadlineMs - (late ? 0 : 1);
          throw Error("private approval failure");
        },
      });
      const { receipt } = await send(f.step, f.caller.signal);
      expect(receipt).toMatchObject({
        reason: late ? "timeout" : "unknown",
        dispatch: "not-sent",
        effect: "unverified",
      });
      expect(approvalSignal?.aborted).toBe(late);
      expect(f.sent).toEqual([]);
      expect(f.owner.current().unresolvedAction).toBeUndefined();
      expect((await f.make()(f.step, f.caller.signal)).receipt.reason).toBe("stale");
    }
  });

  test(`${route} approval shares the absolute deadline`, async () => {
    const f = fixture(route);
    const waiting = gate();
    const result = f.make({
      approve: async () => {
        await waiting.wait;
        return true;
      },
    })(f.step, f.caller.signal);
    mock.timers.tick(100);
    expect((await result).receipt).toMatchObject({ reason: "timeout", dispatch: "not-sent" });
    waiting.open();
    expect(f.sent).toEqual([]);
  });

  for (const fault of [
    "lost",
    "timeout",
    "stop",
    "stop and reject",
    "replace",
    "cancel",
    "late",
    "wrong receipt",
    "missing",
  ]) {
    test(`${route} preserves acknowledged input on ${fault} and never retries`, async () => {
      const f = fixture(route);
      const finish = gate();
      let transport: AbortSignal | undefined;
      const send = f.make({
        dispatch: async ({ binding }, signal, line) => {
          transport = signal;
          line(binding, 0, "acknowledged");
          if (fault === "lost") throw Error("private controller error");
          if (fault === "late") f.state.time = 111;
          if (fault.startsWith("stop")) f.owner.retire("stop");
          if (fault === "stop and reject") throw Error("private reason");
          if (fault === "replace") f.owner.begin(f.identity);
          if (fault === "cancel") f.caller.abort("private reason");
          if (["cancel", "stop", "replace", "timeout"].includes(fault)) await finish.wait;
          if (fault !== "missing")
            line(fault === "wrong receipt" ? { ...binding } : binding, 1, "acknowledged");
          return { binding, capture: f.capture };
        },
      });
      const result = send(f.step, f.caller.signal);
      await f.entered.wait;
      if (fault === "timeout") mock.timers.tick(100);
      const { receipt } = await result;
      if (["timeout", "cancel", "stop", "replace"].includes(fault))
        expect(transport?.aborted).toBe(true);
      finish.open();
      await Promise.resolve();
      expect(receipt).toMatchObject({
        dispatch: "partial",
        lines: ["acknowledged", "unknown"],
        lastCompletedIndex: 0,
        effect: "unverified",
      });
      expect(receipt.reason).toBe(
        ["timeout", "late"].includes(fault)
          ? "timeout"
          : fault === "replace"
            ? "stale"
            : fault.startsWith("stop") || fault === "cancel"
              ? "cancelled"
              : "lost-ack",
      );
      expect(receipt.stop).toBeUndefined();
      expect(JSON.stringify(receipt)).not.toMatch(/private|first|second/);
      const replacement = f.owner.begin(f.identity)!;
      expect(f.owner.beginInput(replacement.binding)).toBe(false);
      expect(f.sent).toHaveLength(1);
    });
  }
}

test("all three policy checks require an explicit true", async () => {
  for (const failAt of [1, 2, 3]) {
    const f = fixture("direct");
    let calls = 0;
    const send = f.make({ allowed: () => (++calls === failAt ? (1 as unknown as boolean) : true) });
    expect((await send(f.step, f.caller.signal)).receipt.reason).toBe("denied");
    expect(f.sent).toHaveLength(0);
  }
});

for (const route of ["direct", "delegated"] as const) {
  for (const failAt of [1, 2, 3]) {
    for (const fault of ["denial", "exception"]) {
      test(`${route} lifecycle wins over policy ${fault} at check ${failAt}`, async () => {
        for (const [change, reason] of [
          ["deadline", "timeout"],
          ["stop", "cancelled"],
          ["replacement", "stale"],
          ["revocation", "stale"],
          ["abort", undefined],
          ["none", fault === "denial" ? "denied" : "unknown"],
        ] as const) {
          const f = fixture(route);
          const abort = Error("withdrawn");
          let checks = 0;
          let approvals = 0;
          const send = f.make({
            allowed: () => {
              if (++checks !== failAt) return true;
              if (change === "deadline") f.state.time = f.step.deadlineMs;
              if (change === "stop") f.owner.retire("stop");
              if (change === "replacement") f.owner.begin(f.identity);
              if (change === "revocation") f.revoke.abort();
              if (change === "abort") f.caller.abort(abort);
              if (fault === "exception") throw Error("private policy failure");
              return false;
            },
            approve: async () => {
              approvals++;
              return true;
            },
          });
          const result = send(f.step, f.caller.signal);
          if (change === "abort") await expect(result).rejects.toBe(abort);
          else
            expect((await result).receipt, change).toMatchObject({ dispatch: "not-sent", reason });
          expect(checks).toBe(failAt);
          expect(approvals).toBe(failAt === 1 ? 0 : 1);
          const retry = await f.make()(f.step, new AbortController().signal);
          expect(retry.receipt.dispatch).toBe("not-sent");
          expect(f.sent).toEqual([]);
          expect(f.owner.current().unresolvedAction).toBeUndefined();
        }
      });
    }
  }
}

test("only the uncontradicted prefix survives duplicate or conflicting reports", async () => {
  for (const index of [0, 1]) {
    const f = fixture("delegated");
    const send = f.make({
      dispatch: async ({ binding }, _signal, line) => {
        line(binding, 0, "acknowledged");
        line(binding, 1, "acknowledged");
        if (index === 0) line(binding, 2, "refused");
        line(binding, index, index ? "refused" : "acknowledged");
        return { binding, capture: f.capture };
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(receipt).toMatchObject({
      dispatch: index ? "partial" : "unknown",
      lines: [index ? "acknowledged" : "unknown", "unknown"],
      lastCompletedIndex: index ? 0 : null,
      reason: "lost-ack",
    });
    expect(f.owner.current().unresolvedAction).toBe(true);
  }
});

test("malformed and retired observations never count as fresh", async () => {
  for (const change of [
    { frameId: "" },
    { frameId: "private/path" },
    { freshness: "post-command" as const },
    { capturedAtMs: Number.NaN },
    { capturedAtMs: -1 },
    null,
  ]) {
    const f = fixture("direct");
    const send = f.make({
      dispatch: async ({ binding }, _signal, line) => {
        line(binding, 0, "acknowledged");
        line(binding, 1, "acknowledged");
        return {
          binding,
          get capture() {
            if (!change) f.owner.begin(f.identity);
            return { ...f.capture, ...change };
          },
        };
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(receipt).toMatchObject({
      capture: { freshness: "unknown" },
      effect: "unverified",
      reason: change ? "unknown" : "stale",
    });
    expect(f.owner.current().unresolvedAction).toBe(true);
  }
});

test("a failed policy or approval check is not a recorded refusal", async () => {
  for (const fault of ["initial", "approval", "final", "declined"]) {
    const f = fixture("direct");
    let approved = false;
    const send = f.make({
      allowed: () => {
        if (fault === (approved ? "final" : "initial")) throw Error("private policy error");
        return true;
      },
      approve: async () => {
        approved = true;
        if (fault === "approval") throw Error("private approval error");
        return fault !== "declined";
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(receipt).toMatchObject({
      dispatch: "not-sent",
      reason: fault === "declined" ? "denied" : "unknown",
    });
    expect(JSON.stringify(receipt)).not.toContain("private");
    expect(f.owner.current().unresolvedAction).toBeUndefined();
    expect(f.sent).toHaveLength(0);
  }
});

test("one approval per binding across reentry, overlapping wrappers and a decline", async () => {
  const f = fixture("delegated");
  const waiting = gate();
  let prompts = 0;
  const approve = async () => {
    prompts++;
    return true;
  };
  const other = f.make({ approve });
  const tryAgain = () => other(f.step, f.caller.signal);
  let nested: ReturnType<typeof tryAgain> | undefined;
  const ask = f.make({
    approve: async () => {
      prompts++;
      nested = tryAgain();
      await waiting.wait;
      return false;
    },
  });
  const first = ask(f.step, f.caller.signal);
  const sibling = tryAgain();
  waiting.open();
  expect((await first).receipt.reason).toBe("denied");
  for (const result of [nested, sibling, tryAgain()])
    expect((await result)?.receipt.dispatch).toBe("not-sent");
  expect(prompts).toBe(1);
  expect(f.sent).toHaveLength(0);
  expect(f.owner.current().unresolvedAction).toBeUndefined();
  const fresh = f.owner.begin(f.identity)!;
  await f.make({ approve }, fresh)({ ...f.step, binding: fresh.binding }, f.caller.signal);
  expect(prompts).toBe(2);
  expect(f.sent).toHaveLength(1);
});

test("a rejected step cannot leak or later mutate the pinned receipt", async () => {
  const f = fixture("direct");
  const binding = {
    ...f.binding,
    path: "private/path",
    target: { ...f.binding.target, text: "private" },
  };
  const { receipt } = await f.make()({ ...f.step, binding }, f.caller.signal);
  binding.callId = "private";
  binding.target.session = "private";
  expect(receipt).toMatchObject({ dispatch: "not-sent", reason: "stale" });
  expect(JSON.stringify(receipt)).not.toContain("private");
  expect(receipt.binding).toBe(f.binding);
  expect(f.sent).toHaveLength(0);
});

test("missing acknowledgements preserve only a current matching picture", async () => {
  for (const fault of ["missing", "prefix", "foreign", "malformed", "expired"]) {
    const f = fixture("delegated");
    const capture = {
      ...f.capture,
      frameId: fault === "malformed" ? "private/path" : "next",
      text: "private",
    };
    const send = f.make({
      dispatch: async ({ binding }, _signal, line) => {
        if (fault === "prefix") line(binding, 0, "acknowledged");
        if (fault === "expired") f.state.time = 111;
        return { binding: fault === "foreign" ? { ...binding } : binding, capture };
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    capture.frameId = "private";
    expect(receipt, fault).toMatchObject({
      dispatch: fault === "prefix" ? "partial" : "unknown",
      capture: ["missing", "prefix"].includes(fault) ? f.capture : { freshness: "unknown" },
      reason: fault === "expired" ? "timeout" : "lost-ack",
      effect: "unverified",
    });
    expect(receipt.stop).toBeUndefined();
    expect(JSON.stringify(receipt)).not.toContain("private");
    expect(f.owner.current().unresolvedAction).toBe(true);
    await f.make()(f.step, f.caller.signal);
    expect(f.sent).toHaveLength(1);
  }
});

test("only matching non-dispatch is conclusive and only refusal counts as denial", async () => {
  for (const [first, fault, dispatch, reason] of [
    ["not-sent", "none", "not-sent", undefined],
    ["acknowledged", "none", "partial", undefined],
    ["refused", "none", "unknown", "denied"],
    ["unknown", "none", "unknown", "lost-ack"],
    ["not-sent", "foreign", "unknown", "lost-ack"],
    ["not-sent", "conflict", "unknown", "lost-ack"],
  ] as const) {
    const f = fixture("direct");
    const send = f.make({
      dispatch: async ({ binding }, _signal, line) => {
        line(binding, 0, first);
        line(binding, 1, "not-sent");
        if (fault === "conflict") line(binding, 2, "acknowledged");
        return { binding: fault === "foreign" ? { ...binding } : binding, capture: f.capture };
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(receipt).toMatchObject({
      dispatch,
      lines: [first, "not-sent"],
      lastCompletedIndex: first === "acknowledged" ? 0 : null,
      effect: "unverified",
    });
    expect(receipt.reason).toBe(reason);
    expect(receipt.stop).toBeUndefined();
    expect(f.owner.current().unresolvedAction).toBe(true);
    await f.make()(f.step, f.caller.signal);
    expect(f.sent).toHaveLength(1);
  }
});

test("a failed clock during a line cannot be repaired by a duplicate or a later capture", async () => {
  for (const fault of ["rollback", "expired", "nonfinite", "throw"]) {
    const f = fixture("direct");
    let fail = false;
    const send = f.make({
      now: () => {
        if (!fail) return f.state.time;
        if (fault === "throw") throw Error("private clock error");
        return fault === "rollback" ? 9 : fault === "expired" ? 110 : Number.NaN;
      },
      dispatch: async ({ binding }, _signal, line) => {
        line(binding, 0, "acknowledged");
        fail = true;
        line(binding, 1, "refused");
        fail = false;
        line(binding, 1, "acknowledged");
        return { binding, capture: f.capture };
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(receipt, fault).toMatchObject({
      dispatch: "partial",
      lines: ["acknowledged", "unknown"],
      lastCompletedIndex: 0,
      capture: { freshness: "unknown" },
      effect: "unverified",
      reason: fault === "throw" ? "unknown" : "timeout",
    });
    expect(JSON.stringify(receipt)).not.toContain("private");
    expect(f.owner.current().unresolvedAction).toBe(true);
    await send(f.step, f.caller.signal);
    expect(f.sent).toHaveLength(1);
  }
});

test("an unreadable capture preserves line evidence and still checks the call after the read", async () => {
  for (const [first, fault, dispatch, reason] of [
    ["not-sent", "none", "not-sent", "unknown"],
    ["refused", "none", "unknown", "denied"],
    ["acknowledged", "none", "partial", "unknown"],
    ["unknown", "none", "unknown", "lost-ack"],
    ["not-sent", "expired", "unknown", "timeout"],
    ["refused", "replaced", "unknown", "stale"],
  ] as const) {
    const f = fixture("delegated");
    const send = f.make({
      dispatch: async ({ binding }, _signal, line) => {
        line(binding, 0, first);
        line(binding, 1, "not-sent");
        return {
          binding,
          get capture(): typeof f.capture {
            if (fault === "expired") f.state.time = 110;
            if (fault === "replaced") f.owner.begin(f.identity);
            throw Error("private frame error");
          },
        };
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(receipt).toMatchObject({
      dispatch,
      lines: [first, "not-sent"],
      capture: { freshness: "unknown" },
      effect: "unverified",
      reason,
    });
    expect(JSON.stringify(receipt)).not.toContain("private");
    expect(f.owner.current().unresolvedAction).toBe(true);
    await send(f.step, f.caller.signal);
    expect(f.sent).toHaveLength(1);
  }
});

test("a clock failure reported reentrantly during the last check stays latched", async () => {
  const f = fixture("direct");
  let late: (() => void) | undefined;
  const send = f.make({
    now: () => {
      late?.();
      return f.state.time;
    },
    dispatch: async ({ binding }, _signal, line) => {
      line(binding, 0, "acknowledged");
      line(binding, 1, "acknowledged");
      late = () => {
        late = undefined;
        f.state.time = 110;
        line(binding, 1, "refused");
        f.state.time = 10;
      };
      return { binding, capture: f.capture };
    },
  });
  const { receipt } = await send(f.step, f.caller.signal);
  expect(receipt).toMatchObject({
    reason: "timeout",
    capture: { freshness: "unknown" },
    effect: "unverified",
  });
  expect(f.owner.current().unresolvedAction).toBe(true);
});

test("a clock fault aborts a hanging transport immediately and preserves earlier evidence", async () => {
  for (const fault of ["expired", "rollback", "nonfinite", "throw"]) {
    const f = fixture("direct");
    let aborted = 0;
    let fail = false;
    const send = f.make({
      now: () => {
        if (!fail) return f.state.time;
        if (fault === "throw") throw Error("clock");
        return fault === "expired" ? 110 : fault === "rollback" ? 9 : Number.NaN;
      },
      dispatch: async ({ binding }, signal, line) => {
        signal.addEventListener("abort", () => {
          aborted++;
          fail = false;
          line(binding, 1, "acknowledged");
        });
        line(binding, 0, "acknowledged");
        fail = true;
        line(binding, 1, "acknowledged");
        return new Promise<never>(() => {});
      },
    });
    const result = send(f.step, f.caller.signal);
    await f.entered.wait;
    expect(aborted, fault).toBe(1);
    // No clock tick or transport response to release this promise.
    const { receipt } = await result;
    expect(receipt).toMatchObject({
      dispatch: "partial",
      lines: ["acknowledged", "unknown"],
      capture: { freshness: "unknown" },
      reason: fault === "throw" ? "unknown" : "timeout",
    });
    expect(f.owner.current().unresolvedAction).toBe(true);
    expect(f.sent).toHaveLength(1);
  }
});

test("an initial clock failure consumes only the matching binding", async () => {
  for (const fault of ["throw", "expired"]) {
    const f = fixture("delegated");
    const send = f.make({
      now: () => {
        if (fault === "throw") throw Error("clock");
        return 110;
      },
    });
    const foreign = fixture("direct");
    const rejected = await send(foreign.step, f.caller.signal);
    expect(rejected.receipt.dispatch).toBe("not-sent");
    expect((await send(f.step, f.caller.signal)).receipt.reason).toBe(
      fault === "throw" ? "unknown" : "timeout",
    );
    expect((await f.make()(f.step, f.caller.signal)).receipt.reason).toBe("stale");
    expect(f.sent).toHaveLength(0);
    expect(f.owner.current().unresolvedAction).toBeUndefined();
    expect((await foreign.make()(foreign.step, foreign.caller.signal)).receipt.dispatch).toBe(
      "sent",
    );
  }
});

for (const phase of ["clock", "binding", "lines"]) {
  test(`a reentrant ${phase} cannot claim the original attempt`, async () => {
    const f = fixture("direct");
    const other = f.make();
    let nested: ReturnType<typeof other> | undefined;
    const reenter = (at: string) => {
      if (phase === at) nested ??= other(f.step, f.caller.signal);
    };
    const send = f.make({
      now: () => {
        reenter("clock");
        return f.state.time;
      },
      approve: async () => false,
    });
    const { receipt } = await send(
      {
        ...f.step,
        get binding() {
          reenter("binding");
          return f.binding;
        },
        get lines() {
          reenter("lines");
          return f.step.lines;
        },
      },
      f.caller.signal,
    );
    expect(receipt.reason).toBe("denied");
    expect((await nested)?.receipt.reason).toBe("stale");
    expect(f.sent).toHaveLength(0);
  });
}

test("extra or foreign evidence cannot make a full set of acknowledgements partial or successful", async () => {
  for (const fault of ["extra", "foreign before", "foreign after", "foreign end"]) {
    const f = fixture("delegated");
    const send = f.make({
      dispatch: async ({ binding }, _signal, line) => {
        const foreign = { ...binding };
        line(binding, 0, "acknowledged");
        if (fault === "foreign before") line(foreign, 1, "refused");
        line(binding, 1, "acknowledged");
        if (fault === "extra") line(binding, 2, "acknowledged");
        if (fault === "foreign after") line(foreign, 0, "acknowledged");
        return { binding: fault === "foreign end" ? foreign : binding, capture: f.capture };
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(receipt, fault).toMatchObject({
      lines: ["acknowledged", "acknowledged"],
      lastCompletedIndex: 1,
      dispatch: "unknown",
      reason: "lost-ack",
      capture: { freshness: "unknown" },
      effect: "unverified",
    });
    await send(f.step, f.caller.signal);
    expect(f.sent).toHaveLength(1);
    expect(f.owner.current().unresolvedAction).toBe(true);
  }
});

test("an observation failure after the last acknowledgement loses only the picture", async () => {
  const f = fixture("direct");
  const send = f.make({
    dispatch: async ({ binding }, _signal, line) => {
      line(binding, 0, "acknowledged");
      line(binding, 1, "acknowledged");
      throw Error("private look failure");
    },
  });
  const { receipt } = await send(f.step, f.caller.signal);
  expect(receipt).toMatchObject({
    lines: ["acknowledged", "acknowledged"],
    dispatch: "sent",
    reason: "unknown",
    capture: { freshness: "unknown" },
    effect: "unverified",
  });
  expect(f.owner.current().unresolvedAction).toBe(true);
});

test("unconfirmed non-dispatch preserves individual reports and never lifts the hold", async () => {
  for (const fault of ["cancel", "timeout", "missing", "foreign"]) {
    const f = fixture("direct");
    const send = f.make({
      dispatch: async ({ binding }, _signal, line) => {
        line(binding, 0, "not-sent");
        line(binding, 1, "not-sent");
        if (fault === "cancel") f.caller.abort();
        if (fault === "timeout") f.state.time = 110;
        if (fault === "missing") throw Error("lost");
        if (fault === "foreign") line({ ...binding }, 0, "not-sent");
        return { binding, capture: f.capture };
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(receipt).toMatchObject({ lines: ["not-sent", "not-sent"], dispatch: "unknown" });
    expect(f.owner.current().unresolvedAction).toBe(true);
  }
});

test("raw calls, non-Drive modes and empty commands never ask or dispatch", async () => {
  for (const kind of ["raw", "guide", "background", "dry-run", "blank", "empty"] as const) {
    const f = fixture("direct");
    const active = f.owner.begin({
      ...f.identity,
      route: kind === "raw" ? "raw" : "direct",
      target: {
        ...f.identity.target,
        mode: kind === "guide" || kind === "background" || kind === "dry-run" ? kind : "drive",
      },
    })!;
    const lines: ScreenStep["lines"] =
      kind === "blank"
        ? ["first", "  "]
        : kind === "empty"
          ? ([] as unknown as ScreenStep["lines"])
          : f.step.lines;
    let asked = false;
    const send = f.make({ approve: async () => (asked = true) }, active);
    const { receipt } = await send({ ...f.step, binding: active.binding, lines }, f.caller.signal);
    expect(receipt, kind).toMatchObject({ dispatch: "not-sent", reason: "unsupported" });
    expect(asked).toBe(false);
    expect(f.sent).toHaveLength(0);
  }
});

test("only an explicit yes permits input and completion removes the timer and listener", async () => {
  for (const answer of [true, 1]) {
    const f = fixture("delegated");
    let transport!: AbortSignal;
    const send = f.make({
      approve: async (_step, signal) => {
        transport = signal;
        return answer as boolean;
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(receipt.dispatch).toBe(answer === true ? "sent" : "not-sent");
    expect(f.sent).toHaveLength(answer === true ? 1 : 0);
    expect(getEventListeners(transport, "abort")).toHaveLength(0);
    mock.timers.tick(100);
    expect(transport.aborted).toBe(false);
  }
});

test("a fresh call blocked by an unresolved action is held before approval", async () => {
  const f = fixture("direct");
  expect(f.owner.beginInput(f.binding)).toBe(true);
  const fresh = f.owner.begin(f.identity)!;
  let asked = false;
  const send = f.make({ approve: async () => (asked = true) }, fresh);
  const { receipt } = await send({ ...f.step, binding: fresh.binding }, f.caller.signal);
  expect(receipt).toMatchObject({ reason: "unknown", dispatch: "not-sent" });
  expect(asked).toBe(false);
  expect(f.sent).toHaveLength(0);
  expect(f.owner.current().unresolvedAction).toBe(true);
});

test("a late clock callback cannot revoke the last authorization and still dispatch", async () => {
  const f = fixture("direct");
  let checks = 0;
  const send = f.make({
    allowed: () => {
      checks++;
      return f.state.allowed;
    },
    now: () => {
      if (checks === 2) f.state.allowed = false;
      return f.state.time;
    },
  });
  const { receipt } = await send(f.step, f.caller.signal);
  expect(receipt).toMatchObject({ dispatch: "not-sent", reason: "denied" });
  expect(f.sent).toHaveLength(0);
  expect(f.owner.current().unresolvedAction).toBeUndefined();
});

test("policy changes, Stop, retirement and deadline still win at reservation", async () => {
  for (const [change, reason] of [
    ["elapsed", "timeout"],
    ["revoked", "denied"],
    ["stop", "cancelled"],
    ["replaced", "stale"],
    ["timer", "timeout"],
  ] as const) {
    const f = fixture("delegated");
    let checks = 0;
    const send = f.make({
      allowed: () => {
        checks++;
        if (checks === 2 && change === "elapsed") f.state.time = 110;
        if (checks === 3) {
          if (change === "revoked") return false;
          if (change === "stop") f.owner.retire("stop");
          if (change === "replaced") f.owner.begin(f.identity);
          if (change === "timer") mock.timers.tick(100);
        }
        return true;
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(receipt, change).toMatchObject({ dispatch: "not-sent", reason });
    expect(f.sent).toHaveLength(0);
  }
});

test("throwing input getters and iterators cannot leak errors or hide caller cancellation", async () => {
  for (const field of [
    "binding",
    "lines",
    "iterator",
    "deadlineMs",
    "targetRef",
    "observationRef",
  ]) {
    for (const cancel of [false, true]) {
      const f = fixture("direct");
      const reason = Error("caller");
      const fail = () => {
        if (cancel) f.caller.abort(reason);
        throw Error("private snapshot error");
      };
      const candidate = { ...f.step };
      if (field === "iterator")
        Object.defineProperty(candidate.lines, Symbol.iterator, { value: fail });
      else Object.defineProperty(candidate, field, { get: fail });
      const result = f.make()(candidate, f.caller.signal);
      if (cancel) await expect(result).rejects.toBe(reason);
      else {
        const { receipt } = await result;
        expect(receipt, field).toMatchObject({
          binding: f.binding,
          dispatch: "not-sent",
          reason: "unknown",
        });
        expect(JSON.stringify(receipt)).not.toContain("private");
      }
      expect(f.sent).toHaveLength(0);
      expect(f.owner.current().unresolvedAction).toBeUndefined();
    }
  }
});

test("a failed claim never reads the rejected payload", async () => {
  const f = fixture("delegated");
  let reads = 0;
  const candidate = {
    ...f.step,
    binding: { ...f.binding },
    get lines() {
      reads++;
      return f.step.lines;
    },
  };
  const { receipt } = await f.make()(candidate, f.caller.signal);
  expect(receipt).toMatchObject({ binding: f.binding, dispatch: "not-sent", reason: "stale" });
  expect(reads).toBe(0);
});

test("a failed binding read consumes the reservation without dispatch or retry", async () => {
  const f = fixture("direct");
  const broken = Object.defineProperty({ ...f.step }, "binding", {
    get() {
      throw Error("unreadable binding");
    },
  });
  const failed = await f.make()(broken, f.caller.signal);
  expect(failed.receipt).toMatchObject({ dispatch: "not-sent", reason: "unknown" });
  const retry = await f.make()(f.step, f.caller.signal);
  expect(retry.receipt).toMatchObject({ dispatch: "not-sent", reason: "stale" });
  expect(f.sent).toHaveLength(0);
});

for (const route of ["direct", "delegated"] as const) {
  test(`${route} a deadline crossed during the final policy read prevents input before the timer fires`, async () => {
    const f = fixture(route);
    let checks = 0;
    const send = f.make({
      allowed: () => {
        if (++checks === 3) f.state.time = f.step.deadlineMs;
        return true;
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(f.sent).toEqual([]);
    expect(receipt).toMatchObject({ dispatch: "not-sent", reason: "timeout" });
    expect(f.owner.current().unresolvedAction).toBeUndefined();
  });

  test(`${route} revocation during the very last clock read cannot be undone`, async () => {
    const f = fixture(route);
    let checks = 0;
    const send = f.make({
      allowed: () => {
        checks++;
        return f.state.allowed;
      },
      now: () => {
        if (checks === 3) {
          f.state.allowed = false;
          f.revoke.abort();
          f.state.allowed = true;
        }
        return f.state.time;
      },
    });
    const { receipt } = await send(f.step, f.caller.signal);
    expect(f.sent).toEqual([]);
    expect(receipt).toMatchObject({ dispatch: "not-sent", reason: "stale" });
    expect(f.owner.current().unresolvedAction).toBeUndefined();
  });
}

test("revocation before or during approval never grants a retry", async () => {
  for (const prior of [true, false]) {
    const f = fixture("direct");
    let approvals = 0;
    const send = f.make({
      approve: async () => {
        approvals++;
        f.revoke.abort();
        return new Promise<never>(() => {});
      },
    });
    if (prior) f.revoke.abort();
    const { receipt } = await send(f.step, f.caller.signal);
    expect(receipt).toMatchObject({ dispatch: "not-sent", reason: "stale" });
    expect(approvals).toBe(prior ? 0 : 1);
    expect(f.sent).toEqual([]);
  }
});

test("revocation after dispatch aborts the transport without losing the hold or line evidence", async () => {
  const f = fixture("delegated");
  let transport: AbortSignal | undefined;
  const send = f.make({
    dispatch: async ({ binding }, signal, report) => {
      transport = signal;
      report(binding, 0, "acknowledged");
      f.revoke.abort();
      report(binding, 1, "acknowledged");
      return new Promise<never>(() => {});
    },
  });
  const { receipt } = await send(f.step, f.caller.signal);
  expect(transport?.aborted).toBe(true);
  expect(f.sent).toHaveLength(1);
  expect(receipt).toMatchObject({
    dispatch: "partial",
    lines: ["acknowledged", "unknown"],
    effect: "unverified",
    reason: "stale",
  });
  expect(f.owner.current().unresolvedAction).toBe(true);
});
