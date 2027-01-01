import { type BuiltInResult, builtInReply } from "./built-in-screen-reply";
import { parseScreenCommandLine } from "./screen-command";
import { wasHeldBack } from "./held-step";
import { builtInScreenTool } from "./screen-driver-tools";
import {
  freefallToolName,
  isFastScreenTool,
  onlyPoints,
  SCREEN_TASK,
  SCREEN_WORK,
  screenModeEffect,
  screenModeOf,
  screenToolName,
} from "./screen-tools";
import type { TimelineToolCall } from "./timeline-types";

type Step = Pick<TimelineToolCall, "toolName" | "input"> &
  Partial<Pick<TimelineToolCall, "output" | "status">>;

export type ScreenOutcome = "ran" | "practised" | "partly" | "stopped" | "failed" | "unclear";

export interface FastScreenDetails {
  readonly step: { readonly status: "success" | "error"; readonly replies: number };
  readonly screenMode?: string;
  /** Whether the look right after the step named the same mode. */
  readonly modeConfirmed?: boolean;
  readonly outcome?: string;
}

export interface ScreenWorkDetails {
  readonly screenWork: { readonly model: string; readonly outcome: ScreenOutcome };
}

const NOT_RUN = /^(denied|refused|skipped|not drawn|not run|not pressed):/;
// Other errors, such as a lost acknowledgement, can follow input that was already sent.
const NOTHING_SENT =
  /^error: (stale_target|no_target_app|off_target_(?:app|element|window)|element_disabled|background_focus|open_not_found|secure_field|guide_mode|mode_unavailable|no pointer lane|held|denied)(?::|$)/;
// Freefall can append a menu, selection or focus report to a successful line.
const ACKNOWLEDGED =
  /^ok(?:$|, (?:its menu (?:is open now|closed)|no menu showed|its list of suggestions is open now|its window came to the front first|the file is selected now|the row's look changed after the press|into |typed into a secure field, not read back))/;
/** Starts what Mahoraga adds to a reply, so it is not read as one of Freefall's own lines. */
const NOTE_START = "Mahoraga: ";
/** What the agent reads below a reply with `mode_unavailable`: a person has to lift the stop. */
export const FREEFALL_STOPPED_NOTE = `${NOTE_START}Freefall is not taking steps, so nothing was done for the lines that say mode_unavailable. Most likely someone stopped it, with Esc twice or its Stop button. That does not mean Drive is off, and another mode does not help. Stop using the screen now. Do not try again, and do not restart Freefall or get around the stop yourself: only the person may lift it. Tell them Freefall was probably stopped, and that they can let it continue in Mahoraga with the button "Reopen Freefall to continue" under this step. Do not send them to Freefall or its settings.`;
const FREEFALL_ERROR = /^Error executing tool freefall_\w+: /;
/** The outcome Freefall appends to a line, as in `click 1 2 (ok)`; quoted text may hold brackets. */
function outcomeOf(line: string): string | undefined {
  if (!line.endsWith(")")) return undefined;
  let start = -1;
  let depth = 0;
  let quoted = false;
  // Require a complete final group. A truncated denial can itself end with "(ok)".
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "\\") index += 1;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === "(") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (!quoted && char === ")") {
      if (--depth < 0) return undefined;
      if (depth === 0 && index !== line.length - 1) start = -1;
    }
  }
  return !quoted && depth === 0 && start > 1 && line[start - 1] === " "
    ? line.slice(start + 1, -1)
    : undefined;
}

const SIMULATED = /^(?:simulated|ok, (?:simulated(?:, would ask user)?|would ask user))$/;

/** Freefall echoes the cleaned spelling. An equivalent action is not enough to match a reply. */
export function matchesScreenReply(
  line: string | undefined,
  reply: string,
  expected: "ok" | "simulated",
): boolean {
  const status = outcomeOf(reply);
  if (line === undefined || !status) return false;
  if (expected === "ok" ? status !== "ok" : !SIMULATED.test(status)) return false;
  const echo = reply.slice(0, -status.length - 3);
  return echo === line || echo === parseScreenCommandLine(line).echo;
}

interface LineResult {
  readonly kind: "ok" | "simulated" | "stopped" | "unclear" | "pointerDone" | "pointerStopped";
  /** Only fixed vocabulary reaches logs. Reasons and readbacks can quote the screen. */
  readonly word: string;
}

function lineResult(line: string): LineResult {
  const ending = outcomeOf(line) ?? "";
  const stopped = NOT_RUN.exec(ending)?.[1];
  if (stopped) return { kind: "stopped", word: stopped.replace(" ", "-") };
  const code = NOTHING_SENT.exec(ending)?.[1];
  if (code) return { kind: "stopped", word: "error:" + code.replaceAll(" ", "-") };
  if (ending.startsWith("error:")) return { kind: "unclear", word: "error" };
  if (ending.startsWith("pointer ")) {
    return {
      kind: /^pointer (?:done|pressed)\b/.test(ending) ? "pointerDone" : "pointerStopped",
      word: "pointer",
    };
  }
  if (SIMULATED.test(ending)) {
    return { kind: "simulated", word: "simulated" };
  }
  if (
    /^(?:unconfirmed:|sent, )/.test(ending) ||
    /, (?:did nothing|text not in the field|stopped)$/.test(ending)
  ) {
    return { kind: "unclear", word: "unconfirmed" };
  }
  return ACKNOWLEDGED.test(ending)
    ? { kind: "ok", word: "ok" }
    : { kind: "unclear", word: "unknown" };
}

