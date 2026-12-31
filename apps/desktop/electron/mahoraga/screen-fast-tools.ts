import { parseScreenCommandLine } from "../../contracts/screen-command";
import { setTimeout as delay } from "node:timers/promises";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { notRunReason, wasHeldBack } from "../../contracts/held-step";
import {
  foundFreefallStopped,
  matchesScreenReply,
  screenOutcomeOf,
  screenReplyWords,
  type FastScreenDetails,
} from "../../contracts/screen-outcome";
import {
  freefallToolName,
  onlyPoints,
  SCREEN_DO,
  SCREEN_TASK,
  screenModeOf,
} from "../../contracts/screen-tools";
import { confirmedAct, matchesActForPicture } from "./return-guard";
import { documentShortcut } from "./screen-keys";
import { withPacingWaits } from "./screen-pacing";
import { screenModeFromResult } from "./surface";

export const POLL_MS = 300;
/**
 * Freefall answers a look with its newest picture, and takes one about every 250 ms. On a real Mac
 * (`scripts/freefall-lab`) half the looks after 200 ms were from before the step, and none after 350.
 */
export const POST_ACT_SETTLE_MS = 350;
// One capture interval plus 50 ms of margin. A 620 ms transition can outlast the first look.
const RECHECK_AFTER_MS = 300;
const RECHECK_READ_MS = 500; // after the wait
/** Right after typing, or right before it, Freefall may lose a key press and still answer ok. */
export const KEY_PACE_MS = 100;
/** Freefall 0.4 counts every line, including the waits added below. */
export const MAX_ACT_LINES = 12;
const MAX_POLLS = 200;
const DEFAULT_SECONDS = 60;
const MAX_SECONDS = 300;
const STOP_MS = 5_000;

type Outcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;
type Content = Outcome["result"]["content"];
type FastResult = AgentToolResult<FastScreenDetails>;

const DO_INPUT = Type.Object({
  lines: Type.Array(Type.String(), {
    description: `Freefall command lines, run in order. At most ${MAX_ACT_LINES} lines including a wait added between type and press in either order. Put a step that deletes, publishes, sends or pays in a call of its own. Leave empty to only look.`,
  }),
});

const TASK_INPUT = Type.Object({
  text: Type.String({ description: "The whole job, in plain words." }),
  seconds: Type.Optional(
    Type.Number({
      description: `Time limit. Default ${DEFAULT_SECONDS}, at most ${MAX_SECONDS}. The task is stopped when it passes.`,
    }),
  ),
});

export function pollEvery(seconds: number): number {
  return Math.max(POLL_MS, (seconds * 1_000) / MAX_POLLS);
}

const textPart = (text: string): Content[number] => ({ type: "text", text });

