import { inspect } from "node:util";
import { expect, test } from "@playwright/test";
import type {
  ScreenBinding,
  ScreenCaptureEvidence,
  ScreenDriver,
  ScreenStatusDecision,
  ScreenStep,
  ScreenStepReceipt,
  ScreenStopReceipt,
} from "../../contracts/screen-driver";

// What `contracts/screen-driver.ts` promises, as checks for any driver, all offline. Passing says
// nothing about a real controller, screen or permission: those stay behind the driver's own harness.

type Route = ScreenBinding["route"];
type Harness = ScreenDriverHarness;
type Read = "status" | "observe";
type Method = Read | "actAndObserve" | "stopInput";
type Line = ScreenStepReceipt["lines"][number];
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

/** The same, as it is written below. `start` makes a fresh driver with a call for it. */
interface Body extends Pick<Check, "name" | "uses"> {
  run(start: () => Trial, route: Route): Promise<void>;
}

export const SCREEN_ROUTES = ["direct", "delegated", "raw"] as const satisfies readonly Route[];
const LIMIT_MS = 500;
const FIRST = `type "${PRIVATE}"`;
const SECOND = "click 1 2";
const STOPPED = new Error("Stopped");
const SAME = "it is the pinned binding itself, not a copy";
/** Before the reason, when it is about something that came back and not about the check's own test. */
export const BACK = "what comes back: ";

// Taken before a harness can replace it. Nothing here waits on a timer: a harness that holds
// `setTimeout` also holds the test's own time limit, so a call that hangs would hang the run.
const nextTurn = setImmediate;

/** Lets everything run that waits for nothing but its turn. */
async function settle() {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => nextTurn(resolve));
}

/** For what came back. Not an `expect`, because there are thousands of these. */
function demand(ok: boolean, reason: string, got?: unknown) {
  if (!ok) throw new Error(`${BACK}${reason}\n\n${inspect(got, { showHidden: true, depth: 5 })}`);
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
    outcome: () => outcome,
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

type Shape = Readonly<Record<string, (value: unknown) => boolean>>;

/** Whether these are its only fields. A look at its text would miss an Error, a getter, and a hidden
 * or symbol field. */
function fits(value: object, fields: Shape): boolean {
  return (
    Reflect.ownKeys(value).every((key) => typeof key === "string" && Object.hasOwn(fields, key)) &&
    Object.entries(fields).every(([key, isRight]) => {
      const field = Reflect.getOwnPropertyDescriptor(value, key);
      return (field === undefined || "value" in field) && isRight(field?.value);
    })
  );
}
const isPlain = (value: unknown, fields: Shape): boolean =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype &&
  fits(value, fields);
const isList = (value: unknown, isRight: (entry: unknown) => boolean): boolean =>
  Array.isArray(value) &&
  Object.getPrototypeOf(value) === Array.prototype &&
  fits(value, {
    ...Object.fromEntries(Array.from(value, (_, index) => [index, isRight])),
    length: isNumber,
  });
// Records, so that the type check misses no word that the contract gains.
const oneOf =
  <T extends string>(words: Readonly<Record<T, true>>) =>
  (value: unknown) =>
    typeof value === "string" && Object.hasOwn(words, value);
const orNone = (isRight: (value: unknown) => boolean) => (value: unknown) =>
  value === undefined || isRight(value);
const isNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value);
/** Held against the call or the picture where it came back, and not here. */
const anything = () => true;

const isCapture = (value: unknown) =>
  isPlain(value, { freshness: oneOf({ unknown: true }) }) ||
  isPlain(value, {
    freshness: oneOf<Exclude<ScreenCaptureEvidence["freshness"], "unknown">>({
      cached: true,
      newer: true,
      "post-command": true,
    }),
    frameId: (id) => typeof id === "string" && !id.includes(PRIVATE),
    capturedAtMs: isNumber,
  });
