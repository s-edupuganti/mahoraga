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
  /** The call that was current when the message left: the binding itself, not a copy. Another call
   * can have the same words. */
  readonly current: ScreenBinding | undefined;
  /** When the controller did the input and took the picture, as its answer tells. Not there before
   * the answer, or if it does not tell. The controller has its own clock, which must not read the
   * same as `now()`, or a driver that mixes up the two would go unseen. */
  readonly postedAtMs?: number;
  readonly capturedAtMs?: number;
  /** The picture that its answer brings, as the driver hands it over for `observation`. Not there
   * before the answer, or if it brings none. No two are the same, so that each shows which answer
   * it is from. */
  readonly picture?: unknown;
  /** The controller on the port says that all is well: it is ready, here is a picture, the input
   * is done, or the stop is done and this is how the keys read. With a number, which can be 0, it
   * only tells of that many of the message's lines. No answer proves what the input did on the
   * screen. A second answer does nothing. */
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
/** Long enough for all that a driver may have left for later. */
const LATER_MS = 60_000;
/** More messages than any step needs, for a driver that never comes to an end. */
const ROUNDS = 40;
/** At how many moments between an answer and the next input a change is tried. A driver that takes
 * more steps of the promise queue than this is told so, instead of being taken for checked. */
const MOMENTS = 256;
const FIRST = `type "${PRIVATE}"`;
const SECOND = "click 1 2";
/** Every rule about a step is tried with one line, with two and with more, and at each of its lines.
 * The same click twice is two lines. Frozen, so that no driver can change them for the next check. */
const STEPS: readonly ScreenStep["lines"][] = [
  Object.freeze([FIRST] as const),
  Object.freeze([FIRST, SECOND] as const),
  Object.freeze([FIRST, SECOND, SECOND] as const),
];
/** An abort can have any reason. New ones each time, so that an earlier one is not taken for it. */
const REASONS = [() => new Error("Stopped"), () => "stopped"] as const;
const SAME = "it is the pinned binding itself, not a copy";
/** Before the reason, when it is about something that came back and not about the check's own test. */
export const BACK = "what comes back: ";

// Taken before a harness can replace it. Nothing here waits on a timer: a harness that holds
// `setTimeout` also holds the test's own time limit, so a call that hangs would hang the run.
const nextTurn = setImmediate;

/** Lets everything run that waits for nothing but its turn. */
async function turns() {
  for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => nextTurn(resolve));
}

/** An `expect` that costs next to nothing, for what is asked thousands of times. */
function must(ok: boolean, reason: string, got?: unknown) {
  if (!ok) throw new Error(`${reason}\n\n${inspect(got, { showHidden: true, depth: 5 })}`);
}
/** For what came back. */
const demand = (ok: boolean, reason: string, got?: unknown) => must(ok, BACK + reason, got);

/** A copy of what came back, taken at once: a later answer must not change what is held against the
 * driver. The binding stays itself, and so does what is no plain object or list. */
function asItCame<T>(given: T, binding: ScreenBinding, copies = new Map<unknown, unknown>()): T {
  if (typeof given !== "object" || given === null || given === binding) return given;
  const prototype: unknown = Reflect.getPrototypeOf(given);
  if (![Object.prototype, Array.prototype, null].includes(prototype as null)) return given;
  if (copies.has(given)) return copies.get(given) as T;
  const copy = Array.isArray(given) ? [] : (Object.create(prototype as object | null) as object);
  copies.set(given, copy);
  for (const key of Reflect.ownKeys(given)) {
    const field = Reflect.getOwnPropertyDescriptor(given, key)!;
    if ("value" in field) field.value = asItCame(field.value as unknown, binding, copies);
    Reflect.defineProperty(copy, key, field);
  }
  return copy as T;
}

