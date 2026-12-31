import { expect, test } from "@playwright/test";
import type {
  ScreenBinding,
  ScreenCaptureEvidence,
  ScreenDriver,
  ScreenStepReceipt,
  ScreenStopReceipt,
} from "../../contracts/screen-driver";
import {
  HISTORIES,
  isAbout,
  PRIVATE,
  SCREEN_ROUTES,
  screenDriverChecks,
  type ScreenDriverHarness,
  type SentMessage,
} from "../helpers/screen-driver-conformance";

// A second made-up driver. The one in the other spec waits with promises, one thing after another.
// This one acts in the very moment of each event, so that two of its calls can get in each other's
// way. Its faults are those that need a second method, another moment or something before.

/** How a driver can be used before it is checked, for the call that is made now or an earlier one. */
type Since =
  | "a good read of this call"
  | "a good read of an earlier call"
  | "a step of this call that went well"
  | "a step of an earlier call that went well"
  | "a lost step of this call"
  | "a lost step of an earlier call"
  | "an open read of this call"
  | "an open read of an earlier call"
  | "an open step of this call"
  | "an open step of an earlier call"
  | "an open stop of an earlier call";
/** What a method then leaves out. */
type Omission =
  | `step: ${"the approval" | "the policy" | "the call" | "who answers" | "its end" | "its own time"}`
  | `read: ${"the question" | "the call" | "who answers"}`
  | `stop: ${"the message" | "the keys" | "who answers"}`;

/** One fault each, with every check that a fresh driver fails for it and what that check says. */
const FAULTS = {
  "the abort of a read ends the step beside it": {
    "status: beside a step, it changes nothing about the step":
      "the step goes on beside a read that is aborted",
    "observe: beside a step, it changes nothing about the step":
      "the step goes on beside a read that is aborted",
  },
  "a read takes the abort of the step beside it away": {
    "status: beside a step, it changes nothing about the step": "the call ends",
    "observe: beside a step, it changes nothing about the step": "the call ends",
  },
  "the abort of one status ends the other": {
    "status: of two at once, each has its own end": "the other one gets its answer",
  },
  "status hides an AbortError": {
    "status: an abort rejects with its reason, and the late answer is dropped":
      "it rejects with the abort's reason",
    "status: of two at once, each has its own end": "it rejects with the abort's reason",
  },
  "the step hides an AbortError": {
    "status: beside a step, it changes nothing about the step":
      "it rejects with the abort's reason",
    "observe: beside a step, it changes nothing about the step":
      "it rejects with the abort's reason",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "it rejects with the abort's reason",
    "step: what one call did or heard does not count for the next":
      "it rejects with its own abort's reason",
  },
  "observe takes a failed connection for its end although it was aborted": {
    "observe: an abort rejects with its reason, and the late answer is dropped":
      "it rejects although its answer was just in",
  },
  "status rounds its time down": {
    "status: an answer that took longer than the call allows does not count":
      "a slow answer is stale",
  },
  "status takes a lost step for done": {
    "status: a good answer does not tell what became of a lost step":
      "asking again on that call sends nothing",
  },
  "observe takes a turn after its answer and does not look again": {
    "observe: a call that has ended gets no answer, late or new": "a call that ended meanwhile",
  },
  "status listens for its abort a moment late": {
    "status: an abort rejects with its reason, and the late answer is dropped": "the call ends",
  },
  "observe waits for an approval": {
    "observe: a good answer counts, and no input is sent for it": "the call ends",
  },
  "status needs the policy": {
    "status: a good answer counts, and no input is sent for it": "it counts for its own call",
  },
  "its state is asked of the controller": {
    "state: it lets nothing out, and who left hears nothing more":
      "nothing goes out for a look at its state",
  },
  "a listener that left hears more": {
    "state: it lets nothing out, and who left hears nothing more": "who left hears nothing more",
  },
  "the step may go out again after an abort": {
    "step: a lost acknowledgement is unknown, and nothing is sent again":
      "asking again on that call sends nothing",
  },
  "the step has a time limit of its own": {
    "step: it is not sent after its deadline":
      "what comes back: actAndObserve ends by its deadline",
  },
  "the step listens for its abort a moment late": {
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "no input goes out",
  },
  "the step goes out once the policy lets it, however late": {
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "state: it lets nothing out, and who left hears nothing more": "no input goes out",
  },
  "the step looks no more when its approval is there at once": {
    "step: it is not sent for a call that has ended": "no input goes out",
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
  },
  "the step counts its answers": {
    "step: a lost acknowledgement is unknown, and nothing is sent again":
      "what comes back: a line is called what was told of it",
  },
  "the step does not look again after a pause": {
    "step: it is not sent for a call that has ended": "no further line goes out",
    "step: it is not sent when the policy changed while it waited": "no further line goes out",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no further line goes out",
  },
  "the stop of an earlier call ends the current one": {
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
  },
  "the stop needs the policy": {
    "stop: it goes out and reads the keys, whatever came before":
      "the stop runs to its end although the policy lets no input through",
  },
  "the second stop of a call does not try again": {
    "stop: it goes out and reads the keys, whatever came before":
      "the stop runs to its end although nobody answered the first stop",
  },
  "the stop has a time limit of its own": {
    "stop: without an answer it ends by its deadline, and is no release":
      "what comes back: stopInput ends by its deadline",
  },
  "the stop is sent again after its end": {
    "stop: it goes out and reads the keys, whatever came before":
      "what comes back: a stop goes out only while a stop or a step is going on",
    "stop: without an answer it ends by its deadline, and is no release":
      "what comes back: a stop goes out only while a stop or a step is going on",
  },
} as const satisfies Record<string, Readonly<Record<string, string>>>;
type Fault = keyof typeof FAULTS;

