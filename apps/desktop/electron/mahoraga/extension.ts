import type { ExtensionFactory, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { NestedOutput } from "@pi-gui/session-driver";
import { levelTooLowReason, nobodyToAskReason, userSaidNoReason } from "../../contracts/held-step";
import type { MahoragaSettings, PermissionLevel, Surface } from "../../contracts/mahoraga";
import { SCREEN_ACT_TOOLS, screenToolName, withScreenMode } from "../../contracts/screen-tools";
import { screenRequestWords } from "../../contracts/screen-words";
import { isScreenCapture, saveCapture, shortenOlderCaptures } from "./captures";
import { everyTimeReason } from "./every-time";
import { innerStepOutput, nestedOutputsOf } from "./inner-steps";
import { decide, requiredLevel } from "./levels";
import { ownSettingsHit, type OwnFolders, type OwnSettingsHit } from "./own-settings";
import { fastScreenTools } from "./screen-fast-tools";
import { screenGuide } from "./screen-guide";
import {
  changesScreenMode,
  classifyToolCall,
  screenModeFromResult,
  type ScreenMode,
} from "./surface";

function describeCall(toolName: string, input: Readonly<Record<string, unknown>>): string {
  if (toolName === "bash" && typeof input.command === "string") {
    return input.command;
  }
  return (
    screenRequestWords(toolName, input) ??
    (typeof input.path === "string" ? `${toolName} ${input.path}` : toolName)
  );
}

function ownSettingsQuestion(
  { owner, path }: OwnSettingsHit,
  { command }: Readonly<Record<string, unknown>>,
): readonly [title: string, message: string] {
  const keeper = owner === "Pi" ? "Pi, the agent inside Mahoraga," : "Mahoraga";
  return [
    `Allow a change to ${owner}'s own settings?`,
    `This step may change ${path}. It is in the folder where ${keeper} keeps its own settings, including what the agent is allowed to do. You are asked at every level below drive, and a yes covers this one step only.${typeof command === "string" ? ` The command is “${command}”.` : ""}`,
  ];
}

function stepQuestion(
  { toolName, input }: ToolCallEvent,
  surface: Surface,
  needed: PermissionLevel,
  level: PermissionLevel,
  everyTime: string | undefined,
): readonly [title: string, message: string] {
  const words = `“${describeCall(toolName, input)}”`;
  const covers =
    screenToolName(toolName) === "run_task" ? "One yes covers this whole job, and" : "A yes covers";
  return [
    `Allow this ${surface} step?`,
    everyTime
      ? `This ${everyTime}, and Mahoraga cannot undo it: ${words}. You are asked every time, and a yes covers this one step.`
      : `${words} needs the ${needed} level and you are at ${level}. ${covers} ${surface} steps of this kind until your next message.`,
  ];
}

export function createMahoragaExtension(options: {
  readonly settings: () => MahoragaSettings;
  readonly ownFolders: OwnFolders;
}): ExtensionFactory {
  // Unknown from the moment a call may change it until Freefall next reports one.
  let screenMode: ScreenMode | undefined;
  return (pi) => {
    const offerFastTools = fastScreenTools(pi);
    // The surface and kind of each step a yes still covers.
    const granted = new Set<string>();
    let lastQuestion: Promise<unknown> = Promise.resolve();
    const stepModes = new Map<string, ScreenMode>();
    const innerOutputs = new Map<string, NestedOutput>();
    const letRun = ({ toolCallId, toolName, input }: ToolCallEvent) => {
      const screenTool = screenToolName(toolName);
      if (changesScreenMode(screenTool, input)) {
        screenMode = undefined;
      } else if (screenMode && screenTool && SCREEN_ACT_TOOLS.has(screenTool)) {
        stepModes.set(toolCallId, screenMode);
      }
      return undefined;
    };
    pi.on("tool_result", (event) => {
      const screenTool = screenToolName(event.toolName);
      if (screenTool === "set_mode" || (screenTool === "observe" && !event.isError)) {
        screenMode = event.isError ? undefined : screenModeFromResult(event.content);
      } else if (changesScreenMode(screenTool, event.input)) {
        screenMode = undefined;
      }
      const startMode = stepModes.get(event.toolCallId);
      stepModes.delete(event.toolCallId);
      const stepMode = startMode === screenMode ? startMode : undefined;
      if (event.parentToolCallId !== undefined) {
        const output = innerStepOutput(event, stepMode);
        if (output) innerOutputs.set(event.toolCallId, output);
      } else {
        const nestedOutputs = nestedOutputsOf(event.toolCallId, innerOutputs);
        if (nestedOutputs) {
          return { details: { ...(event.details as object | undefined), nestedOutputs } };
        }
      }
      return stepMode ? { details: withScreenMode(event.details, stepMode) } : undefined;
    });
    pi.on("message_end", async ({ message }, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (sessionFile && isScreenCapture(message)) {
        await saveCapture(sessionFile, message);
      }
    });
    pi.on("context", async ({ messages }, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      return sessionFile
        ? { messages: await shortenOlderCaptures(sessionFile, messages) }
        : undefined;
    });
    pi.on("before_agent_start", ({ systemPromptOptions }) => {
      const reachable = pi.getAllTools().filter(({ exposure }) => exposure !== "hidden");
      offerFastTools(reachable.some(({ name }) => screenToolName(name) !== undefined));
      const guide = screenGuide(
        options.settings().defaultLevel,
        reachable.map(({ name }) => name),
      );
      if (guide) systemPromptOptions.sections.screen = guide;
    });
    // Pi reports a user message when the agent takes it up: a prompt, a queued or steering message,
    // or one from another thread. A retry or a compaction starts the agent again without one.
    pi.on("message_start", ({ message }) => {
      if (message.role === "user") granted.clear();
    });
    pi.on("agent_start", () => {
      stepModes.clear();
      innerOutputs.clear();
    });
    pi.on("tool_call", async (event, ctx) => {
      const level = options.settings().defaultLevel;
      const call = classifyToolCall(event.toolName, event.input, screenMode);
      const ownSettings =
        level === "drive" || call.surface === "screen" || call.kind === "read"
          ? undefined
          : ownSettingsHit(event.input, ctx.cwd, options.ownFolders);
      const everyTime = everyTimeReason(event.toolName, event.input, () => pi.getAllTools());
      const step = `${call.surface} ${call.kind}`;
      const decision = ownSettings
        ? decide(level, "drive")
        : decide(level, call.kind, granted.has(step));
      if (decision === "allow" && !everyTime) {
        return letRun(event);
      }
      const needed = requiredLevel(ownSettings ? "drive" : call.kind);
      if (decision === "block" || !ctx.hasUI) {
        return {
          block: true,
          reason:
            everyTime && decision !== "block"
              ? nobodyToAskReason(call.surface)
              : levelTooLowReason(call.surface, needed, level),
        };
      }
      // Never remembered: a yes to one settings change or delete must not open the next.
      const remembered = !ownSettings && !everyTime;
      const [title, message] = ownSettings
        ? ownSettingsQuestion(ownSettings, event.input)
        : stepQuestion(event, call.surface, needed, level, everyTime);
      const { signal } = ctx;
      // One question at a time, so a yes also answers a step of its kind that a script asked with it.
      const answer = lastQuestion.then(async () => {
        if (remembered && granted.has(step)) return true;
        const saidYes = await ctx.ui.confirm(title, message, { signal });
        if (saidYes && remembered) granted.add(step);
        return saidYes;
      });
      lastQuestion = answer.catch(() => undefined);
      if (await answer) return letRun(event);
      return {
        block: true,
        reason: userSaidNoReason(call.surface),
      };
    });
  };
}