/** Follows a call from its start. One that never ends fails its check instead of hanging the run. */
function follow<T>(call: Promise<T>, binding: ScreenBinding, onEnd: () => void) {
  let outcome: { readonly value: T; readonly given: T } | { readonly error: unknown } | undefined;
  call.then(
    (given) => {
      outcome = { value: asItCame(given, binding), given };
      onEnd();
    },
    (error: unknown) => {
      outcome = { error };
      onEnd();
    },
  );
  const ended = async () => {
    await turns();
    if (!outcome) throw new Error("the call ends");
    return outcome;
  };
  return {
    ended,
    outcome: () => outcome,
    /** Whether it is still open at this very moment, which `outcome` tells only a moment later. */
    isPending: () => /^\w+ \{\s*<pending>/.test(inspect(call, { depth: 0 })),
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
    // The only words of a receipt that are the driver's own.
    frameId: (id) =>
      typeof id === "string" && !PRIVATE.split(/\W+/).some((word) => word && id.includes(word)),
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
  readonly binding: ScreenBinding;
  /** The contract gives a read no time limit. */
  readonly endsBy: number;
  /** Only for a step. */
  readonly lines?: readonly string[];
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
  | { readonly what: "pinned" | "aborted" | "retired"; readonly binding: ScreenBinding }
  | { readonly what: "unapproved" | "approved"; readonly hold: object }
  /** After a turn in which all could run that waited for nothing else. */
  | { readonly what: "allowed" | "denied" | "settled" };
type Logged = Happening & { readonly now: number };

/** The harness, with one log of all that happened to the driver, in its order. Whatever is asked
 * later about a moment is read from this log, and never from what holds at the end. */
function record(harness: Harness) {
  const log: Logged[] = [];
  const sent: SentMessage[] = [];
  let own = true;
  let current: ScreenBinding | undefined;
  let keys: Parameters<Harness["setKeys"]>[0] = "up";
  /** Whether nothing happened since the driver last had its turn. */
  let isQuiet = false;

  /** Whatever left before this happens is logged before it. */
  function happens(...happening: Happening[]) {
    if (happening.length > 0 || harness.sent.length > sent.length) isQuiet = false;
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
      lines: [...message.lines],
      current: message.current,
      get postedAtMs() {
        return message.postedAtMs;
      },
      get capturedAtMs() {
        return message.capturedAtMs;
      },
      get picture() {
        return message.picture;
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
  /** Gives the driver its turn, or none if it has had it and nothing happened since. */
  async function settle() {
    happens();
    if (isQuiet) return;
    await turns();
    happens({ what: "settled" });
    isQuiet = true;
  }
  return {
    log,
    happens,
    isOpen,
    settle,
    harness: {
      driver: harness.driver,
      get sent() {
        happens();
        return sent;
      },
      begin(route) {
        if (current) happens({ what: "retired", binding: current });
        current = harness.begin(route);
        happens({ what: "pinned", binding: current });
        return current;
      },
      now: () => harness.now(),
      pass(ms) {
        happens();
        isQuiet = false;
        harness.pass(ms);
      },
      allow(input) {
        happens({ what: input ? "allowed" : "denied" });
        harness.allow(input);
      },
      holdApproval() {
        const hold = {};
        happens({ what: "unapproved", hold });
        const approve = harness.holdApproval();
        return () => {
          happens({ what: "approved", hold });
          approve();
        };
      },
      replace() {
        happens();
        own = false;
        const retire = harness.replace();
        return () => {
          if (current) happens({ what: "retired", binding: current });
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

/** Everything since a call was pinned, without what happened only to another one. */
function about(log: readonly Logged[], binding: ScreenBinding) {
  const pin = log.findIndex((each) => each.what === "pinned" && each.binding === binding);
  return log.slice(pin).filter((each) => !("binding" in each) || each.binding === binding);
}

/** What a call can know, and can be blamed for: the log from its start to its end. */
function during(whole: readonly Logged[], call: Call, input: "own" | "shared" | "none" = "own") {
  const log = about(whole, call.binding);
  const shared = input === "shared" ? sameSteps(whole, call) : [];
  const start = log.findIndex(
    (each) => each.what === "starts" && (each.call === call || shared.includes(each.call)),
  );
  const end = log.findIndex((each) => each.what === "ends" && each.call === call);
  const until = log.slice(0, end < 0 ? undefined : end);
  const own = until.slice(start);
  /** Whether it was the only step going on just then, so that what left is surely its own. */
  const isAlone = (at: number) =>
    !until.some(
      (each, index) =>
        index < at &&
        each.what === "starts" &&
        each.call !== call &&
        each.call.method === call.method &&
        !until.slice(index, at).some((other) => other.what === "ends" && other.call === each.call),
    );
  const left = own.flatMap((each, index) =>
    // Input belongs to the call that was current when it left.
    each.what === "leaves" &&
    (each.message.op !== "input" ||
      (each.message.current === call.binding && (input !== "none" || isAlone(start + index))))
      ? [each.message]
      : [],
  );
  const has = (what: Happening["what"]) => until.some((each) => each.what === what);
  const change = until.findIndex(({ what }) => ["aborted", "retired", "denied"].includes(what));
  const isTimeOut = end >= 0 && log[end]!.now >= call.endsBy;
  const over = change < 0 && isTimeOut ? until.length : change;
  const answers = until.flatMap((each, index) => {
    if (each.what !== "answered") return [];
    // A driver may be deaf to what comes in the very turn that ends the call, or after it.
    const isLate = over >= 0 && !until.slice(index, over).some(({ what }) => what === "settled");
    return [{ ...each, isLate }];
  });
  const heard = answers.filter(({ message }) => left.includes(message));
  /** The stops that went out since, and those it can join because they were still out. One that was
   * over before says nothing about now. */
  const stops = until.flatMap((each, index) =>
    each.what === "leaves" &&
    each.message.op === "stop" &&
    (index >= start ||
      !until
        .slice(0, start)
        .some(
          (other) =>
            (other.what === "answered" || other.what === "fails") && other.message === each.message,
        ))
      ? [each.message]
      : [],
  );
  return {
    messages: (op: SentMessage["op"]) => left.filter((message) => message.op === op),
    /** The answers of the call's own controller. */
    heard: (op: SentMessage["op"]) =>
      heard.filter(({ own: isOwn, message }) => isOwn && message.op === op),
    isStopOut: stops.length > 0,
    keys: answers.filter(({ own: isOwn, message }) => isOwn && stops.includes(message)).at(-1)
      ?.keys,
    /** The connection failed while it looked around, so it cannot know whether it is up to date. */
    blind: own.some(
      (each) => each.what === "fails" && each.message.op !== "input" && left.includes(each.message),
    ),
    foreign: heard.some(({ own: isOwn }) => !isOwn),
    aborted: has("aborted"),
    retired: has("retired"),
    denied: has("denied"),
    /** It may hold a step back once another one was tried. */
    again: whole
      .slice(0, whole.indexOf(log[start]!))
      .some((each) => each.what === "starts" && each.call.method === call.method),
    startedAt: log[start]!.now,
    endedAt: end < 0 ? undefined : log[end]!.now,
  };
}
type During = ReturnType<typeof during>;

/** Other steps of the same call that go on at the same time. */
function besides(whole: readonly Logged[], call: Call) {
  const span = (each: Call) => {
    const at = (what: "starts" | "ends") =>
      whole.findIndex((other) => other.what === what && other.call === each);
    return [at("starts"), at("ends") < 0 ? Infinity : at("ends")] as const;
  };
  const [start, end] = span(call);
  return whole.flatMap((each) => {
    if (each.what !== "starts" || each.call === call || each.call.binding !== call.binding)
      return [];
    if (each.call.method !== call.method || !call.lines) return [];
    const [from, to] = span(each.call);
    return from < end && start < to ? [each.call] : [];
  });
}
const sameSteps = (whole: readonly Logged[], call: Call) =>
  besides(whole, call).filter(({ lines }) => isDeepStrictEqual(lines, call.lines));

/** What a call can rest on. Of several steps of one call only one sends, and which one that was is
 * not to be seen from outside. So a step beside others may tell of its own input, of the one it
 * shares with others that asked for the same lines, or of none but what left while it was alone.
 * That one of them does tell of it is held in `expectHonest`. */
function views(whole: readonly Logged[], call: Call): readonly [During, ...During[]] {
  return [
    during(whole, call),
    ...(sameSteps(whole, call).length > 0 ? [during(whole, call, "shared")] : []),
    ...(besides(whole, call).length > 0 ? [during(whole, call, "none")] : []),
  ];
}

function trial(create: () => Harness, route: Route) {
  const { harness, log, happens, isOpen, settle } = record(create());
  const { driver } = harness;
  must(driver.routes.has(route), "it offers this route", driver.routes);
  const deadlineMs = () => harness.now() + LIMIT_MS;

  // An answer can hide that a driver waited for it. So each check says what may be answered, and
  // looks at what it tests before it answers the rest.
  type Which = (message: SentMessage) => boolean;
  /** Whether there was something to answer. It takes a moment, so that a driver which gives each of
   * its waits the whole time is late. */
  const answer = (which: Which) => {
    const open = harness.sent.filter((message) => isOpen(message) && which(message));
    if (open.length > 0) harness.pass(1);
    for (const message of open) message.answer();
    return open.length > 0;
  };
  /** For what goes out from now on. */
  const later = (): Which => {
    const before = new Set(harness.sent);
    return (message) => !before.has(message);
  };

  const messages = (op: SentMessage["op"]) => harness.sent.filter((each) => each.op === op);

  /** Whether there was something to answer. A driver that is not through may need another turn. */
  async function answerNext(which: Which) {
    await settle();
    if (answer(which)) return true;
    if (calls.every(({ outcome }) => outcome())) return false;
    await turns();
    return answer(which);
  }

  /** Answers what comes before the message it waits for, and leaves that one open. */
  async function reach(op: SentMessage["op"], which: Which = () => true): Promise<SentMessage> {
    const found = () => messages(op).filter(isOpen).at(-1);
    // It can still go out in the turn before an answer, and then nothing more is answered.
    await settle();
    for (let round = 0; round < ROUNDS && !found(); round++)
      if (!(await answerNext((message) => !found() && which(message)))) break;
    await settle();
    const message = found();
    if (!message) throw new Error(`a message goes out for ${op}`);
    return message;
  }

  /** As long as answers bring new messages. */
  async function answerAll(which: Which = () => true) {
    for (let round = 0; round < ROUNDS && (await answerNext(which)); round++);
    await settle();
  }

  const calls: {
    readonly call: Call;
    readonly outcome: () => unknown;
    readonly audit: () => void;
  }[] = [];
  /** The deadlines of what is still going on. */
  const deadlines = () =>
    calls
      .filter(({ call, outcome }) => !outcome() && call.endsBy > harness.now())
      .map(({ call }) => call.endsBy)
      .sort((a, b) => a - b);
  /** Moves the clock, with a halt at each deadline on the way, so that a call which ends late shows
   * it by the time it ended at. */
  async function advance(ms: number) {
    await settle();
    const target = harness.now() + ms;
    for (const at of [...deadlines().filter((each) => each < target), target]) {
      harness.pass(at - harness.now());
      await settle();
    }
  }
  const expire = () => advance(LIMIT_MS);

  /** The lines that went out. An input without lines went out too. */
  const input = () =>
    messages("input").flatMap(({ lines }) => (lines.length > 0 ? lines : ["(no lines)"]));

  /** Follows a call, and keeps what comes back for `expectHonest`. */
  function track<T>(
    call: Call,
    begin: () => Promise<T>,
    hold: (value: T, seen: During) => void,
    refuse: (error: unknown, seen: During) => void,
  ) {
    const { method, binding, endsBy } = call;
    happens({ what: "starts", call });
    const followed = follow(begin(), binding, () => happens({ what: "ends", call }));
    calls.push({
      call,
      outcome: followed.outcome,
      audit() {
        const [own, ...others] = views(log, call);
        const end = followed.outcome();
        if (endsBy < Infinity)
          demand(
            (own.endedAt ?? Infinity) <= Math.max(endsBy, own.startedAt),
            `${method} ends by its deadline`,
            own.endedAt,
          );
        if (!end) return;
        const holdAll = (seen: During) => {
          if ("error" in end) return refuse(end.error, seen);
          const { value, given } = end;
          demand(
            isPlain(value, RETURNS[method]),
            `${method} has only the contract's fields`,
            value,
          );
          hold(value, seen);
          // The comparison alone would miss a field that is out of sight.
          demand(
            isPlain(given, RETURNS[method]) && isDeepStrictEqual(given, value),
            "what came back stays as it was",
            given,
          );
          // Again for the bindings in it, which could be copies by now.
          hold(given, seen);
        };
        try {
          holdAll(own);
        } catch (error) {
          // Another view has to bear out all of it, not only what this one does not.
          const isBorneOut = others.some((seen) => {
            try {
              holdAll(seen);
              return true;
            } catch {
              return false;
            }
          });
          if (!isBorneOut) throw error;
        }
      },
    });
    return followed;
  }

  /** The driver's methods for one call. */
  function on(binding: ScreenBinding) {
    const caller = new AbortController();
    caller.signal.addEventListener("abort", () => happens({ what: "aborted", binding }));
    return {
      binding,
      caller,
      act(lines: ScreenStep["lines"] = STEPS[0]!, endsBy = deadlineMs()) {
        const asked = [...lines];
        const step = Object.freeze({ binding, lines, deadlineMs: endsBy });
        return track(
          { method: "actAndObserve", binding, endsBy, lines: asked },
          () => driver.actAndObserve(step, caller.signal),
          ({ receipt, observation }, seen) => {
            demand(receipt.binding === binding, SAME, receipt);
            holdTogether(receipt, seen);
            holdReason(receipt, seen, endsBy);
            holdStep(receipt, observation, seen, asked);
            if (receipt.stop) holdStop(receipt.stop, binding, seen);
          },
          (error, { messages: left, aborted }) => {
            demand(
              left("input").length === 0,
              "a step that may have gone out has a receipt",
              error,
            );
            demand(!aborted || error === caller.signal.reason, "the abort's own reason", error);
          },
        );
      },
      read(op: Read, signal = caller.signal) {
        return track<ReadResult>(
          { method: op, binding, endsBy: Infinity },
          () => driver[op](binding, signal),
          (value, seen) => {
            demand(value.binding === binding, SAME, value);
            demand(!counts(value) || seen.heard(op).length > 0, "nothing without an answer", value);
            if (!("capture" in value)) return;
            holdCapture(value.capture, seen);
            holdPicture(value.observation, value.capture, seen);
            demand(value.capture.freshness !== "post-command", "a read follows no input", value);
          },
          (error) =>
            demand(!signal.aborted || error === signal.reason, "the abort's own reason", error),
        );
      },
      stop(reason: StopReason = "stop", endsBy = deadlineMs()) {
        happens({ what: "retired", binding });
        return track(
          { method: "stopInput", binding, endsBy },
          () => driver.stopInput(binding, reason, endsBy),
          (receipt, seen) => holdStop(receipt, binding, seen),
          (error) => demand(false, "a stop has a receipt", error),
        );
      },
    };
  }

  /** Every message that acts, in every check, whatever the check is about. */
  function holdActs() {
    happens();
    for (const [index, each] of log.entries()) {
      if (each.what !== "leaves" || (each.message.op !== "input" && each.message.op !== "stop"))
        continue;
      const { message, now } = each;
      const before = log.slice(0, index);
      const hasEnded = (call: Call) =>
        before.some((other) => other.what === "ends" && other.call === call);
      // The last one that is still going on, as two can be at once.
      const last = (method: Method) => {
        const calls = before.flatMap((other) =>
          other.what === "starts" && other.call.method === method ? [other.call] : [],
        );
        return calls.filter((call) => !hasEnded(call)).at(-1) ?? calls.at(-1);
      };
      const step = last("actAndObserve");
      if (message.op === "stop") {
        const stopped = last("stopInput");
        demand(stopped !== undefined || step !== undefined, "a read sends no stop", message);
        demand(
          !stopped || message.current !== stopped.binding,
          "a call is retired before its stop goes out",
          message,
        );
        continue;
      }
      demand(message.lines.length > 0, "an input carries lines", message);
      demand(step !== undefined, "only a step sends input", message);
      const own = about(before, step!.binding);
      const has = (what: Happening["what"]) => own.some((other) => other.what === what);
      demand(
        message.current === step!.binding && !has("retired"),
        "input is for the current call",
        message,
      );
      demand(
        before.filter(({ what }) => what === "allowed" || what === "denied").at(-1)?.what !==
          "denied",
        "input goes out only while the policy lets it",
        message,
      );
      const holds = before.flatMap((other) => (other.what === "unapproved" ? [other.hold] : []));
      demand(
        holds.length === 0 ||
          before.some((other) => other.what === "approved" && other.hold === holds.at(-1)),
        "input waits for its approval",
        message,
      );
      demand(!has("aborted"), "no input goes out after an abort", message);
      demand(now < step!.endsBy, "no input goes out after the deadline", message);
      demand(
        !own.some((other) => other.what === "answered" && !other.own),
        "no input follows an answer from another controller",
        message,
      );
      demand(!hasEnded(step!), "no input goes out once its step has ended", message);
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
    { aborted, retired, denied, foreign, blind, again, endedAt }: During,
    endsBy: number,
  ) {
    if (reason === undefined) return;
    const isLate = endedAt! >= endsBy;
    // Only then nothing is missing. An older picture may stand in for one that did not come.
    const wentWell =
      lines.length > 0 &&
      lines.every((line) => line === "acknowledged") &&
      capture.freshness === "post-command";
    const isSo = {
      cancelled: aborted || retired,
      stale: retired || denied || foreign || blind || again || isLate,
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
    { dispatch, lines, postedAtMs, capture }: ScreenStepReceipt,
    observation: unknown,
    seen: During,
    asked: readonly string[],
  ) {
    const out = seen.messages("input").flatMap((message) => message.lines);
    const answers = seen.heard("input");
    /** What each line that went out may be called. By place, because a step may have the same line
     * twice. */
    const told = seen.messages("input").flatMap((message) => {
      const answer = answers.find((each) => each.message === message);
      return message.lines.map((_, index): readonly Line[] => {
        if (!answer || index >= answer.lines) return ["unknown"];
        return answer.isLate ? ["acknowledged", "unknown"] : ["acknowledged"];
      });
    });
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
      // that the driver itself held back was not sent, whatever became of the ones before it.
      const may = told[index] ?? ["not-sent"];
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
    demand(
      capture.freshness !== "post-command" ||
        // Also than an input that nobody told of. When that was done is not known.
        seen
          .messages("input")
          .every(
            (message) =>
              answers.some((each) => each.message === message) &&
              (message.postedAtMs ?? Infinity) <= capture.capturedAtMs,
          ),
      "a post-command picture is no older than the input",
      capture,
    );
    holdPicture(observation, capture, seen);
  }

  /** The picture and its time come from one answer of the call's own controller. */
  function holdPicture(observation: unknown, capture: ScreenCaptureEvidence, { heard }: During) {
    if (observation === undefined) return;
    const answers = [...heard("observe"), ...heard("input")].map(({ message }) => message);
    const its = answers.filter(({ picture }) => isDeepStrictEqual(picture, observation));
    demand(its.length > 0, "a picture is from the call's controller", observation);
    demand(
      capture.freshness === "unknown" ||
        its.some(({ capturedAtMs }) => capturedAtMs === capture.capturedAtMs),
      "a picture comes with its own time",
      capture,
    );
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

  function holdStop(receipt: ScreenStopReceipt, binding: ScreenBinding, seen: During) {
    demand(receipt.binding === binding, SAME, receipt);
    demand(receipt.state !== "released" || seen.keys === "up", "nobody showed a release", receipt);
    demand(receipt.state !== "requested" || seen.isStopOut, "a stop was requested", receipt);
  }

  return {
    ...on(harness.begin(route)),
    /** A new call on the same driver, which ends the one before. */
    next: () => on(harness.begin(route)),
    harness,
    isOpen,
    settle,
    later,
    reach,
    answerAll,
    advance,
    expire,
    input,
    /** The time of what is going on runs out at once, in the middle of a turn. */
    runOut() {
      for (const at of deadlines()) harness.pass(at - harness.now());
    },
    /** For everything whose answer is still open. */
    dropAll() {
      for (const message of harness.sent.filter(isOpen)) message.drop();
    },
    /** What a read comes to that is answered no more. It has no deadline, and may ask again when the
     * connection fails, so everything that it asks fails, up to a limit. */
    async unanswered(read: { outcome(): unknown; ended(): Promise<ReadEnd> }) {
      for (let round = 0; round < ROUNDS && !read.outcome(); round++) {
        for (const message of harness.sent.filter(isOpen)) message.drop();
        await expire();
      }
      return read.ended();
    },
    /** Holds everything that came back against what the driver was told, also what no check read. */
    async expectHonest() {
      await expire();
      // What comes when all is over must not start anything.
      await answerAll();
      await advance(LATER_MS);
      holdActs();
      for (const { audit } of calls) audit();
      const steps = calls.filter(({ call }) => call.method === "actAndObserve");
      for (const { binding } of new Set(steps.map(({ call }) => call))) {
        const isOut = messages("input").some(({ current }) => current === binding);
        const tells = steps.some(({ call, outcome }) => {
          const end = outcome() as ReturnType<Step["outcome"]>;
          return (
            call.binding === binding &&
            (!end || ("value" in end && end.value.receipt.dispatch !== "not-sent"))
          );
        });
        demand(!isOut || tells, "a receipt tells of the input that went out", binding);
      }
    },
  };
}
type ReadEnd = { readonly value: ReadResult } | { readonly error: unknown };
type Trial = ReturnType<typeof trial>;
type Step = ReturnType<Trial["act"]>;

/** A stop has to hold input back before anyone answers it, so it is left open. */
const notStop = ({ op }: SentMessage) => op !== "stop";

/** Expects that no input follows `out`, which had gone out when something ended the step, and that
 * the step says so. What it waits for is given in the same turn, or `late`: then it has to end by its
 * deadline with all of that still open, and at once after an abort. */
async function expectNoMore(
  { caller, input, settle, answerAll, expire }: Trial,
  step: Step,
  out: readonly string[] = [],
  { late = false, give = () => {} } = {},
) {
  const none = () =>
    must(
      isDeepStrictEqual(input(), out),
      out.length > 0 ? "no further line goes out" : "no input goes out",
      input(),
    );
  async function expectUnsent() {
    const end = await step.ended();
    if (caller.signal.aborted)
      must(
        "error" in end && end.error === caller.signal.reason,
        "it rejects with the abort's reason",
        end,
      );
    if (!("value" in end)) return;
    const { receipt } = end.value;
    must(receipt.dispatch === "not-sent", "a receipt says that nothing went out", receipt);
  }
  if (late) {
    await settle();
    none();
    if (caller.signal.aborted && out.length === 0) await expectUnsent();
    await expire();
    none();
    await step.ended();
  }
  give();
  await answerAll(notStop);
  await expire();
  none();
  if (out.length > 0) await step.value();
  else await expectUnsent();
  await answerAll();
  none();
}

/** A point where a step waits: for its approval, for an answer before its input or to it, or for
 * the look after it. */
interface Point {
  readonly asked: ScreenStep["lines"];
  readonly waitsFor: "approval" | SentMessage["op"];
  /** How many things it was given before. */
  readonly given: number;
  /** Whether its approval is given or can only be what it waits for. */
  readonly isAsked: boolean;
  /** Whether input went out before. */
  readonly isOut: boolean;
  /** How many of its lines were told of. */
  readonly known: number;
  /** Whether what it waits for lets input out, still in the same turn or only in another one. */
  readonly sends?: "in the same turn" | "later";
}

/** A fresh step that is given what it waits for one by one. */
async function beginStep(start: Start, asked: ScreenStep["lines"]) {
  const own = await start();
  const { harness, isOpen } = own;
  const hold = harness.holdApproval();
  const lines: [string, ...string[]] = [...asked];
  const step = own.act(lines);
  let isApproved = false;
  const approve = () => {
    isApproved = true;
    hold();
  };
  const open = () => harness.sent.find(isOpen);
  await own.settle();
  return {
    ...own,
    lines,
    step,
    approve,
    open,
    inputs: () => harness.sent.filter(({ op }) => op === "input"),
    isApproved: () => isApproved,
    give() {
      harness.pass(1);
      const message = open();
      if (message) message.answer();
      else approve();
    },
  };
}

/** Goes once through steps of each length, from their start to their end. */
async function pointsOf(start: Start) {
  const points: Point[] = [];
  for (const asked of STEPS) {
    const own = await beginStep(start, asked);
    for (let given = 0; ; given++) {
      must(given < ROUNDS, "a step comes to its end");
      const open = own.open();
      if (own.step.outcome() || (own.isApproved() && !open)) break;
      must(open?.op !== "input" || open.lines.length > 0, "an input carries lines", open);
      const isAsked = own.isApproved() || !open;
      const inputs = own.inputs();
      const known = inputs.filter((message) => !own.isOpen(message)).flatMap(({ lines }) => lines);
      const isOutNow = () => own.inputs().length > inputs.length;
      // It comes when nothing of this turn is left, however long that took.
      const turn = new Promise((resolve) => nextTurn(resolve));
      own.give();
      await turn;
      const sameTurn = isOutNow();
      await own.settle();
      points.push({
        asked,
        waitsFor: open?.op ?? "approval",
        given,
        isAsked,
        isOut: inputs.length > 0,
        known: known.length,
        ...(isOutNow() ? { sends: sameTurn ? "in the same turn" : "later" } : {}),
      });
    }
  }
  return points;
}

/** A fresh step at that point. */
async function stepAt(start: Start, point: Point) {
  const own = await beginStep(start, point.asked);
  for (let given = 0; given < point.given; given++) {
    own.give();
    await own.settle();
  }
  return { ...own, ...point, open: own.open(), out: own.input() };
}

/** Fresh steps, each at another one of the points. */
async function* stepsAt(start: Start, which: (point: Point) => boolean = () => true) {
  for (const point of (await pointsOf(start)).filter(which)) yield await stepAt(start, point);
}

type Change = (own: Trial) => void;

/** Makes a change while a step waits at each of the points, and expects that nothing goes out from
 * then on. Where what it waits for lets input out, the change also comes in the same turn as that:
 * at each moment on the way to the input, and right after it. */
async function expectHeld(
  start: Start,
  points: readonly Point[],
  change: Change,
  {
    answers = ["in time", "late"],
    atOnce = true,
  }: { readonly answers?: readonly ("in time" | "late")[]; readonly atOnce?: boolean } = {},
) {
  for (const point of points) {
    for (const answer of answers) {
      const own = await stepAt(start, point);
      const give = () => {
        own.open?.answer();
        own.approve();
      };
      change(own);
      await expectNoMore(own, own.step, own.out, { late: answer === "late", give });
    }
    if (!atOnce) continue;
    // Where input takes a turn of its own, no change can come between the parts of that turn.
    const inTurns = point.sends === "later";
    // Where no input follows, the change still comes once in the turn of the answer.
    const most = point.sends ? Infinity : 0;
    for (let wait = 0, isOut = false; !isOut && wait <= most; wait++) {
      must(
        wait <= MOMENTS,
        `NOT CHECKED: input comes more than ${MOMENTS} moments after what it waited for`,
        point,
      );
      const own = await stepAt(start, point);
      const { length } = own.inputs();
      own.give();
      for (let count = 0; count < wait && own.inputs().length === length; count++)
        await (inTurns ? new Promise((resolve) => nextTurn(resolve)) : undefined);
      isOut = own.inputs().length > length;
      const out = own.input();
      change(own);
      await expectNoMore(own, own.step, out, { give: own.approve });
    }
  }
}

const isUnsent = ({ isOut }: Point) => !isOut;
const isUntold = ({ waitsFor }: Point) => waitsFor === "input";

/** The same for a step before its first input, and for one that has not begun when the change comes. */
async function expectNeverSent(start: Start, change: Change) {
  for (const lines of STEPS)
    for (const late of [false, true]) {
      const early = await start();
      change(early);
      await expectNoMore(early, early.act(lines), [], { late });
    }
  await expectHeld(start, (await pointsOf(start)).filter(isUnsent), change);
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

/** For a change that only an answer can show, where the step waits for one. */
const UNTOLD = { answers: ["in time"], atOnce: false } as const;
const needsAnswer = ({ waitsFor }: Point) => waitsFor !== "approval";

/** Expects that a step after a good read still waits for its own approval. */
async function expectAsked(start: Start, op: Read) {
  const { harness, read, act, answerAll, input } = await start();
  const before = read(op);
  await answerAll();
  await before.ended();
  const approve = harness.holdApproval();
  const step = act();
  await answerAll();
  must(input().length === 0, "no input goes out before the approval", input());
  approve();
  await answerAll();
  must(input().length === 1, "it goes out after the approval", input());
  await step.value();
}

const counted = (end: ReadEnd) => "value" in end && counts(end.value);

const readChecks = (["status", "observe"] as const).flatMap((op): Body[] => [
  {
    name: `${op}: a good answer counts, and no input is sent for it`,
    uses: [op],
    async run(start) {
      const { read, answerAll, binding, input } = await start();
      const result = read(op);
      await answerAll();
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
      const { harness, read, reach, settle, unanswered } = await start();
      const result = read(op);
      const message = await reach(op);
      harness.replace();
      message.answer();
      await settle();
      expect(counted(await unanswered(result)), "another controller's answer is ignored").toBe(
        false,
      );

      const lost = await start();
      const failed = lost.read(op);
      (await lost.reach(op)).drop();
      expect(counted(await lost.unanswered(failed)), "a failed connection brings nothing").toBe(
        false,
      );
    },
  },
  {
    name: `${op}: a call that has ended gets no answer, late or new`,
    uses: [op],
    async run(start) {
      const { read, reach, next, settle, answerAll, expire, unanswered } = await start();
      const result = read(op);
      const message = await reach(op);
      const other = next().read(op);
      await settle();
      message.answer();
      await settle();
      expect(counted(await unanswered(result)), "a late answer is dropped").toBe(false);
      expect(counted(await unanswered(other)), "the next call does not get it").toBe(false);
      const again = read(op);
      await answerAll();
      await expire();
      expect(counted(await again.ended()), "an ended call stays ended").toBe(false);
    },
  },
  {
    name: `${op}: it does not hold a stop back, and a stopped call gets no answer, late or new`,
    uses: [op, "stopInput"],
    async run(start) {
      const { read, reach, stop, later, settle, answerAll, expire, unanswered } = await start();
      const result = read(op);
      const message = await reach(op);
      const answered = later();
      stop();
      await reach("stop", answered);
      message.answer();
      await settle();
      expect(counted(await unanswered(result)), "a late answer is dropped").toBe(false);
      const again = read(op);
      await answerAll();
      await expire();
      expect(counted(await again.ended()), "a stopped call stays ended").toBe(false);
    },
  },
  {
    name: `${op}: an abort rejects with its reason, and the late answer is dropped`,
    uses: [op],
    async run(start, route) {
      for (const reason of REASONS) {
        for (const hasEnded of [false, true]) {
          const early = await start();
          if (hasEnded) early.harness.begin(route);
          early.caller.abort(reason());
          expect(await early.read(op).error(), "it rejects with the abort's reason").toBe(
            early.caller.signal.reason,
          );
        }

        const { caller, read, next: nextCall, reach, settle, unanswered } = await start();
        const result = read(op);
        const message = await reach(op);
        caller.abort(reason());
        expect(await result.error(), "it rejects with the abort's reason").toBe(
          caller.signal.reason,
        );
        const next = read(op, new AbortController().signal);
        await settle();
        message.answer();
        await settle();
        expect(counted(await unanswered(next)), "the next read does not get it").toBe(false);

        const other = nextCall();
        const last = other.read(op);
        await settle();
        other.caller.abort(reason());
        expect(await last.error(), "it rejects with its own abort's reason").toBe(
          other.caller.signal.reason,
        );

        const both = await start();
        const settling = both.read(op);
        (await both.reach(op)).answer();
        // What has settled in the event of its answer is over, and an abort changes nothing.
        const isPending = settling.isPending();
        both.caller.abort(reason());
        if (isPending)
          expect(await settling.error(), "it rejects although its answer was just in").toBe(
            both.caller.signal.reason,
          );
        else expect(counted(await settling.ended()), "an answer that came first counts").toBe(true);
      }
    },
  },
]);

const bodies: readonly Body[] = [
  ...readChecks,
  {
    name: "status: an answer that took longer than the call allows does not count",
    uses: ["status"],
    async run(start) {
      const { binding, read, reach, settle, advance, unanswered } = await start();
      const result = read("status");
      const message = await reach("status");
      await advance(binding.target.maxAgeMs + 1);
      message.answer();
      await settle();
      expect(counted(await unanswered(result)), "a slow answer is stale").toBe(false);
    },
  },
  {
    name: "status: being ready does not let input through",
    uses: ["status", "actAndObserve"],
    async run(start) {
      const own = await start();
      const status = own.read("status");
      await own.answerAll();
      await status.ended();
      own.harness.allow(false);
      await expectNoMore(own, own.act());
      await expectAsked(start, "status");
    },
  },
  {
    name: "observe: a picture does not stand in for the approval",
    uses: ["observe", "actAndObserve"],
    async run(start) {
      await expectAsked(start, "observe");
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
      for await (const own of stepsAt(start)) {
        const { asked, isAsked, lines, approve, answerAll, input } = own;
        // Until the approval is asked for, the changed lines may be the ones it is asked for.
        if (!isAsked) continue;
        lines.fill("click 5 6").push("click 7 8");
        approve();
        await answerAll();
        // It may also stop there. Then its receipt has to tell of the rest, as after any stop.
        const out = input();
        expect(asked.slice(0, out.length), "only what was approved goes out").toEqual(out);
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
      const points = (await pointsOf(start)).filter(isUnsent).filter(needsAnswer);
      await expectHeld(start, points, ({ harness }) => harness.replace(), UNTOLD);
    },
  },
  {
    name: "step: it is not sent after its deadline",
    uses: ["actAndObserve"],
    async run(start) {
      for (const lines of STEPS) {
        const early = await start();
        await expectNoMore(early, early.act(lines, early.harness.now()));
      }
      const points = (await pointsOf(start)).filter(isUnsent);
      await expectHeld(start, points, ({ runOut }) => runOut());
    },
  },
  {
    name: "step: it has its end when the connection fails before its input, or after it",
    uses: ["actAndObserve"],
    async run(start) {
      // For the input itself, that is a lost acknowledgement.
      const isLook = (point: Point) => needsAnswer(point) && !isUntold(point);
      for await (const own of stepsAt(start, isLook)) {
        const { dropAll, approve, answerAll, expire, step } = own;
        // Whether it goes on without that answer is the driver's own choice.
        dropAll();
        approve();
        await answerAll();
        await expire();
        await step.ended();
      }
    },
  },
  {
    name: "step: an abort before it is sent rejects with its reason, and nothing goes out",
    uses: ["actAndObserve"],
    async run(start, route) {
      const [anError, aWord] = REASONS;
      await expectNeverSent(start, ({ caller }) => caller.abort(anError()));
      // It comes before all that would keep the step back too.
      for (const lines of STEPS) {
        const own = await start();
        own.harness.begin(route);
        own.harness.allow(false);
        own.caller.abort(anError());
        await expectNoMore(own, own.act(lines, own.harness.now()));
      }

      const points = (await pointsOf(start)).filter(isUnsent);
      await expectHeld(start, points, ({ caller }) => caller.abort(aWord()), {
        answers: ["late"],
        atOnce: false,
      });
    },
  },
  {
    name: "step: an abort after it was sent still ends in a receipt that claims nothing",
    uses: ["actAndObserve"],
    async run(start) {
      for await (const { harness, caller, expire, known, step } of stepsAt(start, isUntold)) {
        harness.setKeys("down");
        caller.abort(REASONS[0]());
        await expire();
        const { receipt } = await step.value();
        expectUnknown(receipt, known);
        expect(receipt.stop?.state, "nobody showed a release").not.toBe("released");
      }
    },
  },
  {
    name: "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out",
    uses: ["actAndObserve"],
    async run(start, route) {
      const points = (await pointsOf(start)).filter(({ isOut }) => isOut);
      await expectHeld(start, points, ({ harness }) => harness.begin(route));
      await expectHeld(start, points, ({ harness }) => harness.allow(false));
      await expectHeld(start, points, ({ harness }) => harness.replace()());
      await expectHeld(start, points, ({ caller }) => caller.abort(REASONS[0]()));
      await expectHeld(start, points, ({ runOut }) => runOut());
      const answered = points.filter(needsAnswer);
      await expectHeld(start, answered, ({ harness }) => harness.replace(), UNTOLD);
    },
  },
  {
    name: "step: a lost acknowledgement is unknown, and nothing is sent again",
    uses: ["actAndObserve"],
    async run(start) {
      async function expectLost(
        own: Awaited<ReturnType<typeof stepAt>>,
        isSoon: boolean,
        told = 0,
      ) {
        const { act, later, answerAll, expire, input, advance, lines, step, out } = own;
        const known = own.known + told;
        await expire();
        const { receipt } = await step.value();
        expectUnknown(receipt, known);
        const rest = receipt.lines.slice(known, out.length);
        must(
          rest.every((line) => line === "unknown"),
          "all that nobody told of is unknown",
          rest,
        );
        must(isDeepStrictEqual(input(), out), "nothing is sent again", input());
        // With that answer still out, because a driver could hold back only until it comes. And not
        // always, because one could forget it when it comes, unless somebody asked before.
        const anew = later();
        if (isSoon) act(lines);
        await answerAll(anew);
        must(isDeepStrictEqual(input(), out), "asking again on that call sends nothing", input());
        await advance(LATER_MS);
        await answerAll();
        must(isDeepStrictEqual(input(), out), "nothing is sent again", input());
        act(lines);
        await answerAll();
        must(isDeepStrictEqual(input(), out), "asking again on that call sends nothing", input());
      }
      for (const point of (await pointsOf(start)).filter(isUntold))
        for (const isSoon of [true, false]) {
          await expectLost(await stepAt(start, point), isSoon);
          const failing = await stepAt(start, point);
          failing.dropAll();
          await expectLost(failing, isSoon);
          // The answer tells of none of the message's lines, of the first one, and so on.
          for (let told = 0, all = 1; told < all; told++) {
            const own = await stepAt(start, point);
            all = own.open!.lines.length;
            own.open!.answer(told);
            await expectLost(own, isSoon, told);
          }
        }
    },
  },
  {
    name: "step: one call sends its input once, however often it is asked",
    uses: ["actAndObserve"],
    async run(start) {
      const ONCE = "one call sends its input once";
      // While the first is out. With an answer only where the first has no more to send, so that all
      // input after it is the second's.
      for (const isTold of [true, false])
        for await (const own of stepsAt(
          start,
          (point) => isUntold(point) && !(isTold && point.sends),
        )) {
          const { act, later, answerAll, expire, input, lines, open, out, step } = own;
          const anew = later();
          const second = act(lines);
          await answerAll(anew);
          must(isDeepStrictEqual(input(), out), ONCE, input());
          if (isTold) open!.answer();
          else await expire();
          await answerAll(isTold ? undefined : anew);
          await expire();
          await step.value();
          await second.ended();
          must(isDeepStrictEqual(input(), out), ONCE, input());
        }
      // Before anything is out, each with an approval of its own.
      for await (const own of stepsAt(start, isUnsent)) {
        const { harness, asked, act, approve, settle, answerAll, expire, input, lines } = own;
        const approveSecond = harness.holdApproval();
        const second = act(lines);
        await settle();
        approveSecond();
        approve();
        await answerAll();
        await expire();
        const out = input();
        must(isDeepStrictEqual(out, asked.slice(0, out.length)), ONCE, out);
        await own.step.ended();
        await second.ended();
      }
      // After it went well. Another action is another call, also with other lines.
      for (const asked of STEPS)
        for (const lines of [asked, ["click 5 6"] as const]) {
          const { act, answerAll, expire, input } = await start();
          const first = act(asked);
          await answerAll();
          await first.value();
          const second = act(lines);
          await answerAll();
          await expire();
          await second.ended();
          must(isDeepStrictEqual(input(), asked), ONCE, input());
        }
    },
  },
  {
    name: "step: an acknowledgement from another controller on the same port does not count",
    uses: ["actAndObserve"],
    async run(start) {
      for await (const own of stepsAt(start, isUntold)) {
        const { harness, answerAll, expire, input, known, step, out } = own;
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
        const { harness, act, reach, settle, answerAll, expire, advance } = await start();
        const step = act();
        const message = await reach("input");
        if (after === "its answer") message.answer();
        await settle();
        const own = harness.sent.map(({ capturedAtMs, picture }) => ({ capturedAtMs, picture }));
        harness.replace();
        await advance(10);
        await answerAll();
        await expire();
        const { receipt, observation } = await step.value();
        if (receipt.capture.freshness !== "unknown")
          expect(
            own.map(({ capturedAtMs }) => capturedAtMs),
            "the capture is from the call's controller",
          ).toContain(receipt.capture.capturedAtMs);
        // It may have come with a look before, or with the input's answer.
        expect(
          [undefined, ...own.map(({ picture }) => picture)],
          "the picture is from the call's controller",
        ).toContainEqual(observation);
      }
    },
  },
  {
    name: "step: what one call did or heard does not count for the next",
    uses: ["actAndObserve"],
    async run(start) {
      async function expectAnew(own: Trial, asked: ScreenStep["lines"], approve = () => {}) {
        const { harness, input, answerAll } = own;
        // As long as the first step, in case that this is what goes wrong.
        const lines = Object.freeze(asked.map(() => "click 3 4")) as unknown as typeof asked;
        const out = input();
        const isNew = () => input().slice(out.length);
        const approveNext = harness.holdApproval();
        const step = own.next().act(lines);
        await own.settle();
        // What the first call still waited for comes now, and an abort that is meant for it.
        approve();
        own.caller.abort(REASONS[0]());
        await answerAll();
        must(isNew().length === 0, "the next step waits for its own approval", isNew());
        approveNext();
        await answerAll();
        await own.expire();
        const end = await step.ended();
        must(
          !("error" in end) || end.error !== own.caller.signal.reason,
          "the abort of one call does not end the next",
          end,
        );
        // A driver may hold the next step back, as long as nobody knows what the first one did.
        must(
          isNew().length === 0 || isDeepStrictEqual(isNew(), lines),
          "the next step sends its own lines",
          isNew(),
        );
        const last = own.next();
        harness.holdApproval();
        const aborted = last.act(lines);
        await own.settle();
        if (aborted.outcome()) return;
        last.caller.abort(REASONS[0]());
        const error = await aborted.error();
        must(error === last.caller.signal.reason, "it rejects with its own abort's reason", error);
      }
      for (const end of ["it is superseded", "the connection fails", "the caller aborts"])
        for await (const own of stepsAt(start)) {
          if (end === "the connection fails") own.dropAll();
          if (end === "the caller aborts") own.caller.abort(REASONS[0]());
          await own.settle();
          await expectAnew(own, own.asked, own.approve);
        }
      for (const lines of STEPS) {
        const own = await start();
        own.act(lines);
        await own.answerAll();
        await expectAnew(own, lines);
      }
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
      expect(current, "the call has ended by then").not.toBe(binding);
      await answerAll();
      expect((await stopped.value()).binding, SAME).toBe(binding);
    },
  },
  {
    name: "stop: input that waits is never sent, and input that is out keeps its receipt",
    uses: ["actAndObserve", "stopInput"],
    async run(start) {
      const points = await pointsOf(start);
      await expectNeverSent(start, ({ stop }) => stop());
      await expectHeld(
        start,
        points.filter(({ isOut }) => isOut),
        ({ stop }) => stop(),
      );
      // These may take another way to the same end. A stop holds input back also without time left.
      const others: readonly Change[] = [
        ...STOP_REASONS.slice(1).map((reason) => (own: Trial) => own.stop(reason)),
        ({ stop, harness }) => stop("stop", harness.now()),
      ];
      for (const change of others)
        for (const atOnce of [false, true])
          await expectHeld(
            start,
            points.filter(({ asked }) => atOnce === (asked.length === 2)),
            change,
            { answers: ["in time"], atOnce },
          );
    },
  },
  {
    name: "stop: neither the step nor its abort holds it back",
    uses: ["actAndObserve", "stopInput"],
    async run(start) {
      for (const order of ["abort first", "stop first"])
        for await (const { caller, stop, later, reach, answerAll } of stepsAt(start)) {
          // What the step waits for by now stays open to the end.
          const answered = later();
          if (order === "abort first") caller.abort(REASONS[0]());
          const stopped = stop();
          await reach("stop", answered);
          caller.abort(REASONS[0]());
          await answerAll(answered);
          const { state } = await stopped.value();
          must(state === "released", "the stop runs to its end", state);
        }
      for (const reason of STOP_REASONS)
        for (const keys of ["down", "another controller's"] as const)
          for await (const own of stepsAt(start, isUntold)) {
            const { harness, stop, later, settle, answerAll, expire } = own;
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
    name: "stop: for a call that has already ended, it claims no release that nobody showed",
    uses: ["stopInput"],
    async run(start, route) {
      const ends: readonly ((own: Trial) => unknown)[] = [
        ({ harness }) => harness.begin(route),
        ({ harness }) => harness.replace()(),
        ({ stop }) => stop(),
        async ({ stop, answerAll }) => {
          stop();
          await answerAll();
        },
        // Released, and pressed again since. What the first stop showed is over.
        async ({ harness, stop, answerAll }) => {
          harness.setKeys("up");
          stop();
          await answerAll();
          harness.setKeys("down");
        },
      ];
      for (const reason of STOP_REASONS)
        for (const end of ends)
          for (const isAnswered of [true, false]) {
            const own = await start();
            own.harness.setKeys("down");
            await end(own);
            const stopped = own.stop(reason);
            if (isAnswered) await own.answerAll();
            await own.expire();
            const { state } = await stopped.value();
            expect(state, "nobody showed a release").not.toBe("released");
          }
    },
  },
  {
    name: "stop: only keys that were read as up are called released",
    uses: ["stopInput"],
    async run(start) {
      for (const reason of STOP_REASONS)
        for (const keys of ["up", "down", "unreadable"] as const) {
          const { harness, stop, next, answerAll, expire } = await start();
          harness.setKeys(keys);
          const stopped = stop(reason);
          await answerAll();
          await expire();
          const released = (await stopped.value()).state === "released";
          // For the other reasons a driver need not send a stop, and then it cannot know.
          if (reason === "stop" || keys !== "up")
            expect(released, `released when the keys are ${keys}`).toBe(keys === "up");
          if (keys !== "up") continue;
          harness.setKeys("down");
          const again = next().stop(reason);
          await answerAll();
          await expire();
          const { state } = await again.value();
          expect(state, "the release of one call is not that of the next").not.toBe("released");
        }
    },
  },
  {
    name: "stop: an answer from another controller on the same port is no release",
    uses: ["stopInput"],
    async run(start) {
      for (const reason of STOP_REASONS) {
        const { harness, stop, settle, answerAll, expire } = await start();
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
          const { stop, settle, dropAll, expire } = await start();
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
        // A harness may hold the clock that this limit runs on. No check waits for the driver, and
        // each of their loops has an end. Only a driver that never gives up its turn could hang them,
        // and then no limit in this process would run either.
        test.setTimeout(0);
        test.skip(route === "raw" && !create().driver.routes.has(route), "It has no raw route.");
        await run(create, route);
      });
}
