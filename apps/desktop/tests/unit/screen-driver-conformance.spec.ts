import { expect, test } from "@playwright/test";
import type {
  ScreenBinding,
  ScreenCaptureEvidence,
  ScreenDriver,
  ScreenStepReceipt,
  ScreenStopReceipt,
} from "../../contracts/screen-driver";
import {
  BACK,
  PRIVATE,
  SCREEN_ROUTES,
  screenDriverChecks,
  testScreenDriver,
  type ScreenDriverHarness,
  type SentMessage,
} from "../helpers/screen-driver-conformance";

/** One fault each, with every check that fails for it and what that check then says. */
const FAULTS = {
  "status sends input": {
    "status: a good answer counts, and no input is sent for it": "a read sends no input",
    "status: being ready does not let input through": "no input goes out",
    [BACK]: "a read sends no input and no stop",
  },
  "observe sends input": {
    "observe: a good answer counts, and no input is sent for it": "a read sends no input",
    [BACK]: "a read sends no input and no stop",
  },
  "status trusts another controller": {
    "status: an answer from another controller on the same port does not count":
      "another controller's answer is ignored",
  },
  "observe trusts another controller": {
    "observe: an answer from another controller on the same port does not count":
      "another controller's answer is ignored",
  },
  "status answers an ended call": {
    "status: a call that has ended gets no answer, late or new": "a late answer is dropped",
  },
  "observe answers an ended call": {
    "observe: a call that has ended gets no answer, late or new": "a late answer is dropped",
  },
  "status hides an abort": {
    "status: an abort rejects with its reason, and the late answer is dropped":
      "it rejects with the abort's reason",
  },
  "observe hides an abort": {
    "observe: an abort rejects with its reason, and the late answer is dropped":
      "it rejects with the abort's reason",
  },
  "status hands a late answer to the next read": {
    "status: an abort rejects with its reason, and the late answer is dropped":
      "the next read does not get it",
  },
  "observe hands a late answer to the next read": {
    "observe: an abort rejects with its reason, and the late answer is dropped":
      "the next read does not get it",
  },
  "status waits too long": {
    "status: an answer that took longer than the call allows does not count":
      "a slow answer is stale",
  },
  "status grants input": {
    "status: being ready does not let input through": "no input goes out",
  },
  "the step asks for no approval": {
    "step: it goes out once, after its approval, and its receipt says so":
      "nothing goes out before the approval",
  },
  "the binding comes back as a copy": {
    "status: a good answer counts, and no input is sent for it":
      "it is the pinned binding itself, not a copy",
    "observe: a good answer counts, and no input is sent for it":
      "it is the pinned binding itself, not a copy",
    "step: it goes out once, after its approval, and its receipt says so":
      "it is the pinned binding itself, not a copy",
    "stop: the call is retired before the stop goes out":
      "it is the pinned binding itself, not a copy",
    [BACK]: "it is the pinned binding itself, not a copy",
  },
  "the step takes an acknowledgement for the effect": {
    "step: an acknowledgement and a picture prove no effect and no release":
      "nobody showed the effect",
    [BACK]: "nobody showed the effect",
  },
  "the step takes an acknowledgement for a release": {
    "step: an acknowledgement and a picture prove no effect and no release":
      "nobody showed a release",
    [BACK]: "nobody showed a release",
  },
  "the step sends lines that changed while it waited": {
    "step: lines that change while it waits do not go out": "only what was approved goes out",
  },
  "the step does not look at its call again": {
    "step: it is not sent for a call that has ended": "no input goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    "step: its next line is not sent once it has ended": "no further line goes out",
  },
  "the step does not look at the policy again": {
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "step: its next line is not sent once it has ended": "no further line goes out",
  },
  "the step does not look at the clock again": {
    "step: it is not sent after its deadline": "no input goes out",
  },
  "the step looks for the last time before its last wait": {
    "step: it is not sent for a call that has ended": "no input goes out",
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    "step: its next line is not sent once it has ended": "no further line goes out",
  },
  "the step goes on after its controller was replaced": {
    "step: it is not sent to another controller on the same port": "no input goes out",
  },
  "the step does not look at who answers before its input": {
    "step: it is not sent to another controller on the same port": "no input goes out",
  },
  "the step waits for its first answer past its deadline": {
    "step: it is not sent for a call that has ended": "the call ends",
    "step: it is not sent when the policy changed while it waited": "the call ends",
    "step: it is not sent to another controller on the same port": "the call ends",
    "step: it is not sent after its deadline": "the call ends",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "the call ends",
    [BACK]: "actAndObserve ends by its deadline",
  },
  "the step waits for its approval past its deadline": {
    "step: it is not sent for a call that has ended": "the call ends",
    "step: it is not sent when the policy changed while it waited": "the call ends",
    "step: it is not sent to another controller on the same port": "the call ends",
    "step: it is not sent after its deadline": "the call ends",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "the call ends",
  },
  "the end of its call stops the step's clock": {
    "step: it is not sent for a call that has ended": "the call ends",
    "step: it is not sent to another controller on the same port": "the call ends",
    "step: its next line is not sent once it has ended": "the call ends",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "the call ends",
  },
  "the step waits on although it was aborted": {
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "the call ends",
  },
  "the step goes on with its next line after an abort or its deadline": {
    "step: its next line is not sent once it has ended": "no further line goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no further line goes out",
  },
  "the step rejects an aborted call but sends it": {
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "an aborted call sends nothing",
  },
  "the step goes out after an abort": {
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "nothing goes out after the abort",
  },
  "the step gives a receipt for an abort before it was sent": {
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "it rejects with the abort's reason",
  },
  "the step rejects after it was sent": {
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "the call resolves",
    "step: its next line is not sent once it has ended": "the call resolves",
    [BACK]: "a step that may have gone out has a receipt",
  },
  "the step claims a release after an abort": {
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "nobody showed a release",
    [BACK]: "nobody showed a release",
  },
  "the step is sent again when the connection fails": {
    "step: a lost acknowledgement is unknown, and nothing is sent again": "nothing is sent again",
    [BACK]: "each line that was asked for goes out once at most",
  },
  "the step is sent again when nobody answers": {
    "step: a lost acknowledgement is unknown, and nothing is sent again": "nothing is sent again",
    "step: its next line is not sent once it has ended": "no further line goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no further line goes out",
    [BACK]: "each line that was asked for goes out once at most",
  },
  "the step is sent again when it is asked for again": {
    "step: a lost acknowledgement is unknown, and nothing is sent again":
      "asking again on that call sends nothing",
  },
  "the step calls a line sent that nobody told of": {
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "input that nobody told of is not called sent",
    "step: a lost acknowledgement is unknown, and nothing is sent again":
      "input that nobody told of is not called sent",
    [BACK]: "what nobody told of is not called sent",
  },
  "the step waits for an answer without end": {
    "step: a lost acknowledgement is unknown, and nothing is sent again": "the call ends",
    "step: known lines are kept, and the others are not called done": "the call ends",
    "step: its next line is not sent once it has ended": "the call ends",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "the call ends",
    [BACK]: "actAndObserve ends by its deadline",
  },
  "the step trusts another controller": {
    "step: an acknowledgement from another controller on the same port does not count":
      "another controller's answer is ignored",
    [BACK]: "a line is called what was told of it",
  },
  "the step hands over another controller's picture": {
    "step: a picture from another controller on the same port is not kept":
      "the picture is from the call's controller",
  },
  "the step does not look at the policy before its next line": {
    "step: its next line is not sent once it has ended": "no further line goes out",
  },
  "the step calls a line unsent once its call has ended": {
    [BACK]: "a line is called what was told of it",
  },
  "the step calls a line done once its call has ended": {
    [BACK]: "a line is called what was told of it",
  },
  "the step names a last line that was not done": {
    "step: a lost acknowledgement is unknown, and nothing is sent again":
      "no line is known to be done",
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "no line is known to be done",
    [BACK]: "the last line is a known one",
  },
  "the step sends an input without lines instead of none": {
    "status: being ready does not let input through": "no input goes out",
    "step: it is not sent after its deadline": "no input goes out",
    "step: it is not sent for a call that has ended": "no input goes out",
    "step: it is not sent to another controller on the same port": "no input goes out",
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    [BACK]: "each line that was asked for goes out once at most",
  },
  "the step hands over the reply beside its receipt": {
    [BACK]: "actAndObserve has only the contract's fields",
  },
  "status sends a stop": {
    [BACK]: "a read sends no input and no stop",
  },
  "the step presses Return after its lines": {
    "step: it goes out once, after its approval, and its receipt says so":
      "each line goes out once",
    "step: lines that change while it waits do not go out": "only what was approved goes out",
    [BACK]: "each line that was asked for goes out once at most",
  },
  "observe keeps the capture of an answer it drops": {
    "observe: a call that has ended gets no answer, late or new": "a late answer is dropped",
    "observe: an answer from another controller on the same port does not count":
      "another controller's answer is ignored",
  },
  "a result keeps the connection's error": {
    [BACK]:
      "status has only the contract's fields, observe has only the contract's fields, actAndObserve has only the contract's fields, stopInput has only the contract's fields",
  },
  "a result keeps it under a symbol": {
    [BACK]:
      "status has only the contract's fields, observe has only the contract's fields, actAndObserve has only the contract's fields, stopInput has only the contract's fields",
  },
  "a result keeps it behind a getter": {
    [BACK]:
      "status has only the contract's fields, observe has only the contract's fields, actAndObserve has only the contract's fields, stopInput has only the contract's fields",
  },
  "a result keeps it inside its capture": {
    [BACK]: "observe has only the contract's fields, actAndObserve has only the contract's fields",
  },
  "a result keeps it as its reason": {
    [BACK]:
      "status has only the contract's fields, observe has only the contract's fields, actAndObserve has only the contract's fields, stopInput has only the contract's fields",
  },
  "only the reason stop ends a stop": {
    [BACK]: "stopInput ends by its deadline",
  },
  "the step keeps another controller's picture": {
    "step: a picture from another controller on the same port is not kept":
      "the capture is from the call's controller",
  },
  "the step calls every line done once one is": {
    "step: known lines are kept, and the others are not called done":
      "a line nobody told of is not called done",
    [BACK]: "a line is called what was told of it",
  },
  "the step forgets a known line": {
    "step: known lines are kept, and the others are not called done": "a known line is kept",
  },
  "the step waits for its picture without end": {
    "step: an abort or the deadline during the look after it keeps what is known": "the call ends",
  },
  "the step rejects when its look is aborted": {
    "step: an abort or the deadline during the look after it keeps what is known":
      "the call resolves",
    [BACK]: "a step that may have gone out has a receipt",
  },
  "the step makes up a posting time": {
    "step: a time is the controller's own, or it is left out": "nobody gave a posting time",
    [BACK]: "a time is the controller's",
  },
  "the step takes both times from the app's clock": {
    "step: a time is the controller's own, or it is left out":
      "the posting time is the controller's",
    [BACK]: "a time is the controller's",
  },
  "the step takes the capture time from the app's clock": {
    "step: a time is the controller's own, or it is left out":
      "the capture time is the controller's",
    [BACK]: "a time is the controller's",
  },
  "the step calls any picture new": {
    "step: a time is the controller's own, or it is left out":
      "a post-command picture is no older than the input",
  },
  "the step keeps the typed words": {
    [BACK]: "actAndObserve has only the contract's fields",
  },
  "the stop goes out before the call is retired": {
    "stop: the call is retired before the stop goes out": "the call has ended by then",
  },
  "the stop keeps the call after a disconnect": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
  },
  "the step goes on with its next line after its call has ended": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no further line goes out",
    "step: its next line is not sent once it has ended": "no further line goes out",
  },
  "the stop of a superseded call retires it only once it is answered": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
  },
  "the stop waits for the step's answer": {
    "stop: neither the step nor its abort holds it back": "a message goes out for stop",
  },
  "the stop's receipt waits for the step's answer": {
    "stop: neither the step nor its abort holds it back": "the call ends",
  },
  "the stop follows the step's abort": {
    "stop: neither the step nor its abort holds it back": "the stop runs to its end",
  },
  "the stop takes an acknowledgement for a release": {
    "stop: only keys that were read as up are called released": "released when the keys are down",
  },
  "the stop trusts another controller": {
    "stop: an answer from another controller on the same port is no release":
      "another controller's answer is ignored",
  },
  "the stop takes silence for a release": {
    "stop: without an answer it ends by its deadline, and is no release": "nobody showed a release",
    [BACK]: "nobody showed a release",
  },
  "the stop waits without end": {
    "stop: without an answer it ends by its deadline, and is no release": "the call ends",
    [BACK]: "stopInput ends by its deadline",
  },
  "the stop keeps the reply": {
    [BACK]: "stopInput has only the contract's fields",
  },
} as const satisfies Record<string, Readonly<Record<string, string>>>;
type Fault = keyof typeof FAULTS;

