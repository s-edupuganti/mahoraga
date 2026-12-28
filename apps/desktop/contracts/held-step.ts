import type { PermissionLevel, Surface } from "./mahoraga";

export function levelTooLowReason(
  surface: Surface,
  needed: PermissionLevel,
  level: PermissionLevel,
): string {
  return `This ${surface} step needs the ${needed} level and the current level is ${level}. Do not try another way to do it; tell the user what you wanted to do.`;
}

export function nobodyToAskReason(surface: Surface): string {
  return `This ${surface} step deletes, publishes or sends something, so the user is asked every time, and nobody can be asked here. Do not try another way to do it; tell the user what you wanted to do.`;
}

export function userSaidNoReason(surface: Surface): string {
  return `The user said no to this ${surface} step. Do not try another way to do it; ask what they would like instead.`;
}

const HELD_REASON =
  /^(?:This \w+ step needs the \w+ level and the current level is \w+|This \w+ step deletes, publishes or sends something, so the user is asked every time, and nobody can be asked here|The user said no to this \w+ step)\. Do not try another way to do it; [^\n]*$/;

/** Whether a failed tool result is the level check's own reason, so the step never ran. */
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
    HELD_REASON.test(part.text)
  );
}
