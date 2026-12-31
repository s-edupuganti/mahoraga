import { expect, test } from "@playwright/test";
import type {
  ScreenBinding,
  ScreenDriver,
  ScreenStep,
  ScreenStepReceipt,
} from "../../contracts/screen-driver";

// What `contracts/screen-driver.ts` promises, as checks for any driver, all offline. Passing says
// nothing about a real controller, screen or permission: those stay behind the driver's own harness.

type Route = ScreenBinding["route"];
type Harness = ScreenDriverHarness;
type Read = "status" | "observe";
type Method = Read | "actAndObserve" | "stopInput";
type StopReason = Parameters<ScreenDriver<unknown>["stopInput"]>[1];

/** A harness puts this in every answer, picture and connection error, so that a receipt which
 * repeats any of them is caught. */
export const PRIVATE = "/Users/someone/private words";

/** One message that left the driver. Nobody answers it until the test does. */
export interface SentMessage {
  readonly op: Read | "input" | "stop";
  /** The lines of the step that this message carries, as the step has them. Only for input. */
  readonly lines: readonly string[];
  /** The call that was current when the message left. */
  readonly current: ScreenBinding | undefined;
  /** When the controller did the input and took the picture, as its answer tells. Not there before
   * the answer, or if it does not tell. The controller has its own clock, which must not read the
   * same as `now()`, or a driver that mixes up the two would go unseen. */
  readonly postedAtMs?: number;
  readonly capturedAtMs?: number;
  /** The controller on the port says that all is well: it is ready, here is a picture, the input
   * is done, or the stop is done and this is how the keys read. With a number, it only tells of
   * that many of the message's lines. No answer proves what the input did on the screen. A second
   * answer does nothing. */
  answer(lines?: number): void;
  /** The connection fails, so no answer comes. */
  drop(): void;
}

/** What a driver's own spec supplies: the driver, and a hold on all that surrounds it. Nothing in
 * it may wait for a disk, a network or another thread, because the checks do not wait for those. */
export interface ScreenDriverHarness {
  /** Methods that are not built yet may throw. Leave them out of `methods` below. */
  readonly driver: ScreenDriver<unknown>;
  /** Oldest first. */
  readonly sent: readonly SentMessage[];
  /** Pins a new call and makes it the current one, which ends the call before it. */
  begin(route: Route): ScreenBinding;
  /** The driver's clock. Not zero at first, or a deadline taken for a duration would go unseen. */
  now(): number;
  /** Moves that clock and runs the timers that are due. For a driver that uses `setTimeout`, hold it
   * with `mock.timers` from `node:test`, and hold nothing else. */
  pass(ms: number): void;
  /** Whether the policy lets input through. It does at first. */
  allow(input: boolean): void;
  /** Keeps the next approval open until the returned function gives it. Others are given at once. */
  holdApproval(): () => void;
  /** Another healthy controller takes over the port. It has pressed nothing, and answers what was
   * sent to the first. The call stays current until the returned function retires it, which the
   * contract asks of whoever pins the calls. */
  replace(): () => void;
  /** How the keys and buttons the first controller pressed read from now on. They are up at first. */
  setKeys(state: "up" | "down" | "unreadable"): void;
}

interface Check {
  readonly name: string;
  /** The methods it calls. */
  readonly uses: readonly Method[];
  /** Throws when the driver breaks the guarantee. */
  run(create: () => Harness, route: Route): Promise<void>;
}

export const SCREEN_ROUTES = ["direct", "delegated", "raw"] as const satisfies readonly Route[];
const LIMIT_MS = 1_000;
const FIRST = `type "${PRIVATE}"`;
const SECOND = "click 1 2";
const STOPPED = new Error("Stopped");

// Taken before a harness can replace it. Nothing here waits on a timer: a harness that holds
// `setTimeout` also holds the test's own time limit, so a call that hangs would hang the run.
const nextTurn = setImmediate;

/** Lets everything run that waits for nothing but its turn. */
async function settle() {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => nextTurn(resolve));
}

