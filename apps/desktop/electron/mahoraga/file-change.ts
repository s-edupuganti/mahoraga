import { existsSync } from "node:fs";
import { type AskedStep, quoted } from "../../contracts/built-in-screen-words";
import { isRecord } from "../../contracts/screen-driver-tools";
import { fullPath, toolPaths } from "./own-settings";

function marked(sign: "-" | "+", text: string): string[] {
  return text === "" ? [] : text.split("\n").map((line) => `${sign} ${line}`);
}

function editedText(edits: unknown): string | undefined {
  if (!Array.isArray(edits) || edits.length === 0) return undefined;
  const changes: string[] = [];
  for (const edit of edits as readonly unknown[]) {
    if (!isRecord(edit)) return undefined;
    const { oldText, newText } = edit;
    if (typeof oldText !== "string" || typeof newText !== "string") return undefined;
    changes.push([...marked("-", oldText), ...marked("+", newText)].join("\n"));
  }
  return changes.join("\n\n");
}

export function fileChange(
  toolName: string,
  { path, content, edits }: Readonly<Record<string, unknown>>,
  cwd: string,
): Required<AskedStep> | undefined {
  if (typeof path !== "string") return undefined;
  if (toolName === "write" && typeof content === "string") {
    const there = toolPaths(path).some((written) => existsSync(fullPath(cwd, written)));
    const verb = there ? "Replace all of" : "Create";
    return { words: `${verb} ${quoted(path)} with the text below.`, step: content };
  }
  const step = toolName === "edit" ? editedText(edits) : undefined;
  if (step === undefined) return undefined;
  return {
    words: `Edit part of ${quoted(path)}. Below, - marks text that goes and + marks text that comes.`,
    step,
  };
}
