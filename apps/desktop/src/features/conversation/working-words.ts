import type { PermissionLevel } from "../../../contracts/mahoraga";
import type { TimelineTranscriptItem } from "../../../contracts/timeline-types";
import {
  builtInScreenStepKind,
  builtInScreenTakeover,
  builtInScreenTool,
} from "../../../contracts/screen-driver-tools";
import { freefallStepOf } from "../../../contracts/screen-outcome";
import {
  asScreenMode,
  onlyPoints,
  SCREEN_LOOK_TOOLS,
  type ScreenMode,
  screenModeFromResult,
  screenModeOf,
  screenToolName,
} from "../../../contracts/screen-tools";
import { shellStepKind, surfaceOf } from "../../../contracts/tool-surface";

const THINKING_WORDS = [
  "Adapting…",
  "Attuning…",
  "Countering…",
  "Resolving…",
  "Calibrating…",
  "Turning…",
  "Weighing…",
  "Aligning…",
  "Converging…",
  "Deciding…",
] as const;
const THINKING_WORD_MS = 3_500;

const SHELL_WORDS = { read: "Reading…", edit: "Editing…", run: "Executing…" } as const;
const LOOKING_WORD = "Observing…";
const MODE_WORDS: Readonly<Record<ScreenMode, string>> = {
  "dry-run": "Guiding…",
  guide: "Guiding…",
  background: "Acting…",
  drive: "Driving…",
};

export const WORKING_WORDS: readonly string[] = [
  ...THINKING_WORDS,
  ...Object.values(SHELL_WORDS),
  LOOKING_WORD,
  ...Object.values(MODE_WORDS),
];

/** The word for a run that is thinking, or between steps. Every run starts with the first. */
export function thinkingWord(elapsedMs: number): string {
  const turns = Math.floor(Math.max(0, elapsedMs) / THINKING_WORD_MS);
  return THINKING_WORDS[turns % THINKING_WORDS.length] ?? THINKING_WORDS[0];
}

/**
 * The word for the shell or screen step under way; undefined while there is none. Until Freefall
 * has given its mode, the person's level says how far a screen step goes.
 */
export function activeStepWord(
  transcript: readonly TimelineTranscriptItem[],
  level: PermissionLevel | undefined,
): string | undefined {
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const item = transcript[index];
    if (item?.kind === "message" && item.role === "user") return undefined;
    if (item?.kind !== "tool" || item.status !== "running") continue;
    const { toolName, input } = freefallStepOf(item);
    if (surfaceOf(toolName) !== "screen") {
      const kind = shellStepKind(toolName);
      return kind && SHELL_WORDS[kind];
    }
    const builtIn = builtInScreenTool(toolName);
    if (builtIn !== undefined) return builtInWord(builtIn, input);
    if (SCREEN_LOOK_TOOLS.has(screenToolName(toolName) ?? "")) return LOOKING_WORD;
    // Drawing touches nothing, whatever mode Freefall is in.
    if (onlyPoints(input)) return MODE_WORDS.guide;
    const mode = modeAskedFor(input) ?? lastScreenMode(transcript);
    return MODE_WORDS[mode ?? (level === "drive" ? "drive" : "background")];
  }
  return undefined;
}

function builtInWord(tool: string, input: unknown): string {
  const { foreground, desktop } = builtInScreenTakeover(tool, input);
  if (foreground || desktop) return MODE_WORDS.drive;
  const kind = builtInScreenStepKind(tool, input);
  if (kind === "observe" || kind === "capture") return LOOKING_WORD;
  return kind === "point" ? MODE_WORDS.guide : MODE_WORDS.background;
}

function modeAskedFor(input: unknown): ScreenMode | undefined {
  return typeof input === "object" && input !== null && "mode" in input
    ? asScreenMode(input.mode)
    : undefined;
}

/** A running step does not know its mode yet, so it is the one Freefall last gave. */
function lastScreenMode(transcript: readonly TimelineTranscriptItem[]): ScreenMode | undefined {
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const item = transcript[index];
    if (item?.kind !== "tool" || surfaceOf(item.toolName) !== "screen") continue;
    const mode = asScreenMode(screenModeOf(item.output)) ?? modeInReply(item.output);
    if (mode) return mode;
  }
  return undefined;
}

function modeInReply(output: unknown): ScreenMode | undefined {
  return typeof output === "object" &&
    output !== null &&
    "content" in output &&
    Array.isArray(output.content)
    ? screenModeFromResult(output.content)
    : undefined;
}