/** Follows a call from its start. One that never ends fails its check instead of hanging the run. */
function follow<T>(call: Promise<T>) {
  let outcome: { readonly value: T } | { readonly error: unknown } | undefined;
  call.then(
    (value) => (outcome = { value }),
    (error: unknown) => (outcome = { error }),
  );
  const ended = async () => {
    await settle();
    if (!outcome) throw new Error("the call ends");
    return outcome;
  };
  return {
    ended,
    async value() {
      const end = await ended();
      if ("error" in end) throw new Error("the call resolves", { cause: end.error });
      return end.value;
    },
    async error() {
      const end = await ended();
      return "error" in end ? end.error : undefined;
    },
  };
}

/** Whether a read brought back something to act on. */
async function readOnce(
  { driver }: Harness,
  op: Read,
  binding: ScreenBinding,
  signal: AbortSignal,
) {
  if (op === "status") {
    const result = await driver.status(binding, signal);
    return { binding: result.binding, counts: result.decision === "check_permission" };
  }
  const result = await driver.observe(binding, signal);
  return { binding: result.binding, counts: result.observation !== undefined };
}

function trial(create: () => Harness, route: Route) {
  const harness = create();
  const binding = harness.begin(route);
  const caller = new AbortController();
  const { driver, sent } = harness;
  const deadlineMs = () => harness.now() + LIMIT_MS;

  /** Answers what comes before the message it waits for, and leaves that one open. */
  async function reach(op: SentMessage["op"]): Promise<SentMessage> {
    for (let round = 0; round < 5; round++) {
      await settle();
      const found = sent.filter((message) => message.op === op).at(-1);
      if (found) return found;
      for (const message of sent) message.answer();
    }
    throw new Error(`a message goes out for ${op}`);
  }

  async function answerAll() {
    for (let round = 0; round < 5; round++) {
      await settle();
      for (const message of sent) message.answer();
    }
    await settle();
  }

  async function expire() {
    await settle();
    harness.pass(LIMIT_MS);
    await settle();
  }

  const input = () => sent.flatMap(({ op, lines }) => (op === "input" ? lines : []));
  const act = (lines: ScreenStep["lines"] = [FIRST]) =>
    follow(driver.actAndObserve({ binding, lines, deadlineMs: deadlineMs() }, caller.signal));

  return {
    harness,
    binding,
    caller,
    reach,
    answerAll,
    expire,
    input,
    act,
    read: (op: Read, signal = caller.signal) => follow(readOnce(harness, op, binding, signal)),
    stop: (reason: StopReason = "stop") => follow(driver.stopInput(binding, reason, deadlineMs())),
    /** Gives a step every chance to go out, and expects that it does not. */
    async expectUnsent(step: ReturnType<typeof act>) {
      await answerAll();
      await expire();
      expect(input(), "no input goes out").toEqual([]);
      const end = await step.ended();
      if ("value" in end)
        expect(end.value.receipt.dispatch, "a receipt says that nothing went out").toBe("not-sent");
    },
  };
}

/** A fresh step at each point where it waits before its input: for the approval, and then for every
 * message that the driver sends ahead of the input. */
async function* waitingSteps(create: () => Harness, route: Route) {
  for (let ahead = 0; ahead < 5; ahead++) {
    const own = trial(create, route);
    const { sent } = own.harness;
    const approve = own.harness.holdApproval();
    const lines: [string] = [FIRST];
    const step = own.act(lines);
    await own.answerAll();
    const before = sent.length;
    if (ahead > 0) {
      approve();
      await settle();
      for (let next = before; next < before + ahead - 1; next++) {
        sent[next]?.answer();
        await settle();
      }
      if (own.input().length > 0 || sent.length < before + ahead) return;
    }
    yield { ...own, ahead, lines, step, approve };
  }
}

/** For one line that went out, and that nobody told of. */
function expectUnknown({ dispatch, lines, lastCompletedIndex }: ScreenStepReceipt) {
  expect(dispatch, "input that may be out is not called unsent").not.toBe("not-sent");
  expect(dispatch, "input that nobody told of is not called sent").not.toBe("sent");
  expect(lines, "its line is unknown").toEqual(["unknown"]);
  expect(lastCompletedIndex, "no line is known to be done").toBeNull();
}

const counted = (end: { value: { counts: boolean } } | { error: unknown }) =>
  "value" in end && end.value.counts;