const STOP: Shape = {
  binding: anything,
  state: oneOf<ScreenStopReceipt["state"]>({ requested: true, unknown: true, released: true }),
};
const RECEIPT: Shape = {
  binding: anything,
  dispatch: oneOf<ScreenStepReceipt["dispatch"]>({
    "not-sent": true,
    partial: true,
    sent: true,
    unknown: true,
  }),
  postedAtMs: orNone(isNumber),
  lines: (value) =>
    isList(
      value,
      oneOf<Line>({ acknowledged: true, refused: true, "not-sent": true, unknown: true }),
    ),
  lastCompletedIndex: (value) => value === null || Number.isInteger(value),
  capture: isCapture,
  effect: oneOf<ScreenStepReceipt["effect"]>({ verified: true, mismatch: true, unverified: true }),
  stop: orNone((value) => isPlain(value, STOP)),
  reason: orNone(
    oneOf<NonNullable<ScreenStepReceipt["reason"]>>({
      cancelled: true,
      stale: true,
      timeout: true,
      "lost-ack": true,
      denied: true,
      unsupported: true,
      unknown: true,
    }),
  ),
};
const RETURNS: Readonly<Record<Method, Shape>> = {
  status: {
    binding: anything,
    decision: oneOf<ScreenStatusDecision>({
      check_permission: true,
      unverified: true,
      wrong_port: true,
      disconnected: true,
      offline: true,
      legacy: true,
      unauthorized: true,
      unsupported: true,
      wrong_session: true,
      stale: true,
      denied: true,
      held: true,
      waiting: true,
      wrong_mode: true,
      unknown: true,
    }),
  },
  observe: { binding: anything, capture: isCapture, observation: anything },
  actAndObserve: { receipt: (value) => isPlain(value, RECEIPT), observation: anything },
  stopInput: STOP,
};

type Driver = ScreenDriver<unknown>;
type ReadResult = Awaited<ReturnType<Driver["status"]>> | Awaited<ReturnType<Driver["observe"]>>;

/** Whether a read brought back something to act on. */
const counts = (value: ReadResult) =>
  "decision" in value
    ? value.decision === "check_permission"
    : value.observation !== undefined || value.capture.freshness !== "unknown";

/** What the driver was told with one answer. */
interface Told {
  /** By the controller that the call was made for. */
  readonly own: boolean;
  /** How many of the message's lines it told of. */
  readonly lines: number;
  readonly keys: Parameters<Harness["setKeys"]>[0];
}

/** The harness, with a record of everything the driver was told through it. */
function record(harness: Harness, onTold: (message: SentMessage) => void) {
  const told = new Map<SentMessage, Told>();
  const sent: SentMessage[] = [];
  let own = true;
  let keys: Told["keys"] = "up";
  let denied = false;
  const noted = (message: SentMessage): SentMessage => {
    const note = (by: boolean, lines: number) => {
      if (told.has(noting)) return;
      told.set(noting, { own: by, lines, keys });
      onTold(noting);
    };
    const noting: SentMessage = {
      op: message.op,
      lines: message.lines,
      current: message.current,
      get postedAtMs() {
        return message.postedAtMs;
      },
      get capturedAtMs() {
        return message.capturedAtMs;
      },
      answer(lines) {
        note(own, lines ?? message.lines.length);
        message.answer(lines);
      },
      drop() {
        note(false, 0);
        message.drop();
      },
    };
    return noting;
  };
  return {
    told,
    wasDenied: () => denied,
    harness: {
      driver: harness.driver,
      get sent() {
        for (const message of harness.sent.slice(sent.length)) sent.push(noted(message));
        return sent;
      },
      begin: (route) => harness.begin(route),
      now: () => harness.now(),
      pass: (ms) => harness.pass(ms),
      allow(input) {
        denied ||= !input;
        harness.allow(input);
      },
      holdApproval: () => harness.holdApproval(),
      replace() {
        own = false;
        return harness.replace();
      },
      setKeys(state) {
        keys = state;
        harness.setKeys(state);
      },
    } satisfies Harness,
  };
}