function textOf(content: Content): string {
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function replyField(content: Content, name: string): unknown {
  try {
    const reply: unknown = JSON.parse(textOf(content));
    return typeof reply === "object" && reply !== null
      ? (reply as Readonly<Record<string, unknown>>)[name]
      : undefined;
  } catch {
    return undefined;
  }
}

function withLook(
  step: Outcome,
  replies: Content,
  look: Outcome | undefined,
  outcome?: string,
): FastResult {
  const ran = screenModeOf(step.result);
  const seen = look && !look.isError ? screenModeFromResult(look.result.content) : undefined;
  const mode = seen === undefined || seen === ran ? ran : undefined;
  return {
    content: [
      ...replies,
      ...(look?.isError ? [textPart("There is no fresh picture:")] : []),
      ...(look?.result.content ?? []),
    ],
    details: {
      step: { status: step.isError ? "error" : "success", replies: replies.length },
      ...(typeof mode === "string" ? { screenMode: mode, modeConfirmed: seen === mode } : {}),
      ...(outcome === undefined ? {} : { outcome }),
    },
  };
}

/** The lines with a short wait wherever typing and a key press follow each other. */
export function paceLines(lines: readonly string[]): readonly string[] {
  let before: string | undefined;
  return lines.flatMap((line) => {
    const { verb } = parseScreenCommandLine(line);
    const wait = (before === "type" && verb === "press") || (before === "press" && verb === "type");
    before = verb;
    return wait ? [`wait ${KEY_PACE_MS}`, line] : [line];
  });
}

/** Hide an inserted wait only on plain success or in a fully simulated batch. */
function repliesTo(lines: readonly string[], paced: readonly string[], replies: Content) {
  if (lines.length === paced.length) return { content: replies, unexpectedWait: false };
  const simulated =
    replies.length === paced.length &&
    replies.every(
      (part, index) =>
        part.type === "text" && matchesScreenReply(paced[index], part.text, "simulated"),
    );
  let asked = 0;
  let unexpectedWait = false;
  const content = replies.filter((part, index) => {
    const line = paced[index];
    if (line === lines[asked]) {
      asked += 1;
      return true;
    }
    if (!line || part.type !== "text") return true;
    if (part.text === `${line} (ok)` || simulated) return false;
    // A simulated reply in this slot can also name a different wait.
    if (part.text.startsWith(`${line} (`) || screenReplyWords({ content: [part] }) === "simulated")
      unexpectedWait = true;
    return true;
  });
  return { content, unexpectedWait };
}

const NOT_LOOKED = "There is no fresh picture: Mahoraga did not look after this step.";

/** For a step that failed, was held back or found Freefall stopped. */
function withoutLook(step: Outcome, avoidLook = false): FastResult {
  const { content, details } = withLook(step, step.result.content, undefined);
  const note = avoidLook
    ? NOT_LOOKED
    : `${NOT_LOOKED} To see the screen, call ${SCREEN_DO} with no lines.`;
  return { content: [...content, textPart(note)], details };
}

/** Reject the whole batch. Splitting it could send inputs after a refusal or a screen change. */
export function batchRefusal(count: number): string | undefined {
  return count > MAX_ACT_LINES
    ? notRunReason(
        "screen",
        `the batch has ${count} lines including waits. Freefall accepts at most ${MAX_ACT_LINES}. No input was sent and none ran. Plan a shorter batch and check its result before continuing.`,
      )
    : undefined;
}

/**
 * Both pinned controllers echo this refusal before posting the edit. Require one plain
 * quoted type line and its entire reply. A denied release, for example, can still send input.
 */
export function deniedBeforeTyping(lines: readonly string[], replies: Content): boolean {
  const [line] = lines;
  const [reply] = replies;
  return (
    lines.length === 1 &&
    line !== undefined &&
    /^type "[^"\\\p{C}\p{Zl}\p{Zp}]+"$/u.test(line) &&
    replies.length === 1 &&
    reply?.type === "text" &&
    reply.text === `${line} (denied: the focused element is unknown (not confirmed))`
  );
}

/** Same coordinate prefix for replay and delayed pictures. Freefall discards
 * empty tokens even before X, as in "click,10,20". Never use this as a receipt. */
