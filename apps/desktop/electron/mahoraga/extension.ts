import type { ExtensionFactory, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { NestedOutput } from "@pi-gui/session-driver";
import { levelTooLowReason, userSaidNoReason } from "../../contracts/held-step";
import type { MahoragaSettings } from "../../contracts/mahoraga";
import { SCREEN_ACT_TOOLS, screenToolName, withScreenMode } from "../../contracts/screen-tools";
import { screenRequestWords } from "../../contracts/screen-words";
import { isScreenCapture, saveCapture, shortenOlderCaptures } from "./captures";
import { innerStepOutput, nestedOutputsOf } from "./inner-steps";
import { decide, requiredLevel, type ActionKind } from "./levels";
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

export function createMahoragaExtension(options: {
  readonly settings: () => MahoragaSettings;
  readonly ownFolders: OwnFolders;
}): ExtensionFactory {
  // Unknown from the moment a call may change it until Freefall next reports one.
  let screenMode: ScreenMode | undefined;
  return (pi) => {
    const offerFastTools = fastScreenTools(pi);
    const granted = new Set<ActionKind>();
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
    pi.on("agent_start", () => {
      granted.clear();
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
      // Never remembered: a yes to one settings change must not open the next, or the screen.
      const decision = ownSettings ? decide(level, "drive") : decide(level, call.kind, granted);
      if (decision === "allow") {
        return letRun(event);
      }
      const needed = requiredLevel(ownSettings ? "drive" : call.kind);
      if (decision === "block" || !ctx.hasUI) {
        return {
          block: true,
          reason: levelTooLowReason(call.surface, needed, level),
        };
      }
      const [title, message] = ownSettings
        ? ownSettingsQuestion(ownSettings, event.input)
        : [
            `Allow this ${call.surface} step?`,
            `“${describeCall(event.toolName, event.input)}” needs the ${needed} level and you are at ${level}. Confirm covers steps of this kind until this task ends.`,
          ];
      if (await ctx.ui.confirm(title, message)) {
        if (!ownSettings) granted.add(call.kind);
        return letRun(event);
      }
      return {
        block: true,
        reason: userSaidNoReason(call.surface),
      };
    });
  };
}
