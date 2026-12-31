import { createHmac, randomBytes } from "node:crypto";
import { parseScreenCommandLine } from "../../contracts/screen-command";
import type { ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { screenToolName, type ScreenMode } from "../../contracts/screen-tools";
import { confirmedAct } from "./return-guard";
import { deniedBeforeTyping, MAX_ACT_LINES } from "./screen-fast-tools";

/** Only the last risky step in this request. No pictures, typed text or saved approval. */
export type Transition = { readonly clicks: readonly string[] } | { readonly newDocument: true };

function isClick(verb: string): boolean {
  return verb === "click" || verb === "double";
}

function position({ verb, args }: ReturnType<typeof parseScreenCommandLine>): string | undefined {
  // Element numbers are local to a frame. A later #3 can mean a different control.
  if (!isClick(verb)) return;
  const click = /^\(?\s*([+-]?\d+(?:\.\d+)?)[\s,]+([+-]?\d+(?:\.\d+)?)(?=$|[\s,;)#])/u.exec(
    args.normalize("NFKC"),
  );
  if (!click) return;
  // Freefall converts a fractional JPEG coordinate to the nearest pixel, with ties to even.
  const pixel = (n: number) => (Math.abs(n % 1) === 0.5 ? 2 * Math.round(n / 2) : Math.round(n));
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
    typeof line === "string" ? [parseScreenCommandLine(line)] : [],
  );
  const clicks = lines.map(position).filter((point) => point !== undefined);
  const document = lines.some((line) => documentShortcut(line) === "cmd+n");
  const next = document ? ({ newDocument: true } as const) : { clicks };
  if (previous && "newDocument" in previous) {
    if (document) return { reason: "may repeat New Document", next };
    if (
      lines.some(({ verb, args }) => isClick(verb) || (verb === "press" && args.startsWith("#")))
    ) {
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

function actLines({ toolName, input }: ToolCallEvent | ToolResultEvent): string[] | undefined {
  if (screenToolName(toolName) !== "act" || !input || !("lines" in input)) return;
  const lines: unknown = input.lines;
  if (
    Array.isArray(lines) &&
    lines.length <= MAX_ACT_LINES &&
    lines.every((line): line is string => typeof line === "string")
  )
    return lines;
}

// Compare the actual text, never command-looking words inside it. An element
// number is frame-local and may have changed before the next attempt.
function payloads(args: string) {
  const element = /^#\p{Nd}{1,6}/u.exec(args);
  const tail = args
    .slice(element?.[0].length ?? 0)
    .replace(/^[\s\u0085\u001c-\u001f]+/, "")
    .replace(/[“”„]/g, '"')
    .replace(/[‘’]/g, "'");
  const colon = tail.startsWith(":");
  const text = colon ? tail.slice(1).replace(/^[\s\u0085\u001c-\u001f]+/, "") : tail;
  // Only an element edit can echo the controller's role/name after its
  // quoted value. On ordinary edits all words between the outer quotes count.
  if (element) {
    const echoed =
      /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')[\s\u0085\u001c-\u001f]+on [a-z][a-z ]{0,40}?(?: (?:in )?"(?:[^"\\]|\\.)*")?(?:\s*\([^()\r\n]{1,300}\))?$/s.exec(
        text,
      );
    // Some controllers test for a field echo before consuming the colon.
    // Keep both the short value and the possible literal suffix protected.
    if (echoed?.[1]) return colon ? [unquote(echoed[1]), unquote(text)] : [unquote(echoed[1])];
  }
  return [unquote(text)];
}

function unquote(text: string) {
  if (text.length < 2 || !/^["']/.test(text) || text.at(-1) !== text[0]) return text;
  return text
    .slice(1, -1)
    .replace(/\\([nt"'\\])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
}

// Only for comparing attempted input. Match the Mac key Freefall sends,
// including both modifier sides. Backspace and forward delete are distinct.
const keyNames = new Map(
  [
    ["cmd", "command", "meta", "super", "win", "⌘", "rightcmd", "rightwin"],
    ["shift", "⇧", "rightshift"],
    ["ctrl", "control", "ctl", "⌃", "rightcontrol", "rightctrl"],
    ["alt", "option", "opt", "⌥", "rightoption", "rightalt"],
    ["return", "enter", "ret", "↩"],
    ["escape", "esc"],
    ["delete", "backspace", "bksp"],
    ["forwarddelete", "del"],
    ["pageup", "pgup", "page_up"],
    ["pagedown", "pgdn", "page_down"],
    ["left", "arrowleft"],
    ["right", "arrowright"],
    ["up", "arrowup"],
    ["down", "arrowdown"],
    ["space", "spacebar"],
    ["-", "minus"],
    ["=", "equal", "equals", "+", "plus"],
    [",", "comma"],
    [".", "period"],
    ["/", "slash"],
    ["\\", "backslash"],
    [";", "semicolon"],
    ["'", "quote"],
    ["`", "grave", "backtick"],
  ].flatMap(([key, ...aliases]) => aliases.map((alias) => [alias, key] as const)),
);

function physicalKeys(verb: string, args: string) {
  // A trailing ++ is a literal plus. The shortcut used to recognize document
  // transitions strips punctuation and truncates long chords, so use args here.
  const keys = args.toLowerCase().normalize("NFKC").replace(/[‘’]/g, "'");
  const chord =
    verb === "press" && keys.includes("+")
      ? keys
          .replace(/[\s\u0085\u001c-\u001f]/g, "")
          .replace(/\+\+$/, "+plus")
          .split("+")
      : [/[^\p{White_Space}\u001c-\u001f,]+/u.exec(keys)?.[0] ?? ""];
  // The Mac planner combines modifier flags, then presses each main key
  // independently. Repeated aliases do not add another modifier.
  const modifiers = new Set<string>();
  const mains: string[] = [];
  for (const token of chord) {
    const key = keyNames.get(token) ?? token;
    if (/^(?:cmd|ctrl|alt|shift|fn)$/.test(key)) modifiers.add(key);
    else mains.push(key);
  }
  const flags = [...modifiers].sort();
  return mains.length ? mains.map((key) => [...flags, key].join("+")) : [flags.join("+")];
}

/** Retain the existing conservative shortcut check for decorated lines too. */
export function documentShortcut({
  verb,
  args,
  shortcut,
}: ReturnType<typeof parseScreenCommandLine>) {
  if (verb !== "press") return;
  const presses = physicalKeys(verb, args);
  if (shortcut === "cmd+n" || presses.includes("cmd+n")) return "cmd+n";
  if (shortcut === "cmd+shift+t" || presses.includes("cmd+shift+t")) return "cmd+shift+t";
}

/** One request only. Keep no text, screenshots or approvals. Each unresolved
 * dispatch has its own claim, even when an approved retry overlaps the original. */
export function replayGuard() {
  const key = randomBytes(32);
  const digest = (text: string) => createHmac("sha256", key).update(text).digest("hex");
  const uncertain = new Map<string, number>();
  // Pi passes the same validated arguments object to both hooks. A weak key
  // distinguishes reused IDs and releases the arguments even if no result arrives.
  const pending = new WeakMap<
    object,
    { id: string; parent?: string; mode: ScreenMode | undefined; issued: string; keys: string[] }
  >();
  function keys(lines: readonly string[]) {
    return lines.flatMap((line) => {
      const command = parseScreenCommandLine(line);
      const { verb, args, display } = command;
      // Always leave a release available, even if its own reply was lost.
      // It neither repeats nor clears the batch's uncertain key down.
      if (display || verb === "release") return [];
      if (isClick(verb) || (verb === "press" && args.startsWith("#")))
        return ["click:" + (position(command) ?? "*")];
      if (verb === "type" || verb === "open")
        return payloads(args).map((value) =>
          digest(verb + ":" + (verb === "open" ? value.toLowerCase() : value)),
        );
      if (verb === "press" || verb === "hold")
        return physicalKeys(verb, args).map((key) => digest("press:" + key));
      // A lost drag or scroll cannot be located reliably from a later picture.
      return [digest(verb)];
    });
  }
  return {
    check(previous: Transition | undefined, event: ToolCallEvent, mode?: ScreenMode) {
      const check = checkReplay(previous, event, mode);
      if (check?.reason || !uncertain.size) return check;
      const lines = actLines(event);
      if (!lines) return check;
      const repeat = keys(lines).some((key) => {
        if (uncertain.has(key)) return true;
        if (!key.startsWith("click:")) return false;
        if (key === "click:*")
          return [...uncertain.keys()].some((other) => other.startsWith("click:"));
        return uncertain.has("click:*");
      });
      return repeat
        ? { ...check, reason: "may repeat an earlier action whose result is unknown" }
        : check;
    },
    dispatched(event: ToolCallEvent, mode?: ScreenMode) {
      const lines = actLines(event);
      if (!lines) return;
      const actions = keys(lines);
      if (!actions.length) return;
      for (const key of actions) uncertain.set(key, (uncertain.get(key) ?? 0) + 1);
      pending.set(event.input, {
        id: event.toolCallId,
        parent: event.parentToolCallId,
        mode,
        issued: digest(JSON.stringify(lines)),
        keys: actions,
      });
    },
    received(event: ToolResultEvent, mode?: ScreenMode) {
      if (screenToolName(event.toolName) !== "act") return;
      const call = pending.get(event.input);
      if (!call) return;
      pending.delete(event.input);
      const lines = actLines(event);
      if (
        !lines ||
        call.id !== event.toolCallId ||
        call.parent !== event.parentToolCallId ||
        call.issued !== digest(JSON.stringify(lines))
      )
        return;
      // The result hook's mode can belong to another call with this ID.
      // Only a whole live acknowledgment is independent of the dispatch mode.
      const matchingMode = call.mode === mode ? mode : undefined;
      const notSent =
        matchingMode === "drive" && !event.isError && deniedBeforeTyping(lines, event.content);
      if (!notSent && !confirmedAct(lines, event, matchingMode)) return;
      for (const key of call.keys) {
        const count = uncertain.get(key);
        if (count === 1) uncertain.delete(key);
        else if (count) uncertain.set(key, count - 1);
      }
    },
  };
}