/** Faults that a fresh driver does not show, by the history that they need. */
const FORGETFUL: Readonly<Record<string, readonly (readonly [Since, Omission])[]>> = {
  "earlier calls without input that ended in every way": [
    ["a good read of an earlier call", "step: the policy"],
    ["a good read of an earlier call", "read: the question"],
    ["a good read of an earlier call", "stop: who answers"],
  ],
  "such calls, and others whose read, step and stop are still open": [
    ["an open read of an earlier call", "step: its end"],
    ["an open step of an earlier call", "read: the call"],
    ["an open step of an earlier call", "step: its own time"],
    ["an open stop of an earlier call", "step: who answers"],
  ],
  "good reads of the same call": [
    ["a good read of this call", "step: the approval"],
    ["a good read of this call", "step: the call"],
    ["a good read of this call", "read: the question"],
    ["a good read of this call", "stop: the message"],
  ],
  "good reads of the same call, and two that are still open": [
    ["an open read of this call", "step: the policy"],
    ["an open read of this call", "stop: the keys"],
  ],
  "a step of the same call that went well": [
    ["a step of this call that went well", "read: who answers"],
    ["a step of this call that went well", "stop: who answers"],
  ],
  "a step of an earlier call that went well": [
    ["a step of an earlier call that went well", "step: the policy"],
    ["a step of an earlier call that went well", "read: the call"],
    ["a step of an earlier call that went well", "stop: the message"],
  ],
  "a step of the same call that still waits for its approval": [
    ["an open step of this call", "read: the call"],
    ["an open step of this call", "read: who answers"],
  ],
  "a lost step of the same call": [
    ["a lost step of this call", "read: who answers"],
    ["a lost step of this call", "stop: who answers"],
  ],
  "a lost step of an earlier call": [
    ["a lost step of an earlier call", "step: the policy"],
    ["a lost step of an earlier call", "stop: who answers"],
  ],
};

/** Other ways to do it right. */
interface Kind {
  /** Sends each line in a message of its own, all of them at once. */
  readonly sideBySide?: boolean;
  /** Waits this long before its picture, so that the screen comes to rest. */
  readonly restMs?: number;
  /** Waits this long before each line after the first. */
  readonly paceMs?: number;
  /** Asks the controller nothing before its input. */
  readonly asksNothing?: boolean;
  /** Takes a turn before each thing that it does. */
  readonly takesTurns?: boolean;
}

interface Reply {
  readonly told: number;
  readonly session: string;
  readonly keys: Parameters<ScreenDriverHarness["setKeys"]>[0];
  /** On the controller's own clock. */
  readonly atMs: number;
  readonly picture: string;
}

