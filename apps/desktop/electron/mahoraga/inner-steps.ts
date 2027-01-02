import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { NestedOutput, NestedOutputs } from "@pi-gui/session-driver";
import {
  readElementRow,
  readWindowLine,
  type ScreenElementsDetails,
} from "../../contracts/built-in-screen-words";
import {
  BUILT_IN_SCREEN_BATCH_TOOL,
  builtInScreenLooks,
  builtInScreenTool,
} from "../../contracts/screen-driver-tools";
import { SCREEN_ACT_TOOLS, screenToolName, withScreenMode } from "../../contracts/screen-tools";
import { undoMarkOf } from "../../contracts/undo-mark";
import type { ScreenMode } from "./surface";

const MAX_SAVED_BYTES = 32 * 1024;
const lookOutputs = new WeakSet<NestedOutput>();

function asTexts(content: ToolResultEvent["content"]) {
  return content.map((part) => ({
    type: "text",
    text: part.type === "text" ? part.text : "[image]",
  }));
}

function rootLine(lines: readonly string[]): string | undefined {
  const line = lines.find((text) => readElementRow(text)?.row === 0) ?? "";
  const name = readElementRow(line)?.name;
  const [, start, opening] = /^\s*(- \[0\] AX\w+ )(["(])/.exec(line) ?? [];
  if (!name || !start) return undefined;
  return `${start}${opening === "(" ? `(${name})` : `"${name}"`}`;
}

function firstWindowLine(lines: readonly string[]): string | undefined {
  const window = lines.map(readWindowLine).find(Boolean);
  if (!window) return undefined;
  const { app, pid, title, id } = window;
  return `- ${app} (pid ${pid}) ${title ? `"${title}"` : "(no title)"} [window_id: ${id}]`;
}

function lookOutput(
  tool: string,
  { content, input }: Pick<ToolResultEvent, "content" | "input">,
): NestedOutput | undefined {
  const given = (field: string) => (input[field] ?? null) !== null;
  const lines = content.find((part) => part.type === "text")?.text.split("\n") ?? [];
  const text =
    tool === "get_window_state" && !given("since")
      ? rootLine(lines)
      : tool === "list_windows" && given("pid")
        ? firstWindowLine(lines)
        : undefined;
  if (text === undefined) return undefined;
  const output: NestedOutput = { content: [{ type: "text", text }] };
  lookOutputs.add(output);
  return output;
}

export function innerStepOutput(
  { toolName, input, content, isError }: ToolResultEvent,
  mode: ScreenMode | undefined,
  elements: ScreenElementsDetails | undefined,
): NestedOutput | undefined {
  if (toolName === "bash") {
    // Pi can omit even short inputs after 32 KiB across the script (8 KiB for one step).
    // Keep just the same fixed labels the live row shows, never the command or its result.
    const shellUndoMark = undoMarkOf({
      toolName,
      input,
      output: { content },
      status: isError ? "error" : "success",
    });
    return shellUndoMark ? { details: { shellUndoMark } } : undefined;
  }
  const builtIn = builtInScreenTool(toolName);
  if (builtIn !== undefined) {
    if (builtInScreenLooks(builtIn)) {
      return isError ? undefined : lookOutput(builtIn, { content, input });
    }
    if (isError && !elements) return undefined;
    const texts = content.filter((part) => part.type === "text");
    const said = builtIn === BUILT_IN_SCREEN_BATCH_TOOL ? texts.slice(0, 1) : texts;
    return {
      ...(isError ? {} : { content: asTexts(said) }),
      ...(elements ? { details: { ...elements } } : {}),
    };
  }
  const tool = screenToolName(toolName);
  if (tool === undefined || !SCREEN_ACT_TOOLS.has(tool)) return undefined;
  const replies = !isError && tool !== "run_task";
  if (!replies && mode === undefined) return undefined;
  return {
    ...(replies ? { content: asTexts(content) } : {}),
    ...(mode ? { details: withScreenMode(undefined, mode) } : {}),
  };
}

/**
 * Consume this call's children, even when too large to save. Pi can reuse the ID later.
 * The outputs are keyed as the driver reads them. One that does not fit is
 * left out whole: a mode saved without its reply would show a stopped step as done.
 */
export function takeNestedOutputs(
  callId: string,
  outputs: Map<string, NestedOutput>,
): NestedOutputs | undefined {
  const saved: Record<string, NestedOutput> = {};
  let bytes = 0;
  // Reserve space for the short shell marks before any large screen replies.
  const priority = (output: NestedOutput) =>
    output.details?.shellUndoMark ? 0 : lookOutputs.has(output) ? 2 : 1;
  const steps = [...outputs]
    .filter(([id]) => id.startsWith(`${callId}/`))
    .sort(([, a], [, b]) => priority(a) - priority(b));
  for (const [id, output] of steps) {
    outputs.delete(id);
    const key = id.slice(callId.length + 1);
    const size = Buffer.byteLength(JSON.stringify({ [key]: output }));
    if (bytes + size > MAX_SAVED_BYTES) continue;
    bytes += size;
    saved[key] = output;
  }
  return bytes > 0 ? saved : undefined;
}
