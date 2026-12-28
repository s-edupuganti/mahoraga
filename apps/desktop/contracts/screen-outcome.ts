import { wasHeldBack } from "./held-step";
import {
  drawsOnScreen,
  freefallToolName,
  isFastScreenTool,
  onlyPoints,
  SCREEN_TASK,
  SCREEN_WORK,
  screenModeEffect,
  screenModeOf,
  screenToolName,
  waitsOrTells,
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

const NOT_RUN = /^(?:denied|refused|skipped|not drawn):/;
// Other errors, such as a lost acknowledgement, can follow input that was already sent.
const NOTHING_SENT =
  /^error: (?:stale_target|no_target_app|off_target_\w+|element_disabled|background_focus|open_not_found|secure_field|guide_mode|mode_unavailable|no pointer lane|held|denied)(?::|$)/;
const TOOK_THE_LINE = /^ok(?:,|$)/;
/** Starts what Mahoraga adds to a reply, so it is not read as one of Freefall's own lines. */
const NOTE_START = "Mahoraga: ";
/** What the agent reads below a reply with `mode_unavailable`: a person has to lift the stop. */
export const FREEFALL_STOPPED_NOTE = `${NOTE_START}Freefall is not taking steps, so nothing was done for the lines that say mode_unavailable. Most likely someone stopped it, with Esc twice or its Stop button. That does not mean Drive is off, and another mode does not help. Stop using the screen now. Do not try again, and do not restart Freefall or get around the stop yourself: only the person may lift it. Tell them Freefall was probably stopped, and that they can let it continue in Mahoraga with the button "Reopen Freefall to continue" under this step. Do not send them to Freefall or its settings.`;
const FREEFALL_ERROR = /^Error executing tool freefall_\w+: /;
// These need the level of the mode, but leave the app as it was.
const MOVES_OR_LISTS = /^(?:move|hover|task)\b/i;
const TASK = /^task\b/i;

/** The outcome Freefall appends to a line, as in `click 1 2 (ok)`; quoted text may hold brackets. */
function outcomeOf(line: string): string | undefined {
  if (!line.endsWith(")")) return undefined;
  let depth = 0;
  let quoted = false;
  for (let index = line.length - 1; index >= 0; index -= 1) {
    const char = line[index];
    if (char === '"' && (/\\*$/.exec(line.slice(0, index))?.[0].length ?? 0) % 2 === 0) {
      quoted = !quoted;
    } else if (!quoted && char === ")") {
      depth += 1;
    } else if (!quoted && char === "(") {
      depth -= 1;
      if (depth === 0) return line.slice(index + 1, -1);
    }
  }
  return undefined;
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

function askedLineCount(input: unknown): number {
  return typeof input === "object" &&
    input !== null &&
    "lines" in input &&
    Array.isArray(input.lines)
    ? input.lines.length
    : 0;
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
    step.toolName === SCREEN_TASK ? "run_task" : askedLineCount(step.input) > 0 ? "act" : "observe";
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

/** What became of an `act` or `point` step by Freefall's reply, or of a job made of them; undefined when it lists nothing. */
export function screenOutcomeOf(step: Step): ScreenOutcome | undefined {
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
  let stopped = tool === "act" && lines.length < askedLineCount(step.input);
  const pointerEnds: string[] = [];
  for (const line of lines) {
    const outcome = outcomeOf(line);
    if (outcome === undefined) return "unclear";
    if (outcome.startsWith("pointer ")) pointerEnds.push(outcome);
    else if (TOOK_THE_LINE.test(outcome)) {
      const harmless = waitsOrTells(line) || MOVES_OR_LISTS.test(line);
      if (/^ok, simulated\b/.test(outcome)) practised = true;
      else if (drawsOnScreen(line)) shown = true;
      else if (mode === "dry-run" && (confirmed || harmless)) practised = true;
      else acted ||= !harmless;
    } else if (NOT_RUN.test(outcome) || NOTHING_SENT.test(outcome)) stopped = true;
    else return "unclear";
  }
  // Freefall never acts in these modes, so it was in another one.
  if (acted && screenModeEffect(mode) === "points") return "unclear";
  // The pointer's own summary does not say what it sent; only the lines before it do.
  const explained = pointerEnds.every((end) =>
    /^pointer (?:done|pressed)\b/.test(end) ? shown || acted || practised || stopped : stopped,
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
    const outcome = outcomeOf(line);
    if (outcome === "error: mode_unavailable") stopped = true;
    // Freefall answers these lines itself, without its app.
    else if (outcome && TOOK_THE_LINE.test(outcome) && !waitsOrTells(line) && !TASK.test(line)) {
      stopped = false;
    }
  }
  return stopped;
}

/** Whether Freefall ran a step that could only draw or point, in whatever mode. */
export function onlyPointed(asked: Step): boolean {
  const step = freefallStepOf(asked);
  const outcome = screenOutcomeOf(step);
  return (
    screenToolName(step.toolName) === "act" &&
    onlyPoints(step.input) &&
    (outcome === "ran" || outcome === "partly")
  );
}

export function screenRefusalOf(asked: Step): string | undefined {
  const step = freefallStepOf(asked);
  if (step.status !== "error" || screenToolName(step.toolName) === undefined) return undefined;
  const text = replyLines(step.output).join("\n");
  return FREEFALL_ERROR.test(text) ? text.replace(FREEFALL_ERROR, "") : undefined;
}