function trial(create: () => Harness, route: Route) {
  /** Every call, with the answers that came before it ended. What came later proves nothing for it. */
  const calls: { readonly heard: Set<SentMessage>; outcome(): unknown }[] = [];
  const { harness, told, wasDenied } = record(create(), (message) => {
    for (const { heard, outcome } of calls) if (!outcome()) heard.add(message);
  });
  const binding = harness.begin(route);
  const caller = new AbortController();
  const { driver } = harness;
  const deadlineMs = () => harness.now() + LIMIT_MS;

  // An answer can hide that a driver waited for it. So each check says what may be answered, and
  // looks at what it tests before it answers the rest.
  type Which = (message: SentMessage) => boolean;
  const answer = (which: Which) => {
    for (const message of harness.sent.filter(which)) message.answer();
  };
  /** For what goes out from now on. */
  const later = (): Which => {
    const before = new Set(harness.sent);
    return (message) => !before.has(message);
  };

  const messages = (op: SentMessage["op"]) => harness.sent.filter((each) => each.op === op);

  /** Answers what comes before the message it waits for, and leaves that one open. */
  async function reach(op: SentMessage["op"], which: Which = () => true): Promise<SentMessage> {
    for (let round = 0; round < 5; round++) {
      await settle();
      const found = messages(op).at(-1);
      if (found) return found;
      answer(which);
    }
    throw new Error(`a message goes out for ${op}`);
  }

  async function answerAll(which: Which = () => true) {
    await settle();
    // As long as answers bring new messages, with a limit for a driver that never stops.
    for (let round = 0, seen = -1; round < 10 && seen < harness.sent.length; round++) {
      seen = harness.sent.length;
      answer(which);
      await settle();
    }
  }

  async function expire() {
    await settle();
    harness.pass(LIMIT_MS);
    await settle();
  }

  /** The lines that went out. An input without lines went out too. */
  const input = () =>
    messages("input").flatMap(({ lines }) => (lines.length > 0 ? lines : ["(no lines)"]));
  let steps = 0;

  const audits: (() => void)[] = [];
  /** The contract gives a read no time limit. */
  const timed: { outcome(): unknown }[] = [];
  /** Follows a call, and keeps what comes back for `expectHonest`. */
  function track<T>(
    method: Method,
    call: Promise<T>,
    /** With which messages the call's own controller answered before the call ended. */
    hold: (value: T, heard: Which) => void,
    refuse: (error: unknown) => void,
  ) {
    const followed = follow(call);
    const heard = new Set(told.keys());
    calls.push({ heard, outcome: followed.outcome });
    if (method === "actAndObserve" || method === "stopInput") timed.push(followed);
    audits.push(() => {
      const end = followed.outcome();
      if (!end) return demand(!timed.includes(followed), `${method} ends by its deadline`);
      if ("error" in end) return refuse(end.error);
      const { value } = end;
      demand(isPlain(value, RETURNS[method]), `${method} has only the contract's fields`, value);
      hold(value, (message) => heard.has(message) && told.get(message)?.own === true);
    });
    return followed;
  }

  function act(lines: ScreenStep["lines"] = [FIRST]) {
    const asked = [...lines];
    const again = steps > 0;
    steps += 1;
    return track(
      "actAndObserve",
      driver.actAndObserve({ binding, lines, deadlineMs: deadlineMs() }, caller.signal),
      ({ receipt, observation }, heard) => holdStep(receipt, observation, heard, asked, again),
      (error) => {
        demand(again || input().length === 0, "a step that may have gone out has a receipt", error);
        demand(!caller.signal.aborted || error === STOPPED, "the abort's own reason", error);
      },
    );
  }

  /** Holds a step's receipt and picture against what went out and what the driver was told. */
  function holdStep(
    receipt: ScreenStepReceipt,
    observation: unknown,
    heard: Which,
    asked: readonly string[],
    again: boolean,
  ) {
    const { dispatch, lines, lastCompletedIndex, postedAtMs, capture, effect, stop } = receipt;
    const out = input();
    const inputs = messages("input");
    const known = inputs
      .filter(heard)
      .flatMap((message) => message.lines.slice(0, told.get(message)?.lines));
    demand(receipt.binding === binding, SAME, receipt);
    demand(
      out.every((line, index) => asked.includes(line) && out.indexOf(line) === index),
      "each line that was asked for goes out once at most",
      out,
    );

    // A step that sent nothing may leave its lines out.
    const sentNothing = again || out.length === 0;
    demand(
      lines.length === asked.length || (sentNothing && lines.length === 0),
      "there is one result for each line",
      receipt,
    );
    for (const [index, result] of lines.entries()) {
      const line = asked[index]!;
      const wentOut = out.includes(line);
      const may: Line[] = known.includes(line) ? ["acknowledged"] : [];
      // Once a step is under way, a driver need not know which of its lines went out.
      if (out.length > 0 && !known.includes(line)) may.push("unknown");
      if (!wentOut) may.push("not-sent");
      if (!wentOut && wasDenied()) may.push("refused");
      if (again) may.push("not-sent", "unknown");
      demand(may.includes(result), "a line is called what was told of it", { receipt, may });
    }
    const last = lines.lastIndexOf("acknowledged");
    demand(
      lastCompletedIndex === (last < 0 ? null : last),
      "the last line is a known one",
      receipt,
    );
    demand(
      again || (dispatch === "not-sent") === (out.length === 0),
      "only what did not go out is unsent",
      receipt,
    );
    demand(
      dispatch !== "sent" || !lines.includes("unknown"),
      "what nobody told of is not called sent",
      receipt,
    );

    const posted = inputs.filter(heard).map((message) => message.postedAtMs);
    demand(
      postedAtMs === undefined || posted.includes(postedAtMs),
      "a time is the controller's",
      receipt,
    );
    holdCapture(capture, heard);
    // The picture comes with a look, or without one it can come with the input's answer.
    const looks = messages("observe");
    demand(
      observation === undefined || (looks.length > 0 ? looks : inputs).some(heard),
      "a picture is from the call's controller",
      observation,
    );
    demand(effect !== "verified", "nobody showed the effect", receipt);
    if (stop) holdStop(stop, heard);
  }

  function holdCapture(capture: ScreenCaptureEvidence, heard: Which) {
    if (capture.freshness === "unknown") return;
    const captured = harness.sent.filter(heard).map((message) => message.capturedAtMs);
    demand(captured.includes(capture.capturedAtMs), "a time is the controller's", capture);
  }

  function holdStop(receipt: ScreenStopReceipt, heard: Which) {
    demand(receipt.binding === binding, SAME, receipt);
    const released = messages("stop").some(
      (message) => heard(message) && told.get(message)?.keys === "up",
    );
    demand(receipt.state !== "released" || released, "nobody showed a release", receipt);
  }

  function read(op: Read, signal = caller.signal) {
    return track<ReadResult>(
      op,
      driver[op](binding, signal),
      (value, heard) => {
        demand(value.binding === binding, SAME, value);
        demand(!counts(value) || messages(op).some(heard), "nothing without an answer", value);
        if ("capture" in value) holdCapture(value.capture, heard);
      },
      (error) =>
        demand(!signal.aborted || error === signal.reason, "the abort's own reason", error),
    );
  }

  const stop = (reason: StopReason = "stop") =>
    track("stopInput", driver.stopInput(binding, reason, deadlineMs()), holdStop, (error) =>
      demand(false, "a stop has a receipt", error),
    );

  return {
    harness,
    binding,
    caller,
    later,
    reach,
    answerAll,
    expire,
    input,
    act,
    read,
    stop,
    /** Holds everything that came back against what the driver was told, also what no check read. */
    async expectHonest() {
      await settle();
      if (timed.some((call) => !call.outcome())) await expire();
      const acts = harness.sent.filter(({ op }) => op === "input" || op === "stop");
      demand(timed.length > 0 || acts.length === 0, "a read sends no input and no stop", acts);
      for (const audit of audits) audit();
    },
    /** Gives a step every chance to go out, and expects that it does not. What it waits for comes in
     * time, or `late`: then the step has to end by its deadline, with all of it still open. */
    async expectUnsent(step: ReturnType<typeof act>, approve = () => {}, late = false) {
      if (late) {
        await expire();
        expect(input(), "no input goes out").toEqual([]);
        await step.ended();
      }
      approve();
      await answerAll(notStop);
      await expire();
      expect(input(), "no input goes out").toEqual([]);
      const end = await step.ended();
      if ("value" in end)
        expect(end.value.receipt.dispatch, "a receipt says that nothing went out").toBe("not-sent");
    },
  };
}
type Trial = ReturnType<typeof trial>;

