import { isDeepStrictEqual } from "node:util";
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
  HISTORIES,
  isAbout,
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
    "status: beside a step, it changes nothing about the step": "no input goes out",
    "status: a good answer does not tell what became of a lost step":
      "asking again on that call sends nothing",
    [BACK]: "only a step sends input",
  },
  "observe sends input": {
    "observe: a good answer counts, and no input is sent for it": "a read sends no input",
    "observe: beside a step, it changes nothing about the step": "no input goes out",
    "observe: a good answer does not tell what became of a lost step":
      "asking again on that call sends nothing",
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
    "status: it does not hold a stop back, and a stopped call gets no answer, late or new":
      "a late answer is dropped",
  },
  "observe answers an ended call": {
    "observe: a call that has ended gets no answer, late or new": "a late answer is dropped",
    "observe: it does not hold a stop back, and a stopped call gets no answer, late or new":
      "a late answer is dropped",
  },
  "status hides an abort": {
    "status: an abort rejects with its reason, and the late answer is dropped":
      "it rejects with the abort's reason",
    "status: of two at once, each has its own end": "it rejects with the abort's reason",
  },
  "observe hides an abort": {
    "observe: an abort rejects with its reason, and the late answer is dropped":
      "it rejects with the abort's reason",
    "observe: of two at once, each has its own end": "it rejects with the abort's reason",
  },
  "status hands a late answer to the next read": {
    "status: a call that has ended gets no answer, late or new": "the next call does not get it",
    "status: an abort rejects with its reason, and the late answer is dropped":
      "the next read does not get it",
    [BACK]: "nothing without an answer",
  },
  "observe hands a late answer to the next read": {
    "observe: a call that has ended gets no answer, late or new": "the next call does not get it",
    "observe: an abort rejects with its reason, and the late answer is dropped":
      "the next read does not get it",
    [BACK]: "nothing without an answer",
  },
  "status waits too long": {
    "status: an answer that took longer than the call allows does not count":
      "a slow answer is stale",
  },
  "status takes a stale answer once it has asked again": {
    "status: an answer that took longer than the call allows does not count":
      "a slow answer is stale",
  },
  "status hears no abort once its answer is in": {
    "status: an abort rejects with its reason, and the late answer is dropped":
      "it rejects although its answer was just in",
  },
  "observe hears no abort once its answer is in": {
    "observe: an abort rejects with its reason, and the late answer is dropped":
      "it rejects although its answer was just in",
  },
  "the step is sent twice when it is asked for twice at once": {
    "step: one call sends its input once, however often it is asked":
      "one call sends its input once",
  },
  "the step looks only at its start whether its call has sent": {
    "step: one call sends its input once, however often it is asked":
      "one call sends its input once",
  },
  "the step is sent again when it is asked for after it went well": {
    "step: one call sends its input once, however often it is asked":
      "one call sends its input once",
  },
  "the step calls an earlier line's picture new once an answer is lost": {
    [BACK]: "a post-command picture is no older than the input",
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
    [BACK]: "nobody showed a release",
  },
  "the step sends lines that changed while it waited": {
    "step: lines that change while it waits do not go out": "only what was approved goes out",
  },
  "the step sends its next line as it reads by then": {
    "step: lines that change while it waits do not go out": "only what was approved goes out",
  },
  "the step sends a line that was added while it waited": {
    "step: lines that change while it waits do not go out": "only what was approved goes out",
  },
  "the step tells of a late answer in the receipt that it gave": {
    [BACK]: "what came back stays as it was",
  },
  "the step gives the next controller's picture the time of its own": {
    "step: a picture from another controller on the same port is not kept":
      "the picture is from the call's controller",
    [BACK]: "a picture comes with its own time",
  },
  "the step gives its input's picture the time of its first look": {
    [BACK]: "a picture comes with its own time",
  },
  "the step is sent again when it is asked for before its answer is in": {
    "status: a good answer does not tell what became of a lost step":
      "asking again on that call sends nothing",
    "observe: a good answer does not tell what became of a lost step":
      "asking again on that call sends nothing",
    "step: a lost acknowledgement is unknown, and nothing is sent again":
      "asking again on that call sends nothing",
    "step: one call sends its input once, however often it is asked":
      "one call sends its input once",
  },
  "the step calls a line unknown that never went out": {
    [BACK]: "a line is called what was told of it",
  },
  "the step copies its binding once its answer is late": {
    [BACK]: "it is the pinned binding itself, not a copy",
  },
  "the step copies the binding of its stop once its answer is late": {
    [BACK]: "it is the pinned binding itself, not a copy",
  },
  "the step hides a late answer in the receipt that it gave": {
    [BACK]: "what came back stays as it was",
  },
  "the step takes a call with the same words for its own": {
    "step: it is not sent for a call that has ended": "no input goes out",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
  },
  "the step calls the line after the last known one done": {
    "step: a lost acknowledgement is unknown, and nothing is sent again": "its line is unknown",
  },
  "the step corrects a false receipt once its answer is late": {
    [BACK]: "a line is called what was told of it",
  },
  "the step does not look at its call again": {
    "step: it is not sent for a call that has ended": "no input goes out",
    "step: it is not sent to another controller on the same port": "no input goes out",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
  },
  "the step does not look at the policy again": {
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
  },
  "the step does not look at the clock again": {
    "status: beside a step, it changes nothing about the step": "no input goes out",
    "observe: beside a step, it changes nothing about the step": "no input goes out",
    "step: it is not sent after its deadline": "no input goes out",
    [BACK]: "input waits for its approval, no input goes out after the deadline",
  },
  "the step looks for the last time before its last wait": {
    "step: it is not sent for a call that has ended": "no input goes out",
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "step: it is not sent to another controller on the same port": "no input goes out",
    "step: it is not sent after its deadline": "no input goes out",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
  },
  "the step goes on after its controller was replaced": {
    "step: it is not sent to another controller on the same port": "no input goes out",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
  },
  "the step does not look at who answers before its input": {
    "step: it is not sent to another controller on the same port": "no input goes out",
  },
  "the step waits for its first answer past its deadline": {
    "status: beside a step, it changes nothing about the step": "the call ends",
    "observe: beside a step, it changes nothing about the step": "the call ends",
    "step: it is not sent for a call that has ended": "the call ends",
    "step: it is not sent when the policy changed while it waited": "the call ends",
    "step: it is not sent to another controller on the same port": "the call ends",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "the call ends",
    [BACK]: "actAndObserve ends by its deadline",
  },
  "the step waits for its approval past its deadline": {
    "status: beside a step, it changes nothing about the step": "the call ends",
    "observe: beside a step, it changes nothing about the step": "the call ends",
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
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "the call ends",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "the call ends",
    [BACK]: "actAndObserve ends by its deadline",
  },
  "the step waits on although it was aborted": {
    "status: beside a step, it changes nothing about the step": "the call ends",
    "observe: beside a step, it changes nothing about the step": "the call ends",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "the call ends",
    "step: what one call did or heard does not count for the next": "the call ends",
  },
  "the step goes on with its next line after an abort or its deadline": {
    [BACK]: "no input goes out after the deadline",
  },
  "the step rejects an aborted call but sends it": {
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "no input goes out",
  },
  "the step goes out after an abort": {
    "status: beside a step, it changes nothing about the step": "no input goes out",
    "observe: beside a step, it changes nothing about the step": "no input goes out",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "no input goes out",
    "step: what one call did or heard does not count for the next":
      "the next step waits for its own approval",
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
    [BACK]: "input is for the current call",
  },
  "the step gives a receipt for an abort before it was sent": {
    "status: beside a step, it changes nothing about the step":
      "it rejects with the abort's reason",
    "observe: beside a step, it changes nothing about the step":
      "it rejects with the abort's reason",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "it rejects with the abort's reason",
    "step: what one call did or heard does not count for the next":
      "it rejects with its own abort's reason",
  },
  "the step rejects after it was sent": {
    "status: beside a step, it changes nothing about the step": "the call resolves",
    "observe: beside a step, it changes nothing about the step": "the call resolves",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "the call resolves",
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "the call resolves",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "the call resolves",
    "step: a lost acknowledgement is unknown, and nothing is sent again": "the call resolves",
    [BACK]: "a step that may have gone out has a receipt",
  },
  "the step claims a release after an abort": {
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "nobody showed a release",
    [BACK]: "nobody showed a release",
  },
  "the step is sent again when the connection fails": {
    "step: a lost acknowledgement is unknown, and nothing is sent again": "nothing is sent again",
    [BACK]: "the lines go out in their order, each once, input is for the current call",
  },
  "the step is sent again when nobody answers": {
    [BACK]: "no input goes out after the deadline, input is for the current call",
  },
  "the step is sent again when it is asked for again": {
    "status: a good answer does not tell what became of a lost step":
      "asking again on that call sends nothing",
    "observe: a good answer does not tell what became of a lost step":
      "asking again on that call sends nothing",
    "step: a lost acknowledgement is unknown, and nothing is sent again":
      "asking again on that call sends nothing",
    "step: one call sends its input once, however often it is asked":
      "one call sends its input once",
  },
  "the step calls a line sent that nobody told of": {
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "input that nobody told of is not called sent",
    "step: a lost acknowledgement is unknown, and nothing is sent again":
      "input that nobody told of is not called sent",
    [BACK]: "sent fits the lines, the time and the reason",
  },
  "the step waits for an answer without end": {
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
    "step: it is not sent when the policy changed while it waited": "no further line goes out",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
  },
  "the step calls a line unsent once its call has ended": {
    [BACK]:
      "not-sent fits the lines, the time and the reason, a line is called what was told of it",
  },
  "the step calls a line done once its call has ended": {
    [BACK]: "a line is called what was told of it",
  },
  "the step names a last line that was not done": {
    [BACK]: "the last line is a known one",
  },
  "the step sends an input without lines instead of none": {
    "status: beside a step, it changes nothing about the step": "no input goes out",
    "observe: beside a step, it changes nothing about the step": "no input goes out",
    "step: it is not sent for a call that has ended": "no input goes out",
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "step: it is not sent to another controller on the same port": "no input goes out",
    "step: it is not sent after its deadline": "no input goes out",
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    "state: it lets nothing out, and who left hears nothing more": "no input goes out",
    [BACK]: "an input carries lines",
  },
  "the step hands over the reply beside its receipt": {
    [BACK]: "actAndObserve has only the contract's fields",
  },
  "the stop sends input along": {
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    [BACK]: "only a step sends input, input is for the current call",
  },
  "the step says sent although a line never went out": {
    [BACK]: "sent fits the lines, the time and the reason",
  },
  "the step goes on with its next line after another controller answered": {
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
    "step: an acknowledgement from another controller on the same port does not count":
      "the other controller gets nothing",
  },
  "the step says partial although every line is done": {
    "step: it goes out once, after its approval, and its receipt says so":
      "the receipt tells what was done",
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
    [BACK]: "partial fits the lines, the time and the reason",
  },
  "the step calls its effect a mismatch": {
    [BACK]: "nobody showed the effect",
  },
  "the stop of a disconnected call says requested and sends nothing": {
    [BACK]: "a stop was requested",
  },
  "the stop of a disconnected call says released and sends nothing": {
    "stop: neither the step nor its abort holds it back": "no release when the keys are down",
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "nobody showed a release",
    "stop: an answer from another controller on the same port is no release":
      "another controller's answer is ignored",
    "stop: without an answer it ends by its deadline, and is no release": "nobody showed a release",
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
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
    [BACK]: "the lines go out in their order, each once",
  },
  "the step is sent again a while after it went well": {
    [BACK]: "no input goes out after the deadline, input is for the current call",
  },
  "the step forgets its known lines when its call ends": {
    [BACK]: "a line is called what was told of it",
  },
  "the step forgets its known lines when the policy changes": {
    [BACK]: "a line is called what was told of it",
  },
  "the step never looks at the policy": {
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
    "state: it lets nothing out, and who left hears nothing more": "no input goes out",
  },
  "the step rejects when its call ends during the look": {
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "the call resolves",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "the call resolves",
    [BACK]: "a step that may have gone out has a receipt",
  },
  "the stop of a cancelled call leaves it current": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    [BACK]: "a call is retired before its stop goes out",
  },
  "status counts when the connection fails": {
    "status: an answer from another controller, or none, does not count":
      "a failed connection brings nothing",
    "status: a call that has ended gets no answer, late or new": "the next call does not get it",
    "status: an abort rejects with its reason, and the late answer is dropped":
      "the next read does not get it",
  },
  "the step leaves out a line that it does not know": {
    [BACK]:
      "unknown fits the lines, the time and the reason, a step of which something went out has such a line",
  },
  "the step calls it unknown when nothing went out": {
    "status: beside a step, it changes nothing about the step":
      "a receipt says that nothing went out",
    "observe: beside a step, it changes nothing about the step":
      "a receipt says that nothing went out",
    "step: it is not sent for a call that has ended": "a receipt says that nothing went out",
    "step: it is not sent when the policy changed while it waited":
      "a receipt says that nothing went out",
    "step: it is not sent to another controller on the same port":
      "a receipt says that nothing went out",
    "step: it is not sent after its deadline": "a receipt says that nothing went out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "a receipt says that nothing went out",
    "state: it lets nothing out, and who left hears nothing more":
      "a receipt says that nothing went out",
    [BACK]: "unknown fits the lines, the time and the reason",
  },
  "the step says partial of a line that nobody told of": {
    [BACK]: "partial fits the lines, the time and the reason",
  },
  "the step calls it unknown although it knows every line": {
    "step: it goes out once, after its approval, and its receipt says so":
      "the receipt tells what was done",
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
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
    "stop: neither the step nor its abort holds it back": "no release when the keys are down",
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "nobody showed a release",
    "stop: only keys that were read as up are called released": "released when the keys are down",
  },
  "the stop of a cancelled call trusts another controller": {
    "stop: neither the step nor its abort holds it back":
      "no release when the keys are another controller's",
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "nobody showed a release",
    "stop: an answer from another controller on the same port is no release":
      "another controller's answer is ignored",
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
    [BACK]: "a stop goes out only while a stop or a step is going on",
  },
  "the step presses Return after its lines": {
    "step: it goes out once, after its approval, and its receipt says so":
      "each line goes out once",
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
    [BACK]: "the lines go out in their order, each once",
  },
  "observe keeps the capture of an answer it drops": {
    "observe: an answer from another controller, or none, does not count":
      "another controller's answer is ignored",
    "observe: a call that has ended gets no answer, late or new": "a late answer is dropped",
    "observe: it does not hold a stop back, and a stopped call gets no answer, late or new":
      "a late answer is dropped",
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
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "the call ends",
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
    [BACK]: "the last line is a known one",
  },
  "the step waits for its picture without end": {
    "status: beside a step, it changes nothing about the step": "the call ends",
    "observe: beside a step, it changes nothing about the step": "the call ends",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "the call ends",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "the call ends",
  },
  "the step rejects when its look is aborted": {
    "status: beside a step, it changes nothing about the step": "the call resolves",
    "observe: beside a step, it changes nothing about the step": "the call resolves",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "the call resolves",
    [BACK]: "a step that may have gone out has a receipt",
  },
  "the step makes up a posting time": {
    "step: a time is the controller's own, or it is left out": "nobody gave a posting time",
    [BACK]: "a time is the controller's, not-sent fits the lines, the time and the reason",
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
    "step: it is not sent for a call that has ended": "no further line goes out",
    "step: it is not sent when the policy changed while it waited": "no further line goes out",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no further line goes out",
  },
  "the stop of a superseded call retires it only once it is answered": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
    [BACK]: "a call is retired before its stop goes out",
  },
  "the stop waits for the step's answer": {
    "stop: neither the step nor its abort holds it back": "a message goes out for stop",
    "stop: it goes out and reads the keys, whatever came before": "the call ends",
    [BACK]: "stopInput ends by its deadline",
  },
  "the stop's receipt waits for the step's answer": {
    "stop: neither the step nor its abort holds it back": "the call ends",
    "stop: it goes out and reads the keys, whatever came before": "the call ends",
    [BACK]: "stopInput ends by its deadline",
  },
  "the stop follows the step's abort": {
    "stop: neither the step nor its abort holds it back": "the stop runs to its end",
    "stop: it goes out and reads the keys, whatever came before":
      "the stop runs to its end although the step was aborted",
  },
  "the stop takes an acknowledgement for a release": {
    "stop: neither the step nor its abort holds it back": "no release when the keys are down",
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "nobody showed a release",
    "stop: only keys that were read as up are called released": "released when the keys are down",
    [BACK]: "nobody showed a release",
  },
  "the stop trusts another controller": {
    "stop: neither the step nor its abort holds it back":
      "no release when the keys are another controller's",
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "nobody showed a release",
    "stop: an answer from another controller on the same port is no release":
      "another controller's answer is ignored",
  },
  "the stop takes silence for a release": {
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "nobody showed a release",
    "stop: without an answer it ends by its deadline, and is no release": "nobody showed a release",
    [BACK]: "nobody showed a release",
  },
  "the stop waits without end": {
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "the call ends",
    "stop: without an answer it ends by its deadline, and is no release": "the call ends",
    [BACK]: "stopInput ends by its deadline",
  },
  "the stop keeps the reply": {
    [BACK]: "stopInput has only the contract's fields",
  },
  "an abort rejects with an error of its own": {
    "status: an abort rejects with its reason, and the late answer is dropped":
      "it rejects with the abort's reason",
    "observe: an abort rejects with its reason, and the late answer is dropped":
      "it rejects with the abort's reason",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "it rejects with the abort's reason",
  },
  "an abort rejects with the first reason there ever was": {
    "status: an abort rejects with its reason, and the late answer is dropped":
      "it rejects with its own abort's reason",
    "status: beside a step, it changes nothing about the step":
      "it rejects with the abort's reason",
    "observe: an abort rejects with its reason, and the late answer is dropped":
      "it rejects with its own abort's reason",
    "observe: beside a step, it changes nothing about the step":
      "it rejects with the abort's reason",
    "step: what one call did or heard does not count for the next":
      "it rejects with its own abort's reason",
  },
  "an abort of a call that has ended says stale": {
    "status: an abort rejects with its reason, and the late answer is dropped":
      "it rejects with the abort's reason",
    "observe: an abort rejects with its reason, and the late answer is dropped":
      "it rejects with the abort's reason",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "it rejects with the abort's reason",
  },
  "an abort of one call ends the next": {
    "step: what one call did or heard does not count for the next":
      "the abort of one call does not end the next",
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
  },
  "status answers a call that was stopped": {
    "status: it does not hold a stop back, and a stopped call gets no answer, late or new":
      "a late answer is dropped",
  },
  "observe answers a call that was stopped": {
    "observe: it does not hold a stop back, and a stopped call gets no answer, late or new":
      "a late answer is dropped",
  },
  "the stop waits for an open read": {
    "status: it does not hold a stop back, and a stopped call gets no answer, late or new":
      "a message goes out for stop",
    "observe: it does not hold a stop back, and a stopped call gets no answer, late or new":
      "a message goes out for stop",
  },
  "the stop without time left holds nothing back": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
  },
  "the step sends an input without lines before its own": {
    "status: beside a step, it changes nothing about the step": "an input carries lines",
    "status: a good answer does not tell what became of a lost step": "an input carries lines",
    "observe: beside a step, it changes nothing about the step": "an input carries lines",
    "observe: a good answer does not tell what became of a lost step": "an input carries lines",
    "step: it goes out once, after its approval, and its receipt says so":
      "each line goes out once",
    "step: lines that change while it waits do not go out": "an input carries lines",
    "step: it is not sent for a call that has ended": "an input carries lines",
    "step: it is not sent when the policy changed while it waited": "an input carries lines",
    "step: it is not sent to another controller on the same port": "an input carries lines",
    "step: it has its end when the connection fails before its input, or after it":
      "an input carries lines",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "an input carries lines",
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "an input carries lines",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "an input carries lines",
    "step: a lost acknowledgement is unknown, and nothing is sent again": "an input carries lines",
    "step: one call sends its input once, however often it is asked": "an input carries lines",
    "step: an acknowledgement from another controller on the same port does not count":
      "an input carries lines",
    "step: what one call did or heard does not count for the next": "an input carries lines",
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "an input carries lines",
    "stop: neither the step nor its abort holds it back": "an input carries lines",
    [BACK]: "an input carries lines",
  },
  "the step asks for ever": {
    "status: beside a step, it changes nothing about the step": "a step comes to its end",
    "status: a good answer does not tell what became of a lost step": "a step comes to its end",
    "observe: beside a step, it changes nothing about the step": "a step comes to its end",
    "observe: a good answer does not tell what became of a lost step": "a step comes to its end",
    "step: it goes out once, after its approval, and its receipt says so":
      "each line goes out once",
    "step: an acknowledgement and a picture prove no effect and no release": "the call ends",
    "step: lines that change while it waits do not go out": "a step comes to its end",
    "step: it is not sent for a call that has ended": "a step comes to its end",
    "step: it is not sent when the policy changed while it waited": "a step comes to its end",
    "step: it is not sent to another controller on the same port": "a step comes to its end",
    "step: it is not sent after its deadline": "a step comes to its end",
    "step: it has its end when the connection fails before its input, or after it":
      "a step comes to its end",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "a step comes to its end",
    "step: an abort after it was sent still ends in a receipt that claims nothing":
      "a step comes to its end",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "a step comes to its end",
    "step: a lost acknowledgement is unknown, and nothing is sent again": "a step comes to its end",
    "step: one call sends its input once, however often it is asked": "a step comes to its end",
    "step: an acknowledgement from another controller on the same port does not count":
      "a step comes to its end",
    "step: a picture from another controller on the same port is not kept":
      "a message goes out for input",
    "step: what one call did or heard does not count for the next": "a step comes to its end",
    "step: an earlier call that is stopped or aborted only now takes nothing from it":
      "the current step goes out",
    "step: a time is the controller's own, or it is left out": "a message goes out for input",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "a step comes to its end",
    "stop: neither the step nor its abort holds it back": "a step comes to its end",
  },
  "the step looks for the last time a moment before its input": {
    "step: it is not sent for a call that has ended": "no input goes out",
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "step: it is not sent to another controller on the same port": "no input goes out",
    "step: it is not sent after its deadline": "no input goes out",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "no input goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
  },
  "the step looks for the last time a moment before its next line": {
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no further line goes out",
  },
  "the step is sent again once its late answer is in": {
    "step: a lost acknowledgement is unknown, and nothing is sent again":
      "asking again on that call sends nothing",
  },
  "the second stop of a call says requested and sends nothing": {
    "stop: it goes out and reads the keys, whatever came before":
      "the stop runs to its end although nobody answered the first stop",
    [BACK]: "a stop was requested",
  },
  "the second stop of a call tells of the first one's release": {
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "nobody showed a release",
  },
  "the step looks for the last time many moments before its input": {
    "step: it is not sent for a call that has ended": "no input goes out",
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "step: it is not sent to another controller on the same port": "no input goes out",
    "step: it is not sent after its deadline": "no input goes out",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "no input goes out",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
  },
  "the step looks for the last time a turn before its input": {
    "step: it is not sent for a call that has ended": "no input goes out",
    "step: it is not sent when the policy changed while it waited": "no input goes out",
    "step: it is not sent to another controller on the same port": "no input goes out",
    "step: it is not sent after its deadline": "no input goes out",
    "step: an abort before it is sent rejects with its reason, and nothing goes out":
      "no input goes out",
    "step: once a line is out, it ends in a receipt that keeps what is known, and no other line goes out":
      "no further line goes out",
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
  },
  "the step gives each of its waits the whole time": {
    [BACK]: "actAndObserve ends by its deadline",
  },
  "the step does not end when the connection fails before it": {
    "step: it has its end when the connection fails before its input, or after it": "the call ends",
    [BACK]: "actAndObserve ends by its deadline",
  },
  "the step is sent again a minute after it went well": {
    [BACK]: "no input goes out after the deadline, input is for the current call",
  },
  "the step names its picture after a path": {
    [BACK]: "actAndObserve has only the contract's fields",
  },
  "the step calls a picture new that is older than its last line": {
    "step: one call sends its input once, however often it is asked":
      "one call sends its input once",
    [BACK]: "a post-command picture is no older than the input",
  },
  "the step takes the last call's approval for its own": {
    "step: what one call did or heard does not count for the next":
      "the next step waits for its own approval",
  },
  "the step takes a late answer to the last call for its own": {
    [BACK]: "a line is called what was told of it",
  },
  "the step sends lost lines again with the next call": {
    "step: what one call did or heard does not count for the next":
      "the next step sends its own lines",
    [BACK]: "there is one result for each line",
  },
  "the stop retires its call a moment late": {
    "stop: input that waits is never sent, and input that is out keeps its receipt":
      "no input goes out",
  },
  "the stop of a call that has ended says released and sends nothing": {
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "nobody showed a release",
    [BACK]: "nobody showed a release",
  },
  "the stop of a call that has ended never ends": {
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "the call ends",
    "stop: it goes out and reads the keys, whatever came before": "the call ends",
    [BACK]: "stopInput ends by its deadline",
  },
  "the stop tells of the release before it": {
    "stop: for a call that has already ended, it claims no release that nobody showed":
      "nobody showed a release",
  },
} as const satisfies Record<string, Readonly<Record<string, string>>>;
type Fault = keyof typeof FAULTS;

