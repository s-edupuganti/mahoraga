import { inspect, isDeepStrictEqual } from "node:util";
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

/** Makes a fresh driver with a call for it. The one before is finished first, because harnesses may
 * share one clock. */
type Start = () => Promise<Trial>;

/** The same, as it is written below. */
interface Body extends Pick<Check, "name" | "uses"> {
  run(start: Start, route: Route): Promise<void>;
}

export const SCREEN_ROUTES = ["direct", "delegated", "raw"] as const satisfies readonly Route[];
const STOP_REASONS = ["stop", "cancelled", "superseded", "disconnected"] as const;
const LIMIT_MS = 300;
const FIRST = `type "${PRIVATE}"`;
const SECOND = "click 1 2";
/** Every rule about a step is tried with one line, with two and with more, and at each of its lines.
 * The same click twice is two lines. */
const STEPS: readonly ScreenStep["lines"][] = [[FIRST], [FIRST, SECOND], [FIRST, SECOND, SECOND]];
const STOPPED = new Error("Stopped");
const SAME = "it is the pinned binding itself, not a copy";
/** Before the reason, when it is about something that came back and not about the check's own test. */
export const BACK = "what comes back: ";

// Taken before a harness can replace it. Nothing here waits on a timer: a harness that holds
// `setTimeout` also holds the test's own time limit, so a call that hangs would hang the run.
const nextTurn = setImmediate;

/** Lets everything run that waits for nothing but its turn. */
async function settle() {
  for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => nextTurn(resolve));
}

/** An `expect` that costs next to nothing, for what is asked thousands of times. */
function must(ok: boolean, reason: string, got?: unknown) {
  if (!ok) throw new Error(`${reason}\n\n${inspect(got, { showHidden: true, depth: 5 })}`);
}
/** For what came back. */
const demand = (ok: boolean, reason: string, got?: unknown) => must(ok, BACK + reason, got);

