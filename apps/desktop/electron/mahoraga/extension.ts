import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { MahoragaSettings } from "../../contracts/mahoraga";
import { isScreenCapture, saveCapture, shortenOlderCaptures } from "./captures";
import { decide, requiredLevel, type ActionKind } from "./levels";
import { classifyToolCall, screenModeFromResult, screenToolName, type ScreenMode } from "./surface";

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
  return (pi) => {
    const granted = new Set<ActionKind>();
    pi.on("tool_result", (event) => {
      const screenTool = screenToolName(event.toolName);
      if (screenTool === "set_mode" || (screenTool === "observe" && !event.isError)) {
        screenMode = event.isError ? undefined : screenModeFromResult(event.content);
      }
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
    });
    pi.on("tool_call", async (event, ctx) => {
      const level = options.settings().defaultLevel;
      const call = classifyToolCall(event.toolName, event.input, screenMode);
      const decision = decide(level, call.kind, granted);
      if (decision === "allow") {
        return undefined;
      }
      const needed = requiredLevel(call.kind);
      if (decision === "block" || !ctx.hasUI) {
        return {
          block: true,
          reason: `This ${call.surface} step needs the ${needed} level and the current level is ${level}. Do not try another way to do it; tell the user what you wanted to do.`,
        };
      }
      const yes = await ctx.ui.confirm(
        `Allow this ${call.surface} step?`,
        `“${describeCall(event.toolName, event.input)}” needs the ${needed} level and you are at ${level}. Confirm covers steps of this kind until this task ends.`,
      );
      if (yes) {
        granted.add(call.kind);
        return undefined;
      }
      return {
        block: true,
        reason: `The user said no to this ${call.surface} step. Do not try another way to do it; ask what they would like instead.`,
      };
    });
  };
}