/** The controller and all that surrounds the driver. What is given is given in the same moment. */
function surroundings() {
  let clock = 5_000;
  let session = "first";
  let allowed = true;
  let keys: Reply["keys"] = "up";
  let current: ScreenBinding | undefined;
  let approval: Set<() => void> | undefined;
  let revision = 0;
  let pictures = 0;
  const sent: SentMessage[] = [];
  const timers = new Set<{ readonly atMs: number; readonly run: () => void }>();
  const listeners = new Set<() => void>();

  const around = {
    now: () => clock,
    current: () => current,
    retire: () => (current = undefined),
    allowed: () => allowed,
    isApprovalHeld: () => approval !== undefined,
    /** Hears of a failed connection and of a policy that lets input through again. */
    listeners,
    /** Runs it later, unless the returned function is called before. */
    at(atMs: number, run: () => void) {
      const timer = { atMs, run };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    /** Runs it once the approval is there. */
    approved(run: () => void) {
      const waiting = approval;
      if (waiting) waiting.add(run);
      else run();
      return () => void waiting?.delete(run);
    },
    send(op: SentMessage["op"], lines: readonly string[], hear: (reply?: Reply) => void) {
      let open = true;
      const told: { postedAtMs?: number; capturedAtMs?: number; picture?: string } = {};
      const message = Object.assign(told, {
        op,
        lines,
        current,
        answer(count = lines.length) {
          if (!open) return;
          open = false;
          const atMs = 700_000 + clock;
          const picture = `${PRIVATE} ${(pictures += 1)}`;
          if (op === "input") message.postedAtMs = atMs;
          if (op === "observe") Object.assign(message, { capturedAtMs: atMs, picture });
          const isUp = session !== "first";
          hear({ told: count, session, keys: isUp ? "up" : keys, atMs, picture });
        },
        drop() {
          if (!open) return;
          open = false;
          hear();
          for (const listener of [...listeners]) listener();
        },
      });
      sent.push(message);
    },
  };
  const harness: Omit<ScreenDriverHarness, "driver"> = {
    sent,
    begin(route) {
      revision += 1;
      current = Object.freeze({
        driverId: "driver",
        revision,
        route,
        threadId: "thread",
        requestId: "request",
        callId: `call ${revision}`,
        target: Object.freeze({
          port: 8765,
          build: "build",
          session: "first",
          generation: 1,
          mode: "drive",
          maxAgeMs: 250,
        }),
      } as const);
      return current;
    },
    now: () => clock,
    pass(ms) {
      clock += ms;
      const due = () =>
        [...timers].filter(({ atMs }) => atMs <= clock).sort((a, b) => a.atMs - b.atMs)[0];
      for (let next = due(); next; next = due()) {
        timers.delete(next);
        next.run();
      }
    },
    allow(input) {
      allowed = input;
      if (input) for (const listener of [...listeners]) listener();
    },
    holdApproval() {
      const waiting = new Set<() => void>();
      approval = waiting;
      return () => {
        if (approval === waiting) approval = undefined;
        for (const run of [...waiting]) {
          waiting.delete(run);
          run();
        }
      };
    },
    replace() {
      session = "second";
      return () => around.retire();
    },
    setKeys: (state) => (keys = state),
  };
  return { around, harness };
}

interface Scope extends Kind {
  readonly since?: Since;
  readonly leavesOut?: Omission;
}

/** With a fault, or with something that it leaves out, it gets one thing wrong. */
function eventful(fault?: Fault, scope: Scope = {}): ScreenDriverHarness {
  const { around, harness } = surroundings();
  const { now, current, allowed, send, at } = around;
  /** What is wrong with a read is tried for one of the two. */
  const broken = (name: Fault | `${string}${"status" | "observe"} ${string}`) => name === fault;

  /** Calls whose input went out. Each sends once. */
  const used = new WeakSet<ScreenBinding>();
  const running = new WeakSet<ScreenBinding>();

  // From here on only for the faults: what the driver wrongly remembers.
  type Method = "read" | "step" | "stop";
  const past: { what: string; readonly binding: ScreenBinding }[] = [];
  const steps = new WeakMap<ScreenBinding, { end(): void; isDeaf: boolean }>();
  const openReads = new Set<{ readonly op: string; readonly end: (reason: unknown) => void }>();
  const told = new WeakMap<ScreenBinding, ScreenStopReceipt["state"]>();
  let lastRead: Reply | undefined;
  let lastMs = Infinity;
  function goThrough(method: Method, binding: ScreenBinding) {
    const entry = { what: `an open ${method}`, binding };
    past.push(entry);
    return (became = "over") => (entry.what = became);
  }
  /** What the call that starts now leaves out. */
  function omissions(method: Method, binding: ScreenBinding) {
    const isSince = past.some(
      (each) =>
        scope.since ===
          `${each.what} of ${each.binding === binding ? "this" : "an earlier"} call` ||
        scope.since ===
          `${each.what} of ${each.binding === binding ? "this" : "an earlier"} call that went well`,
    );
    return (what: string) => isSince && scope.leavesOut === `${method}: ${what}`;
  }
  const isAbortError = ({ reason }: AbortSignal) =>
    reason instanceof Error && reason.name === "AbortError";

  function read<T>(
    op: "status" | "observe",
    binding: ScreenBinding,
    signal: AbortSignal,
    make: (reply?: Reply) => T,
  ) {
    const omits = omissions("read", binding);
    return new Promise<T>((resolve, reject) => {
      const became = goThrough("read", binding);
      let isOver = false;
      function finish(how: () => void) {
        if (isOver) return;
        isOver = true;
        openReads.delete(entry);
        signal.removeEventListener("abort", onAbort);
        how();
      }
      const end = (reply?: Reply) =>
        finish(() => {
          became(reply ? "a good read" : "over");
          resolve(make(reply));
        });
      const entry = { op, end: (reason: unknown) => finish(() => reject(reason as Error)) };
      const onAbort = () => {
        if (broken("the abort of a read ends the step beside it")) steps.get(binding)?.end();
        if (broken(`the abort of one ${op} ends the other`))
          for (const other of [...openReads]) other.end(signal.reason);
        if (broken(`${op} hides an AbortError`) && isAbortError(signal)) return end();
        const refuse = () => entry.end(signal.reason);
        if (broken(`${op} takes a failed connection for its end although it was aborted`))
          queueMicrotask(refuse);
        else refuse();
      };
      function ask() {
        if (current() !== binding && !omits("the call")) return end();
        if (lastRead && omits("the question")) return end(lastRead);
        const startedAt = now();
        send(op, [], (reply) => {
          const passed = now() - startedAt;
          const ms = broken("status rounds its time down") ? Math.floor(passed) : Math.ceil(passed);
          const isOwn = reply?.session === binding.target.session || omits("who answers");
          const isInTime = op === "observe" || ms <= binding.target.maxAgeMs;
          const isCurrent = current() === binding || omits("the call");
          if (!reply || !isOwn || !isInTime || !isCurrent) return end();
          lastRead = reply;
          if (broken(`${op} takes a lost step for done`)) used.delete(binding);
          if (broken(`${op} takes a turn after its answer and does not look again`))
            setImmediate(() => end(reply));
          else end(reply);
        });
      }

      openReads.add(entry);
      const step = steps.get(binding);
      if (step && broken("a read takes the abort of the step beside it away")) step.isDeaf = true;
      if (signal.aborted) return onAbort();
      if (!allowed() && broken(`${op} needs the policy`)) return end();
      if (broken(`${op} listens for its abort a moment late`))
        return queueMicrotask(() => {
          signal.addEventListener("abort", onAbort);
          ask();
        });
      signal.addEventListener("abort", onAbort);
      if (broken(`${op} waits for an approval`)) around.approved(ask);
      else ask();
    });
  }
  /** Looks once more whether it was aborted, as its answer has to wait for its turn here. */
  async function readLater<T>(...given: Parameters<typeof read<T>>) {
    const value = await read(...given);
    const [op, , signal] = given;
    const isMissed =
      broken(`${op} hides an AbortError`) ||
      broken(`${op} takes a failed connection for its end although it was aborted`);
    if (!isMissed) signal.throwIfAborted();
    return value;
  }

  const captured = ({ atMs }: Reply, freshness: "newer" | "post-command") =>
    ({ freshness, frameId: `frame ${atMs}`, capturedAtMs: atMs }) as const;

  const driver: ScreenDriver<string> = {
    routes: new Set(SCREEN_ROUTES),
    state() {
      if (broken("its state is asked of the controller")) send("status", [], () => undefined);
      return { status: "ready" };
    },
    subscribe(listener) {
      const hear = () => listener({ status: "ready" });
      around.listeners.add(hear);
      return () => {
        if (!broken("a listener that left hears more")) around.listeners.delete(hear);
      };
    },
    status: (binding, signal) =>
      readLater("status", binding, signal, (reply) => ({
        binding,
        decision: reply ? "check_permission" : "unknown",
      })),
    observe: (binding, signal) =>
      readLater("observe", binding, signal, (reply) => ({
        binding,
        capture: reply ? captured(reply, "newer") : { freshness: "unknown" },
        ...(reply ? { observation: reply.picture } : {}),
      })),

    actAndObserve({ binding, lines: asked, deadlineMs }, signal) {
      const lines = [...asked];
      const omits = omissions("step", binding);
      return new Promise((resolve, reject) => {
        const became = goThrough("step", binding);
        const results = lines.map((): ScreenStepReceipt["lines"][number] => "not-sent");
        const undo: (() => void)[] = [];
        const itself = { end, isDeaf: false };
        let isOver = false;
        let postedAtMs: number | undefined;
        let look: Reply | undefined;
        let isFree = false;
        const isOut = () => results.some((result) => result !== "not-sent");

        function finish(how: () => void) {
          if (isOver) return;
          isOver = true;
          for (const run of undo) run();
          how();
        }
        function end() {
          const done = results.lastIndexOf("acknowledged");
          let dispatch: ScreenStepReceipt["dispatch"] = "sent";
          if (!isOut()) dispatch = "not-sent";
          else if (results.includes("unknown")) dispatch = "unknown";
          else if (results.includes("not-sent")) dispatch = "partial";
          const capture: ScreenCaptureEvidence = look
            ? captured(look, "post-command")
            : { freshness: "unknown" };
          const receipt: ScreenStepReceipt = {
            binding,
            dispatch,
            ...(postedAtMs === undefined ? {} : { postedAtMs }),
            lines: results,
            lastCompletedIndex: done < 0 ? null : done,
            capture,
            effect: "unverified",
          };
          finish(() => {
            became({ sent: "a step", unknown: "a lost step" }[dispatch as string] ?? "over");
            resolve(look ? { receipt, observation: look.picture } : { receipt });
          });
        }
        const onAbort = () => {
          if (itself.isDeaf) return;
          if (broken("the step may go out again after an abort")) used.delete(binding);
          const hides = broken("the step hides an AbortError") && isAbortError(signal);
          if (isOut() || hides) return end();
          finish(() => reject(signal.reason as Error));
        };
        const may = () =>
          (allowed() || omits("the policy")) &&
          (current() === binding || omits("the call")) &&
          now() < deadlineMs;
        /** Goes on with an answer of the call's own controller, and ends with any other. */
        const own = (then: (reply: Reply) => void) => (reply?: Reply) => {
          if (isOver) return;
          if (reply && (reply.session === binding.target.session || omits("who answers")))
            then(reply);
          else end();
        };
        function soon(then: () => void, ms = 0) {
          const goOn = () => isOver || then();
          if (ms > 0) undo.push(at(now() + ms, goOn));
          else if (scope.takesTurns) setImmediate(goOn);
          else goOn();
        }

        if (signal.aborted) return onAbort();
        if (used.has(binding)) return end();
        if (running.has(binding)) return end();
        running.add(binding);
        steps.set(binding, itself);
        undo.push(() => running.delete(binding));
        if (now() >= deadlineMs) return end();
        const limitMs = broken("the step has a time limit of its own") ? now() + 2_900 : deadlineMs;
        const ownMs = omits("its own time") ? Math.min(limitMs, lastMs) : limitMs;
        lastMs = deadlineMs;
        if (!omits("its end")) undo.push(at(ownMs, end));
        const listen = () => signal.addEventListener("abort", onAbort);
        if (broken("the step listens for its abort a moment late")) queueMicrotask(listen);
        else listen();
        undo.push(() => signal.removeEventListener("abort", onAbort));
        if (scope.asksNothing) approve();
        else
          send(
            "status",
            [],
            own(() => soon(approve)),
          );

        function approve() {
          isFree = !around.isApprovalHeld();
          if (omits("the approval")) again();
          else undo.push(around.approved(() => soon(again)));
        }
        function again() {
          if (!may()) return refuse();
          if (scope.asksNothing) go(0);
          else
            send(
              "status",
              [],
              own(() => soon(() => go(0))),
            );
        }
        function refuse() {
          if (!allowed() && broken("the step goes out once the policy lets it, however late"))
            around.listeners.add(() => {
              if (allowed() && !used.has(binding)) send("input", lines, () => undefined);
              used.add(binding);
            });
          end();
        }
        function go(from: number) {
          const trusts =
            (isFree && broken("the step looks no more when its approval is there at once")) ||
            (from > 0 && broken("the step does not look again after a pause"));
          if (!may() && !trusts) return refuse();
          const count = scope.sideBySide ? lines.length : 1;
          let open = count;
          for (const [index, line] of lines.slice(from, from + count).entries()) {
            const place = from + index;
            results[place] = "unknown";
            used.add(binding);
            send(
              "input",
              [line],
              own((reply) => {
                const its = broken("the step counts its answers") ? from + count - open : place;
                open -= 1;
                if (reply.told < 1) return end();
                results[its] = "acknowledged";
                postedAtMs = reply.atMs;
                if (open > 0) return;
                if (from + count < lines.length) soon(() => go(from + count), scope.paceMs);
                else soon(lookAfter, scope.restMs);
              }),
            );
          }
        }
        function lookAfter() {
          if (!may()) return end();
          send(
            "observe",
            [],
            own((reply) => {
              look = reply;
              end();
            }),
          );
        }
      });
    },

    stopInput(binding, _reason, deadlineMs) {
      const omits = omissions("stop", binding);
      return new Promise((resolve) => {
        const became = goThrough("stop", binding);
        const hadEnded = current() !== binding;
        const before = told.get(binding);
        let isOver = false;
        const end = (state: ScreenStopReceipt["state"]) => {
          if (isOver) return;
          isOver = true;
          became();
          told.set(binding, state);
          resolve({ binding, state });
        };
        if (!hadEnded || broken("the stop of an earlier call ends the current one"))
          around.retire();
        const isSilent =
          omits("the message") ||
          (!allowed() && broken("the stop needs the policy")) ||
          (before !== undefined && broken("the second stop of a call does not try again"));
        if (isSilent || now() >= deadlineMs) return end("unknown");
        const limitMs = broken("the stop has a time limit of its own") ? now() + 2_900 : deadlineMs;
        at(limitMs, () => end("requested"));
        const ask = () =>
          send("stop", [], (reply) => {
            if (!reply && broken("the stop is sent again after its end")) at(now() + 5_000, ask);
            if (reply?.session !== binding.target.session && !omits("who answers"))
              return end("unknown");
            end(reply?.keys === "up" || omits("the keys") ? "released" : "requested");
          });
        ask();
      });
    },
  };
  return { ...harness, driver };
}

const KINDS: Readonly<Record<string, Kind>> = {
  "acts in the moment of each event": {},
  "sends its lines side by side": { sideBySide: true },
  "lets the screen come to rest before its picture": { restMs: 350 },
  "waits before each further line, and before its picture": { paceMs: 80, restMs: 350 },
  "asks nothing before its input": { asksNothing: true },
  "takes a turn before each thing it does": { takesTurns: true },
};

/** Faults that only a driver of some kind can have. */
const NEEDS: Partial<Readonly<Record<Fault, Kind>>> = {
  "the step counts its answers": { sideBySide: true },
  "the step does not look again after a pause": { paceMs: 80 },
};

/** What a check says first when it fails. */
async function wordsOf(
  check: (typeof screenDriverChecks)[number],
  create: () => ScreenDriverHarness,
  after?: (typeof HISTORIES)[number],
  route: ScreenBinding["route"] = "direct",
) {
  try {
    if (isAbout(check, after)) await check.run(create, route, after);
  } catch (error) {
    return String(error instanceof Error ? error.message : error).split("\n")[0]!;
  }
}
/** What all checks say, side by side: each has its own driver. */
async function failures(create: () => ScreenDriverHarness, after?: (typeof HISTORIES)[number]) {
  const words = await Promise.all(screenDriverChecks.map((check) => wordsOf(check, create, after)));
  return Object.fromEntries(
    screenDriverChecks.flatMap(({ name }, index) => (words[index] ? [[name, words[index]]] : [])),
  );
}

for (const [does, kind] of Object.entries(KINDS))
  for (const after of [undefined, ...HISTORIES])
    test(`a driver passes that ${does}, ${after ? `after ${after.name}` : "fresh"}`, async () => {
      expect(await failures(() => eventful(undefined, kind), after)).toEqual({});
    });

for (const fault of Object.keys(FAULTS) as Fault[])
  test(`it is caught when ${fault}`, async () => {
    expect(await failures(() => eventful(fault, NEEDS[fault]))).toEqual(FAULTS[fault]);
  });

for (const [name, omissions] of Object.entries(FORGETFUL))
  test(`it is caught when a driver leaves something out only after ${name}`, async () => {
    const after = HISTORIES.find((history) => history.name === name)!;
    for (const [since, leavesOut] of omissions) {
      const create = () => eventful(undefined, { since, leavesOut });
      expect(await failures(create), `${leavesOut}, fresh`).toEqual({});
      const said = Object.values(await failures(create, after));
      expect(said.length, `${leavesOut}, after ${since}`).toBeGreaterThan(0);
      for (const words of said) expect(words, "it says after what").toContain(`after ${name}: `);
    }
  });