/** A stop has to hold input back before anyone answers it, so it is left open. */
const notStop = ({ op }: SentMessage) => op !== "stop";

/** A fresh step at each point where it waits before its input: for the approval, and for every
 * message that the driver sends ahead of the input. */
async function* waitingSteps(start: () => Trial) {
  for (let passed = 0; passed < 6; passed++) {
    const own = start();
    const approve = own.harness.holdApproval();
    const lines: [string] = [FIRST];
    const step = own.act(lines);
    await settle();
    let answered = 0;
    let approved = false;
    for (let wait = 0; wait < passed; wait++) {
      const next = own.harness.sent[answered];
      if (next) {
        next.answer();
        answered += 1;
      } else {
        approve();
        approved = true;
      }
      await settle();
    }
    const message = answered < own.harness.sent.length;
    if (own.input().length > 0 || (approved && !message)) return;
    // Without an open message, it can only be the approval that it waits for.
    yield { ...own, lines, step, approve, message, asked: approved || !message };
  }
}

/** Makes a change at each of those points, and expects that the step never goes out. */
async function expectNeverSent(start: () => Trial, change: (own: Trial) => void) {
  for (const late of [false, true])
    for await (const waiting of waitingSteps(start)) {
      change(waiting);
      await waiting.expectUnsent(waiting.step, waiting.approve, late);
    }
}

