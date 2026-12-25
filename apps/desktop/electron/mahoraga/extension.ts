import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { MahoragaSettings } from "../../contracts/mahoraga";
import { decide, requiredLevel, type ActionKind } from "./levels";
import { classifyToolCall } from "./surface";

function describeCall(toolName: string, input: Readonly<Record<string, unknown>>): string {
  if (toolName === "bash" && typeof input.command === "string") {
    return input.command;
  }
  return typeof input.path === "string" ? `${toolName} ${input.path}` : toolName;
}

export function createMahoragaExtension(options: {
  readonly settings: () => MahoragaSettings;
}): ExtensionFactory {
  return (pi) => {
    const granted = new Set<ActionKind>();
    pi.on("agent_start", () => {
      granted.clear();
    });
    pi.on("tool_call", async (event, ctx) => {
      const level = options.settings().defaultLevel;
      const call = classifyToolCall(event.toolName, event.input);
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
