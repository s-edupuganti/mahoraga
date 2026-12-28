import { wasHeldBack } from "./held-step";
import {
  drawsOnScreen,
  freefallToolName,
  isFastScreenTool,
  onlyPoints,
  SCREEN_TASK,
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

const NOT_RUN = /^(?:denied|refused|skipped|not drawn):/;
// Other errors, such as a lost acknowledgement, can follow input that was already sent.
const NOTHING_SENT =
  /^error: (?:stale_target|no_target_app|off_target_\w+|element_disabled|background_focus|open_not_found|secure_field|guide_mode|no pointer lane|held|denied)(?::|$)/;
const FREEFALL_ERROR = /^Error executing tool freefall_\w+: /;
// These need the level of the mode, but leave the app as it was.
const MOVES_OR_LISTS = /^(?:move|hover|task)\b/i;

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
  return lines.length === 1 && lines[0] === "[]" ? [] : lines;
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

/** What Freefall's reply says became of an `act` or `point` step; undefined when it lists nothing. */
export function screenOutcomeOf(step: Step): ScreenOutcome | undefined {
  if (isFastScreenTool(step.toolName)) return fastOutcomeOf(step);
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
    else if (/^ok(?:,|$)/.test(outcome)) {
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
