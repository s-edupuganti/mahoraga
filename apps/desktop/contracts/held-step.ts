import { PERMISSION_LEVELS, type PermissionLevel, type Surface } from "./mahoraga";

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

/** What held a step back, as the person is told it. */
export type HeldStep =
  | { readonly kind: "said-no" | "nobody-to-ask" | "nobody-answered" }
  | { readonly kind: "level"; readonly level: PermissionLevel }
  | { readonly kind: "not-run"; readonly because: string };

const HELD_REASONS: readonly (readonly [HeldStep["kind"], RegExp])[] = [
  ["said-no", /^The user said no to this \w+ step\. Do not try another way to do it; [^\n]*$/],
  [
    "level",
    /^This \w+ step needs the \w+ level and the current level is (\w+)\. Do not try another way to do it; [^\n]*$/,
  ],
  [
    "nobody-to-ask",
    /^This \w+ step (?:deletes, publishes or sends something|may change Mahoraga's or Pi's own settings), so the user is asked every time, and nobody can be asked here\. Do not try another way to do it; [^\n]*$/,
  ],
  [
    "nobody-answered",
    /^This \w+ step needs the user's yes, but a schedule started this run and nobody answered within \d+ minutes\. Do not try another way to do it; [^\n]*$/,
  ],
  // Only the first sentence is the cause. The model is told what to do in those after it.
  ["not-run", /^This \w+ step was not run, because ([^\n]*?)(?:(?<=\.) [^\n]*)?$/],
];

function readReason(output: unknown): readonly [HeldStep["kind"], string] | undefined {
  if (typeof output !== "object" || output === null || !("content" in output)) {
    return undefined;
  }
  const { content } = output;
  if (!Array.isArray(content) || content.length !== 1) {
    return undefined;
  }
  const part: unknown = content[0];
  if (
    typeof part !== "object" ||
    part === null ||
    !("text" in part) ||
    typeof part.text !== "string"
  ) {
    return undefined;
  }
  for (const [kind, pattern] of HELD_REASONS) {
    const match = pattern.exec(part.text);
    if (match) return [kind, match[1] ?? ""];
  }
  return undefined;
}

/** Whether a failed tool result is one of the reasons above, so the step never ran. */
export function wasHeldBack(output: unknown): boolean {
  return readReason(output) !== undefined;
}

/** Which of the reasons above a failed tool result is; undefined for any other result. */
export function heldStepOf(output: unknown): HeldStep | undefined {
  const [kind, words] = readReason(output) ?? [];
  if (kind === undefined || words === undefined) return undefined;
  if (kind === "not-run") return { kind, because: words };
  if (kind !== "level") return { kind };
  const level = PERMISSION_LEVELS.find((name) => name === words);
  return level && { kind, level };
}
