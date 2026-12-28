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

/** Whether a failed tool result is one of the reasons above, so the step never ran. */
export function wasHeldBack(output: unknown): boolean {
  if (typeof output !== "object" || output === null || !("content" in output)) {
    return false;
  }
  const { content } = output;
  if (!Array.isArray(content) || content.length !== 1) {
    return false;
  }
  const part: unknown = content[0];
  return (
    typeof part === "object" &&
    part !== null &&
    "text" in part &&
    typeof part.text === "string" &&
    (HELD_REASON.test(part.text) || NOT_RUN_REASON.test(part.text))
  );
}