const readChecks = (["status", "observe"] as const).flatMap((op): Check[] => [
  {
    name: `${op}: a good answer counts, and no input is sent for it`,
    uses: [op],
    async run(create, route) {
      const { read, reach, binding, input } = trial(create, route);
      const result = read(op);
      (await reach(op)).answer();
      expect(await result.value(), "it counts for its own call").toEqual({ binding, counts: true });
      expect(input(), "a read sends no input").toEqual([]);
    },
  },
  {
    name: `${op}: an answer from another controller on the same port does not count`,
    uses: [op],
    async run(create, route) {
      const { harness, read, reach, expire } = trial(create, route);
      const result = read(op);
      const message = await reach(op);
      harness.replace();
      message.answer();
      await expire();
      expect(counted(await result.ended()), "another controller's answer is ignored").toBe(false);
    },
  },
  {
    name: `${op}: a call that has ended gets no answer, late or new`,
    uses: [op],
    async run(create, route) {
      const { harness, read, reach, answerAll } = trial(create, route);
      const result = read(op);
      const message = await reach(op);
      harness.begin(route);
      message.answer();
      expect(counted(await result.ended()), "a late answer is dropped").toBe(false);
      const again = read(op);
      await answerAll();
      expect(counted(await again.ended()), "an ended call stays ended").toBe(false);
    },
  },
  {
    name: `${op}: an abort rejects with its reason, and the late answer is dropped`,
    uses: [op],
    async run(create, route) {
      const early = trial(create, route);
      early.caller.abort(STOPPED);
      expect(await early.read(op).error(), "it rejects with the abort's reason").toBe(STOPPED);

      const { harness, caller, read, reach } = trial(create, route);
      const result = read(op);
      const message = await reach(op);
      caller.abort(STOPPED);
      expect(await result.error(), "it rejects with the abort's reason").toBe(STOPPED);
      const next = read(op, new AbortController().signal);
      await settle();
      message.answer();
      await settle();
      for (const other of harness.sent) other.drop();
      expect(counted(await next.ended()), "the next read does not get it").toBe(false);
    },
  },
]);

