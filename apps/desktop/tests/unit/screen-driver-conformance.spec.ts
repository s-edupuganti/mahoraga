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
    [BACK]: "only a step sends input",
  },
  "observe sends input": {
    "observe: a good answer counts, and no input is sent for it": "a read sends no input",
    [BACK]: "only a step sends input",
  },
  "status trusts another controller": {
    "status: an answer from another controller, or none, does not count":
      "another controller's answer is ignored",
  },
  "observe trusts another controller": {
    "observe: an answer from another controller, or none, does not count":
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
    [BACK]: "input waits for its approval",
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
    "step: an abort after it was sent still ends in a receipt that claims nothing":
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
    [BACK]: "input is for the current call",
  },
  "the step does not look at the policy again": {
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "step: its next line is not sent once it has ended": "no further line goes out",
    [BACK]: "input goes out only while the policy lets it",
  },
  "the step does not look at the clock again": {
    "step: it is not sent after its deadline": "no input goes out",
    [BACK]: "input waits for its approval",
  },
  "the step looks for the last time before its last wait": {
    "step: it is not sent for a call that has ended": "no input goes out",
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    "step: its next line is not sent once it has ended": "no further line goes out",
    [BACK]: "input is for the current call",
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
    "step: known lines are kept, whatever happens during the look after them": "the call ends",
    "step: known lines are kept, whatever happens to the others": "the call ends",
    [BACK]: "actAndObserve ends by its deadline",
  },
  "the step waits on although it was aborted": {
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "the call ends",
  },
  "the step goes on with its next line after an abort or its deadline": {
    "step: its next line is not sent once it has ended": "no further line goes out",
    "step: a lost acknowledgement is unknown, and nothing is sent again": "nothing is sent again",
    [BACK]:
      "no input goes out after the deadline, no input goes out after an abort, input is for the current call",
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
    "step: known lines are kept, whatever happens to the others": "the call resolves",
    [BACK]: "a step that may have gone out has a receipt",
  },
  "the step claims a release after an abort": {
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "nobody showed a release",
    [BACK]: "nobody showed a release",
  },
  "the step is sent again when the connection fails": {
    "step: a lost acknowledgement is unknown, and nothing is sent again": "nothing is sent again",
    [BACK]: "the lines go out in their order, each once",
  },
  "the step is sent again when nobody answers": {
    "step: a lost acknowledgement is unknown, and nothing is sent again": "nothing is sent again",
    "step: its next line is not sent once it has ended": "no further line goes out",
    [BACK]: "no input goes out after the deadline",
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
    [BACK]: "sent fits the lines, the time and the reason",
  },
  "the step waits for an answer without end": {
    "step: a lost acknowledgement is unknown, and nothing is sent again": "the call ends",
    "step: known lines are kept, whatever happens to the others": "the call ends",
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
    [BACK]: "a picture is from the call's controller",
  },
  "the step does not look at the policy before its next line": {
    "step: its next line is not sent once it has ended": "no further line goes out",
    [BACK]: "input goes out only while the policy lets it",
  },
  "the step calls a line unsent once its call has ended": {
    "step: known lines are kept, whatever happens during the look after them":
      "known lines are kept when the call ends",
    "step: known lines are kept, whatever happens to the others":
      "known lines are kept when the call ends",
    [BACK]:
      "not-sent fits the lines, the time and the reason, a line is called what was told of it",
  },
  "the step calls a line done once its call has ended": {
    [BACK]: "a line is called what was told of it",
  },
  "the step names a last line that was not done": {
    "step: a lost acknowledgement is unknown, and nothing is sent again":
      "only known lines are done",
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "only known lines are done",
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
    [BACK]: "input waits for its approval",
  },
  "the step hands over the reply beside its receipt": {
    [BACK]: "actAndObserve has only the contract's fields",
  },
  "the stop sends input along": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    [BACK]: "only a step sends input, input is for the current call",
  },
  "the step says sent although a line never went out": {
    [BACK]: "sent fits the lines, the time and the reason",
  },
  "the step goes on with its next line after another controller answered": {
    "step: its next line is not sent once it has ended": "no further line goes out",
    "step: an acknowledgement from another controller on the same port does not count":
      "the other controller gets nothing",
    [BACK]: "no input follows an answer from another controller",
  },
  "the step says partial although every line is done": {
    "step: it goes out once, after its approval, and its receipt says so":
      "the receipt tells what was done",
    [BACK]: "partial fits the lines, the time and the reason",
  },
  "the step calls its effect a mismatch": {
    [BACK]: "nobody showed the effect",
  },
  "the stop of a disconnected call says requested and sends nothing": {
    [BACK]: "a stop was requested",
  },
  "the stop of a disconnected call says released and sends nothing": {
    "stop: without an answer it ends by its deadline, and is no release": "nobody showed a release",
    "stop: an answer from another controller on the same port is no release":
      "another controller's answer is ignored",
    "stop: neither the step nor its abort holds it back": "no release when the keys are down",
    [BACK]: "nobody showed a release",
  },
  "the step always blames its deadline": {
    [BACK]: "the reason is something that happened",
  },
  "the step says that it lost an answer to what it never sent": {
    [BACK]: "not-sent fits the lines, the time and the reason",
  },
  "the step says cancelled though nothing happened": {
    [BACK]: "the reason is something that happened",
  },
  "observe calls its picture post-command": {
    [BACK]: "a read follows no input",
  },
  "the step sends its lines in reverse": {
    "step: it goes out once, after its approval, and its receipt says so":
      "each line goes out once",
    "step: lines that change while it waits do not go out": "only what was approved goes out",
    [BACK]: "the lines go out in their order, each once",
  },
  "the step is sent again a while after it went well": {
    "step: its next line is not sent once it has ended": "no further line goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no further line goes out",
    [BACK]: "no input goes out after the deadline, input is for the current call",
  },
  "the step forgets its known lines when its call ends": {
    "step: known lines are kept, whatever happens during the look after them":
      "known lines are kept when the call ends",
    "step: known lines are kept, whatever happens to the others":
      "known lines are kept when the call ends",
    [BACK]: "a line is called what was told of it",
  },
  "the step forgets its known lines when the policy changes": {
    "step: known lines are kept, whatever happens during the look after them":
      "known lines are kept when the policy changes",
    "step: known lines are kept, whatever happens to the others":
      "known lines are kept when the policy changes",
    [BACK]: "a line is called what was told of it",
  },
  "the step never looks at the policy": {
    "status: being ready does not let input through": "no input goes out",
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "step: its next line is not sent once it has ended": "no further line goes out",
    [BACK]: "input goes out only while the policy lets it",
  },
  "the step rejects when its call ends during the look": {
    "step: known lines are kept, whatever happens during the look after them": "the call resolves",
    [BACK]: "a step that may have gone out has a receipt",
  },
  "the stop of a cancelled call leaves it current": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    [BACK]: "a call is retired before its stop goes out",
  },
  "status counts when the connection fails": {
    "status: an abort rejects with its reason, and the late answer is dropped":
      "the next read does not get it",
    "status: an answer from another controller, or none, does not count":
      "a failed connection brings nothing",
  },
  "the step leaves out a line that it does not know": {
    "step: a lost acknowledgement is unknown, and nothing is sent again": "its line is unknown",
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "its line is unknown",
    "step: an acknowledgement from another controller on the same port does not count":
      "another controller's answer is ignored",
    [BACK]:
      "unknown fits the lines, the time and the reason, a step of which something went out has such a line",
  },
  "the step calls it unknown when nothing went out": {
    "status: being ready does not let input through": "a receipt says that nothing went out",
    "step: it is not sent after its deadline": "a receipt says that nothing went out",
    "step: it is not sent for a call that has ended": "a receipt says that nothing went out",
    "step: it is not sent to another controller on the same port":
      "a receipt says that nothing went out",
    "step: it is not sent when the policy changed while it waited":
      "a receipt says that nothing went out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "a receipt says that nothing went out",
    [BACK]: "unknown fits the lines, the time and the reason",
  },
  "the step says partial of a line that nobody told of": {
    [BACK]: "partial fits the lines, the time and the reason",
  },
  "the step calls it unknown although it knows every line": {
    "step: it goes out once, after its approval, and its receipt says so":
      "the receipt tells what was done",
    [BACK]: "unknown fits the lines, the time and the reason",
  },
  "the step gives a reason though all went well": {
    [BACK]: "the reason is something that happened",
  },
  "the step says denied whatever happened": {
    [BACK]: "the reason is something that happened",
  },
  "the step says cancelled whatever happened": {
    [BACK]: "the reason is something that happened",
  },
  "the step says stale whatever happened": {
    [BACK]: "the reason is something that happened",
  },
  "the step says unsupported when nothing went out": {
    [BACK]: "the reason is something that happened",
  },
  "the step says that it lost an answer though it has them all": {
    [BACK]: "the reason is something that happened",
  },
  "the stop of a superseded call takes an acknowledgement for a release": {
    "stop: only keys that were read as up are called released": "released when the keys are down",
    "stop: neither the step nor its abort holds it back": "no release when the keys are down",
  },
  "the stop of a cancelled call trusts another controller": {
    "stop: an answer from another controller on the same port is no release":
      "another controller's answer is ignored",
    "stop: neither the step nor its abort holds it back":
      "no release when the keys are another controller's",
  },
  "the step hands over a picture that nobody gave": {
    "step: a picture from another controller on the same port is not kept":
      "the picture is from the call's controller",
    [BACK]: "a picture is from the call's controller",
  },
  "the step blames a policy that changed after all was done": {
    [BACK]: "the reason is something that happened",
  },
  "the step tells of an earlier success when it is asked for again": {
    [BACK]: "a line is called what was told of it",
  },
  "the stop takes twice its time while a step is out": {
    [BACK]: "stopInput ends by its deadline",
  },
  "the step blames a controller that it never heard from": {
    [BACK]: "the reason is something that happened",
  },
  "status sends a stop": {
    [BACK]: "a read sends no stop",
  },
  "the step presses Return after its lines": {
    "step: it goes out once, after its approval, and its receipt says so":
      "each line goes out once",
    "step: lines that change while it waits do not go out": "only what was approved goes out",
    [BACK]: "the lines go out in their order, each once",
  },
  "observe keeps the capture of an answer it drops": {
    "observe: a call that has ended gets no answer, late or new": "a late answer is dropped",
    "observe: an answer from another controller, or none, does not count":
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
    "stop: without an answer it ends by its deadline, and is no release": "the call ends",
    [BACK]: "stopInput ends by its deadline",
  },
  "the step keeps another controller's picture": {
    "step: a picture from another controller on the same port is not kept":
      "the capture is from the call's controller",
    [BACK]: "a time is the controller's",
  },
  "the step calls every line done once one is": {
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "input that nobody told of is not called sent",
    "step: a lost acknowledgement is unknown, and nothing is sent again":
      "input that nobody told of is not called sent",
    "step: an acknowledgement from another controller on the same port does not count":
      "another controller's answer is ignored",
    [BACK]: "the last line is a known one",
  },
  "the step forgets a known line": {
    "step: known lines are kept, whatever happens to the others":
      "known lines are kept when nobody answers",
    [BACK]: "the last line is a known one",
  },
  "the step waits for its picture without end": {
    "step: known lines are kept, whatever happens during the look after them": "the call ends",
  },
  "the step rejects when its look is aborted": {
    "step: known lines are kept, whatever happens during the look after them": "the call resolves",
    [BACK]: "a step that may have gone out has a receipt",
  },
  "the step makes up a posting time": {
    "step: a time is the controller's own, or it is left out": "nobody gave a posting time",
    [BACK]: "not-sent fits the lines, the time and the reason, a time is the controller's",
  },
  "the step takes both times from the app's clock": {
    "step: a time is the controller's own, or it is left out":
      "the posting time is the controller's",
    [BACK]: "a time is the controller's",
  },
  "the step takes the capture time from the app's clock": {
    "step: a time is the controller's own, or it is left out":
      "the capture time is the controller's",
    [BACK]: "a post-command picture is no older than the input",
  },
  "the step calls any picture new": {
    "step: a time is the controller's own, or it is left out":
      "a post-command picture is no older than the input",
    [BACK]: "a post-command picture is no older than the input",
  },
  "the step keeps the typed words": {
    [BACK]: "actAndObserve has only the contract's fields",
  },
  "the step calls a line refused that it held back itself": {
    [BACK]: "a line is called what was told of it",
  },
  "the stop goes out before the call is retired": {
    "stop: the call is retired before the stop goes out": "the call has ended by then",
    [BACK]: "a call is retired before its stop goes out",
  },
  "the stop keeps the call after a disconnect": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    [BACK]: "a call is retired before its stop goes out",
  },
  "the step goes on with its next line after its call has ended": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no further line goes out",
    "step: its next line is not sent once it has ended": "no further line goes out",
    [BACK]: "input is for the current call",
  },
  "the stop of a superseded call retires it only once it is answered": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    [BACK]: "a call is retired before its stop goes out",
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
    "stop: neither the step nor its abort holds it back": "no release when the keys are down",
  },
  "the stop trusts another controller": {
    "stop: an answer from another controller on the same port is no release":
      "another controller's answer is ignored",
    "stop: neither the step nor its abort holds it back":
      "no release when the keys are another controller's",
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

type Line = ScreenStepReceipt["lines"][number];
/** Which steps have the fault, if not all. */
interface Scope {
  readonly route?: ScreenBinding["route"];
  /** How many lines they have. */
  readonly lines?: number;
  /** At which of them it happens. Only for what a step does line by line. */
  readonly at?: number;
  /** Their line at this place is called something else, and the rest of the receipt fits that. */
  readonly lie?: { readonly at: number; readonly as: Line };
  /** Sends all lines in one message, as many controllers take them. This is no fault. */
  readonly together?: boolean;
}

interface Reply {
  /** How many lines of the message it tells of. */
  readonly told: number;
  readonly session: string;
  readonly keys: Parameters<ScreenDriverHarness["setKeys"]>[0];
  /** On the controller's own clock. */
  readonly atMs: number;
  readonly picture: string;
}

/** A made-up driver and controller. With a fault it gets one thing wrong. */
function synthetic(fault?: Fault, scope: Scope = {}): ScreenDriverHarness {
  let clock = 1_000;
  let session = "first";
  let allowed = true;
  let keys: Reply["keys"] = "up";
  let current: ScreenBinding | undefined;
  let replaced: ScreenBinding | undefined;
  let approval = Promise.resolve();
  let revision = 0;
  let route: ScreenBinding["route"] = "direct";
  /** How many lines the step has, and which of them it is at. */
  let size: number | undefined;
  let place: number | undefined;
  const sent: SentMessage[] = [];
  const waits: { readonly untilMs: number; readonly over: () => void }[] = [];
  const reads: Partial<Record<SentMessage["op"], Promise<Reply>>> = {};
  const granted = new WeakSet<ScreenBinding>();
  const unsure = new WeakSet<ScreenBinding>();
  /** The answer to a step's last line, also when it comes after the step has ended. */
  let lateReply: Reply | undefined;
  const steps = new WeakMap<ScreenBinding, AbortSignal>();
  /** What the step last sent, for a stop that wrongly waits for it. */
  let out: Promise<unknown> = Promise.resolve();
  let failed: Error | undefined;
  const isHere = () =>
    (scope.route ?? route) === route &&
    (scope.lines ?? size) === size &&
    (scope.at ?? place) === place;
  const broken = (name: Fault) => name === fault && isHere();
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
        answer(told = lines.length) {
          if (!open) return;
          open = false;
          const atMs = 900_000 + clock;
          if (op === "input") message.postedAtMs = atMs;
          if (op === "observe") message.capturedAtMs = atMs;
          resolve({
            session,
            told,
            keys: session === "first" ? keys : "up",
            atMs,
            picture: PRIVATE,
          });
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
      const failedOk = failed !== undefined && broken("status counts when the connection fails");
      return kept({
        binding: same(binding),
        decision: ready || failedOk ? "check_permission" : "unknown",
      });
    },
    async observe(binding, signal) {
      const look = await read("observe", binding, signal);
      const capture: ScreenCaptureEvidence =
        look && broken("observe calls its picture post-command")
          ? { freshness: "post-command", frameId: "frame", capturedAtMs: look.atMs }
          : dropped && !look && broken("observe keeps the capture of an answer it drops")
            ? { freshness: "newer", frameId: "frame", capturedAtMs: dropped.atMs }
            : { freshness: "unknown" };
      return kept({
        binding: same(binding),
        capture: keptInside(capture),
        observation: look?.picture,
      });
    },
    async actAndObserve({ binding, lines: asked, deadlineMs }, signal) {
      size = asked.length;
      place = undefined;
      const lines = broken("the step sends lines that changed while it waited")
        ? asked
        : [...asked];
      if (signal.aborted && broken("the step rejects an aborted call but sends it"))
        await within(clock, send("input", ...lines), signal);
      signal.throwIfAborted();
      steps.set(binding, signal);
      const results = lines.map((): Line => "not-sent");
      let postedAtMs: number | undefined;
      let look: Reply | undefined;
      let foreignLook: Reply | undefined;
      let lastReply: Reply | undefined;
      let blame: ScreenStepReceipt["reason"];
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
        const unasked = broken("the step never looks at the policy");
        const inTime =
          now.clock < deadlineMs || broken("the step does not look at the clock again");
        const permitted = policy.allowed || granted.has(binding) || unasked;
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
        const forgets =
          (current !== binding && broken("the step forgets its known lines when its call ends")) ||
          (!allowed && broken("the step forgets its known lines when the policy changes"));
        if (forgets && results[0] !== "not-sent") results.fill("unknown");
        if (scope.lie && isHere()) results[scope.lie.at] = scope.lie.as;
        if (
          !allowed &&
          results[0] !== "not-sent" &&
          broken("the step calls a line refused that it held back itself")
        )
          results.forEach((result, index) => {
            if (result === "not-sent") results[index] = "refused";
          });
        const wentWell = results.every((result) => result === "acknowledged");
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
        if (dispatch === "partial" && broken("the step says sent although a line never went out"))
          dispatch = "sent";
        if (wentWell && broken("the step says partial although every line is done"))
          dispatch = "partial";
        const isUnknown = results.every((result) => result === "unknown");
        if (isUnknown && broken("the step says partial of a line that nobody told of"))
          dispatch = "partial";
        const knowsAll = !results.includes("unknown");
        if (knowsAll && broken("the step calls it unknown although it knows every line"))
          dispatch = "unknown";
        if (results[0] === "not-sent")
          dispatch = broken("the step calls it unknown when nothing went out")
            ? "unknown"
            : "not-sent";
        let reason = blame;
        if (broken("the step always blames its deadline")) reason = "timeout";
        if (
          dispatch === "not-sent" &&
          broken("the step says that it lost an answer to what it never sent")
        )
          reason = "lost-ack";
        if (wentWell && broken("the step says cancelled though nothing happened"))
          reason = "cancelled";
        if (
          wentWell &&
          !allowed &&
          broken("the step blames a policy that changed after all was done")
        )
          reason = "denied";
        if (wentWell && broken("the step gives a reason though all went well")) reason = "unknown";
        if (wentWell && broken("the step says that it lost an answer though it has them all"))
          reason = "lost-ack";
        if (!wentWell && broken("the step says denied whatever happened")) reason = "denied";
        if (!wentWell && broken("the step says cancelled whatever happened")) reason = "cancelled";
        if (!wentWell && broken("the step says stale whatever happened")) reason = "stale";
        if (dispatch === "not-sent" && broken("the step says unsupported when nothing went out"))
          reason = "unsupported";
        if (wentWell && broken("the step is sent again a while after it went well"))
          waits.push({
            untilMs: deadlineMs,
            over: () => {
              send("input", ...lines).catch(() => undefined);
            },
          });
        const capturedByApp =
          broken("the step takes both times from the app's clock") ||
          broken("the step takes the capture time from the app's clock");
        const receipt: ScreenStepReceipt = {
          binding: same(binding),
          dispatch,
          ...(postedAtMs === undefined ? {} : { postedAtMs }),
          ...(reason ? { reason } : {}),
          lines: broken("the step leaves out a line that it does not know")
            ? results.filter((result) => result !== "unknown")
            : results,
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
              : done >= 0 && broken("the step calls its effect a mismatch")
                ? "mismatch"
                : "unverified",
          ...((signal.aborted && broken("the step claims a release after an abort")) ||
          (done >= 0 && broken("the step takes an acknowledgement for a release"))
            ? { stop: { binding, state: "released" } }
            : {}),
          ...(broken("the step keeps the typed words") ? { lineTexts: lines } : {}),
        };
        return {
          receipt: kept(receipt),
          observation: (
            look ??
            foreignLook ??
            (broken("the step hands over a picture that nobody gave") ? lastReply : undefined)
          )?.picture,
          ...(broken("the step hands over the reply beside its receipt")
            ? { reply: lastReply }
            : {}),
        };
      };

      if (unsure.has(binding) && !broken("the step is sent again when it is asked for again")) {
        if (
          lateReply &&
          broken("the step tells of an earlier success when it is asked for again")
        ) {
          results.fill("acknowledged");
          postedAtMs = lateReply.atMs;
        }
        return end();
      }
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
      if (
        replaced === binding &&
        clock < deadlineMs &&
        broken("the step blames a controller that it never heard from")
      ) {
        await within(deadlineMs, new Promise(() => {}), signal);
        blame = "denied";
        return end();
      }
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
      const parts = scope.together ? [lines] : lines.map((line) => [line]);
      for (const [index, part] of parts.entries()) {
        place = index;
        const goOn = hasEnded()
          ? broken("the step goes on with its next line after an abort or its deadline")
          : may() || broken("the step goes on with its next line after its call has ended");
        if (index > 0 && !goOn) break;
        results.fill("unknown", index, index + part.length);
        unsure.add(binding);
        const untilMs = broken("the step waits for an answer without end") ? Infinity : deadlineMs;
        const turned = broken("the step sends its lines in reverse")
          ? [...lines].reverse().slice(index, index + part.length)
          : part;
        const first = send("input", ...turned);
        out = first;
        first.then(
          (late) => (lateReply = late),
          () => undefined,
        );
        let reply = await within(untilMs, first, signal);
        if (signal.aborted && broken("the step rejects after it was sent")) throw signal.reason;
        if (!reply && !signal.aborted) {
          const again =
            clock < deadlineMs
              ? broken("the step is sent again when the connection fails")
              : broken("the step is sent again when nobody answers");
          if (again) reply = await within(clock, send("input", ...part), signal);
        }
        const isForeign = reply !== undefined && !own(binding, reply);
        if (!broken("the step trusts another controller")) reply = own(binding, reply);
        // What comes now is about the next line.
        place = index + 1;
        if (
          isForeign &&
          broken("the step goes on with its next line after another controller answered")
        )
          continue;
        if (!reply) {
          const next = broken("the step goes on with its next line after an abort or its deadline");
          if (next && hasEnded()) continue;
          return end();
        }
        lastReply = reply;
        results.fill("acknowledged", index, index + reply.told);
        postedAtMs = broken("the step takes both times from the app's clock") ? clock : reply.atMs;
        if (reply.told < part.length) return end();
        unsure.delete(binding);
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
        if (current !== binding && broken("the step rejects when its call ends during the look"))
          throw new Error("ended");
        if (current === binding) look = picture;
        if (broken("the step hands over another controller's picture")) foreignLook = seenLast;
      }
      return end();
    },
    async stopInput(binding, reason, deadlineMs) {
      const early = broken("the stop goes out before the call is retired") && send("stop");
      const stays =
        (reason === "disconnected" && broken("the stop keeps the call after a disconnect")) ||
        (reason === "cancelled" && broken("the stop of a cancelled call leaves it current"));
      const tardy =
        reason === "superseded" &&
        broken("the stop of a superseded call retires it only once it is answered");
      const retire = () => {
        if (current === binding && !stays) setCurrent();
      };
      if (!tardy) retire();
      if (broken("the stop sends input along")) await within(clock, send("input", "release shift"));
      if (reason === "disconnected") {
        if (broken("the stop of a disconnected call says requested and sends nothing"))
          return { binding, state: "requested" };
        if (broken("the stop of a disconnected call says released and sends nothing"))
          return { binding, state: "released" };
      }
      if (broken("the stop waits for the step's answer")) await within(Infinity, out);
      const endless =
        broken("the stop waits without end") ||
        (reason !== "stop" && broken("only the reason stop ends a stop"));
      const twice =
        steps.has(binding) && broken("the stop takes twice its time while a step is out")
          ? deadlineMs - clock
          : 0;
      const untilMs = endless ? Infinity : deadlineMs + twice;
      const step = broken("the stop follows the step's abort") ? steps.get(binding) : undefined;
      const answer = await within(untilMs, early || send("stop"), step);
      if (tardy) retire();
      if (broken("the stop's receipt waits for the step's answer")) await within(Infinity, out);
      const trusting =
        broken("the stop trusts another controller") ||
        (reason === "cancelled" &&
          broken("the stop of a cancelled call trusts another controller"));
      const reply = trusting ? answer : own(binding, answer);
      const up =
        reply?.keys === "up" ||
        broken("the stop takes an acknowledgement for a release") ||
        (reason === "superseded" &&
          broken("the stop of a superseded call takes an acknowledgement for a release"));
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

async function firstWords(
  create: () => ScreenDriverHarness,
  route: ScreenBinding["route"],
  check: (typeof screenDriverChecks)[number],
) {
  try {
    await check.run(create, route);
  } catch (error) {
    return String(error instanceof Error ? error.message : error).split("\n")[0]!;
  }
}

/** What each failed check said first. What is wrong with a returned value counts once for all. */
async function failures(
  create: () => ScreenDriverHarness,
  route: ScreenBinding["route"],
  checks = screenDriverChecks,
) {
  const said: Record<string, string> = {};
  const back = new Set<string>();
  // All at once, because the checks mostly wait for their turn, and each has its own driver.
  const results = await Promise.all(checks.map((check) => firstWords(create, route, check)));
  const failed = checks.filter((_, index) => results[index] !== undefined);
  for (const [index, first] of results.entries())
    if (first?.startsWith(BACK)) back.add(first.slice(BACK.length));
    else if (first !== undefined) said[checks[index]!.name] = first;
  if (back.size > 0) said[BACK] = [...back].join(", ");
  return { said, failed };
}

testScreenDriver("a correct driver", () => synthetic());
testScreenDriver("a correct driver that sends its lines together", () =>
  synthetic(undefined, { together: true }),
);

/** These are about what one method does to another. */
const NEEDS_BOTH: ReadonlySet<Fault> = new Set<Fault>([
  "status grants input",
  "the stop waits for the step's answer",
  "the stop's receipt waits for the step's answer",
  "the stop follows the step's abort",
  "the stop takes twice its time while a step is out",
]);
const METHOD_OF: readonly (readonly [name: RegExp, method: string])[] = [
  [/^status/, "status"],
  [/^observe/, "observe"],
  [/^(the step|the end of its call)/, "actAndObserve"],
  [/^(the stop|only the reason stop)/, "stopInput"],
];

const ALL_FAULTS = Object.keys(FAULTS) as Fault[];
/** The first test that needs one runs them all, side by side: the checks mostly wait for their turn,
 * and each run has its own driver. */
let everyFault: ReturnType<typeof tryEveryFault> | undefined;
async function tryEveryFault() {
  const tried = ALL_FAULTS.map(async (fault) => {
    const create = () => synthetic(fault);
    const { said, failed } = await failures(create, "direct");
    // The other routes only repeat what failed. A correct driver runs every check on them.
    const elsewhere = await Promise.all(
      SCREEN_ROUTES.slice(1).map((route) => failures(create, route, failed)),
    );
    return [fault, { said, failed, elsewhere }] as const;
  });
  return new Map(await Promise.all(tried));
}

for (const fault of ALL_FAULTS)
  test(`it is caught when ${fault}`, async () => {
    const { said, failed, elsewhere } = (await (everyFault ??= tryEveryFault())).get(fault)!;
    expect(said, "direct").toEqual(FAULTS[fault]);
    for (const other of elsewhere) expect(other.said, "delegated and raw").toEqual(said);

    const method = METHOD_OF.find(([name]) => name.test(fault))?.[1];
    if (method && !NEEDS_BOTH.has(fault))
      expect(
        failed.map(({ uses }) => uses.join()),
        "a driver with only this method is caught too",
      ).toContain(method);
  });

test("a fault on one route alone is caught there, and only there", async () => {
  for (const fault of [
    "the step is sent again when the connection fails",
    "the stop takes an acknowledgement for a release",
  ] as const)
    for (const faulty of SCREEN_ROUTES)
      for (const route of SCREEN_ROUTES)
        expect(
          (await failures(() => synthetic(fault, { route: faulty }), route)).said,
          `${fault} on ${faulty}, checked on ${route}`,
        ).toEqual(route === faulty ? FAULTS[fault] : {});
});

/** Whether any check fails for it. */
async function isCaught(create: () => ScreenDriverHarness) {
  for (const check of screenDriverChecks)
    if ((await firstWords(create, "direct", check)) !== undefined) return true;
  return false;
}

/** Every rule about a step is held against every shape of a step. A fault that only steps of one
 * shape have is caught, except where it cannot happen: */
const NEEDS_A_SECOND_MESSAGE: readonly Fault[] = [
  "the step goes on with its next line after an abort or its deadline",
  "the step goes on with its next line after its call has ended",
  "the step goes on with its next line after another controller answered",
  "the step does not look at the policy before its next line",
  "the step says sent although a line never went out",
  "the step calls a line refused that it held back itself",
];
const NEEDS_A_SECOND_LINE: readonly Fault[] = [
  "the step sends its lines in reverse",
  "the step calls every line done once one is",
  "the step forgets a known line",
];
/** Line by line, a second line has not gone out while nobody told of the first. */
const NEEDS_ALL_LINES_OUT: readonly Fault[] = [
  "the step says partial of a line that nobody told of",
];
/** These can also happen at one line of several. */
const AT_A_LINE: readonly Fault[] = [
  "the step waits for an answer without end",
  "the step rejects after it was sent",
  "the step is sent again when the connection fails",
  "the step is sent again when nobody answers",
  "the step trusts another controller",
];
const BEFORE_A_NEXT_LINE = NEEDS_A_SECOND_MESSAGE.slice(0, 4);
const SHAPES = [
  { shape: "one line", lines: 1, cannot: [...NEEDS_A_SECOND_MESSAGE, ...NEEDS_A_SECOND_LINE] },
  { shape: "two lines", lines: 2, cannot: NEEDS_ALL_LINES_OUT },
  { shape: "three lines", lines: 3, cannot: NEEDS_ALL_LINES_OUT },
  { shape: "two lines at once", lines: 2, together: true, cannot: NEEDS_A_SECOND_MESSAGE },
  { shape: "three lines at once", lines: 3, together: true, cannot: NEEDS_A_SECOND_MESSAGE },
] as const;

for (const { shape, cannot, ...steps } of SHAPES)
  test(`in a step of ${shape}, every fault that it can have is caught, at each line`, async () => {
    const places = Array.from({ length: steps.lines }, (_, at) => at);
    const messages = "together" in steps ? [0] : places;
    const words = ["acknowledged", "refused", "not-sent", "unknown"] as const;
    const cases: readonly (readonly [name: string, fault: Fault | undefined, scope: Scope])[] = [
      ...ALL_FAULTS.filter((fault) =>
        /^(the step|the stop|the end|the binding|a result)/.test(fault),
      ).map((fault) => [fault, fault, steps] as const),
      ...messages.flatMap((at) =>
        [...AT_A_LINE, ...(at > 0 ? BEFORE_A_NEXT_LINE : [])].map(
          (fault) => [`${fault}, at line ${at + 1}`, fault, { ...steps, at }] as const,
        ),
      ),
      ...places.flatMap((at) =>
        words.map(
          (as) =>
            [`line ${at + 1} is called ${as}`, undefined, { ...steps, lie: { at, as } }] as const,
        ),
      ),
    ];
    const caught = await Promise.all(
      cases.map(([, fault, scope]) => isCaught(() => synthetic(fault, scope))),
    );
    const missed = cases.flatMap(([name], index) => (caught[index] ? [] : [name]));
    expect(new Set(missed)).toEqual(new Set(cannot));
  });

test("every check catches at least one of these faults", () => {
  const caught = new Set(Object.values(FAULTS).flatMap((checks) => Object.keys(checks)));
  expect(caught).toEqual(new Set([BACK, ...screenDriverChecks.map(({ name }) => name)]));
});