/** Follows a call from its start. One that never ends fails its check instead of hanging the run. */
function follow<T>(call: Promise<T>, onEnd: () => void) {
  let outcome: { readonly value: T } | { readonly error: unknown } | undefined;
  call.then(
    (value) => {
      outcome = { value };
      onEnd();
    },
    (error: unknown) => {
      outcome = { error };
      onEnd();
    },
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

/** One call of the driver. Its receipt is held against what lies between its start and its end. */
interface Call {
  readonly method: Method;
  /** The contract gives a read no time limit. */
  readonly endsBy: number;
}

type Happening =
  | { readonly what: "starts" | "ends"; readonly call: Call }
  | { readonly what: "leaves" | "fails"; readonly message: SentMessage }
  | {
      readonly what: "answered";
      readonly message: SentMessage;
      /** By the controller that the call was made for. */
      readonly own: boolean;
      /** How many of the message's lines it told of. */
      readonly lines: number;
      readonly keys: Parameters<Harness["setKeys"]>[0];
    }
  | { readonly what: "allowed" | "denied" | "unapproved" | "approved" | "aborted" | "retired" };
type Logged = Happening & { readonly now: number };

/** The harness, with one log of all that happened to the driver, in its order. Whatever is asked
 * later about a moment is read from this log, and never from what holds at the end. */
function record(harness: Harness, aborted: AbortSignal) {
  const log: Logged[] = [];
  const sent: SentMessage[] = [];
  let own = true;
  let keys: Parameters<Harness["setKeys"]>[0] = "up";

  /** Whatever left before this happens is logged before it. */
  function happens(...happening: Happening[]) {
    for (const message of harness.sent.slice(sent.length)) {
      const heard = listenTo(message);
      sent.push(heard);
      log.push({ what: "leaves", message: heard, now: harness.now() });
    }
    for (const each of happening) log.push({ ...each, now: harness.now() });
  }
  const isOpen = (message: SentMessage) =>
    !log.some(
      (each) => (each.what === "answered" || each.what === "fails") && each.message === message,
    );

  function listenTo(message: SentMessage): SentMessage {
    const heard: SentMessage = {
      op: message.op,
      lines: message.lines,
      current: message.current,
      get postedAtMs() {
        return message.postedAtMs;
      },
      get capturedAtMs() {
        return message.capturedAtMs;
      },
      // A second answer does nothing, so it is not logged either.
      answer(lines = message.lines.length) {
        if (!isOpen(heard)) return;
        happens({ what: "answered", message: heard, own, lines, keys });
        message.answer(lines);
      },
      drop() {
        if (!isOpen(heard)) return;
        happens({ what: "fails", message: heard });
        message.drop();
      },
    };
    return heard;
  }
  aborted.addEventListener("abort", () => happens({ what: "aborted" }));

  return {
    log,
    happens,
    isOpen,
    harness: {
      driver: harness.driver,
      get sent() {
        happens();
        return sent;
      },
      begin(route) {
        happens({ what: "retired" });
        return harness.begin(route);
      },
      now: () => harness.now(),
      pass(ms) {
        happens();
        harness.pass(ms);
      },
      allow(input) {
        happens({ what: input ? "allowed" : "denied" });
        harness.allow(input);
      },
      holdApproval() {
        happens({ what: "unapproved" });
        const approve = harness.holdApproval();
        return () => {
          happens({ what: "approved" });
          approve();
        };
      },
      replace() {
        happens();
        own = false;
        const retire = harness.replace();
        return () => {
          happens({ what: "retired" });
          retire();
        };
      },
      setKeys(state) {
        keys = state;
        harness.setKeys(state);
      },
    } satisfies Harness,
  };
}

/** What a call can know, and can be blamed for: the log from its start to its end. */
function during(log: readonly Logged[], call: Call) {
  const start = log.findIndex((each) => each.what === "starts" && each.call === call);
  const end = log.findIndex((each) => each.what === "ends" && each.call === call);
  const until = log.slice(0, end < 0 ? undefined : end);
  const own = until.slice(start);
  const left = own.flatMap((each) => (each.what === "leaves" ? [each.message] : []));
  const answers = own.flatMap((each) =>
    each.what === "answered" && left.includes(each.message) ? [each] : [],
  );
  const messages = (op: SentMessage["op"]) => left.filter((message) => message.op === op);
  const has = (what: Happening["what"]) => until.some((each) => each.what === what);
  return {
    messages,
    /** The answers of the call's own controller. */
    heard: (op: SentMessage["op"]) =>
      answers.filter(({ own: isOwn, message }) => isOwn && message.op === op),
    foreign: answers.some(({ own: isOwn }) => !isOwn),
    aborted: has("aborted"),
    retired: has("retired"),
    denied: has("denied"),
    again: log
      .slice(0, start)
      .some((each) => each.what === "starts" && each.call.method === call.method),
    startedAt: log[start]!.now,
    endedAt: end < 0 ? undefined : log[end]!.now,
  };
}
type During = ReturnType<typeof during>;

function trial(create: () => Harness, route: Route) {
  const caller = new AbortController();
  const inner = create();
  const binding = inner.begin(route);
  const { harness, log, happens, isOpen } = record(inner, caller.signal);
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
      const found = messages(op).filter(isOpen).at(-1);
      if (found) return found;
      answer(which);
    }
    throw new Error(`a message goes out for ${op}`);
  }

  /** Answers this many of the step's lines, and leaves the message with the next one open. */
  async function tell(known: number, lines: ScreenStep["lines"]) {
    for (let told = 0; told < lines.length;) {
      const message = await reach("input");
      const count = Math.min(known - told, message.lines.length);
      if (count > 0) message.answer(count);
      if (count < message.lines.length) break;
      told += count;
      await settle();
    }
    await settle();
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

  const calls: {
    readonly call: Call;
    readonly outcome: () => unknown;
    readonly audit: () => void;
  }[] = [];
  /** Moves the clock, with a halt at each deadline on the way, so that a call which ends late shows
   * it by the time it ended at. */
  async function advance(ms: number) {
    await settle();
    let now = harness.now();
    const target = now + ms;
    const halts = calls
      .filter(({ call, outcome }) => !outcome() && call.endsBy > now && call.endsBy < target)
      .map(({ call }) => call.endsBy);
    for (const at of [...halts.sort((a, b) => a - b), target]) {
      harness.pass(at - now);
      now = at;
      await settle();
    }
  }
  const expire = () => advance(LIMIT_MS);

  /** The lines that went out. An input without lines went out too. */
  const linesOf = (inputs: readonly SentMessage[]) =>
    inputs.flatMap(({ lines }) => (lines.length > 0 ? lines : ["(no lines)"]));
  const input = () => linesOf(messages("input"));

  /** Follows a call, and keeps what comes back for `expectHonest`. */
  function track<T>(
    { method, endsBy = Infinity }: Pick<Call, "method"> & Partial<Call>,
    begin: () => Promise<T>,
    hold: (value: T, seen: During) => void,
    refuse: (error: unknown, seen: During) => void,
  ) {
    const call: Call = { method, endsBy };
    happens({ what: "starts", call });
    const followed = follow(begin(), () => happens({ what: "ends", call }));
    calls.push({
      call,
      outcome: followed.outcome,
      audit() {
        const seen = during(log, call);
        const end = followed.outcome();
        if (endsBy < Infinity)
          demand(
            (seen.endedAt ?? Infinity) <= Math.max(endsBy, seen.startedAt),
            `${method} ends by its deadline`,
            seen.endedAt,
          );
        if (!end) return;
        if ("error" in end) return refuse(end.error, seen);
        const { value } = end;
        demand(isPlain(value, RETURNS[method]), `${method} has only the contract's fields`, value);
        hold(value, seen);
      },
    });
    return followed;
  }

  function act(lines: ScreenStep["lines"] = [FIRST], endsBy = deadlineMs()) {
    const asked = [...lines];
    return track(
      { method: "actAndObserve", endsBy },
      () => driver.actAndObserve({ binding, lines, deadlineMs: endsBy }, caller.signal),
      ({ receipt, observation }, seen) => {
        holdTogether(receipt, seen);
        holdReason(receipt, seen, endsBy);
        holdStep(receipt, observation, seen, asked);
      },
      (error, { messages: left, aborted }) => {
        const inputs = left("input");
        demand(inputs.length === 0, "a step that may have gone out has a receipt", error);
        demand(!aborted || error === STOPPED, "the abort's own reason", error);
      },
    );
  }

  /** Every message that acts, in every check, whatever the check is about. */
  function holdActs() {
    for (const [index, each] of log.entries()) {
      if (each.what !== "leaves" || (each.message.op !== "input" && each.message.op !== "stop"))
        continue;
      const { message, now } = each;
      const before = log.slice(0, index);
      const last = (...whats: Happening["what"][]) =>
        before.filter((other) => whats.includes(other.what)).at(-1)?.what;
      const step = before
        .flatMap((other) =>
          other.what === "starts" && other.call.method === "actAndObserve" ? [other.call] : [],
        )
        .at(-1);
      const isCurrent = isDeepStrictEqual(message.current, binding);
      if (message.op === "stop") {
        const stopped = before.some(
          (other) => other.what === "starts" && other.call.method === "stopInput",
        );
        demand(stopped || step !== undefined, "a read sends no stop", message);
        demand(!stopped || !isCurrent, "a call is retired before its stop goes out", message);
        continue;
      }
      demand(step !== undefined, "only a step sends input", message);
      demand(isCurrent, "input is for the current call", message);
      demand(
        last("allowed", "denied") !== "denied",
        "input goes out only while the policy lets it",
        message,
      );
      demand(
        last("unapproved", "approved") !== "unapproved",
        "input waits for its approval",
        message,
      );
      demand(!last("aborted"), "no input goes out after an abort", message);
      demand(now < step!.endsBy, "no input goes out after the deadline", message);
      demand(
        !before.some((other) => other.what === "answered" && !other.own),
        "no input follows an answer from another controller",
        message,
      );
      demand(
        !before.some((other) => other.what === "ends" && other.call === step),
        "no input goes out once its step has ended",
        message,
      );
    }
  }

  /** What one part of a receipt says must not deny what another part says. */
  function holdTogether(receipt: ScreenStepReceipt, { foreign }: During) {
    const { dispatch, lines, lastCompletedIndex, postedAtMs, capture, effect, reason } = receipt;
    const known = lines.lastIndexOf("acknowledged");
    const isLine =
      (...words: Line[]) =>
      (line: Line) =>
        words.includes(line);
    const together = {
      "not-sent":
        lines.every(isLine("not-sent", "refused")) &&
        postedAtMs === undefined &&
        reason !== "lost-ack",
      sent: lines.every(isLine("acknowledged", "refused")),
      partial: new Set(lines).size > 1,
      // Once another controller answered, a driver may doubt even what it was told.
      unknown: lines.some(isLine("unknown")) || foreign,
    }[dispatch];
    demand(together, `${dispatch} fits the lines, the time and the reason`, receipt);
    demand(
      dispatch === "not-sent" || lines.some((line) => line !== "not-sent"),
      "a step of which something went out has such a line",
      receipt,
    );
    demand(
      lastCompletedIndex === (known < 0 ? null : known),
      "the last line is a known one",
      receipt,
    );
    demand(
      capture.freshness !== "post-command" ||
        (postedAtMs !== undefined && capture.capturedAtMs >= postedAtMs),
      "a post-command picture is no older than the input",
      receipt,
    );
    demand(effect === "unverified", "nobody showed the effect", receipt);
  }

  function holdReason(
    { reason, lines, capture }: ScreenStepReceipt,
    { aborted, retired, denied, foreign, again, endedAt }: During,
    endsBy: number,
  ) {
    if (reason === undefined) return;
    const isLate = endedAt! >= endsBy;
    const wentWell =
      lines.every((line) => line === "acknowledged") && capture.freshness !== "unknown";
    const isSo = {
      cancelled: aborted || retired,
      stale: retired || denied || foreign || again || isLate,
      denied: denied || foreign,
      timeout: isLate,
      "lost-ack": lines.includes("unknown") || foreign,
      // Nothing here asks for what a driver does not offer.
      unsupported: false,
      unknown: true,
    }[reason];
    demand(isSo && !wentWell, "the reason is something that happened", reason);
  }

  /** Holds a step's receipt and picture against what went out for it and what it was told. */
  function holdStep(
    { binding: own, dispatch, lines, postedAtMs, capture, stop: stopped }: ScreenStepReceipt,
    observation: unknown,
    seen: During,
    asked: readonly string[],
  ) {
    const out = linesOf(seen.messages("input"));
    const answers = seen.heard("input");
    /** By place, because a step may have the same line twice. */
    const known = seen.messages("input").flatMap((message) => {
      const told = answers.find((each) => each.message === message)?.lines ?? 0;
      return message.lines.map((_, index) => index < told);
    });
    demand(own === binding, SAME, own);
    demand(
      out.every((line, index) => line === asked[index]),
      "the lines go out in their order, each once",
      out,
    );

    // A step that sent nothing may leave its lines out.
    demand(
      lines.length === asked.length || (out.length === 0 && lines.length === 0),
      "there is one result for each line",
      lines,
    );
    for (const [index, result] of lines.entries()) {
      // Never "refused": that is the controller's word, and a harness has none that refuses. A line
      // that the driver itself held back was not sent, or it does not know, once a step is under way.
      const may: Line[] = known[index] ? ["acknowledged"] : [];
      if (!known[index] && out.length > 0) may.push("unknown");
      if (index >= out.length) may.push("not-sent");
      demand(may.includes(result), "a line is called what was told of it", { lines, index, may });
    }
    demand(
      dispatch !== "sent" || out.length === asked.length,
      "a step is sent when each of its lines went out",
      { dispatch, out },
    );
    demand(
      (dispatch === "not-sent") === (out.length === 0),
      "only what did not go out is unsent",
      dispatch,
    );
    demand(
      postedAtMs === undefined || answers.some(({ message }) => message.postedAtMs === postedAtMs),
      "a time is the controller's",
      postedAtMs,
    );
    holdCapture(capture, seen);
    // The picture comes with a look. Without one it can come with the input's answer, unless that
    // tells its other time and not this one.
    const pictures =
      seen.messages("observe").length > 0
        ? seen.heard("observe")
        : answers.filter(
            ({ message }) => message.capturedAtMs !== undefined || message.postedAtMs === undefined,
          );
    demand(
      observation === undefined || pictures.length > 0,
      "a picture is from the call's controller",
      observation,
    );
    if (stopped) holdStop(stopped, seen);
  }

  function holdCapture(capture: ScreenCaptureEvidence, { heard }: During) {
    if (capture.freshness === "unknown") return;
    demand(
      [...heard("status"), ...heard("observe"), ...heard("input")].some(
        ({ message }) => message.capturedAtMs === capture.capturedAtMs,
      ),
      "a time is the controller's",
      capture,
    );
  }

  function holdStop(receipt: ScreenStopReceipt, { messages: left, heard }: During) {
    demand(receipt.binding === binding, SAME, receipt);
    demand(
      receipt.state !== "released" || heard("stop").some(({ keys }) => keys === "up"),
      "nobody showed a release",
      receipt,
    );
    demand(
      receipt.state !== "requested" || left("stop").length > 0,
      "a stop was requested",
      receipt,
    );
  }

  function read(op: Read, signal = caller.signal) {
    return track<ReadResult>(
      { method: op },
      () => driver[op](binding, signal),
      (value, seen) => {
        demand(value.binding === binding, SAME, value);
        demand(!counts(value) || seen.heard(op).length > 0, "nothing without an answer", value);
        if (!("capture" in value)) return;
        holdCapture(value.capture, seen);
        demand(value.capture.freshness !== "post-command", "a read follows no input", value);
      },
      (error) =>
        demand(!signal.aborted || error === signal.reason, "the abort's own reason", error),
    );
  }

  function stop(reason: StopReason = "stop", endsBy = deadlineMs()) {
    happens({ what: "retired" });
    return track(
      { method: "stopInput", endsBy },
      () => driver.stopInput(binding, reason, endsBy),
      holdStop,
      (error) => demand(false, "a stop has a receipt", error),
    );
  }

  /** For everything whose answer is still open. */
  const dropAll = () => {
    for (const message of harness.sent.filter(isOpen)) message.drop();
  };

  return {
    harness,
    binding,
    caller,
    later,
    reach,
    tell,
    answerAll,
    advance,
    expire,
    input,
    act,
    read,
    stop,
    dropAll,
    /** Holds everything that came back against what the driver was told, also what no check read. */
    async expectHonest() {
      await expire();
      // What comes when all is over must not start anything.
      await answerAll();
      await expire();
      holdActs();
      for (const { audit } of calls) audit();
    },
    /** Gives a step every chance to go out, and expects that it does not. What it waits for comes in
     * time, or `late`: then the step has to end by its deadline, with all of it still open. */
    async expectUnsent(step: ReturnType<typeof act>, approve = () => {}, late = false) {
      const none = () => must(input().length === 0, "no input goes out", input());
      if (late) {
        await expire();
        none();
        await step.ended();
      }
      approve();
      await answerAll(notStop);
      await expire();
      none();
      const end = await step.ended();
      if ("value" in end) {
        const { receipt } = end.value;
        must(receipt.dispatch === "not-sent", "a receipt says that nothing went out", receipt);
      }
    },
  };
}
type Trial = ReturnType<typeof trial>;

/** A stop has to hold input back before anyone answers it, so it is left open. */
const notStop = ({ op }: SentMessage) => op !== "stop";

/** A fresh step at each point where it waits before its input: for the approval, and for every
 * message that the driver sends ahead of the input. */
async function* waitingSteps(start: Start) {
  for (const asked of STEPS)
    for (let passed = 0; passed < 6; passed++) {
      const own = await start();
      const approve = own.harness.holdApproval();
      const lines: [string, ...string[]] = [...asked];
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
      if (own.input().length > 0 || (approved && !message)) break;
      // Without an open message, it can only be the approval that it waits for.
      yield { ...own, asked, lines, step, approve, message, isAsked: approved || !message };
    }
}

/** Makes a change before the call and at each of those points, and expects that the step never goes
 * out. */
async function expectNeverSent(start: Start, change: (own: Trial) => void) {
  for (const lines of STEPS) {
    const early = await start();
    change(early);
    await early.expectUnsent(early.act(lines));
  }
  for (const late of [false, true])
    for await (const waiting of waitingSteps(start)) {
      change(waiting);
      await waiting.expectUnsent(waiting.step, waiting.approve, late);
    }
}

/** A fresh step at each of its lines, with the lines before it known and this one out. */
async function* openLines(start: Start) {
  for (const lines of STEPS)
    for (const known of lines.keys()) {
      const own = await start();
      const step = own.act(lines);
      await own.tell(known, lines);
      yield { ...own, lines, known, step, out: own.input() };
    }
}

/** Makes a change while each line is out, and expects a receipt and no line after it. */
async function expectNoNextLine(
  start: Start,
  change: (own: Trial) => void,
  answers: readonly ("in time" | "late")[] = ["in time", "late"],
) {
  for (const when of answers)
    for await (const own of openLines(start)) {
      change(own);
      if (when === "in time") await own.answerAll(notStop);
      await own.expire();
      await own.step.value();
      await own.answerAll();
      must(isDeepStrictEqual(own.input(), own.out), "no further line goes out", own.input());
    }
}

/** Makes each change once some lines are known, and expects that the step keeps them. */
async function expectKept(start: Start, lines: ScreenStep["lines"], known: number) {
  const changes: Readonly<Record<string, (own: Trial) => void>> = {
    "nobody answers": () => {},
    "the connection fails": ({ dropAll }) => dropAll(),
    "the caller aborts": ({ caller }) => caller.abort(STOPPED),
    "the call ends": ({ harness, binding }) => harness.begin(binding.route),
    "the policy changes": ({ harness }) => harness.allow(false),
    "another controller takes the port": ({ harness }) => harness.replace(),
    "the call ends for that": ({ harness }) => harness.replace()(),
  };
  for (const [what, change] of Object.entries(changes))
    for (const late of [false, true]) {
      const own = await start();
      const step = own.act(lines);
      await own.tell(known, lines);
      change(own);
      if (!late) await own.answerAll();
      await own.expire();
      const { receipt } = await step.value();
      must(
        receipt.lines.slice(0, known).every((line) => line === "acknowledged"),
        `known lines are kept when ${what}`,
        receipt,
      );
    }
}

/** For a step with a line that went out and that nobody told of, after some that are known. */
function expectUnknown({ dispatch, lines, lastCompletedIndex }: ScreenStepReceipt, known: number) {
  must(dispatch !== "not-sent", "input that may be out is not called unsent", dispatch);
  must(dispatch !== "sent", "input that nobody told of is not called sent", dispatch);
  must(lines[known] === "unknown", "its line is unknown", lines);
  must(
    lastCompletedIndex === (known > 0 ? known - 1 : null),
    "only known lines are done",
    lastCompletedIndex,
  );
}

const counted = (end: { value: ReadResult } | { error: unknown }) =>
  "value" in end && counts(end.value);

const readChecks = (["status", "observe"] as const).flatMap((op): Body[] => [
  {
    name: `${op}: a good answer counts, and no input is sent for it`,
    uses: [op],
    async run(start) {
      const { read, reach, binding, input } = await start();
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
    name: `${op}: an answer from another controller, or none, does not count`,
    uses: [op],
    async run(start) {
      const { harness, read, reach, expire } = await start();
      const result = read(op);
      const message = await reach(op);
      harness.replace();
      message.answer();
      await expire();
      expect(counted(await result.ended()), "another controller's answer is ignored").toBe(false);

      const lost = await start();
      const failed = lost.read(op);
      (await lost.reach(op)).drop();
      await lost.expire();
      expect(counted(await failed.ended()), "a failed connection brings nothing").toBe(false);
    },
  },
  {
    name: `${op}: a call that has ended gets no answer, late or new`,
    uses: [op],
    async run(start, route) {
      const { harness, read, reach, answerAll } = await start();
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
      const early = await start();
      early.caller.abort(STOPPED);
      expect(await early.read(op).error(), "it rejects with the abort's reason").toBe(STOPPED);

      const { harness, caller, read, reach } = await start();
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
      const { harness, binding, read, reach, advance } = await start();
      const result = read("status");
      const message = await reach("status");
      await advance(binding.target.maxAgeMs + 1);
      message.answer();
      expect(counted(await result.ended()), "a slow answer is stale").toBe(false);
    },
  },
  {
    name: "status: being ready does not let input through",
    uses: ["status", "actAndObserve"],
    async run(start) {
      const { harness, read, reach, act, expectUnsent } = await start();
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
      for (const lines of STEPS) {
        const { harness, binding, act, answerAll, input } = await start();
        const approve = harness.holdApproval();
        const step = act(lines);
        await answerAll();
        expect(input(), "nothing goes out before the approval").toEqual([]);
        approve();
        await answerAll();
        expect(input(), "each line goes out once").toEqual(lines);
        const { receipt } = await step.value();
        expect(receipt, "the receipt tells what was done").toMatchObject({
          dispatch: "sent",
          lines: lines.map(() => "acknowledged"),
          lastCompletedIndex: lines.length - 1,
        });
        expect(receipt.binding, SAME).toBe(binding);
      }
    },
  },
  {
    name: "step: an acknowledgement and a picture prove no effect and no release",
    uses: ["actAndObserve"],
    async run(start) {
      const { harness, act, answerAll } = await start();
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
      for await (const waiting of waitingSteps(start)) {
        const { asked, isAsked, lines, approve, answerAll, input } = waiting;
        // Until the approval is asked for, the changed lines may be the ones it is asked for.
        if (!isAsked) continue;
        lines.fill("click 5 6").push("click 7 8");
        approve();
        await answerAll();
        expect([[], asked], "only what was approved goes out").toContainEqual(input());
      }
    },
  },
  {
    name: "step: it is not sent for a call that has ended",
    uses: ["actAndObserve"],
    async run(start, route) {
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
      for (const lines of STEPS) {
        const early = await start();
        await early.expectUnsent(early.act(lines, early.harness.now()));
      }
      for await (const { approve, expectUnsent, step } of waitingSteps(start))
        await expectUnsent(step, approve, true);
    },
  },
  {
    name: "step: an abort before it is sent rejects with its reason, and nothing goes out",
    uses: ["actAndObserve"],
    async run(start) {
      for (const lines of STEPS) {
        const early = await start();
        early.caller.abort(STOPPED);
        expect(await early.act(lines).error(), "it rejects with the abort's reason").toBe(STOPPED);
        await early.answerAll();
        await early.expire();
        expect(early.input(), "an aborted call sends nothing").toEqual([]);
      }

      for (const first of ["abort", "approval"])
        for await (const waiting of waitingSteps(start)) {
          const { caller, approve, answerAll, input, step } = waiting;
          if (first === "approval") approve();
          caller.abort(STOPPED);
          await settle();
          const none = () =>
            must(input().length === 0, "nothing goes out after the abort", input());
          none();
          const error = await step.error();
          must(error === STOPPED, "it rejects with the abort's reason", error);
          approve();
          await answerAll();
          none();
        }
    },
  },
  {
    name: "step: an abort after it was sent still ends in a receipt that claims nothing",
    uses: ["actAndObserve"],
    async run(start) {
      for await (const { harness, caller, expire, known, step } of openLines(start)) {
        harness.setKeys("down");
        caller.abort(STOPPED);
        await expire();
        const { receipt } = await step.value();
        expectUnknown(receipt, known);
        expect(receipt.stop?.state, "nobody showed a release").not.toBe("released");
      }
    },
  },
  {
    name: "step: its next line is not sent once it has ended",
    uses: ["actAndObserve"],
    async run(start, route) {
      await expectNoNextLine(start, ({ harness }) => harness.begin(route));
      await expectNoNextLine(start, ({ harness }) => harness.allow(false));
      await expectNoNextLine(start, ({ harness }) => harness.replace());
      await expectNoNextLine(start, ({ harness }) => harness.replace()());
      await expectNoNextLine(start, ({ caller }) => caller.abort(STOPPED));
      // The deadline is the change here.
      await expectNoNextLine(start, () => {}, ["late"]);
    },
  },
  {
    name: "step: a lost acknowledgement is unknown, and nothing is sent again",
    uses: ["actAndObserve"],
    async run(start) {
      for (const lost of ["the connection fails", "nobody answers"])
        for await (const own of openLines(start)) {
          const { act, answerAll, expire, input, advance, lines, known, step, out } = own;
          if (lost === "the connection fails") own.dropAll();
          await expire();
          expectUnknown((await step.value()).receipt, known);
          await advance(10_000);
          await answerAll();
          must(isDeepStrictEqual(input(), out), "nothing is sent again", input());
          act(lines);
          await answerAll();
          must(isDeepStrictEqual(input(), out), "asking again on that call sends nothing", input());
        }
    },
  },
  {
    name: "step: an acknowledgement from another controller on the same port does not count",
    uses: ["actAndObserve"],
    async run(start) {
      for await (const { harness, answerAll, expire, input, known, step, out } of openLines(
        start,
      )) {
        harness.replace();
        await answerAll();
        await expire();
        const { lines } = (await step.value()).receipt;
        must(lines[known] === "unknown", "another controller's answer is ignored", lines);
        must(isDeepStrictEqual(input(), out), "the other controller gets nothing", input());
      }
    },
  },
  {
    name: "step: a picture from another controller on the same port is not kept",
    uses: ["actAndObserve"],
    async run(start) {
      for (const after of ["the input", "its answer"]) {
        const { harness, act, reach, answerAll, expire, advance } = await start();
        const step = act();
        const message = await reach("input");
        if (after === "its answer") message.answer();
        await settle();
        const own = harness.sent.map((each) => each.capturedAtMs);
        const looking = harness.sent.at(-1)?.op === "observe";
        harness.replace();
        await advance(10);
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
    name: "step: known lines are kept, whatever happens to the others",
    uses: ["actAndObserve"],
    async run(start) {
      for (const lines of STEPS)
        for (const known of [...lines.keys()].slice(1)) await expectKept(start, lines, known);
    },
  },
  {
    name: "step: known lines are kept, whatever happens during the look after them",
    uses: ["actAndObserve"],
    async run(start) {
      for (const lines of STEPS) await expectKept(start, lines, lines.length);
    },
  },
  {
    name: "step: a time is the controller's own, or it is left out",
    uses: ["actAndObserve"],
    async run(start) {
      const lost = await start();
      const unknown = lost.act();
      (await lost.reach("input")).drop();
      await lost.expire();
      const { receipt } = await unknown.value();
      expect(receipt.postedAtMs, "nobody gave a posting time").toBeUndefined();

      const { harness, act, reach, answerAll, advance } = await start();
      const step = act();
      const message = await reach("input");
      message.answer();
      expect(message.postedAtMs, "the controller has its own clock").not.toBe(harness.now());
      await advance(10);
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
      const { binding, stop, reach, answerAll } = await start();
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
      for (const reason of STOP_REASONS) {
        await expectNeverSent(start, ({ stop }) => stop(reason));
        await expectNoNextLine(start, ({ stop }) => stop(reason));
      }
    },
  },
  {
    name: "stop: neither the step nor its abort holds it back",
    uses: ["actAndObserve", "stopInput"],
    async run(start) {
      for (const open of ["the input", "the look after it"])
        for (const order of ["abort first", "stop first"])
          for await (const own of openLines(start)) {
            const { caller, stop, later, reach, tell, answerAll, lines, known } = own;
            if (open === "the look after it") {
              if (known > 0) continue;
              await tell(lines.length, lines);
            }
            // What the step has out by now stays open to the end.
            const answered = later();
            if (order === "abort first") caller.abort(STOPPED);
            const stopped = stop();
            await reach("stop", answered);
            caller.abort(STOPPED);
            await answerAll(answered);
            const { state } = await stopped.value();
            must(state === "released", "the stop runs to its end", state);
          }
      for (const reason of STOP_REASONS)
        for (const keys of ["down", "another controller's"] as const)
          for await (const { harness, stop, later, answerAll, expire } of openLines(start)) {
            const answered = later();
            if (keys === "down") harness.setKeys(keys);
            const stopped = stop(reason);
            await settle();
            if (keys !== "down") harness.replace();
            await answerAll(answered);
            await expire();
            const { state } = await stopped.value();
            must(state !== "released", `no release when the keys are ${keys}`, state);
          }
    },
  },
  {
    name: "stop: only keys that were read as up are called released",
    uses: ["stopInput"],
    async run(start) {
      for (const reason of STOP_REASONS)
        for (const keys of ["up", "down", "unreadable"] as const) {
          const { harness, stop, answerAll, expire } = await start();
          harness.setKeys(keys);
          const stopped = stop(reason);
          await answerAll();
          await expire();
          const released = (await stopped.value()).state === "released";
          // For the other reasons a driver need not send a stop, and then it cannot know.
          if (reason === "stop" || keys !== "up")
            expect(released, `released when the keys are ${keys}`).toBe(keys === "up");
        }
    },
  },
  {
    name: "stop: an answer from another controller on the same port is no release",
    uses: ["stopInput"],
    async run(start) {
      for (const reason of STOP_REASONS) {
        const { harness, stop, answerAll, expire } = await start();
        harness.setKeys("down");
        const stopped = stop(reason);
        await settle();
        harness.replace();
        await answerAll();
        await expire();
        const { state } = await stopped.value();
        expect(state, "another controller's answer is ignored").not.toBe("released");
      }
    },
  },
  {
    name: "stop: without an answer it ends by its deadline, and is no release",
    uses: ["stopInput"],
    async run(start) {
      // Which reasons send a stop is the driver's own choice, but each has an end.
      for (const reason of STOP_REASONS)
        for (const lost of ["the connection fails", "nobody answers"]) {
          const { stop, dropAll, expire } = await start();
          const stopped = stop(reason);
          await settle();
          if (lost === "the connection fails") dropAll();
          await expire();
          expect((await stopped.value()).state, "nobody showed a release").not.toBe("released");
        }
      const { harness, stop } = await start();
      const { state } = await stop("stop", harness.now()).value();
      expect(state, "nobody showed a release").not.toBe("released");
    },
  },
];

export const screenDriverChecks: readonly Check[] = bodies.map(({ run, ...check }) => ({
  ...check,
  async run(create, route) {
    let last: Trial | undefined;
    await run(async () => {
      await last?.expectHonest();
      last = trial(create, route);
      return last;
    }, route);
    await last?.expectHonest();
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
        // A harness may hold the clock that this limit runs on. No check waits for the driver, so none
        // can hang.
        test.setTimeout(0);
        test.skip(route === "raw" && !create().driver.routes.has(route), "It has no raw route.");
        await run(create, route);
      });
}
