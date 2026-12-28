import type { TimelineToolCall } from "../../../contracts/timeline-types";

const WRITE_WORDS = new Set(["write", "edit", "multiedit", "patch", "apply"]);

/** Whether one of the words in a tool's name says it changes a file: `edit`, `apply_patch`. */
export function isWriteTool(toolName: string): boolean {
  return toolName
    .split(/[^a-zA-Z]+|(?<=[a-z])(?=[A-Z])/)
    .some((word) => WRITE_WORDS.has(word.toLowerCase()));
}

/** "Edited src/a.ts", or "Edit src/a.ts" until the change is made; undefined for other steps. */
export function editRowLabel(
  item: Pick<TimelineToolCall, "toolName" | "input" | "status">,
): string | undefined {
  const filename = isWriteTool(item.toolName) ? extractFilename(item.input) : "";
  return filename
    ? `${item.status === "success" ? "Edited" : "Edit"} ${shortenPath(filename)}`
    : undefined;
}

export function extractFilename(input: unknown): string {
  if (typeof input === "object" && input !== null) {
    const record = input as Record<string, unknown>;
    const path = record.file_path ?? record.filePath ?? record.path ?? record.filename;
    if (typeof path === "string") {
      return path;
    }
  }
  return "";
}

function shortenPath(filePath: string): string {
  // Show last 2-3 path segments for readability
  const parts = filePath.split("/");
  if (parts.length <= 3) {
    return filePath;
  }
  return parts.slice(-3).join("/");
}