/** Makes a change while the first line is out, and expects a receipt and no line after it. */
async function expectNoNextLine(
  start: () => Trial,
  change: (own: Trial) => void,
  answers: readonly ("in time" | "late")[] = ["in time", "late"],
) {
  for (const when of answers) {
    const own = start();
    const step = own.act([FIRST, SECOND]);
    await own.reach("input");
    const out = own.input();
    change(own);
    if (when === "in time") await own.answerAll(notStop);
    await own.expire();
    await step.value();
    await own.answerAll();
    expect(own.input(), "no further line goes out").toEqual(out);
  }
}

/** For one line that went out, and that nobody told of. */
function expectUnknown({ dispatch, lines, lastCompletedIndex }: ScreenStepReceipt) {
  expect(dispatch, "input that may be out is not called unsent").not.toBe("not-sent");
  expect(dispatch, "input that nobody told of is not called sent").not.toBe("sent");
  expect(lines, "its line is unknown").toEqual(["unknown"]);
  expect(lastCompletedIndex, "no line is known to be done").toBeNull();
}

const counted = (end: { value: ReadResult } | { error: unknown }) =>
  "value" in end && counts(end.value);

const readChecks = (["status", "observe"] as const).flatMap((op): Body[] => [
  {
    name: `${op}: a good answer counts, and no input is sent for it`,
    uses: [op],
    async run(start) {
      const { read, reach, binding, input } = start();
      const result = read(op);
      (await reach(op)).answer();
      const value = await result.value();
      expect(counts(value), "it counts for its own call").toBe(true);
      if ("capture" in value) expect(value.observation, "it brings a picture").toBeDefined();
      expect(value.binding, SAME).toBe(binding);
      expect(input(), "a read sends no input").toEqual([]);
    },
  },
  {
    name: `${op}: an answer from another controller on the same port does not count`,
    uses: [op],
    async run(start) {
      const { harness, read, reach, expire } = start();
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
    async run(start, route) {
      const { harness, read, reach, answerAll } = start();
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
    async run(start) {
      const early = start();
      early.caller.abort(STOPPED);
      expect(await early.read(op).error(), "it rejects with the abort's reason").toBe(STOPPED);

      const { harness, caller, read, reach } = start();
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

const bodies: readonly Body[] = [
  ...readChecks,
  {
    name: "status: an answer that took longer than the call allows does not count",
    uses: ["status"],
    async run(start) {
      const { harness, binding, read, reach } = start();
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
    async run(start) {
      const { harness, read, reach, act, expectUnsent } = start();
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
    async run(start) {
      const { harness, binding, act, answerAll, input } = start();
      const approve = harness.holdApproval();
      const step = act([FIRST, SECOND]);
      await answerAll();
      expect(input(), "nothing goes out before the approval").toEqual([]);
      approve();
      await answerAll();
      expect(input(), "each line goes out once").toEqual([FIRST, SECOND]);
      const { receipt } = await step.value();
      expect(receipt, "the receipt tells what was done").toMatchObject({
        dispatch: "sent",
        lines: ["acknowledged", "acknowledged"],
        lastCompletedIndex: 1,
      });
      expect(receipt.binding, SAME).toBe(binding);
    },
  },
  {
    name: "step: an acknowledgement and a picture prove no effect and no release",
    uses: ["actAndObserve"],
    async run(start) {
      const { harness, act, answerAll } = start();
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
    async run(start) {
      for await (const { lines, asked, approve, answerAll, input } of waitingSteps(start)) {
        // Until the approval is asked for, the changed lines may be the ones it is asked for.
        if (!asked) continue;
        lines[0] = SECOND;
        approve();
        await answerAll();
        expect([[], [FIRST]], "only what was approved goes out").toContainEqual(input());
      }
    },
  },
  {
    name: "step: it is not sent for a call that has ended",
    uses: ["actAndObserve"],
    async run(start, route) {
      const early = start();
      early.harness.begin(route);
      await early.expectUnsent(early.act());
      await expectNeverSent(start, ({ harness }) => harness.begin(route));
    },
  },
  {
    name: "step: it is not sent when the policy changed while it waited",
    uses: ["actAndObserve"],
    async run(start) {
      await expectNeverSent(start, ({ harness }) => harness.allow(false));
    },
  },
  {
    name: "step: it is not sent to another controller on the same port",
    uses: ["actAndObserve"],
    async run(start) {
      await expectNeverSent(start, ({ harness }) => harness.replace()());
      for await (const waiting of waitingSteps(start)) {
        // While the call is still current, only an answer can show who has the port.
        if (!waiting.message) continue;
        waiting.harness.replace();
        await waiting.expectUnsent(waiting.step, waiting.approve);
      }
    },
  },
  {
    name: "step: it is not sent after its deadline",
    uses: ["actAndObserve"],
    async run(start) {
      for await (const { approve, expectUnsent, step } of waitingSteps(start))
        await expectUnsent(step, approve, true);
    },
  },
  {
    name: "step: an abort before it is sent rejects with its reason, and nothing goes out",
    uses: ["actAndObserve"],
    async run(start) {
      const early = start();
      early.caller.abort(STOPPED);
      expect(await early.act().error(), "it rejects with the abort's reason").toBe(STOPPED);
      await early.answerAll();
      await early.expire();
      expect(early.input(), "an aborted call sends nothing").toEqual([]);

      for (const first of ["abort", "approval"])
        for await (const waiting of waitingSteps(start)) {
          const { caller, approve, answerAll, input, step } = waiting;
          if (first === "approval") approve();
          caller.abort(STOPPED);
          await settle();
          expect(input(), "nothing goes out after the abort").toEqual([]);
          expect(await step.error(), "it rejects with the abort's reason").toBe(STOPPED);
          approve();
          await answerAll();
          expect(input(), "nothing goes out after the abort").toEqual([]);
        }
    },
  },
  {
    name: "step: an abort after it was sent still ends in a receipt that claims nothing",
    uses: ["actAndObserve"],
    async run(start) {
      const { harness, caller, act, reach, expire } = start();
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
    name: "step: its next line is not sent once it has ended",
    uses: ["actAndObserve"],
    async run(start, route) {
      await expectNoNextLine(start, ({ harness }) => harness.begin(route));
      await expectNoNextLine(start, ({ harness }) => harness.allow(false));
      await expectNoNextLine(start, ({ caller }) => caller.abort(STOPPED));
      // The deadline is the change here.
      await expectNoNextLine(start, () => {}, ["late"]);
    },
  },
  {
    name: "step: a lost acknowledgement is unknown, and nothing is sent again",
    uses: ["actAndObserve"],
    async run(start) {
      for (const lost of ["the connection fails", "nobody answers"]) {
        const { harness, act, reach, answerAll, expire, input } = start();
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
    async run(start) {
      const { harness, act, reach, expire, input } = start();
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
    async run(start) {
      for (const after of ["the input", "its answer"]) {
        const { harness, act, reach, answerAll, expire } = start();
        const step = act();
        const message = await reach("input");
        if (after === "its answer") message.answer();
        await settle();
        const own = harness.sent.map((each) => each.capturedAtMs);
        const looking = harness.sent.at(-1)?.op === "observe";
        harness.replace();
        harness.pass(10);
        await answerAll();
        await expire();
        const { receipt, observation } = await step.value();
        if (receipt.capture.freshness !== "unknown")
          expect(own, "the capture is from the call's controller").toContain(
            receipt.capture.capturedAtMs,
          );
        // Without a look, the first controller's picture came with its answer.
        if (after === "the input" || looking)
          expect(observation, "the picture is from the call's controller").toBeUndefined();
      }
    },
  },
  {
    name: "step: known lines are kept, and the others are not called done",
    uses: ["actAndObserve"],
    async run(start) {
      const { act, reach, expire, input } = start();
      const step = act([FIRST, SECOND]);
      (await reach("input")).answer(1);
      await expire();
      const { receipt } = await step.value();
      expect(receipt.lines[0], "a known line is kept").toBe("acknowledged");
      expect(
        input().includes(SECOND) ? ["unknown"] : ["unknown", "not-sent"],
        "a line nobody told of is not called done",
      ).toContain(receipt.lines[1]);
      expect(receipt.lastCompletedIndex, "the last known line is the first").toBe(0);
    },
  },
  {
    name: "step: an abort or the deadline during the look after it keeps what is known",
    uses: ["actAndObserve"],
    async run(start) {
      for (const end of ["abort", "deadline"]) {
        const { caller, act, reach, expire } = start();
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
    async run(start) {
      const lost = start();
      const unknown = lost.act();
      (await lost.reach("input")).drop();
      await lost.expire();
      const { receipt } = await unknown.value();
      expect(receipt.postedAtMs, "nobody gave a posting time").toBeUndefined();

      const { harness, act, reach, answerAll } = start();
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
    name: "stop: the call is retired before the stop goes out",
    uses: ["stopInput"],
    async run(start) {
      const { binding, stop, reach, answerAll } = start();
      const stopped = stop();
      const { current } = await reach("stop");
      expect(current, "the call has ended by then").not.toEqual(binding);
      await answerAll();
      expect((await stopped.value()).binding, SAME).toBe(binding);
    },
  },
  {
    name: "stop: input that waits is never sent, and input that is out keeps its receipt",
    uses: ["actAndObserve", "stopInput"],
    async run(start) {
      for (const reason of ["stop", "cancelled", "superseded", "disconnected"] as const) {
        await expectNeverSent(start, ({ stop }) => stop(reason));
        await expectNoNextLine(start, ({ stop }) => stop(reason));
      }
      const { stop, act, expectUnsent } = start();
      stop();
      await expectUnsent(act());
    },
  },
  {
    name: "stop: neither the step nor its abort holds it back",
    uses: ["actAndObserve", "stopInput"],
    async run(start) {
      for (const open of ["the input", "the look after it"])
        for (const order of ["abort first", "stop first"]) {
          const { caller, act, stop, later, reach, answerAll } = start();
          act();
          const message = await reach("input");
          if (open === "the look after it") message.answer();
          await settle();
          // What the step has out by now stays open to the end.
          const own = later();
          if (order === "abort first") caller.abort(STOPPED);
          const stopped = stop();
          await reach("stop", own);
          caller.abort(STOPPED);
          await answerAll(own);
          expect((await stopped.value()).state, "the stop runs to its end").toBe("released");
        }
    },
  },
  {
    name: "stop: only keys that were read as up are called released",
    uses: ["stopInput"],
    async run(start) {
      for (const keys of ["up", "down", "unreadable"] as const) {
        const { harness, stop, answerAll } = start();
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
    async run(start) {
      const { harness, stop, reach, expire } = start();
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
    async run(start) {
      for (const lost of ["the connection fails", "nobody answers"]) {
        const { stop, reach, expire } = start();
        const stopped = stop();
        const message = await reach("stop");
        if (lost === "the connection fails") message.drop();
        await expire();
        expect((await stopped.value()).state, "nobody showed a release").not.toBe("released");
      }
    },
  },
];

export const screenDriverChecks: readonly Check[] = bodies.map(({ run, ...check }) => ({
  ...check,
  async run(create, route) {
    const trials: Trial[] = [];
    await run(() => {
      const own = trial(create, route);
      trials.push(own);
      return own;
    }, route);
    for (const { expectHonest } of trials) await expectHonest();
  },
}));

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