/** A safe, per-line explanation of the aggregate screen outcome. */
export function screenReplyWords(output: unknown): string | undefined {
  const words = replyLines(output).map((line) => lineResult(line).word);
  return words.length ? words.join(",") : undefined;
}

function replyLines(output: unknown): readonly string[] {
  if (typeof output !== "object" || output === null || !("content" in output)) return [];
  const { content } = output;
  if (!Array.isArray(content)) return [];
  const lines = content.map((part: unknown) =>
    typeof part === "object" && part !== null && "text" in part && typeof part.text === "string"
      ? part.text.trim()
      : "",
  );
  const own = lines.filter((line) => !isMahoragaNote(line));
  return own.length === 1 && own[0] === "[]" ? [] : own;
}

export function isMahoragaNote(line: string): boolean {
  return line.startsWith(NOTE_START);
}

function askedLines(input: unknown): readonly unknown[] {
  return typeof input === "object" &&
    input !== null &&
    "lines" in input &&
    Array.isArray(input.lines)
    ? input.lines
    : [];
}

function replyCommand(line: string) {
  const ending = outcomeOf(line);
  return parseScreenCommandLine(ending ? line.slice(0, -ending.length - 3) : line);
}

/** An acknowledgement for an overlay cannot prove a click ran, or vice versa.
 * Only compare corresponding lines. A pointer can expand one request into several. */
function contradictsRequest(input: unknown, lines: readonly string[], index: number): boolean {
  const asked = askedLines(input);
  const line = lines[index];
  const request = asked[index];
  if (lines.length !== asked.length || !line || typeof request !== "string") return false;
  return Boolean(parseScreenCommandLine(request).display) !== Boolean(replyCommand(line).display);
}

function fastDetailsOf(output: unknown): FastScreenDetails | undefined {
  if (typeof output !== "object" || output === null || !("details" in output)) return undefined;
  const { details } = output;
  return typeof details === "object" && details !== null && "step" in details
    ? (details as FastScreenDetails)
    : undefined;
}

/** Who did a piece of handed-over screen work and how it ended; undefined while it runs. */
export function screenWorkOf({
  toolName,
  output,
}: Step): ScreenWorkDetails["screenWork"] | undefined {
  if (toolName !== SCREEN_WORK || typeof output !== "object" || output === null) return undefined;
  const { details } = output as { readonly details?: unknown };
  return typeof details === "object" && details !== null && "screenWork" in details
    ? (details as ScreenWorkDetails).screenWork
    : undefined;
}

export function freefallStepOf(step: Step): Step {
  if (!isFastScreenTool(step.toolName)) return step;
  const tool =
    step.toolName === SCREEN_TASK
      ? "run_task"
      : askedLines(step.input).length > 0
        ? "act"
        : "observe";
  const inner = { ...step, toolName: freefallToolName(tool) };
  const details = fastDetailsOf(step.output);
  if (step.status !== "success" || details === undefined) return inner;
  const { content } = step.output as { readonly content?: unknown };
  return {
    ...inner,
    status: details.step.status,
    output: {
      content: Array.isArray(content) ? content.slice(0, details.step.replies) : [],
      details,
    },
  };
}

function fastOutcomeOf(step: Step): ScreenOutcome | undefined {
  if (step.status !== "success") return undefined;
  const inner = freefallStepOf(step);
  if (inner.status === "error") return wasHeldBack(inner.output) ? "stopped" : "failed";
  if (step.toolName !== SCREEN_TASK) return screenOutcomeOf(inner);
  const outcome = fastDetailsOf(step.output)?.outcome;
  if (outcome === undefined) return "unclear";
  if (outcome !== "completed") return "partly";
  return screenModeOf(step.output) === "dry-run" ? "practised" : "ran";
}

const BUILT_IN_OUTCOMES: Readonly<Record<BuiltInResult, ScreenOutcome>> = {
  done: "ran",
  partly: "partly",
  unclear: "unclear",
  refused: "failed",
  failed: "failed",
};

function builtInOutcomeOf(tool: string, { input, output, status }: Step) {
  if (output === undefined || (status !== "success" && status !== "error")) return undefined;
  const failed = status === "error";
  if (failed && wasHeldBack(output)) return undefined;
  const reply = builtInReply(tool, input, output, failed);
  return reply && BUILT_IN_OUTCOMES[reply.came];
}

