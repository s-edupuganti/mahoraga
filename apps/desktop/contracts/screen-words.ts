import {
  type AskedStep,
  builtInRequestWords,
  builtInRowWords,
  type ScreenNames,
} from "./built-in-screen-words";
import { parseScreenCommandLine } from "./screen-command";
import { SCREEN_MCP_SERVER_NAME } from "./mahoraga";
import { builtInScreenTool } from "./screen-driver-tools";
import {
  freefallStepOf,
  displayOnlyStep,
  type ScreenOutcome,
  screenOutcomeOf,
  screenRefusalOf,
  screenWorkOf,
} from "./screen-outcome";
import {
  isFastScreenTool,
  SCREEN_TASK,
  SCREEN_WORK,
  screenModeEffect,
  screenModeOf,
  screenToolName,
} from "./screen-tools";
import type { TimelineToolCall } from "./timeline-types";
import { truncate } from "./tool-labels";
import { surfaceOf } from "./tool-surface";

type Step = Pick<TimelineToolCall, "toolName" | "input" | "status"> &
  Partial<Pick<TimelineToolCall, "output">>;

function field(input: unknown, name: string): unknown {
  return typeof input === "object" && input !== null
    ? (input as Readonly<Record<string, unknown>>)[name]
    : undefined;
}

function modeChange(verb: "Switch" | "Switched" | "switch", input: unknown): string | undefined {
  const mode = field(input, "mode");
  return typeof mode === "string" ? `${verb} the screen to ${mode} mode` : undefined;
}

function screenCommands(tool: string | undefined, input: unknown): readonly string[] | undefined {
  if (tool === "act") {
    const lines = field(input, "lines");
    return Array.isArray(lines)
      ? lines.filter((line): line is string => typeof line === "string")
      : undefined;
  }
  const instruction = tool === "point" ? field(input, "instruction") : undefined;
  return typeof instruction === "string" ? [instruction] : undefined;
}

/**
 * What the permission question says of a screen step: Mahoraga's own words for a built-in one, and
 * the exact step, which the question shows apart from its words.
 */
export function screenRequestWords(
  toolName: string,
  input: unknown,
  names: ScreenNames,
): Partial<AskedStep> | undefined {
  const builtIn = builtInScreenTool(toolName);
  if (builtIn !== undefined) return builtInRequestWords(builtIn, input, names);
  const step = freefallRequestWords(toolName, input, "\n");
  return step === undefined ? undefined : { step };
}

function freefallRequestWords(
  toolName: string,
  input: unknown,
  between = "; ",
): string | undefined {
  const tool = screenToolName(freefallStepOf({ toolName, input }).toolName);
  if (tool === "set_mode") return modeChange("Switch", input);
  if (tool === "run_task") {
    const text = field(input, "text");
    return typeof text === "string" ? text : undefined;
  }
  return screenCommands(tool, input)?.join(between);
}

function readableName(toolName: string): string {
  const tool = toolName.slice(`mcp__${SCREEN_MCP_SERVER_NAME}__`.length).replace(/^freefall_/, "");
  return tool.replaceAll("_", " ").trim();
}

function actionVerb(step: Step, commands: readonly string[]): string {
  const outcome = screenOutcomeOf(step);
  if (outcome === "stopped") return "Not done";
  if (outcome === "practised") return "Only practised";
  if (outcome === "unclear") return "Screen step";
  const mode = step.status === "success" ? screenModeOf(step.output) : undefined;
  const display = displayOnlyStep(step);
  if (display === "waits" && outcome === "ran") return "Waited";
  if (display === "tells") return "Screen step";
  const effect = display === "points" ? "points" : screenModeEffect(mode);
  if (effect === undefined) return "Screen step";
  if (outcome === "partly") return effect === "points" ? "Partly pointed" : "Partly done";
  if (effect === "points") return "Pointed";
  return commands.every((line) => {
    const { verb } = parseScreenCommandLine(line);
    // Preserve older labels without treating legacy spellings as new controller commands.
    return verb === "click" || verb === "double" || /^left[-_ ]?click\b/i.test(line.trimStart());
  })
    ? "Clicked"
    : "Acted";
}

function fastVerb(step: Step): string {
  const task = step.toolName === SCREEN_TASK;
  const outcome = screenOutcomeOf(step);
  if (step.status !== "success" || outcome === "failed") {
    return task ? "Run a screen task" : "Do on screen";
  }
  if (task) {
    if (outcome === "partly") return "Screen task not finished";
    if (outcome === "stopped") return "Not done";
    if (outcome === "practised") return "Only practised";
    return outcome === "ran" && screenModeEffect(screenModeOf(step.output))
      ? "Ran a screen task"
      : "Screen task";
  }
  const verb = actionVerb(step, []);
  return verb === "Clicked" || verb === "Acted" ? "Did on screen" : verb;
}

const WORK_WORDS: Readonly<Record<ScreenOutcome, string>> = {
  ran: "Worked on the screen",
  partly: "Screen work not finished",
  practised: "Only practised",
  stopped: "Screen work not done",
  failed: "Screen work not done",
  unclear: "Screen work",
};

function workWords(step: Step): string {
  const work = screenWorkOf(step);
  if (work === undefined) return "Work on the screen";
  const outcome = step.status === "success" ? work.outcome : "failed";
  return `${WORK_WORDS[outcome]} with ${work.model}`;
}

export function screenRefusalWords(step: Step): string | undefined {
  const reason = screenRefusalOf(step);
  return reason === undefined ? undefined : `Freefall said: ${reason}`;
}

/** A screen step's row text, in the past tense only once it succeeded; undefined for other tools. */
export function screenRowWords(step: Step): string | undefined {
  const { toolName, input } = step;
  if (surfaceOf(toolName) !== "screen") return undefined;
  const builtIn = builtInScreenTool(toolName);
  if (builtIn !== undefined) return builtInRowWords(builtIn, step);
  const done = freefallStepOf(step).status === "success";
  const withDetail = (words: string, detail: string | undefined) =>
    detail?.trim() ? `${words}: ${truncate(detail, 80)}` : words;
  if (toolName === SCREEN_WORK) {
    const task = field(input, "task");
    return withDetail(workWords(step), typeof task === "string" ? task : undefined);
  }
  const tool = screenToolName(freefallStepOf(step).toolName);
  if (isFastScreenTool(toolName) && tool !== "observe") {
    return withDetail(fastVerb(step), freefallRequestWords(toolName, input));
  }
  switch (tool) {
    case "observe":
      return done ? "Looked at the screen" : "Look at the screen";
    case "decide":
      return done ? "Asked about the screen" : "Ask about the screen";
    case "task_status":
      return done ? "Checked on a screen task" : "Check on a screen task";
    case "tasks":
      return done ? "Listed the screen tasks" : "List the screen tasks";
    case "stop":
      return done ? "Stopped the screen work" : "Stop the screen work";
    case "set_mode": {
      const refused = screenRefusalOf(step) !== undefined;
      const verb = refused ? "switch" : done ? "Switched" : "Switch";
      const words = modeChange(verb, input) ?? `${verb} the screen mode`;
      return refused ? `Not done: ${words}` : words;
    }
    case "run_task":
      return withDetail(
        done ? "Started a screen task" : "Start a screen task",
        freefallRequestWords(toolName, input),
      );
    default: {
      const request = freefallRequestWords(toolName, input);
      return request?.trim()
        ? withDetail(actionVerb(step, screenCommands(tool, input) ?? []), request)
        : withDetail("Screen step", readableName(toolName));
    }
  }
}