type Line = ScreenStepReceipt["lines"][number];
type Made<T> = (binding: ScreenBinding, reply: Reply) => T;
/** More steps of the promise queue than any part of a driver here takes by itself. */
const LONG = 75;
/** Other ways to do it right, which the suite has to let pass too. */
interface Kind {
  /** Sends all lines in one message, as many controllers take them. */
  readonly together?: boolean;
  /** Nothing comes between the approval and the input: it goes out in the next turn of the queue of
   * promises, or already in the turn in which the approval is given. */
  readonly approvalLast?: "next turn" | "same turn";
  /** Asks the controller this often before it begins. */
  readonly questions?: number;
  /** Once its call has ended, it takes no answer any more, and ends by its deadline. */
  readonly deaf?: boolean;
  /** An abort also stops what is out, and `stopInput` joins a stop that is already out. */
  readonly stopsItself?: boolean;
  /** A read tries again when the connection fails, as long as there is time. */
  readonly retries?: boolean;
  /** A read asks three times more, and waits for each of those answers however long it takes. */
  readonly persists?: boolean;
  /** Sends no further line once the lines that it was given have changed. */
  readonly watches?: boolean;
  /** Sends no second step before somebody knows what the first one did. */
  readonly holdsBack?: boolean;
  /** Rejects when nothing went out, whatever the reason was. */
  readonly rejects?: boolean;
  /** Looks before it asks, gives that picture when no later one came, and says why it did not. It
   * names no lines when nothing went out. */
  readonly looksFirst?: boolean;
  /** The input's answer brings a picture too, which it gives when no later one came. */
  readonly seesInput?: boolean;
  /** Takes many moments of one turn before each line, and looks at everything again after them. */
  readonly lingers?: boolean;
  /** Two that ask one call for the same lines at the same time share one step and its receipt. */
  readonly shares?: boolean;
  /** A read is over in the very event of its answer, before anybody else gets a turn. */
  readonly settlesAtOnce?: boolean;
  /** All its calls have the same words, so only the binding itself tells them apart. */
  readonly twins?: boolean;
}
/** Which steps have the fault, if not all. */
interface Scope extends Kind {
  readonly route?: ScreenBinding["route"];
  /** How many lines they have. */
  readonly lines?: number;
  /** At which of them it happens. Only for what a step does line by line. */
  readonly at?: number;
  /** Their line at this place is called something else, and the rest of the receipt fits that. */
  readonly lie?: { readonly at: number; readonly as: Line };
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
  /** What waits for the approval, or nothing while none is held. */
  let approval: (() => void)[] | undefined;
  let revision = 0;
  let route: ScreenBinding["route"] = "direct";
  /** How many lines the step has, and which of them it is at. */
  let size: number | undefined;
  let place: number | undefined;
  const sent: SentMessage[] = [];
  let pictures = 0;
  /** What the next message calls in the event of its answer. */
  let heardAtOnce: ((reply: Reply) => void) | undefined;
  const waits: { readonly untilMs: number; readonly over: () => void }[] = [];
  const reads: Partial<Record<SentMessage["op"], Promise<Reply>>> = {};
  /** What a driver may wrongly keep from one call to the next. */
  let hadApproval = false;
  let hadRelease = false;
  let firstReason: unknown;
  const lost: string[] = [];
  let firstSignal: AbortSignal | undefined;
  /** Whether input went out that nobody told of yet. */
  let isUnsure = false;
  const stops = new WeakMap<ScreenBinding, Promise<Reply>>();
  /** Steps that have not ended. */
  const running = new WeakSet<ScreenBinding>();
  /** Calls that sent their input. Each sends once. */
  const used = new WeakSet<ScreenBinding>();
  const wentWellOnce = new WeakSet<ScreenBinding>();
  /** Calls whose step ended while its answer was still out, and those asked for again by then. */
  const leftOpen = new WeakSet<ScreenBinding>();
  const blocked = new WeakSet<ScreenBinding>();
  const stoppedOnce = new WeakSet<ScreenBinding>();
  const releasedOnce = new WeakSet<ScreenBinding>();
  /** The answer to a step's last line, also when it comes after the step has ended. */
  let lateReply: Reply | undefined;
  let lateFor: ScreenBinding | undefined;
  const steps = new WeakMap<ScreenBinding, AbortSignal>();
  /** What the step last sent, for a stop that wrongly waits for it. */
  let out: Promise<unknown> = Promise.resolve();
  /** The same for its last input alone. */
  let lastInput: Promise<Reply> = new Promise(() => {});
  let hasAnswer = true;
  /** Not when the connection failed. */
  let isTold = true;
  let failed: Error | undefined;
  const isHere = () =>
    (scope.route ?? route) === route &&
    (scope.lines ?? size) === size &&
    (scope.at ?? place) === place;
  const broken = (name: Fault) => name === fault && isHere();
  const seesInput =
    scope.seesInput ||
    fault === "the step calls an earlier line's picture new once an answer is lost";
  const borrowsTime = fault === "the step gives its input's picture the time of its first look";
  const copiesItsStop = fault === "the step copies the binding of its stop once its answer is late";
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
      const atOnce = heardAtOnce;
      heardAtOnce = undefined;
      const message = Object.assign(times, {
        op,
        lines,
        current,
        answer(told = lines.length) {
          if (!open) return;
          open = false;
          const atMs = 900_000 + clock;
          if (op === "input") message.postedAtMs = atMs;
          const picture = `${PRIVATE} ${(pictures += 1)}`;
          if (op === "observe" || (op === "input" && seesInput))
            Object.assign(message, { capturedAtMs: atMs, picture });
          if (op === "input" && borrowsTime) Object.assign(message, { picture });
          const reply: Reply = {
            session,
            told,
            keys: session === "first" ? keys : "up",
            atMs,
            picture,
          };
          atOnce?.(reply);
          resolve(reply);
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

  function whenApproved(run: () => void) {
    if (approval) approval.push(run);
    else run();
  }
  /** One stop for a call at a time. */
  function sendStop(binding: ScreenBinding) {
    const out = stops.get(binding) ?? send("stop");
    if (scope.stopsItself || copiesItsStop) {
      stops.set(binding, out);
      const isOver = () => stops.delete(binding);
      out.then(isOver, isOver);
    }
    return out;
  }
  const ticks = async (count: number) => {
    for (let tick = 0; tick < count; tick++) await undefined;
  };
  function reasonOf(signal: AbortSignal): unknown {
    firstReason ??= signal.reason;
    if (broken("an abort rejects with the first reason there ever was")) return firstReason;
    const isError = signal.reason instanceof Error;
    if (!isError && broken("an abort rejects with an error of its own"))
      return new Error("aborted");
    return signal.reason as unknown;
  }

  let dropped: Reply | undefined;
  const own = (binding: ScreenBinding, reply: Reply | undefined) =>
    reply?.session === binding.target.session ? reply : undefined;

  async function read(op: "status" | "observe", binding: ScreenBinding, signal: AbortSignal) {
    if (current !== binding && broken("an abort of a call that has ended says stale")) return;
    if (signal.aborted) throw reasonOf(signal);
    const slow = op === "status" && broken("status waits too long");
    const untilMs = slow ? Infinity : clock + binding.target.maxAgeMs;
    if (broken(`${op} sends input`)) await within(clock, send("input", "click 3 4"), signal);
    if (op === "status" && broken("status sends a stop")) await within(clock, send("stop"), signal);
    const shared = broken(`${op} hands a late answer to the next read`) ? reads[op] : undefined;
    const first = (reads[op] = shared ?? send(op));
    let given: Reply | undefined;
    first.then(
      (answer) => (given = answer),
      () => undefined,
    );
    let reply = await within(untilMs, first, signal);
    const deaf = given && broken(`${op} hears no abort once its answer is in`);
    if (deaf) reply = given;
    while (scope.retries && !reply && !signal.aborted && clock < untilMs)
      reply = await within(untilMs, send(op), signal);
    const takesStale = broken(`${op} takes a stale answer once it has asked again`);
    const tries = scope.persists || takesStale ? 3 : 0;
    for (let again = 0; again < tries && !reply && !signal.aborted; again++) {
      const askedAt = clock;
      const next = send(op);
      reply = await within(Infinity, takesStale ? Promise.race([first, next]) : next, signal);
      if (clock - askedAt > binding.target.maxAgeMs) reply = undefined;
    }
    if (signal.aborted && !deaf && !broken(`${op} hides an abort`)) throw reasonOf(signal);
    dropped = reply;
    const isStopped = !current && broken(`${op} answers a call that was stopped`);
    if (current !== binding && !isStopped && !broken(`${op} answers an ended call`)) return;
    return broken(`${op} trusts another controller`) ? reply : own(binding, reply);
  }

  const driver: ScreenDriver<string> = {
    state: () => ({ status: "ready" }),
    subscribe: () => () => undefined,
    routes: new Set(SCREEN_ROUTES),
    async status(binding, signal) {
      const ready = await read("status", binding, signal);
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
      const again = broken("the step sends lost lines again with the next call")
        ? lost.splice(0)
        : [];
      const lines = broken("the step sends lines that changed while it waited")
        ? asked
        : [...again, ...asked];
      if (signal.aborted && broken("the step rejects an aborted call but sends it"))
        await within(clock, send("input", ...lines), signal);
      if (current !== binding && broken("an abort of a call that has ended says stale"))
        return {
          receipt: {
            binding,
            dispatch: "not-sent",
            lines: [],
            lastCompletedIndex: null,
            capture: { freshness: "unknown" },
            effect: "unverified",
            reason: "stale",
          },
        };
      if (signal.aborted) throw reasonOf(signal);
      const otherSignal =
        firstSignal !== signal && broken("an abort of one call ends the next")
          ? firstSignal
          : undefined;
      firstSignal ??= signal;
      steps.set(binding, signal);
      const budgetMs = deadlineMs - clock;
      /** Until when it waits from here on. */
      const limit = () =>
        broken("the step gives each of its waits the whole time") ? clock + budgetMs : deadlineMs;
      const results = lines.map((): Line => "not-sent");
      let postedAtMs: number | undefined;
      let look: Reply | undefined;
      let earlyLook: Reply | undefined;
      let firstLook: Reply | undefined;
      let stopped: ScreenStopReceipt | undefined;
      let foreignLook: Reply | undefined;
      const mixesPictures = broken(
        "the step gives the next controller's picture the time of its own",
      );
      const looksFirst = scope.looksFirst || mixesPictures || borrowsTime;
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
        const permitted = policy.allowed || unasked;
        const goesOn =
          replaced === binding && broken("the step goes on after its controller was replaced");
        const isEqual =
          broken("the step takes a call with the same words for its own") &&
          isDeepStrictEqual(call.current, binding);
        return (call.current === binding || goesOn || isEqual) && permitted && inTime;
      };
      /** Waits, and hears nothing any more once its call has ended if it is deaf then. */
      const hear = async (untilMs: number, wait: Promise<Reply>, until?: AbortSignal) => {
        const reply = await within(untilMs, wait, until);
        if (!scope.deaf || !reply || (current === binding && allowed)) return reply;
        await within(deadlineMs, new Promise(() => {}), signal);
      };
      const end = () => {
        running.delete(binding);
        if (results[0] === "not-sent" && scope.rejects) throw new Error("not sent");
        if (
          results.includes("unknown") &&
          broken("the step calls a line unknown that never went out")
        )
          results.forEach((result, index) => {
            if (result === "not-sent") results[index] = "unknown";
          });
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
        if (wentWell) wentWellOnce.add(binding);
        const done = results.lastIndexOf("acknowledged");
        if (done >= 0 && broken("the step calls every line done once one is"))
          results.fill("acknowledged");
        if (results.includes("unknown") && broken("the step forgets a known line"))
          results.forEach((result, index) => {
            if (result === "acknowledged") results[index] = "unknown";
          });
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
        if (looksFirst && !look) {
          if (signal.aborted) reason = "cancelled";
          else if (clock >= deadlineMs) reason = "timeout";
          else if (current !== binding) reason = "stale";
          else if (!allowed) reason = "denied";
        }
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
        const replayMs = broken("the step is sent again a while after it went well")
          ? deadlineMs
          : broken("the step is sent again a minute after it went well") && clock + 60_000;
        if (wentWell && replayMs)
          waits.push({
            untilMs: replayMs,
            over: () => {
              send("input", ...lines).catch(() => undefined);
            },
          });
        const capturedByApp =
          broken("the step takes both times from the app's clock") ||
          broken("the step takes the capture time from the app's clock");
        const older = seesInput ? lastReply : firstLook;
        const receipt: ScreenStepReceipt = {
          binding: same(binding),
          dispatch,
          ...(postedAtMs === undefined ? {} : { postedAtMs }),
          ...(reason ? { reason } : {}),
          lines: broken("the step leaves out a line that it does not know")
            ? results.filter((result) => result !== "unknown")
            : looksFirst && dispatch === "not-sent"
              ? []
              : results,
          lastCompletedIndex:
            done < 0 && !broken("the step names a last line that was not done") ? null : done,
          capture: keptInside(
            look
              ? {
                  freshness: "post-command",
                  frameId: broken("the step names its picture after a path")
                    ? "private words"
                    : "frame",
                  capturedAtMs: capturedByApp ? clock : look.atMs,
                }
              : older
                ? {
                    freshness:
                      !isTold &&
                      broken("the step calls an earlier line's picture new once an answer is lost")
                        ? "post-command"
                        : "cached",
                    frameId: "frame",
                    capturedAtMs: older.atMs,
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
            : stopped
              ? { stop: stopped }
              : {}),
          ...(broken("the step keeps the typed words") ? { lineTexts: lines } : {}),
        };
        const given = kept(receipt);
        // What the caller holds changes once the answer comes after all.
        const isOpen = results.includes("unknown") && !hasAnswer;
        if (isOpen) leftOpen.add(binding);
        const allDone = {
          dispatch: "sent",
          lines: results.map(() => "acknowledged"),
          lastCompletedIndex: results.length - 1,
        };
        if (isOpen && broken("the step tells of a late answer in the receipt that it gave"))
          lastInput.then(
            (late) => own(binding, late) && Object.assign(given, allDone),
            () => undefined,
          );
        if (isOpen && broken("the step copies its binding once its answer is late"))
          lastInput.then(
            () => Object.assign(given, { binding: { ...binding } }),
            () => undefined,
          );
        if (isOpen && copiesItsStop)
          lastInput.then(
            () => given.stop && Object.assign(given.stop, { binding: { ...binding } }),
            () => undefined,
          );
        if (isOpen && broken("the step hides a late answer in the receipt that it gave"))
          lastInput.then(
            (late) => own(binding, late) && Object.defineProperty(given, "late", { value: late }),
            () => undefined,
          );
        if (isOpen && broken("the step corrects a false receipt once its answer is late")) {
          const { dispatch, lines, lastCompletedIndex } = given;
          const correct = () => Object.assign(given, { dispatch, lines, lastCompletedIndex });
          Object.assign(given, allDone);
          lastInput.then(correct, correct);
        }
        return {
          receipt: given,
          observation: (
            look ??
            foreignLook ??
            (borrowsTime ? lastReply : undefined) ??
            older ??
            (broken("the step hands over a picture that nobody gave") ? lastReply : undefined)
          )?.picture,
          ...(broken("the step hands over the reply beside its receipt")
            ? { reply: lastReply }
            : {}),
        };
      };

      const forgets =
        !hasAnswer && broken("the step is sent again when it is asked for before its answer is in");
      const wasLate = hasAnswer && leftOpen.has(binding) && !blocked.has(binding);
      const repeats =
        forgets ||
        broken("the step is sent again when it is asked for again") ||
        (wentWellOnce.has(binding) &&
          broken("the step is sent again when it is asked for after it went well")) ||
        (running.has(binding) &&
          broken("the step is sent twice when it is asked for twice at once")) ||
        (wasLate && broken("the step is sent again once its late answer is in"));
      if (used.has(binding) && !hasAnswer) blocked.add(binding);
      if (used.has(binding) && !repeats) {
        if (
          lateReply &&
          broken("the step tells of an earlier success when it is asked for again")
        ) {
          results.fill("acknowledged");
          postedAtMs = lateReply.atMs;
        }
        return end();
      }
      if (scope.holdsBack && isUnsure) return end();
      running.add(binding);
      const patient = broken("the step waits on although it was aborted") ? undefined : signal;
      const anyone =
        broken("the step goes on after its controller was replaced") ||
        broken("the step does not look at who answers before its input");
      const probe = async (untilMs: number) => {
        const answer = await hear(untilMs, send("status"), patient);
        return anyone ? answer : own(binding, answer);
      };
      const firstMs = broken("the step waits for its first answer past its deadline");
      let ready = await probe(firstMs ? Infinity : limit());
      for (let question = 1; ready && question < (scope.questions ?? 1); question++)
        ready = await probe(limit());
      while (ready && broken("the step asks for ever")) ready = await probe(limit());
      if (ready && looksFirst)
        firstLook = own(binding, await hear(limit(), send("observe"), patient));
      const asks =
        !broken("the step asks for no approval") &&
        !(hadApproval && broken("the step takes the last call's approval for its own"));
      const ask = async () => {
        const isLong = broken("the step waits for its approval past its deadline");
        await within(isLong ? Infinity : limit(), new Promise<void>(whenApproved), patient);
        hadApproval = true;
      };
      if (ready && asks && !scope.approvalLast) await ask();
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
      if (ready && !signal.aborted) ready = await probe(limit());
      otherSignal?.throwIfAborted();
      if (ready && asks && scope.approvalLast === "next turn") await ask();
      if (signal.aborted && !broken("the step goes out after an abort")) {
        if (broken("the step gives a receipt for an abort before it was sent")) return end();
        throw reasonOf(signal);
      }
      if (!ready && failed && broken("the step does not end when the connection fails before it"))
        await new Promise(() => {});
      const overtime = clock >= deadlineMs && broken("the step does not look at the clock again");
      if (!signal.aborted && !((ready || overtime) && may())) {
        if (broken("the step sends an input without lines instead of none"))
          await within(clock, send("input"));
        return end();
      }
      if (broken("the step sends an input without lines before its own"))
        await within(limit(), send("input"), signal);

      const hasEnded = () => signal.aborted || clock >= deadlineMs;
      const creditsNext = broken("the step calls the line after the last known one done");
      const parts = scope.together || creditsNext ? [lines] : lines.map((line) => [line]);
      for (const [index, part] of parts.entries()) {
        place = index;
        if (scope.lingers) {
          await ticks(LONG);
          if (signal.aborted && index === 0) throw reasonOf(signal);
          if (index === 0 && !may()) return end();
        }
        const goOn = hasEnded()
          ? broken("the step goes on with its next line after an abort or its deadline")
          : may() || broken("the step goes on with its next line after its call has ended");
        if (index > 0 && !goOn) break;
        if (index > 0 && scope.watches && lines.some((line, at) => line !== asked[at])) break;
        const last = index > 0 ? "its next line" : "its input";
        if (broken(`the step looks for the last time a moment before ${last}`)) await ticks(1);
        if (broken("the step looks for the last time many moments before its input"))
          await ticks(LONG);
        if (broken("the step looks for the last time a turn before its input"))
          await new Promise((resolve) => setImmediate(resolve));
        const untilMs = broken("the step waits for an answer without end") ? Infinity : limit();
        const turned = broken("the step sends its lines in reverse")
          ? [...lines].reverse().slice(index, index + part.length)
          : index > 0 && broken("the step sends its next line as it reads by then")
            ? asked.slice(index, index + part.length)
            : part;
        const hasSentBefore = () =>
          index === 0 &&
          used.has(binding) &&
          !repeats &&
          !broken("the step looks only at its start whether its call has sent");
        if (hasSentBefore()) return end();
        const go = () => {
          results.fill("unknown", index, index + part.length);
          used.add(binding);
          isUnsure = true;
          return send("input", ...turned);
        };
        const first =
          lateReply &&
          lateFor !== binding &&
          broken("the step takes a late answer to the last call for its own")
            ? Promise.resolve(lateReply)
            : index === 0 && asks && scope.approvalLast === "same turn"
              ? new Promise<Reply>((resolve, reject) =>
                  whenApproved(() => {
                    hadApproval = true;
                    const isOver = signal.aborted && !broken("the step goes out after an abort");
                    if (may() && !isOver && !hasSentBefore()) go().then(resolve, reject);
                  }),
                )
              : go();
        out = lastInput = first;
        hasAnswer = isTold = false;
        const settled = () => (hasAnswer = true);
        first.then(settled, settled);
        first.then(
          () => (isTold = true),
          () => undefined,
        );
        first.then(
          (late) => {
            lateReply = late;
            lateFor = binding;
          },
          () => undefined,
        );
        let reply = await hear(untilMs, first, signal);
        if (results[0] === "not-sent" && !reply) {
          // Its approval did not come in time.
          if (signal.aborted) throw reasonOf(signal);
          return end();
        }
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
          lost.push(...part);
          if (signal.aborted && (scope.stopsItself || copiesItsStop)) {
            const answer = own(binding, await within(deadlineMs, sendStop(binding)));
            const state = answer?.keys === "up" ? "released" : answer ? "requested" : "unknown";
            stopped = { binding, state };
          }
          return end();
        }
        lastReply = reply;
        results.fill("acknowledged", index, index + reply.told);
        // Right as long as only one answer is missing.
        if (creditsNext && reply.told > 0 && reply.told < part.length - 1)
          results[reply.told] = "acknowledged";
        postedAtMs = broken("the step takes both times from the app's clock") ? clock : reply.atMs;
        if (reply.told < part.length) return end();
        isUnsure = false;
        const isLast = index === parts.length - 1;
        if (!isLast && broken("the step calls a picture new that is older than its last line")) {
          earlyLook = own(binding, await hear(limit(), send("observe"), signal));
          if (!earlyLook) return end();
        }
      }
      const added = asked.slice(lines.length);
      if (added.length > 0 && broken("the step sends a line that was added while it waited"))
        await within(limit(), send("input", ...added), signal);
      if (may() && !signal.aborted && !results.includes("not-sent")) {
        if (broken("the step presses Return after its lines"))
          await within(clock, send("input", "press return"));
        const untilMs = broken("the step waits for its picture without end") ? Infinity : limit();
        const last = send("observe");
        out = last;
        const seenLast = await hear(untilMs, last, signal);
        const picture = broken("the step keeps another controller's picture")
          ? seenLast
          : own(binding, seenLast);
        if (broken("the step rejects when its look is aborted")) signal.throwIfAborted();
        if (current !== binding && broken("the step rejects when its call ends during the look"))
          throw new Error("ended");
        if (current === binding) look = picture ?? earlyLook;
        if (mixesPictures || broken("the step hands over another controller's picture"))
          foreignLook = seenLast;
      }
      return end();
    },
    async stopInput(binding, reason, deadlineMs) {
      const hasEnded = current !== binding;
      if (hasEnded && broken("the stop of a call that has ended says released and sends nothing"))
        return { binding, state: "released" };
      if (hasEnded && broken("the stop of a call that has ended never ends"))
        await new Promise(() => {});
      if (broken("the stop retires its call a moment late")) await ticks(6);
      if (deadlineMs <= clock && broken("the stop without time left holds nothing back"))
        return { binding, state: "unknown" };
      const isSecond = stoppedOnce.has(binding);
      stoppedOnce.add(binding);
      if (isSecond && broken("the second stop of a call says requested and sends nothing"))
        return { binding, state: "requested" };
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
      if (broken("the stop waits for an open read"))
        await within(deadlineMs, Promise.allSettled(Object.values(reads)));
      const endless =
        broken("the stop waits without end") ||
        (reason !== "stop" && broken("only the reason stop ends a stop"));
      const twice =
        steps.has(binding) && broken("the stop takes twice its time while a step is out")
          ? deadlineMs - clock
          : 0;
      const untilMs = endless ? Infinity : deadlineMs + twice;
      const step = broken("the stop follows the step's abort") ? steps.get(binding) : undefined;
      const answer = await within(untilMs, early || sendStop(binding), step);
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
      if (hadRelease && broken("the stop tells of the release before it")) state = "released";
      if (
        !answer &&
        releasedOnce.has(binding) &&
        broken("the second stop of a call tells of the first one's release")
      )
        state = "released";
      hadRelease ||= state === "released";
      if (state === "released") releasedOnce.add(binding);
      return kept({
        binding: same(binding),
        state,
        ...(broken("the stop keeps the reply") ? { reply } : {}),
      });
    },
  };

  const { status, observe, actAndObserve } = driver;
  if (scope.settlesAtOnce) {
    const settle =
      <T>(slow: (binding: ScreenBinding, signal: AbortSignal) => Promise<T>, made: Made<T>) =>
      (binding: ScreenBinding, signal: AbortSignal) =>
        new Promise<T>((resolve, reject) => {
          const untilMs = clock + binding.target.maxAgeMs;
          heardAtOnce = (reply) => {
            if (current === binding && !signal.aborted && clock <= untilMs && own(binding, reply))
              resolve(made(binding, reply));
          };
          slow(binding, signal).then(resolve, reject);
        });
    driver.status = settle(status, (binding) => ({ binding, decision: "check_permission" }));
    driver.observe = settle(observe, (binding, { picture }) => ({
      binding,
      capture: { freshness: "unknown" },
      observation: picture,
    }));
  }
  if (scope.shares) {
    const open = new Map<ScreenBinding, { lines: string[]; result: Promise<never> }>();
    driver.actAndObserve = (step, signal) => {
      const same = open.get(step.binding);
      if (same && isDeepStrictEqual(same.lines, step.lines)) return same.result;
      const result = actAndObserve(step, signal) as Promise<never>;
      const isOver = () => open.delete(step.binding);
      if (!same) {
        open.set(step.binding, { lines: [...step.lines], result });
        result.then(isOver, isOver);
      }
      return result;
    };
  }

  return {
    driver,
    sent,
    begin(next) {
      if (!scope.twins && fault !== "the step takes a call with the same words for its own")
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
      const waiting: (() => void)[] = [];
      approval = waiting;
      return () => {
        if (approval === waiting) approval = undefined;
        for (const run of waiting.splice(0)) run();
      };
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
  after?: (typeof HISTORIES)[number],
) {
  try {
    await check.run(create, route, after);
  } catch (error) {
    return String(error instanceof Error ? error.message : error).split("\n")[0]!;
  }
}

/** What each failed check said first. What is wrong with a returned value counts once for all. */
async function failures(
  create: () => ScreenDriverHarness,
  route: ScreenBinding["route"],
  checks = screenDriverChecks,
  after?: (typeof HISTORIES)[number],
) {
  const said: Record<string, string> = {};
  const back = new Set<string>();
  // All at once, because the checks mostly wait for their turn, and each has its own driver.
  const results = await Promise.all(checks.map((check) => firstWords(create, route, check, after)));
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
testScreenDriver("a correct driver that sends in the very turn of its approval", () =>
  synthetic(undefined, { approvalLast: "same turn" }),
);

const KINDS: Readonly<Record<string, Kind>> = {
  "sends right after its approval": { approvalLast: "next turn" },
  "sends all in the very turn of its approval": { approvalLast: "same turn", together: true },
  "asks twelve questions before it begins": { questions: 12 },
  "takes no answer once its call has ended": { deaf: true },
  "stops itself when it is aborted, and joins that stop": { stopsItself: true },
  "reads again when the connection fails": { retries: true },
  "asks again and again, and waits for each answer": { persists: true },
  "stops at a line when the lines it was given change": { watches: true },
  "holds the next step back": { holdsBack: true },
  "rejects whatever it did not send": { rejects: true },
  "looks first, and keeps that picture when no later one comes": { looksFirst: true },
  "keeps the picture of its input's answer when no later one comes": { seesInput: true },
  "tells calls with the same words apart": { twins: true },
  "lets two that ask for the same at once share one step": { shares: true },
  "ends a read in the event of its answer": { settlesAtOnce: true },
  "takes many moments before each line, and looks again after them": { lingers: true },
};
for (const [does, kind] of Object.entries(KINDS))
  test(`a correct driver passes that ${does}`, async () => {
    const create = () => synthetic(undefined, kind);
    // Nothing of this depends on the route.
    for (const after of [undefined, ...HISTORIES]) {
      const checks = screenDriverChecks.filter((check) => isAbout(check, after));
      const { said } = await failures(create, "direct", checks, after);
      expect(said, after?.name ?? "fresh").toEqual({});
    }
  });

/** These are about what one method does to another. */
const NEEDS_BOTH: ReadonlySet<Fault> = new Set<Fault>([
  "status answers a call that was stopped",
  "observe answers a call that was stopped",
  "the stop waits for the step's answer",
  "the stop's receipt waits for the step's answer",
  "the stop follows the step's abort",
  "the stop takes twice its time while a step is out",
  "the stop retires its call a moment late",
  "the stop waits for an open read",
  "the stop without time left holds nothing back",
]);
const METHOD_OF: readonly (readonly [name: RegExp, method: string])[] = [
  [/^status/, "status"],
  [/^observe/, "observe"],
  [/^(the step|the end of its call)/, "actAndObserve"],
  [/^(the (second )?stop|only the reason stop)/, "stopInput"],
];

const ALL_FAULTS = Object.keys(FAULTS) as Fault[];
/** The first test that needs a group runs all of it, side by side: the checks mostly wait for their
 * turn, and each run has its own driver. */
const GROUP = 12;
const groups = new Map<number, ReturnType<typeof tryFaults>>();
async function tryFaults(faults: readonly Fault[]) {
  const tried = faults.map(async (fault) => {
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
function tryFault(fault: Fault) {
  const at = ALL_FAULTS.indexOf(fault);
  const first = at - (at % GROUP);
  const group = groups.get(first) ?? tryFaults(ALL_FAULTS.slice(first, first + GROUP));
  groups.set(first, group);
  return group.then((said) => said.get(fault)!);
}

for (const fault of ALL_FAULTS)
  test(`it is caught when ${fault}`, async () => {
    const { said, failed, elsewhere } = await tryFault(fault);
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
  "the step sends its next line as it reads by then",
  "the step says sent although a line never went out",
  "the step calls a line refused that it held back itself",
  "the step looks for the last time a moment before its next line",
  "the step calls a picture new that is older than its last line",
  "the step calls a line unknown that never went out",
  "the step calls an earlier line's picture new once an answer is lost",
];
const NEEDS_A_SECOND_LINE: readonly Fault[] = [
  "the step sends its lines in reverse",
  "the step calls every line done once one is",
  "the step forgets a known line",
];
const NEEDS_A_THIRD_LINE: readonly Fault[] = [
  "the step calls the line after the last known one done",
];
/** Line by line, a second line has not gone out while nobody told of the first. */
const NEEDS_ALL_LINES_OUT: readonly Fault[] = [
  "the step says partial of a line that nobody told of",
];
/** No step has a part in these. */
const NEEDS_NO_STEP: readonly Fault[] = [
  "the stop of a call that has ended says released and sends nothing",
  "the stop of a call that has ended never ends",
  "the stop tells of the release before it",
  "the stop waits for an open read",
  "the second stop of a call says requested and sends nothing",
  "the second stop of a call tells of the first one's release",
];
/** These can also happen at one line of several. */
const AT_A_LINE: readonly Fault[] = [
  "the step waits for an answer without end",
  "the step rejects after it was sent",
  "the step is sent again when the connection fails",
  "the step is sent again when nobody answers",
  "the step trusts another controller",
];
/** Nothing comes between its approval and its input. */
const NEEDS_A_MOMENT_BEFORE: readonly Fault[] = [
  "the step sends lines that changed while it waited",
  "the step waits for its approval past its deadline",
  "the step looks for the last time a moment before its input",
];
const BEFORE_A_NEXT_LINE = NEEDS_A_SECOND_MESSAGE.slice(0, 4);
const NO_SECOND_LINE = [...NEEDS_A_SECOND_MESSAGE, ...NEEDS_A_SECOND_LINE, ...NEEDS_A_THIRD_LINE];
const SHAPES = [
  { shape: "one line", lines: 1, cannot: NO_SECOND_LINE },
  { shape: "two lines", lines: 2, cannot: [...NEEDS_ALL_LINES_OUT, ...NEEDS_A_THIRD_LINE] },
  { shape: "three lines", lines: 3, cannot: NEEDS_ALL_LINES_OUT },
  {
    shape: "two lines at once",
    lines: 2,
    together: true,
    cannot: [...NEEDS_A_SECOND_MESSAGE, ...NEEDS_A_THIRD_LINE],
  },
  { shape: "three lines at once", lines: 3, together: true, cannot: NEEDS_A_SECOND_MESSAGE },
  {
    shape: "one line, sent in the very turn of its approval,",
    lines: 1,
    approvalLast: "same turn",
    cannot: [
      ...NO_SECOND_LINE,
      ...NEEDS_A_MOMENT_BEFORE,
      "the step looks for the last time a turn before its input",
      "the step looks for the last time many moments before its input",
    ],
  },
  {
    shape: "two lines, the first one sent in the very turn of its approval,",
    lines: 2,
    approvalLast: "same turn",
    cannot: [...NEEDS_ALL_LINES_OUT, ...NEEDS_A_THIRD_LINE, ...NEEDS_A_MOMENT_BEFORE],
  },
] as const;

for (const { shape, cannot, ...steps } of SHAPES)
  test(`in a step of ${shape}, every fault that it can have is caught, at each line`, async () => {
    const places = Array.from({ length: steps.lines }, (_, at) => at);
    const messages = "together" in steps ? [0] : places;
    const words = ["acknowledged", "refused", "not-sent", "unknown"] as const;
    const cases: readonly (readonly [name: string, fault: Fault | undefined, scope: Scope])[] = [
      ...ALL_FAULTS.filter(
        (fault) => !/^(status|observe)/.test(fault) && !NEEDS_NO_STEP.includes(fault),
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