export function coordinatePair(args: string) {
  return /^\(?[\p{White_Space}\u001c-\u001f,]*([+-]?\p{Nd}+(?:\.\p{Nd}+)?)[\p{White_Space}\u001c-\u001f,]+([+-]?\p{Nd}+(?:\.\p{Nd}+)?)(?=$|[\p{White_Space}\u001c-\u001f,;)#])/u.exec(
    args,
  );
}

/** A burst of clicks or New Document can leave an intermediate frame in the cache. */
function needsLaterLook(lines: readonly string[]): boolean {
  const commands = lines.map(parseScreenCommandLine);
  if (commands.some((command) => documentShortcut(command) === "cmd+n")) return true;
  return (
    commands.length > 1 &&
    commands.every(
      ({ verb, args }) =>
        // Freefall requires coordinates for a double click. An element id presses once.
        (verb === "click" &&
          /^#\p{Nd}+(?:[\p{White_Space}\u001c-\u001f]+(?:left|right))?$/iu.test(args)) ||
        ((verb === "click" || verb === "double") && coordinatePair(args) !== null),
    )
  );
}

function driveFrame(look: Outcome): number | undefined {
  const { content } = look.result;
  if (look.isError || content.length !== 2 || screenModeFromResult(content) !== "drive") return;
  if (
    !content.some(
      (part) =>
        part.type === "image" && typeof part.data === "string" && part.data.trim().length > 0,
    )
  )
    return;
  const label = replyField(content, "label");
  if (label !== undefined && label !== "Listening" && label !== "Idle") return;
  const seq = replyField(content, "seq");
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined;
}

/** Pi normalizes images between tool_result and executeTool returning. Only count that
 * time for the same nested observation, with its original content, in this Pi session. */
function observationTimes(pi: ExtensionAPI) {
  const times = new WeakMap<
    Content,
    { id: string; at: number; text: string; data: string; mime: string }
  >();
  pi.on("tool_result", ({ toolName, parentToolCallId, toolCallId, content, isError }) => {
    if (isError || !parentToolCallId || !toolCallId || toolName !== freefallToolName("observe"))
      return;
    const [text, picture] = content;
    if (content.length === 2 && text?.type === "text" && picture?.type === "image") {
      times.set(content, {
        id: toolCallId,
        at: performance.now(),
        text: text.text,
        data: picture.data,
        mime: picture.mimeType,
      });
    }
  });
  return ({ toolCall, result: { content } }: Outcome, started: number) => {
    const saved = times.get(content);
    times.delete(content);
    const [text, picture] = content;
    if (
      saved &&
      saved.at > started &&
      saved.id === toolCall?.id &&
      toolCall.name === freefallToolName("observe") &&
      text?.type === "text" &&
      text.text === saved.text &&
      picture?.type === "image" &&
      picture.data === saved.data &&
      picture.mimeType === saved.mime
    )
      return saved.at;
    return undefined;
  };
}

export async function runLines(
  { lines }: Static<typeof DO_INPUT>,
  signal: AbortSignal | undefined,
  ctx: Pick<ExtensionToolContext, "executeTool">,
  settleMs = POST_ACT_SETTLE_MS,
  receivedAt?: ReturnType<typeof observationTimes>,
): Promise<FastResult> {
  const look = (until = signal) =>
    ctx.executeTool(freefallToolName("observe"), {}, until ? { signal: until } : {});
  if (lines.length === 0) {
    const seen = await look();
    return withLook(seen, seen.result.content, undefined);
  }
  const act = freefallToolName("act");
  const paced = paceLines(lines);
  const refusal = batchRefusal(paced.length);
  if (refusal) {
    return {
      content: [textPart(refusal)],
      details: { step: { status: "error", replies: 1 } },
    };
  }
  const done = await withPacingWaits(lines, paced, () =>
    ctx.executeTool(act, { lines: paced }, signal ? { signal } : {}),
  );
  // A step that was held back is an error too.
  if (done.isError) return withoutLook(done);
  const { content, unexpectedWait } = repliesTo(lines, paced, done.result.content);
  const acted = { ...done, result: { ...done.result, content } };
  const reply = {
    toolName: act,
    input: { lines },
    output: acted.result,
    status: "success",
  } as const;
  if (foundFreefallStopped(reply)) return withoutLook(acted, true);
  if (unexpectedWait) {
    // A simulated wait, for example, cannot stand in for a missing key press.
    const outcome = screenOutcomeOf(reply);
    if (outcome === "ran" || outcome === "practised") {
      content.push(textPart("An unexpected wait reply leaves the requested input unconfirmed."));
    }
    return withoutLook(acted, true);
  }
  const mode = screenModeOf(acted.result);
  const refused = mode === "drive" && deniedBeforeTyping(lines, done.result.content);
  if (!onlyPoints({ lines }) && !refused) {
    await delay(settleMs, undefined, signal ? { signal } : {}).catch(() => undefined);
  }
  const started = performance.now();
  const first = signal?.aborted ? undefined : await look();
  if (!needsLaterLook(lines)) return withLook(acted, content, first);

  // Keep the actual replies once. The extra line records that the effect is unclear, including
  // when the delegated model says "Done". Both observations remain in the thread as child steps.
  const warning = textPart(
    "The change on screen is unverified. Do not repeat the input or act on an earlier picture.",
  );
  const unverified = () => withLook(acted, [...content, warning], undefined);
  if (mode === "background") {
    // Background can send real input. A matching look is necessary, but
    // the same ordered receipts as in Drive must also match below.
    if (!first || first.isError || screenModeFromResult(first.result.content) !== mode)
      return unverified();
  } else if (mode !== undefined && mode !== "drive") {
    // Even matching looks before and after cannot prove Guide or dry-run
    // stayed selected during dispatch. Require ordered non-acting receipts,
    // including any pacing waits.
    const receipt = { content: done.result.content, isError: done.isError };
    const nonActing =
      (mode === "guide" || mode === "dry-run") &&
      confirmedAct(paced, receipt, mode) &&
      !confirmedAct(paced, receipt);
    return nonActing ? withLook(acted, content, first) : unverified();
  }
  // A truncated batch may read as "partly" even when New Document was
  // delivered. Do not expose the cached frame or hide a missing receipt
  // behind a successful automatic wait.
  const outcome = screenOutcomeOf(reply);
  if (
    content.length !== lines.length ||
    (outcome !== "ran" && outcome !== "stopped" && outcome !== "partly") ||
    !matchesActForPicture(paced, done.result.content, outcome)
  )
    return unverified();
  if (outcome === "partly") {
    // A later refusal cannot undo New or the clicks that already ran. Keep
    // the warning outside the receipt count so the partial result survives.
    const partial = withLook(acted, content, undefined);
    partial.content.push(warning);
    return partial;
  }
  if (outcome === "stopped" || mode === "background") return withLook(acted, content, first);
  if (!first) return unverified();
  const seq = driveFrame(first);
  if (mode !== "drive" || seq === undefined || signal?.aborted) return unverified();

  // Cancel through Pi so even a timed-out look completes its hooks and cannot update mode later.
  const receipt = receivedAt?.(first, started);
  const now = performance.now();
  const due = (receipt ?? now) + RECHECK_AFTER_MS;
  const remaining = () => Math.ceil(due - performance.now());
  const budget = Math.max(0, Math.floor(due - now)) + RECHECK_READ_MS;
  const deadline = now + budget;
  const limit = AbortSignal.timeout(budget);
  const until = signal ? AbortSignal.any([signal, limit]) : limit;
  // A busy event loop can resume a wait or deliver a frame before running the timeout callback.
  const expired = () => until.aborted || performance.now() >= deadline;
  // Timers can fire a fraction early. Never ask for the next frame before the deadline.
  for (let ms = remaining(); ms > 0 && !until.aborted; ms = remaining()) {
    await delay(ms, undefined, { signal: until }).catch(() => undefined);
  }
  if (expired()) return unverified();
  const second = await look(until);
  const next = driveFrame(second);
  if (expired() || next === undefined || next <= seq) return unverified();
  const result = withLook(acted, content, second);
  result.content.push(
    textPart(
      "This later picture may still lag. Check the result and focus. Do not repeat uncertain input.",
    ),
  );
  return result;
}

async function followTask(
  id: unknown,
  seconds: number,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
): Promise<{ readonly status?: Content; readonly outcome?: string; readonly problem?: string }> {
  if (typeof id !== "number") {
    return { problem: "The task could not be followed: Freefall gave no task id." };
  }
  // Node requires whole milliseconds, even when 1.001 seconds scales to 1000.9999999999999.
  const limit = AbortSignal.timeout(Math.round(seconds * 1_000));
  const ended = signal ? AbortSignal.any([signal, limit]) : limit;
  let status: Content | undefined;
  while (!ended.aborted) {
    await delay(pollEvery(seconds), undefined, { signal: ended }).catch(() => undefined);
    if (ended.aborted) break;
    const checked = await ctx.executeTool(
      freefallToolName("task_status"),
      { id },
      { signal: ended },
    );
    if (checked.isError) {
      if (ended.aborted) break;
      const problem = `The task could not be followed: ${textOf(checked.result.content)}.`;
      return { ...(status ? { status } : {}), problem };
    }
    status = checked.result.content;
    const outcome = replyField(status, "outcome");
    if (typeof outcome === "string") return { status, outcome };
  }
  return {
    ...(status ? { status } : {}),
    problem: signal?.aborted
      ? "This run was stopped before the task finished."
      : `The task did not finish within ${seconds} s.`,
  };
}

async function stopTask(ctx: ExtensionToolContext): Promise<string> {
  const stopped = await ctx.executeTool(
    freefallToolName("stop"),
    {},
    { signal: AbortSignal.timeout(STOP_MS) },
  );
  return stopped.isError
    ? `Freefall could not be told to stop it: ${textOf(stopped.result.content)}`
    : "Freefall was told to stop it.";
}

async function runTask(
  { text, seconds = DEFAULT_SECONDS }: Static<typeof TASK_INPUT>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
): Promise<FastResult> {
  const look = async () =>
    signal?.aborted ? undefined : await ctx.executeTool(freefallToolName("observe"), {});
  const started = await ctx.executeTool(freefallToolName("run_task"), { text });
  const reply = started.result.content;
  if (started.isError) {
    if (signal?.aborted && !wasHeldBack(started.result)) await stopTask(ctx);
    return withoutLook(started);
  }
  const { status, outcome, problem } = await followTask(
    replyField(reply, "task_id"),
    Math.min(MAX_SECONDS, Math.max(1, seconds)),
    signal,
    ctx,
  );
  const replies = [
    ...(problem === undefined ? [] : [textPart(`${problem} ${await stopTask(ctx)}`)]),
    ...(status ?? reply),
  ];
  return withLook(started, replies, await look(), outcome ?? "unfinished");
}

const PICTURE_NOTE =
  "Freefall's latest picture may be cached and lag behind the action. If it surprises you, take a read-only look with screen_do and no lines before further input. Never replay uncertain input or look again after a stop.";

const screenTask: ToolDefinition<typeof TASK_INPUT, FastScreenDetails> = {
  name: SCREEN_TASK,
  label: "Run a screen task",
  description: `Hand a job of several steps to Freefall and wait for it to end. Returns its state, outcome, notes and picture when available. ${PICTURE_NOTE}`,
  parameters: TASK_INPUT,
  execute: (_id, params, signal, _onUpdate, ctx) => runTask(params, signal, ctx),
};

export function fastScreenTools(pi: ExtensionAPI) {
  const receivedAt = observationTimes(pi);
  const run = (
    params: Static<typeof DO_INPUT>,
    signal: AbortSignal | undefined,
    ctx: Pick<ExtensionToolContext, "executeTool">,
  ) => runLines(params, signal, ctx, POST_ACT_SETTLE_MS, receivedAt);
  const screenDo: ToolDefinition<typeof DO_INPUT, FastScreenDetails> = {
    name: SCREEN_DO,
    label: "Do on screen",
    description: `Run Freefall command lines on this Mac's screen. Returns the replies and, when available, the mode and picture. ${PICTURE_NOTE}`,
    parameters: DO_INPUT,
    execute: (_id, params, signal, _onUpdate, ctx) => run(params, signal, ctx),
  };

  let offered = false;
  const offer = (reachable: boolean) => {
    if (reachable === offered) return;
    offered = reachable;
    const exposure = reachable ? "model-only" : "hidden";
    pi.registerTool({ ...screenDo, exposure });
    pi.registerTool({ ...screenTask, exposure });
  };
  return { offer, run, screenDo };
}