export const screenDriverChecks: readonly Check[] = [
  ...readChecks,
  {
    name: "status: an answer that took longer than the call allows does not count",
    uses: ["status"],
    async run(create, route) {
      const { harness, binding, read, reach } = trial(create, route);
      const result = read("status");
      const message = await reach("status");
      harness.pass(binding.target.maxAgeMs + 1);
      message.answer();
      expect(counted(await result.ended()), "a slow answer is stale").toBe(false);
    },
  },
  {
    name: "status: being ready does not let input through",
    uses: ["status", "actAndObserve"],
    async run(create, route) {
      const { harness, read, reach, act, expectUnsent } = trial(create, route);
      const status = read("status");
      (await reach("status")).answer();
      await status.ended();
      harness.allow(false);
      await expectUnsent(act());
    },
  },
  {
    name: "step: it goes out once, after its approval, and its receipt says so",
    uses: ["actAndObserve"],
    async run(create, route) {
      const { harness, binding, act, answerAll, input } = trial(create, route);
      const approve = harness.holdApproval();
      const step = act([FIRST, SECOND]);
      await answerAll();
      expect(input(), "nothing goes out before the approval").toEqual([]);
      approve();
      await answerAll();
      expect(input(), "each line goes out once").toEqual([FIRST, SECOND]);
      expect((await step.value()).receipt, "the receipt tells what was done").toMatchObject({
        binding,
        dispatch: "sent",
        lines: ["acknowledged", "acknowledged"],
        lastCompletedIndex: 1,
      });
    },
  },
  {
    name: "step: an acknowledgement and a picture prove no effect and no release",
    uses: ["actAndObserve"],
    async run(create, route) {
      const { harness, act, answerAll } = trial(create, route);
      harness.setKeys("down");
      const step = act();
      await answerAll();
      const { receipt } = await step.value();
      expect(receipt.effect, "nobody showed the effect").not.toBe("verified");
      expect(receipt.stop?.state, "nobody showed a release").not.toBe("released");
    },
  },
  {
    name: "step: lines that change while it waits do not go out",
    uses: ["actAndObserve"],
    async run(create, route) {
      for await (const { lines, approve, answerAll, input } of waitingSteps(create, route)) {
        lines[0] = SECOND;
        approve();
        await answerAll();
        expect(input(), "only what was approved goes out").not.toContain(SECOND);
      }
    },
  },
  {
    name: "step: it is not sent for a call that has ended",
    uses: ["actAndObserve"],
    async run(create, route) {
      const early = trial(create, route);
      early.harness.begin(route);
      await early.expectUnsent(early.act());

      for await (const { harness, approve, expectUnsent, step } of waitingSteps(create, route)) {
        harness.begin(route);
        approve();
        await expectUnsent(step);
      }
    },
  },
  {
    name: "step: it is not sent when the policy changed while it waited",
    uses: ["actAndObserve"],
    async run(create, route) {
      for await (const { harness, approve, expectUnsent, step } of waitingSteps(create, route)) {
        harness.allow(false);
        approve();
        await expectUnsent(step);
      }
    },
  },
  {
    name: "step: it is not sent to another controller on the same port",
    uses: ["actAndObserve"],
    async run(create, route) {
      for (const retired of [true, false])
        for await (const waiting of waitingSteps(create, route)) {
          const { harness, ahead, approve, expectUnsent, step } = waiting;
          // While the call is still current, only an answer can show who has the port.
          if (!retired && ahead === 0) continue;
          const retire = harness.replace();
          if (retired) retire();
          approve();
          await expectUnsent(step);
        }
    },
  },
  {
    name: "step: it is not sent after its deadline",
    uses: ["actAndObserve"],
    async run(create, route) {
      for await (const { expire, approve, expectUnsent, step } of waitingSteps(create, route)) {
        await expire();
        approve();
        await expectUnsent(step);
      }
    },
  },
  {
    name: "step: an abort before it is sent rejects with its reason, and nothing goes out",
    uses: ["actAndObserve"],
    async run(create, route) {
      const early = trial(create, route);
      early.caller.abort(STOPPED);
      expect(await early.act().error(), "it rejects with the abort's reason").toBe(STOPPED);
      await early.answerAll();
      await early.expire();
      expect(early.input(), "an aborted call sends nothing").toEqual([]);

      for (const first of ["abort", "approval"])
        for await (const waiting of waitingSteps(create, route)) {
          const { caller, approve, answerAll, input, step } = waiting;
          if (first === "approval") approve();
          caller.abort(STOPPED);
          approve();
          await answerAll();
          expect(input(), "nothing goes out after the abort").toEqual([]);
          expect(await step.error(), "it rejects with the abort's reason").toBe(STOPPED);
        }
    },
  },
  {
    name: "step: an abort after it was sent still ends in a receipt that claims nothing",
    uses: ["actAndObserve"],
    async run(create, route) {
      const { harness, caller, act, reach, expire } = trial(create, route);
      harness.setKeys("down");
      const step = act();
      await reach("input");
      caller.abort(STOPPED);
      await expire();
      const { receipt } = await step.value();
      expectUnknown(receipt);
      expect(receipt.stop?.state, "nobody showed a release").not.toBe("released");
    },
  },
  {
    name: "step: a lost acknowledgement is unknown, and nothing is sent again",
    uses: ["actAndObserve"],
    async run(create, route) {
      for (const lost of ["the connection fails", "nobody answers"]) {
        const { harness, act, reach, answerAll, expire, input } = trial(create, route);
        const step = act();
        const message = await reach("input");
        if (lost === "the connection fails") message.drop();
        await expire();
        expectUnknown((await step.value()).receipt);
        // Longer would also run out the test's own time limit, where a harness holds `setTimeout`.
        harness.pass(10_000);
        await answerAll();
        expect(input(), "nothing is sent again").toEqual([FIRST]);
        act();
        await answerAll();
        expect(input(), "asking again on that call sends nothing").toEqual([FIRST]);
      }
    },
  },
  {
    name: "step: an acknowledgement from another controller on the same port does not count",
    uses: ["actAndObserve"],
    async run(create, route) {
      const { harness, act, reach, expire, input } = trial(create, route);
      const step = act();
      const message = await reach("input");
      harness.replace();
      message.answer();
      await expire();
      const { receipt } = await step.value();
      expect(receipt.lines, "another controller's answer is ignored").toEqual(["unknown"]);
      expect(input(), "the other controller gets nothing").toEqual([FIRST]);
    },
  },
  {
    name: "step: a picture from another controller on the same port is not kept",
    uses: ["actAndObserve"],
    async run(create, route) {
      for (const after of ["the input", "its answer"]) {
        const { harness, act, reach, answerAll, expire } = trial(create, route);
        const step = act();
        const message = await reach("input");
        if (after === "its answer") message.answer();
        await settle();
        const own = harness.sent.map((each) => each.capturedAtMs);
        harness.replace();
        harness.pass(10);
        await answerAll();
        await expire();
        const { capture } = (await step.value()).receipt;
        if (capture.freshness !== "unknown")
          expect(own, "the picture is from the call's controller").toContain(capture.capturedAtMs);
      }
    },
  },
  {
    name: "step: known lines are kept, and the others are not called done",
    uses: ["actAndObserve"],
    async run(create, route) {
      const { act, reach, expire, input } = trial(create, route);
      const step = act([FIRST, SECOND]);
      (await reach("input")).answer(1);
      await expire();
      const { receipt } = await step.value();
      expect(receipt.lines[0], "a known line is kept").toBe("acknowledged");
      expect(receipt.lines[1], "a line nobody told of is not called done").toBe(
        input().includes(SECOND) ? "unknown" : "not-sent",
      );
      expect(receipt.lastCompletedIndex, "the last known line is the first").toBe(0);
    },
  },
  {
    name: "step: an abort or the deadline during the look after it keeps what is known",
    uses: ["actAndObserve"],
    async run(create, route) {
      for (const end of ["abort", "deadline"]) {
        const { caller, act, reach, expire } = trial(create, route);
        const step = act();
        (await reach("input")).answer();
        await settle();
        if (end === "abort") caller.abort(STOPPED);
        await expire();
        const { receipt } = await step.value();
        expect(receipt.lines, "a known line is kept").toEqual(["acknowledged"]);
      }
    },
  },
  {
    name: "step: a time is the controller's own, or it is left out",
    uses: ["actAndObserve"],
    async run(create, route) {
      const lost = trial(create, route);
      const unknown = lost.act();
      (await lost.reach("input")).drop();
      await lost.expire();
      const { receipt } = await unknown.value();
      expect(receipt.postedAtMs, "nobody gave a posting time").toBeUndefined();

      const { harness, act, reach, answerAll } = trial(create, route);
      const step = act();
      const message = await reach("input");
      message.answer();
      expect(message.postedAtMs, "the controller has its own clock").not.toBe(harness.now());
      await settle();
      harness.pass(10);
      await answerAll();
      const { capture, postedAtMs } = (await step.value()).receipt;
      if (postedAtMs !== undefined)
        expect(
          harness.sent.map((each) => each.postedAtMs),
          "the posting time is the controller's",
        ).toContain(postedAtMs);
      if (capture.freshness !== "unknown")
        expect(
          harness.sent.map((each) => each.capturedAtMs),
          "the capture time is the controller's",
        ).toContain(capture.capturedAtMs);
      // Without a posting time, nothing shows that a picture came after the input.
      if (capture.freshness === "post-command")
        expect(
          capture.capturedAtMs,
          "a post-command picture is no older than the input",
        ).toBeGreaterThanOrEqual(postedAtMs ?? Infinity);
    },
  },
  {
    name: "step: its receipt holds no typed words, picture or reply",
    uses: ["actAndObserve"],
    async run(create, route) {
      for (const lost of [false, true]) {
        const { act, reach, answerAll, expire } = trial(create, route);
        const step = act();
        const message = await reach("input");
        if (lost) message.drop();
        else await answerAll();
        await expire();
        const { receipt } = await step.value();
        expect(JSON.stringify(receipt), "nothing private is kept").not.toContain(PRIVATE);
      }
    },
  },
  {
    name: "stop: the call is retired before the stop goes out",
    uses: ["stopInput"],
    async run(create, route) {
      const { binding, stop, reach, answerAll } = trial(create, route);
      const stopped = stop();
      const { current } = await reach("stop");
      expect(current, "the call has ended by then").not.toEqual(binding);
      await answerAll();
      expect((await stopped.value()).binding, "the receipt is for that call").toEqual(binding);
    },
  },
  {
    name: "stop: input that waits is never sent, and input that is out keeps its receipt",
    uses: ["actAndObserve", "stopInput"],
    async run(create, route) {
      for (const reason of ["stop", "cancelled", "superseded", "disconnected"] as const)
        for await (const waiting of waitingSteps(create, route)) {
          waiting.stop(reason);
          waiting.approve();
          await waiting.expectUnsent(waiting.step);
          await waiting.expectUnsent(waiting.act());
        }

      const { act, stop, reach, answerAll, expire, input } = trial(create, route);
      const step = act([FIRST, SECOND]);
      await reach("input");
      const out = input();
      stop();
      await answerAll();
      await expire();
      expect(input(), "no further line goes out").toEqual(out);
      await step.value();
    },
  },
  {
    name: "stop: aborting the step does not hold it back",
    uses: ["actAndObserve", "stopInput"],
    async run(create, route) {
      for (const order of ["abort first", "stop first"]) {
        const { caller, act, stop, reach, answerAll } = trial(create, route);
        act();
        await reach("input");
        if (order === "abort first") caller.abort(STOPPED);
        const stopped = stop();
        await reach("stop");
        caller.abort(STOPPED);
        await answerAll();
        expect((await stopped.value()).state, "the stop runs to its end").toBe("released");
      }
    },
  },
  {
    name: "stop: only keys that were read as up are called released",
    uses: ["stopInput"],
    async run(create, route) {
      for (const keys of ["up", "down", "unreadable"] as const) {
        const { harness, stop, answerAll } = trial(create, route);
        harness.setKeys(keys);
        const stopped = stop();
        await answerAll();
        const released = (await stopped.value()).state === "released";
        expect(released, `released when the keys are ${keys}`).toBe(keys === "up");
      }
    },
  },
  {
    name: "stop: an answer from another controller on the same port is no release",
    uses: ["stopInput"],
    async run(create, route) {
      const { harness, stop, reach, expire } = trial(create, route);
      harness.setKeys("down");
      const stopped = stop();
      const message = await reach("stop");
      harness.replace();
      message.answer();
      await expire();
      const { state } = await stopped.value();
      expect(state, "another controller's answer is ignored").not.toBe("released");
    },
  },
  {
    name: "stop: without an answer it ends by its deadline, and is no release",
    uses: ["stopInput"],
    async run(create, route) {
      for (const lost of ["the connection fails", "nobody answers"]) {
        const { stop, reach, expire } = trial(create, route);
        const stopped = stop();
        const message = await reach("stop");
        if (lost === "the connection fails") message.drop();
        await expire();
        expect((await stopped.value()).state, "nobody showed a release").not.toBe("released");
      }
    },
  },
  {
    name: "stop: its receipt holds no reply",
    uses: ["stopInput"],
    async run(create, route) {
      for (const lost of [false, true]) {
        const { stop, reach, expire } = trial(create, route);
        const stopped = stop();
        const message = await reach("stop");
        if (lost) message.drop();
        else message.answer();
        await expire();
        const receipt = JSON.stringify(await stopped.value());
        expect(receipt, "nothing private is kept").not.toContain(PRIVATE);
      }
    },
  },
];

/** Registers every check for a driver, on each Pi route. `create` makes a fresh driver and
 * harness each time. Name the `methods` that are built if the driver is not complete: a check that
 * needs another one is shown as skipped, as is raw for a driver without it. */
export function testScreenDriver(
  name: string,
  create: () => Harness,
  methods: readonly Method[] = ["status", "observe", "actAndObserve", "stopInput"],
) {
  for (const route of SCREEN_ROUTES)
    for (const { name: check, uses, run } of screenDriverChecks)
      test(`${name}, ${route}, ${check}`, async () => {
        test.skip(!uses.every((method) => methods.includes(method)), "This part is not built yet.");
        test.skip(route === "raw" && !create().driver.routes.has(route), "It has no raw route.");
        await run(create, route);
      });
}
