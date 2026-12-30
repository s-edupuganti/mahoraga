import type { ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { notRunReason } from "../../contracts/held-step";
import { screenToolName, type ScreenMode } from "../../contracts/screen-tools";
import type { ToolCallClass } from "./surface";

const HINT =
  "Freefall may ask outside this chat. Hover over its prompt to pause the countdown. Check the folder and action before choosing Now or Cancel.";
const HOLD = notRunReason(
  "screen",
  "Return was not confirmed. Earlier input may have run. Stop and report what is uncertain. Do not repeat it or try another action.",
);
const READ_OR_STOP = new Set(["observe", "task_status", "tasks", "stop"]);

// Match command verbs only. Text, comments and field labels aren't key presses.
function stepOf(line: string) {
  const match =
    /^\s*(?:[-*•>]+\s*|\p{Nd}+[.)]\s+|`+\s*)?(press|key|hotkey|keypress|hold|type|write)\b(.*)/iu.exec(
      line,
    );
  if (!match) return;
  const verb = match[1]?.toLowerCase();
  if (verb === "type" || verb === "write") return "type";
  const args = (match[2] ?? "")
    .toLowerCase()
    // The key split drops any earlier spaces. Matching the whole run backtracks on long chords.
    .replace(/\s(?:#|\/\/).*$/, "")
    .replace(/[();`]/g, "");
  // Freefall 0.4 commands.py uses only the first token unless pressing a chord.
  const keys =
    verb !== "hold" && args.includes("+")
      ? args.replace(/\s/g, "").split("+")
      : [args.split(/[\s,]+/).find(Boolean) ?? ""];
  if (keys.some((key) => /^(?:return|enter|ret|↩)$/.test(key))) return "return";
  if (
    keys.length === 3 &&
    keys.includes("g") &&
    keys.some((key) => /^(?:cmd|command|meta|super|win|⌘|rightcmd|rightwin)$/.test(key)) &&
    keys.some((key) => /^(?:shift|⇧|rightshift)$/.test(key))
  )
    return "folder";
}

/** A notice from the shortcut receipt arrives too late for later input in the same call. */
export function folderBatchRefusal(lines: readonly unknown[]) {
  let opening = false;
  for (const line of lines) {
    if (typeof line !== "string") continue;
    const step = stepOf(line);
    if (opening && (step === "type" || step === "return")) {
      return notRunReason(
        "screen",
        "the folder shortcut changes focus. No input from this batch was sent. Open Go to Folder alone, then take a new look and verify the sheet and focus before typing. Recheck the path before pressing Return separately.",
      );
    }
    opening ||= step === "folder";
  }
}

// Freefall 0.4 verified_focus and element_describe report a role, optionally
// followed by a quoted name (80 characters). Only accept known editable Mac roles. The
// timeline's broader outcome labels cannot establish that the entire reply succeeded.
const TYPED_INTO =
  /^ \(ok, into (?:textfield|textarea|searchfield|combobox)(?: "((?:[^"\\\p{C}\p{Zl}\p{Zp}]|\\["\\]){1,80})")?\)$/u;

function confirmed(lines: readonly string[], event: ToolResultEvent) {
  const { content } = event;
  return (
    !event.isError &&
    content.length === lines.length &&
    lines.every((line, index) => {
      const part = content[index];
      if (
        part?.type !== "text" ||
        !part.text.startsWith(line) ||
        /[\r\n\u2028\u2029]/.test(part.text)
      )
        return false;
      const status = part.text.slice(line.length);
      if (status === " (ok)") return true;
      if (stepOf(line) !== "type") return false;
      const match = TYPED_INTO.exec(status);
      return match !== null && (match[1] === undefined || match[1].trim() === match[1]);
    })
  );
}

/** One Pi request, shared by raw actions, screen_do and delegated work. Reserve first
 * so a missing result is held too. No consent or target identity follows from an ack. */
export function returnGuard() {
  let held = false;
  let notified = false;
  let pending: { id: string; lines: string[]; select: boolean; folder: boolean } | undefined;
  return {
    refusal(tool: string | undefined, step: ToolCallClass, parallelScreenAction: boolean) {
      const shellInput = step.surface === "shell" && step.kind === "drive";
      if (held && (shellInput || (tool && !READ_OR_STOP.has(tool)))) return HOLD;
      if (shellInput && parallelScreenAction)
        return notRunReason(
          "shell",
          "another screen action in this reply may have run. Do not replay it. Check the screen before planning further input.",
        );
    },
    dispatched({ toolCallId, toolName, input }: ToolCallEvent, mode: ScreenMode | undefined) {
      if (
        screenToolName(toolName) !== "act" ||
        mode === "dry-run" ||
        mode === "guide" ||
        !("lines" in input) ||
        !Array.isArray(input.lines)
      )
        return;
      const lines = input.lines.filter((line: unknown): line is string => typeof line === "string");
      const steps = lines.map(stepOf);
      const select = steps.includes("return");
      const folder = mode === "drive" && !notified && steps.includes("folder");
      if (!select && !folder) return;
      if (select) held = true;
      pending = { id: toolCallId, lines, select, folder };
    },
    received(event: ToolResultEvent, mode: ScreenMode | undefined) {
      if (!pending || pending.id !== event.toolCallId || screenToolName(event.toolName) !== "act")
        return;
      const { lines, select, folder } = pending;
      pending = undefined;
      if (!confirmed(lines, event)) return;
      if (select) held = false;
      if (folder && mode === "drive" && !notified) {
        notified = true;
        return HINT;
      }
    },
  };
}
