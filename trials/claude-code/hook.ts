import { createInterface } from "node:readline";
import { decide, requiredLevel } from "../../apps/desktop/electron/mahoraga/levels";
import { settingsFromEnv } from "../../apps/desktop/electron/mahoraga/settings";
import { classifyToolCall } from "../../apps/desktop/electron/mahoraga/surface";

/** Claude Code's tool names, as Mahoraga's level check knows them. */
const PI_NAMES: Record<string, string> = {
  Read: "read",
  Grep: "grep",
  Glob: "find",
  Bash: "bash",
  Edit: "edit",
  Write: "write",
  NotebookEdit: "edit",
};
/** Tools that only talk to the person or keep Claude's own notes. */
const TALK_TOOLS = new Set(["AskUserQuestion", "TodoWrite", "ExitPlanMode", "EnterPlanMode"]);

const lines: string[] = [];
for await (const line of createInterface({ input: process.stdin })) lines.push(line);
const call = JSON.parse(lines.join("\n")) as {
  tool_name: string;
  tool_input: Record<string, unknown>;
};

if (!TALK_TOOLS.has(call.tool_name)) {
  const level = settingsFromEnv(process.env).defaultLevel;
  const { surface, kind } = classifyToolCall(
    PI_NAMES[call.tool_name] ?? call.tool_name,
    call.tool_input,
  );
  const decision = decide(level, kind);
  // "allow" says nothing, so Claude Code's own rules and prompts still apply.
  if (decision !== "allow") {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: decision === "ask" ? "ask" : "deny",
          permissionDecisionReason: `Mahoraga: this ${surface} step needs the ${requiredLevel(kind)} level and you are at ${level}.`,
        },
      }),
    );
  }
}
