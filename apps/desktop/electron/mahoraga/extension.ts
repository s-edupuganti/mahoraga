import type { ExtensionFactory, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { levelTooLowReason, userSaidNoReason } from "../../contracts/held-step";
import type { MahoragaSettings } from "../../contracts/mahoraga";
import { SCREEN_ACT_TOOLS, screenToolName, withScreenMode } from "../../contracts/screen-tools";
import { isScreenCapture, saveCapture, shortenOlderCaptures } from "./captures";
import { decide, requiredLevel, type ActionKind } from "./levels";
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
  const screenTool = screenToolName(toolName);
  if (screenTool === "run_task" && typeof input.text === "string") {
    return input.text;
  }
  if (screenTool === "point" && typeof input.instruction === "string") {
    return input.instruction;
  }
  if (screenTool === "act" && Array.isArray(input.lines)) {
    return input.lines.filter((line): line is string => typeof line === "string").join("; ");
  }
  if (screenTool === "set_mode" && typeof input.mode === "string") {
    return `Switch the screen to ${input.mode} mode`;
  }
  return typeof input.path === "string" ? `${toolName} ${input.path}` : toolName;
}

export function createMahoragaExtension(options: {
  readonly settings: () => MahoragaSettings;
}): ExtensionFactory {
  let screenMode: ScreenMode | undefined;
  // The mode a step can be said to run in: unlike `screenMode`, unknown from the moment a call
  // may change it until Freefall next reports one.
  let settledMode: ScreenMode | undefined;
  return (pi) => {
    const granted = new Set<ActionKind>();
    const stepModes = new Map<string, ScreenMode>();
    const letRun = ({ toolCallId, toolName, input }: ToolCallEvent) => {
      const screenTool = screenToolName(toolName);
      if (changesScreenMode(screenTool, input)) {
        settledMode = undefined;
      } else if (settledMode && screenTool && SCREEN_ACT_TOOLS.has(screenTool)) {
        stepModes.set(toolCallId, settledMode);
      }
      return undefined;
    };
    pi.on("tool_result", (event) => {
      const screenTool = screenToolName(event.toolName);
      if (screenTool === "set_mode" || (screenTool === "observe" && !event.isError)) {
        screenMode = event.isError ? undefined : screenModeFromResult(event.content);
        settledMode = screenMode;
      } else if (changesScreenMode(screenTool, event.input)) {
        settledMode = undefined;
      }
      const stepMode = stepModes.get(event.toolCallId);
      stepModes.delete(event.toolCallId);
      return stepMode && stepMode === settledMode
        ? { details: withScreenMode(event.details, stepMode) }
        : undefined;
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
    pi.on("agent_start", () => {
      granted.clear();
      stepModes.clear();
    });
    pi.on("tool_call", async (event, ctx) => {
      const level = options.settings().defaultLevel;
      const call = classifyToolCall(event.toolName, event.input, screenMode);
      const decision = decide(level, call.kind, granted);
      if (decision === "allow") {
        return letRun(event);
      }
      const needed = requiredLevel(call.kind);
      if (decision === "block" || !ctx.hasUI) {
        return {
          block: true,
          reason: levelTooLowReason(call.surface, needed, level),
        };
      }
      const yes = await ctx.ui.confirm(
        `Allow this ${call.surface} step?`,
        `“${describeCall(event.toolName, event.input)}” needs the ${needed} level and you are at ${level}. Confirm covers steps of this kind until this task ends.`,
      );
      if (yes) {
        granted.add(call.kind);
        return letRun(event);
      }
      return {
        block: true,
        reason: userSaidNoReason(call.surface),
      };
    });
  };
}