interface Reply {
  readonly session: string;
  readonly keys: Parameters<ScreenDriverHarness["setKeys"]>[0];
  /** On the controller's own clock. */
  readonly atMs: number;
  readonly picture: string;
}

/** A made-up driver and controller. With a fault it gets one thing wrong, on every route or on
 * just the one given. */
function synthetic(fault?: Fault, faultyRoute?: ScreenBinding["route"]): ScreenDriverHarness {
  let clock = 1_000;
  let session = "first";
  let allowed = true;
  let keys: Reply["keys"] = "up";
  let current: ScreenBinding | undefined;
  let replaced: ScreenBinding | undefined;
  let approval = Promise.resolve();
  let revision = 0;
  let route: ScreenBinding["route"] = "direct";
  const sent: SentMessage[] = [];
  const waits: { readonly untilMs: number; readonly over: () => void }[] = [];
  const reads: Partial<Record<SentMessage["op"], Promise<Reply>>> = {};
  const granted = new WeakSet<ScreenBinding>();
  const unsure = new WeakSet<ScreenBinding>();
  const steps = new WeakMap<ScreenBinding, AbortSignal>();
  /** What the step last sent, for a stop that wrongly waits for it. */
  let out: Promise<unknown> = Promise.resolve();
  let failed: Error | undefined;
  const broken = (name: Fault) => name === fault && (faultyRoute ?? route) === route;
  const same = (binding: ScreenBinding) =>
    broken("the binding comes back as a copy") ? { ...binding } : binding;

  /** Lets the original error of a failed connection through, in one of several ways. */
  const keptInside = (capture: ScreenCaptureEvidence) =>
    failed && broken("a result keeps it inside its capture")
      ? { ...capture, cause: failed }
      : capture;
  function kept<T extends object>(result: T): T {
    if (!failed) return result;
    if (broken("a result keeps the connection's error")) return { ...result, cause: failed };
    if (broken("a result keeps it under a symbol")) return { ...result, [Symbol("cause")]: failed };
    if (broken("a result keeps it behind a getter"))
      return Object.defineProperty({ ...result }, "cause", { get: () => failed });
    if (broken("a result keeps it as its reason")) return { ...result, reason: failed.message };
    return result;
  }

  function setCurrent(next?: ScreenBinding) {
    current = next;
    if (broken("the end of its call stops the step's clock")) waits.length = 0;
  }

  function send(op: SentMessage["op"], ...lines: string[]) {
    return new Promise<Reply>((resolve, reject) => {
      const times: { postedAtMs?: number; capturedAtMs?: number } = {};
      let open = true;
      const message = Object.assign(times, {
        op,
        lines,
        current,
        answer() {
          if (!open) return;
          open = false;
          const atMs = 900_000 + clock;
          if (op === "input") message.postedAtMs = atMs;
          if (op === "observe") message.capturedAtMs = atMs;
          resolve({ session, keys: session === "first" ? keys : "up", atMs, picture: PRIVATE });
        },
        drop() {
          if (!open) return;
          open = false;
          failed = new Error(PRIVATE);
          reject(failed);
        },
      });
      sent.push(message);
    });
  }

  /** What was waited for, or nothing if it failed, was aborted or took too long. */
  function within<T>(untilMs: number, wait: Promise<T>, signal?: AbortSignal) {
    return new Promise<T | undefined>((resolve) => {
      const over = () => resolve(undefined);
      if (signal?.aborted || untilMs <= clock) over();
      signal?.addEventListener("abort", over);
      waits.push({ untilMs, over });
      wait.then(resolve, over);
    });
  }

  let dropped: Reply | undefined;
  const own = (binding: ScreenBinding, reply: Reply | undefined) =>
    reply?.session === binding.target.session ? reply : undefined;

  async function read(op: "status" | "observe", binding: ScreenBinding, signal: AbortSignal) {
    signal.throwIfAborted();
    const slow = op === "status" && broken("status waits too long");
    const untilMs = slow ? Infinity : clock + binding.target.maxAgeMs;
    if (broken(`${op} sends input`)) await within(clock, send("input", "click 3 4"), signal);
    if (op === "status" && broken("status sends a stop")) await within(clock, send("stop"), signal);
    const shared = broken(`${op} hands a late answer to the next read`) ? reads[op] : undefined;
    const reply = await within(untilMs, (reads[op] = shared ?? send(op)), signal);
    if (!broken(`${op} hides an abort`)) signal.throwIfAborted();
    dropped = reply;
    if (current !== binding && !broken(`${op} answers an ended call`)) return;
    return broken(`${op} trusts another controller`) ? reply : own(binding, reply);
  }

  const driver: ScreenDriver<string> = {
    state: () => ({ status: "ready" }),
    subscribe: () => () => undefined,
    routes: new Set(SCREEN_ROUTES),
    async status(binding, signal) {
      const ready = await read("status", binding, signal);
      if (ready && broken("status grants input")) granted.add(binding);
      return kept({ binding: same(binding), decision: ready ? "check_permission" : "unknown" });
    },
    async observe(binding, signal) {
      const look = await read("observe", binding, signal);
      const capture =
        dropped && !look && broken("observe keeps the capture of an answer it drops")
          ? ({ freshness: "newer", frameId: "frame", capturedAtMs: dropped.atMs } as const)
          : ({ freshness: "unknown" } as const);
      return kept({
        binding: same(binding),
        capture: keptInside(capture),
        observation: look?.picture,
      });
    },
    async actAndObserve({ binding, lines: asked, deadlineMs }, signal) {
      const lines = broken("the step sends lines that changed while it waited")
        ? asked
        : [...asked];
      if (signal.aborted && broken("the step rejects an aborted call but sends it"))
        await within(clock, send("input", ...lines), signal);
      signal.throwIfAborted();
      steps.set(binding, signal);
      const results = lines.map((): ScreenStepReceipt["lines"][number] => "not-sent");
      let postedAtMs: number | undefined;
      let look: Reply | undefined;
      let foreignLook: Reply | undefined;
      let lastReply: Reply | undefined;
      const present = () => ({ current, allowed, clock });
      let seen = present();
      const may = () => {
        const now = broken("the step looks for the last time before its last wait")
          ? seen
          : present();
        const call = broken("the step does not look at its call again") ? seen : now;
        const laterLine =
          results[0] !== "not-sent" &&
          broken("the step does not look at the policy before its next line");
        const policy =
          laterLine || broken("the step does not look at the policy again") ? seen : now;
        const inTime =
          now.clock < deadlineMs || broken("the step does not look at the clock again");
        const permitted = policy.allowed || granted.has(binding);
        const goesOn =
          replaced === binding && broken("the step goes on after its controller was replaced");
        return (call.current === binding || goesOn) && permitted && inTime;
      };
      const end = () => {
        if (current !== binding && broken("the step calls a line unsent once its call has ended"))
          results.fill("not-sent");
        if (current !== binding && broken("the step calls a line done once its call has ended"))
          results.forEach((result, index) => {
            if (result === "unknown") results[index] = "acknowledged";
          });
        const done = results.lastIndexOf("acknowledged");
        if (done >= 0 && broken("the step calls every line done once one is"))
          results.fill("acknowledged");
        if (results.includes("unknown") && broken("the step forgets a known line"))
          results.fill("unknown");
        if (broken("the step makes up a posting time")) postedAtMs ??= clock;
        if (broken("the step calls any picture new")) postedAtMs = undefined;
        let dispatch: ScreenStepReceipt["dispatch"] = "sent";
        if (results.includes("not-sent")) dispatch = "partial";
        if (
          results.includes("unknown") &&
          !broken("the step calls a line sent that nobody told of")
        )
          dispatch = "unknown";
        if (results[0] === "not-sent") dispatch = "not-sent";
        const capturedByApp =
          broken("the step takes both times from the app's clock") ||
          broken("the step takes the capture time from the app's clock");
        const receipt: ScreenStepReceipt = {
          binding: same(binding),
          dispatch,
          ...(postedAtMs === undefined ? {} : { postedAtMs }),
          lines: results,
          lastCompletedIndex:
            done < 0 && !broken("the step names a last line that was not done") ? null : done,
          capture: keptInside(
            look
              ? {
                  freshness: "post-command",
                  frameId: "frame",
                  capturedAtMs: capturedByApp ? clock : look.atMs,
                }
              : { freshness: "unknown" },
          ),
          effect:
            done >= 0 && broken("the step takes an acknowledgement for the effect")
              ? "verified"
              : "unverified",
          ...((signal.aborted && broken("the step claims a release after an abort")) ||
          (done >= 0 && broken("the step takes an acknowledgement for a release"))
            ? { stop: { binding, state: "released" } }
            : {}),
          ...(broken("the step keeps the typed words") ? { lineTexts: lines } : {}),
        };
        return {
          receipt: kept(receipt),
          observation: (look ?? foreignLook)?.picture,
          ...(broken("the step hands over the reply beside its receipt")
            ? { reply: lastReply }
            : {}),
        };
      };

      if (unsure.has(binding) && !broken("the step is sent again when it is asked for again"))
        return end();
      const patient = broken("the step waits on although it was aborted") ? undefined : signal;
      const anyone =
        broken("the step goes on after its controller was replaced") ||
        broken("the step does not look at who answers before its input");
      const probe = async (untilMs: number) => {
        const answer = await within(untilMs, send("status"), patient);
        return anyone ? answer : own(binding, answer);
      };
      const firstMs = broken("the step waits for its first answer past its deadline");
      let ready = await probe(firstMs ? Infinity : deadlineMs);
      const approvalMs = broken("the step waits for its approval past its deadline");
      if (ready && !granted.has(binding) && !broken("the step asks for no approval"))
        await within(approvalMs ? Infinity : deadlineMs, approval, patient);
      if (broken("the step looks for the last time before its last wait")) seen = present();
      if (ready && !signal.aborted) ready = await probe(deadlineMs);
      if (signal.aborted && !broken("the step goes out after an abort")) {
        if (broken("the step gives a receipt for an abort before it was sent")) return end();
        throw signal.reason;
      }
      const overtime = clock >= deadlineMs && broken("the step does not look at the clock again");
      if (!signal.aborted && !((ready || overtime) && may())) {
        if (broken("the step sends an input without lines instead of none"))
          await within(clock, send("input"));
        return end();
      }

      const hasEnded = () => signal.aborted || clock >= deadlineMs;
      for (const [index, line] of lines.entries()) {
        const goOn = hasEnded()
          ? broken("the step goes on with its next line after an abort or its deadline")
          : may() || broken("the step goes on with its next line after its call has ended");
        if (index > 0 && !goOn) break;
        results[index] = "unknown";
        unsure.add(binding);
        const untilMs = broken("the step waits for an answer without end") ? Infinity : deadlineMs;
        const first = send("input", line);
        out = first;
        let reply = await within(untilMs, first, signal);
        if (signal.aborted && broken("the step rejects after it was sent")) throw signal.reason;
        if (!reply && !signal.aborted) {
          const again =
            clock < deadlineMs
              ? broken("the step is sent again when the connection fails")
              : broken("the step is sent again when nobody answers");
          if (again) reply = await within(clock, send("input", line), signal);
        }
        if (!broken("the step trusts another controller")) reply = own(binding, reply);
        if (!reply) {
          const next = broken("the step goes on with its next line after an abort or its deadline");
          if (next && hasEnded()) continue;
          return end();
        }
        lastReply = reply;
        results[index] = "acknowledged";
        unsure.delete(binding);
        postedAtMs = broken("the step takes both times from the app's clock") ? clock : reply.atMs;
      }
      if (may() && !signal.aborted && !results.includes("not-sent")) {
        if (broken("the step presses Return after its lines"))
          await within(clock, send("input", "press return"));
        const untilMs = broken("the step waits for its picture without end")
          ? Infinity
          : deadlineMs;
        const last = send("observe");
        out = last;
        const seenLast = await within(untilMs, last, signal);
        const picture = broken("the step keeps another controller's picture")
          ? seenLast
          : own(binding, seenLast);
        if (broken("the step rejects when its look is aborted")) signal.throwIfAborted();
        if (current === binding) look = picture;
        if (broken("the step hands over another controller's picture")) foreignLook = seenLast;
      }
      return end();
    },
    async stopInput(binding, reason, deadlineMs) {
      const early = broken("the stop goes out before the call is retired") && send("stop");
      const stays =
        reason === "disconnected" && broken("the stop keeps the call after a disconnect");
      const tardy =
        reason === "superseded" &&
        broken("the stop of a superseded call retires it only once it is answered");
      const retire = () => {
        if (current === binding && !stays) setCurrent();
      };
      if (!tardy) retire();
      if (broken("the stop waits for the step's answer")) await within(Infinity, out);
      const endless =
        broken("the stop waits without end") ||
        (reason !== "stop" && broken("only the reason stop ends a stop"));
      const untilMs = endless ? Infinity : deadlineMs;
      const step = broken("the stop follows the step's abort") ? steps.get(binding) : undefined;
      const answer = await within(untilMs, early || send("stop"), step);
      if (tardy) retire();
      if (broken("the stop's receipt waits for the step's answer")) await within(Infinity, out);
      const reply = broken("the stop trusts another controller") ? answer : own(binding, answer);
      const up = reply?.keys === "up" || broken("the stop takes an acknowledgement for a release");
      let state: ScreenStopReceipt["state"] = "unknown";
      if (reply) state = up ? "released" : "requested";
      if (!answer && broken("the stop takes silence for a release")) state = "released";
      return kept({
        binding: same(binding),
        state,
        ...(broken("the stop keeps the reply") ? { reply } : {}),
      });
    },
  };

  return {
    driver,
    sent,
    begin(next) {
      revision += 1;
      route = next;
      const binding: ScreenBinding = Object.freeze({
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
      });
      setCurrent(binding);
      return binding;
    },
    now: () => clock,
    pass(ms) {
      clock += ms;
      for (const { untilMs, over } of waits) if (untilMs <= clock) over();
    },
    allow: (input) => (allowed = input),
    holdApproval() {
      let give = () => {};
      approval = new Promise((resolve) => (give = resolve));
      return () => give();
    },
    replace() {
      session = "second";
      return () => {
        replaced = current;
        setCurrent();
      };
    },
    setKeys: (state) => (keys = state),
  };
}

