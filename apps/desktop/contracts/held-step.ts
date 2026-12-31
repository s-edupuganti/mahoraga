import type { PermissionLevel, Surface } from "./mahoraga";

/** How long a question waits in a run that a schedule started. */
export const SCHEDULED_ANSWER_MINUTES = 10;

export function levelTooLowReason(
  surface: Surface,
  needed: PermissionLevel,
  level: PermissionLevel,
): string {
  return `This ${surface} step needs the ${needed} level and the current level is ${level}. Do not try another way to do it; tell the user what you wanted to do.`;
}

export function nobodyToAskReason(
  surface: Surface,
  because:
    | "deletes, publishes or sends something"
    | "may change Mahoraga's or Pi's own settings" = "deletes, publishes or sends something",
): string {
  return `This ${surface} step ${because}, so the user is asked every time, and nobody can be asked here. Do not try another way to do it; tell the user what you wanted to do.`;
}

export function userSaidNoReason(surface: Surface): string {
  return `The user said no to this ${surface} step. Do not try another way to do it; ask what they would like instead.`;
}

export function nobodyAnsweredReason(surface: Surface): string {
  return `This ${surface} step needs the user's yes, but a schedule started this run and nobody answered within ${SCHEDULED_ANSWER_MINUTES} minutes. Do not try another way to do it; finish what you can and tell the user what you wanted to do.`;
}

/** For a step held back by who may see the screen, not by the level. */
export function notRunReason(surface: Surface, because: string): string {
  return `This ${surface} step was not run, because ${because}`;
}

const NOT_RUN_REASON = /^This \w+ step was not run, because [^\n]*$/;
const HELD_REASON =
  /^(?:This \w+ step needs the \w+ level and the current level is \w+|This \w+ step (?:deletes, publishes or sends something|may change Mahoraga's or Pi's own settings), so the user is asked every time, and nobody can be asked here|This \w+ step needs the user's yes, but a schedule started this run and nobody answered within \d+ minutes|The user said no to this \w+ step)\. Do not try another way to do it; [^\n]*$/;

/** What Pi says of a step in a stopped run, whether it had begun or not. */
const STOPPED = "Operation aborted";

/**
 * Whether Pi started the tool of a failed step. The driver sets it in the step's result, and leaves
 * it out when that is not certain.
 */
function startedOf(output: unknown): unknown {
  return typeof output === "object" && output !== null && "started" in output
    ? output.started
    : undefined;
}

/** The text of a result that is nothing but one text. */
function onlyTextOf(output: unknown): string | undefined {
  if (typeof output !== "object" || output === null || !("content" in output)) {
    return undefined;
  }
  const { content } = output;
  if (!Array.isArray(content) || content.length !== 1) {
    return undefined;
  }
  const part: unknown = content[0];
  return typeof part === "object" &&
    part !== null &&
    "text" in part &&
    typeof part.text === "string"
    ? part.text
    : undefined;
}

/** The one of the reasons above that a failed tool result gives. */
export function heldReasonOf(output: unknown): string | undefined {
  const text = onlyTextOf(output);
  return text !== undefined && (HELD_REASON.test(text) || NOT_RUN_REASON.test(text))
    ? text
    : undefined;
}

/**
 * Whether a failed step certainly never ran: held back for a reason above, or stopped before Pi
 * started it. Not for any other step Pi did not start: an extension can do a step itself, and then
 * keep Pi from doing it too.
 */
export function wasHeldBack(output: unknown): boolean {
  return heldReasonOf(output) !== undefined || stoppedStep({ output }) === "not-run";
}

/**
 * What is known of a step that the end of its run stopped: that it had not begun, or nothing, as in
 * a thread from before Pi recorded it. Undefined for one that had begun, and for any other step.
 * Of an inner step Pi saves too little to tell, so it is only said while the thread is open.
 */
export function stoppedStep(step: {
  readonly output?: unknown;
  readonly parentCallId?: string | undefined;
}): "not-run" | "unknown" | undefined {
  if (onlyTextOf(step.output) !== STOPPED) return undefined;
  const started = startedOf(step.output);
  if (started === false) return "not-run";
  return started === undefined && step.parentCallId === undefined ? "unknown" : undefined;
}
