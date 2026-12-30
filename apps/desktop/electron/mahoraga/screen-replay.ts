import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { screenToolName, type ScreenMode } from "../../contracts/screen-tools";
import { MAX_ACT_LINES } from "./screen-fast-tools";

export const screenCommand = (line: string) =>
  line.trimStart().replace(/^(?:[-*•>]+\s*|\d+[.)]\s+|`+)/, "");

export function shortcut(command: string): string | undefined {
  const keys = /^(?:press|hotkey|key|keypress)\b(.*)/i.exec(command)?.[1];
  if (!keys) return;
  return keys
    .replace(/\s+(?:#(?!\d)|\/\/).*$/, "")
    .toLowerCase()
    .replace(/[\s();`]/g, "")
    .split("+", 4)
    .map((key) => {
      if (/^(?:command|meta|super|win|⌘|rightcmd|rightwin)$/.test(key)) return "cmd";
      return key === "⇧" || key === "rightshift" ? "shift" : key;
    })
    .sort()
    .join("+");
}

/** Only the last risky step in this request. No pictures, typed text or saved approval. */
export type Transition = { readonly clicks: readonly string[] } | { readonly newDocument: true };

function position(line: string): string | undefined {
  // Element numbers are local to a frame. A later #3 can mean a different control.
  const click =
    /^(?:click|double|(?:double|right)[\s_-]*click|dblclick)\b\s*\(?\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)\b/i.exec(
      line,
    );
  if (!click) return;
  // Freefall converts a fractional JPEG coordinate to the nearest pixel, with ties to even.
  const pixel = (n: number) => (n % 1 === 0.5 ? 2 * Math.round(n / 2) : Math.round(n));
  return `${pixel(Number(click[1]))} ${pixel(Number(click[2]))}`;
}

/** A repeat of the sequence, or one more press on its final control. A pair of menu clicks
 * alone isn't enough to single out a final control. Ordinary single clicks never arm this. */
function repeated(prior: readonly string[], clicks: readonly string[]): boolean {
  // A single saved target came from a separate approval after a document change.
  if (clicks.length === 1)
    return (prior.length === 1 || new Set(prior).size >= 3) && clicks[0] === prior.at(-1);
  // A stale image can prompt the model to redo only the tail of the batch.
  const tail = prior.slice(-3);
  return (
    tail.length >= 2 &&
    clicks.some((_, start) => tail.every((point, i) => clicks[start + i] === point))
  );
}

/**
 * Neither elapsed time nor a later sequence proves the effect or establishes that a dialog
 * is still open. Without device evidence a possible replay needs its own confirmation.
 * A device-backed verdict waits for #235, #132, native cancellation and the agreed interface.
 */
export function checkReplay(
  previous: Transition | undefined,
  { toolName, input }: ToolCallEvent,
  mode: ScreenMode | undefined,
): { reason?: string; next?: Transition } | undefined {
  if (screenToolName(toolName) !== "act" || mode === "guide" || mode === "dry-run") return;
  // Background bypasses neither a pending Drive check nor the person's existing level.
  if (mode === "background" && !previous) return;
  if (!("lines" in input) || !Array.isArray(input.lines) || input.lines.length > MAX_ACT_LINES)
    return;
  const lines = input.lines.flatMap((line: unknown) =>
    typeof line === "string" ? [screenCommand(line)] : [],
  );
  const clicks = lines.map(position).filter((point) => point !== undefined);
  const document = lines.some((line) => shortcut(line) === "cmd+n");
  const next = document ? ({ newDocument: true } as const) : { clicks };
  if (previous && "newDocument" in previous) {
    if (document) return { reason: "may repeat New Document", next };
    if (clicks.length || lines.some((line) => /^(?:click|press)\s+#/i.test(line))) {
      return {
        reason: "may click a target that disappeared when the document changed",
        // An element number alone cannot identify the target of a later retry.
        ...(clicks.length ? { next } : {}),
      };
    }
  }
  const repeats = previous && "clicks" in previous && repeated(previous.clicks, clicks);
  return {
    ...(repeats ? { reason: "may repeat an earlier click or batch" } : {}),
    ...(mode !== "background" && (document || clicks.length > 1) ? { next } : {}),
  };
}