/** What became of a step that acts or points, by the reply of Freefall or the built-in driver, or of a job made of them; undefined when it lists nothing. */
export function screenOutcomeOf(step: Step): ScreenOutcome | undefined {
  const builtIn = builtInScreenTool(step.toolName);
  if (builtIn !== undefined) return builtInOutcomeOf(builtIn, step);
  if (isFastScreenTool(step.toolName)) return fastOutcomeOf(step);
  if (step.status === "success" && step.toolName === SCREEN_WORK) {
    return screenWorkOf(step)?.outcome ?? "unclear";
  }
  const tool = screenToolName(step.toolName);
  if (step.status !== "success" || (tool !== "act" && tool !== "point")) return undefined;
  const lines = replyLines(step.output);
  if (lines.length === 0) return undefined;

  const mode = screenModeOf(step.output);
  const confirmed = fastDetailsOf(step.output)?.modeConfirmed === true;
  let shown = false;
  let acted = false;
  let practised = false;
  let stopped = tool === "act" && lines.length < askedLines(step.input).length;
  const pointerEnds: LineResult["kind"][] = [];
  for (const [index, line] of lines.entries()) {
    const { kind } = lineResult(line);
    if (kind === "unclear") return "unclear";
    if (kind === "stopped") stopped = true;
    else if (kind === "simulated") practised = true;
    else if (kind === "ok") {
      if (tool === "act" && contradictsRequest(step.input, lines, index)) return "unclear";
      const { verb, display } = replyCommand(line);
      const harmless =
        display === "waits" || display === "tells" || verb === "move" || verb === "task";
      if (display === "points") shown = true;
      else if (mode === "dry-run" && (confirmed || harmless)) practised = true;
      else acted ||= !harmless;
    } else pointerEnds.push(kind);
  }
  if (acted && tool === "act" && onlyPoints(step.input)) return "unclear";
  // Freefall never acts in these modes, so it was in another one.
  if (acted && screenModeEffect(mode) === "points") return "unclear";
  // The pointer's own summary does not say what it sent; only the lines before it do.
  const explained = pointerEnds.every((end) =>
    end === "pointerDone" ? shown || acted || practised || stopped : stopped,
  );
  if (!explained) return "unclear";
  if (!stopped) return practised && !acted ? "practised" : "ran";
  return shown || acted ? "partly" : "stopped";
}

/**
 * Whether Freefall refused a step because it was stopped. False when it took one, so it is not
 * stopped; undefined when the reply does not tell. Its app gives `mode_unavailable` before it
 * sends any input. The other reasons for it are a mode the app is not in and Drive without the
 * person's agreement, and Freefall refuses both earlier, in other words.
 */
export function foundFreefallStopped(step: Step): boolean | undefined {
  const tool = screenToolName(step.toolName);
  if (step.status !== "success" || (tool !== "act" && tool !== "point")) return undefined;
  let stopped: boolean | undefined;
  for (const line of replyLines(step.output)) {
    const { kind, word } = lineResult(line);
    if (word === "error:mode_unavailable") stopped = true;
    // Freefall answers these lines itself, without its app.
    else if (kind === "ok") {
      const { verb, display } = replyCommand(line);
      if (display !== "waits" && display !== "tells" && verb !== "task") stopped = false;
    }
  }
  return stopped;
}

/** A purely visual or idle step has no app change to undo. Never infer this from a
 * truncated reply if an acting line was requested, or ignore contrary evidence. */
export function displayOnlyStep(asked: Step): "points" | "waits" | "tells" | undefined {
  const step = freefallStepOf(asked);
  if (screenToolName(step.toolName) !== "act") return undefined;
  const lines = replyLines(step.output);
  const requested = askedLines(step.input);
  // The timeline can describe decorated display steps. onlyPoints additionally requires
  // plain syntax because it can lower the permission required before dispatch.
  const harmlessRequest =
    requested.length > 0 &&
    requested.every(
      (line) => typeof line === "string" && parseScreenCommandLine(line).display !== undefined,
    );
  if (harmlessRequest && step.status !== "success") return "tells";
  if (!harmlessRequest && (!lines.length || lines.length !== requested.length)) {
    return undefined;
  }
  let drew = false;
  let waited = false;
  for (const [index, line] of lines.entries()) {
    const { kind } = lineResult(line);
    if (kind === "stopped" || kind === "simulated") continue;
    const { display } = replyCommand(line);
    if (kind === "unclear" && harmlessRequest && (display || !outcomeOf(line))) continue;
    if (kind !== "ok" || contradictsRequest(step.input, lines, index)) return undefined;
    if (display === "points") drew = true;
    else if (display === "waits") waited = true;
    else if (!display) return undefined;
  }
  if (drew) return "points";
  return harmlessRequest ? (waited ? "waits" : "tells") : undefined;
}

export function screenRefusalOf(asked: Step): string | undefined {
  const step = freefallStepOf(asked);
  if (step.status !== "error" || screenToolName(step.toolName) === undefined) return undefined;
  const text = replyLines(step.output).join("\n");
  return FREEFALL_ERROR.test(text) ? text.replace(FREEFALL_ERROR, "") : undefined;
}