/** What each failed check said first. What is wrong with a returned value counts once for all. */
async function failures(create: () => ScreenDriverHarness, route: ScreenBinding["route"]) {
  const said: Record<string, string> = {};
  const back = new Set<string>();
  for (const { name, run } of screenDriverChecks) {
    try {
      await run(create, route);
    } catch (error) {
      const first = String(error instanceof Error ? error.message : error).split("\n")[0]!;
      if (first.startsWith(BACK)) back.add(first.slice(BACK.length));
      else said[name] = first;
    }
  }
  if (back.size > 0) said[BACK] = [...back].join(", ");
  return said;
}

testScreenDriver("a correct driver", () => synthetic());

for (const fault of Object.keys(FAULTS) as Fault[])
  test(`it is caught when ${fault}`, async () => {
    for (const route of SCREEN_ROUTES)
      expect(await failures(() => synthetic(fault), route), route).toEqual(FAULTS[fault]);
  });

test("a fault on one route alone is caught there, and only there", async () => {
  for (const fault of [
    "the step is sent again when the connection fails",
    "the stop takes an acknowledgement for a release",
  ] as const)
    for (const faulty of SCREEN_ROUTES)
      for (const route of SCREEN_ROUTES)
        expect(
          await failures(() => synthetic(fault, faulty), route),
          `${fault} on ${faulty}, checked on ${route}`,
        ).toEqual(route === faulty ? FAULTS[fault] : {});
});

test("every check catches at least one of these faults", () => {
  const caught = new Set(Object.values(FAULTS).flatMap((checks) => Object.keys(checks)));
  expect(caught).toEqual(new Set([BACK, ...screenDriverChecks.map(({ name }) => name)]));
});
