import { createHmac, randomBytes } from "node:crypto";
import { parseScreenCommandLine } from "../../contracts/screen-command";
import type { ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { screenToolName, type ScreenMode } from "../../contracts/screen-tools";
import { confirmedAct } from "./return-guard";
import { documentShortcut, physicalKeys } from "./screen-keys";
import { deniedBeforeTyping, MAX_ACT_LINES } from "./screen-fast-tools";

export { documentShortcut } from "./screen-keys";

/** Only the last risky step in this request. No pictures, typed text or saved approval. */
export type Transition = { readonly clicks: readonly string[] } | { readonly newDocument: true };

function isClick(verb: string): boolean {
  return verb === "click" || verb === "double";
}

// Python accepts every Unicode decimal digit. Decimal sets always run from
// zero to nine, sometimes adjacent to another set. NFKC alone misses e.g. ٣.
function decimalDigit(digit: string): string {
  const code = digit.codePointAt(0)!;
  if (code <= 57) return digit;
  let first = code;
  while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--;
  return String((code - first) % 10);
}

function position({ verb, args }: ReturnType<typeof parseScreenCommandLine>): string | undefined {
  // Element numbers are local to a frame. A later #3 can mean a different control.
  if (!isClick(verb)) return;
  const click =
    /^\(?[\p{White_Space}\u001c-\u001f]*([+-]?\d+(?:\.\d+)?)[\p{White_Space}\u001c-\u001f,]+([+-]?\d+(?:\.\d+)?)(?=$|[\p{White_Space}\u001c-\u001f,;)#])/u.exec(
      args.normalize("NFKC").replace(/\p{Nd}/gu, decimalDigit),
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
  if (screenToolName(toolName) === "point" && input && "instruction" in input) {
    // MCP rejects non-printable instructions, then quotes even a numeric instruction.
    const text = input.instruction;
    if (typeof text === "string" && printable(text))
      return ["point " + JSON.stringify(text.trim())];
    return;
  }
  if (screenToolName(toolName) !== "act" || !input || !("lines" in input)) return;
  const lines: unknown = input.lines;
  if (
    Array.isArray(lines) &&
    lines.length <= MAX_ACT_LINES &&
    lines.every((line): line is string => typeof line === "string")
  )
    return lines;
}

function printable(text: string) {
  return !/(?! )[\p{C}\p{Z}]/u.test(text);
}

function straightQuotes(line: string) {
  return line.replace(/[“”„]/g, '"').replace(/[‘’]/g, "'");
}

// commands.py treats coordinates and #N as overlays, not instructions.
function pointerInstruction({ args, echo }: ReturnType<typeof parseScreenCommandLine>) {
  if (/^(?:#|-?\p{Nd})/u.test(args)) return false;
  const rest = straightQuotes(args);
  if (/^P/.test(echo) && !/^(["']).*\1$/u.test(rest)) return false;
  const value = rest.replace(/^:[\p{White_Space}\u001c-\u001f]*/u, "");
  if (/^["']/.test(value) && !/^(["'])(?:\\.|(?!\1)[^\\])*\1/u.test(value)) return false;
  const text = unquote(value);
  return text.trim().length > 0 && printable(text) && Array.from(text).length <= 200;
}

// gestures.py emits at most one canonical gesture per step. Only settle a single
// phrase: the echoes in an expanded mixed batch don't identify their owner.
const GESTURE =
  /^(move \d+ \d+|click \d+ \d+(?: right)?|double \d+ \d+|drag \d+ \d+ \d+ \d+|scroll \d+ \d+ 0 (-?[1-9]\d{0,4})) \(/;
const SUMMARY =
  /^ \(pointer (done|pressed)(?:(?:, ([1-9]\d*) steps(?:, step median (\d+) ms, max (\d+) ms)?)?(?:, inference median (\d+) ms)?, setup \d+ ms(, first press \d+ ms)?)?\)$/;
const INVALID_NUMBER = /\b(?:0\d|\d{10})/;

function settledPointer(lines: string[], event: ToolResultEvent, mode?: ScreenMode) {
  if (!mode || event.isError || lines.length !== 1 || !lines[0] || /[\r\n]/.test(lines[0]))
    return false;
  const echo = parseScreenCommandLine(straightQuotes(lines[0])).echo;
  const last = event.content.at(-1);
  if (last?.type !== "text" || !last.text.startsWith(echo)) return false;
  const status = last.text.slice(echo.length);
  const rows = event.content.slice(0, -1);
  if (!rows.length) {
    // Both refusals occur before a gesture reaches the executor.
    return (
      status === " (error: no pointer lane)" ||
      (mode === "guide" && status === " (refused: guide mode never acts)")
    );
  }
  const summary = SUMMARY.exec(status);
  if (!summary || mode === "guide" || INVALID_NUMBER.test(status)) return false;
  const [, outcome, steps, median, max, inference, firstPress] = summary;
  // The short "pointer done" form has no count. Never credit extra rows on that alone.
  if (!steps && !inference && rows.length !== 1) return false;
  if ((steps && Number(steps) < rows.length) || Number(median) > Number(max)) return false;
  let pressed = false;
  for (const row of rows) {
    if (row.type !== "text") return false;
    const [, line, scroll] = GESTURE.exec(row.text) ?? [];
    if (
      !line ||
      INVALID_NUMBER.test(line) ||
      (scroll && (Math.abs(Number(scroll)) > 20000 || Number(scroll) % 40))
    )
      return false;
    if (mode === "dry-run") {
      if (pressed || !/^ \(ok, simulated(?:, would ask user)?\)$/.test(row.text.slice(line.length)))
        return false;
    } else if (!confirmedAct([line], { content: [row], isError: false })) return false;
    if (!line.startsWith("move ")) pressed = true;
  }
  // Dexter's timed summary includes first-press time iff a non-move was sent.
  if ((median || inference || firstPress) && !!firstPress !== pressed) return false;
  return outcome === (mode === "dry-run" && pressed ? "pressed" : "done");
}

// Compare the actual text, never command-looking words inside it. An element
// number is frame-local and may have changed before the next attempt.
function payloads(args: string) {
  const element = /^#\p{Nd}{1,6}/u.exec(args);
  // Freefall strips Python whitespace, which includes NEL and the ASCII separators but leaves a BOM.
  const leading = /^[\p{White_Space}\u001c-\u001f]+/u;
  const tail = straightQuotes(args.slice(element?.[0].length ?? 0).replace(leading, ""));
  const colon = tail.startsWith(":");
  const text = colon ? tail.slice(1).replace(leading, "") : tail;
  // Only an element edit can echo the controller's role/name after its
  // quoted value. On ordinary edits all words between the outer quotes count.
  if (element) {
    const echoed =
      /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')[\p{White_Space}\u001c-\u001f]+on [a-z][a-z ]{0,40}?(?: (?:in )?"(?:[^"\\]|\\.)*")?(?:[\p{White_Space}\u001c-\u001f]*\([^()\r\n]{1,300}\))?$/su.exec(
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

/** One request only. Keep no text, screenshots or approvals. Each unresolved
 * dispatch has its own claim, even when an approved retry overlaps the original. */
export function replayGuard() {
  const key = randomBytes(32);
  const digest = (text: string) => createHmac("sha256", key).update(text).digest("hex");
  const uncertain = new Map<string, number>();
  // Another look can shift a suggested target slightly. Probe the circle
  // around the rounded pixel, but count and settle only exact dispatches.
  function nearbyClick(key: string) {
    if (uncertain.has("click:*")) return true;
    if (key === "click:*") return [...uncertain.keys()].some((other) => other.startsWith("click:"));
    const [x, y] = key.slice("click:".length).split(" ").map(Number);
    if (x === undefined || y === undefined) return true;
    for (let dx = -4; dx <= 4; dx++) {
      for (let dy = -4; dy <= 4; dy++) {
        if (dx * dx + dy * dy <= 16 && uncertain.has("click:" + (x + dx) + " " + (y + dy)))
          return true;
      }
    }
    return false;
  }
  // Pi passes the same validated arguments object to both hooks. A weak key
  // distinguishes reused IDs and releases the arguments even if no result arrives.
  const pending = new WeakMap<
    object,
    {
      id: string;
      tool: string;
      parent?: string;
      mode: ScreenMode | undefined;
      issued: string;
      keys: string[];
      pointer: boolean;
    }
  >();
  function claims(lines: readonly string[]) {
    let pointer = false;
    const keys = lines.flatMap((line) => {
      const command = parseScreenCommandLine(line);
      const { verb, args, display } = command;
      // Always leave a release available, even if its own reply was lost.
      // It neither repeats nor clears the batch's uncertain key down.
      if (display || verb === "release") return [];
      if (verb === "point") {
        if (!pointerInstruction(command)) return [];
        pointer = true;
        return ["click:*", digest("drag"), digest("scroll"), digest("move")];
      }
      if (isClick(verb) || (verb === "press" && args.startsWith("#")))
        return ["click:" + (position(command) ?? "*")];
      if (verb === "type" || verb === "open")
        return payloads(args).map((value) =>
          digest(verb + ":" + (verb === "open" ? value.toLowerCase() : value).normalize("NFC")),
        );
      if (verb === "press" || verb === "hold")
        return physicalKeys(verb, args).map((key) => digest("press:" + key));
      // A lost drag or scroll cannot be located reliably from a later picture.
      return [digest(verb)];
    });
    return { keys, pointer };
  }
  return {
    check(previous: Transition | undefined, event: ToolCallEvent, mode?: ScreenMode) {
      const check = checkReplay(previous, event, mode);
      if (check?.reason || !uncertain.size) return check;
      const lines = actLines(event);
      if (!lines) return check;
      const repeat = claims(lines).keys.some(
        (key) => uncertain.has(key) || (key.startsWith("click:") && nearbyClick(key)),
      );
      return repeat
        ? { ...check, reason: "may repeat an earlier action whose result is unknown" }
        : check;
    },
    dispatched(event: ToolCallEvent, mode?: ScreenMode) {
      const lines = actLines(event);
      if (!lines) return;
      const { keys: actions, pointer } = claims(lines);
      if (!actions.length) return;
      for (const key of actions) uncertain.set(key, (uncertain.get(key) ?? 0) + 1);
      pending.set(event.input, {
        id: event.toolCallId,
        tool: event.toolName,
        pointer,
        parent: event.parentToolCallId,
        mode,
        issued: digest(JSON.stringify(pointer ? event.input : lines)),
        keys: actions,
      });
    },
    received(event: ToolResultEvent, mode?: ScreenMode) {
      const tool = screenToolName(event.toolName);
      if (tool !== "act" && tool !== "point") return;
      const call = pending.get(event.input);
      if (!call) return;
      pending.delete(event.input);
      const lines = actLines(event);
      if (
        !lines ||
        call.tool !== event.toolName ||
        call.id !== event.toolCallId ||
        call.parent !== event.parentToolCallId ||
        call.issued !== digest(JSON.stringify(call.pointer ? event.input : lines))
      )
        return;
      // The result hook's mode can belong to another call with this ID.
      // Only a whole live acknowledgment is independent of the dispatch mode.
      const matchingMode = call.mode === mode ? mode : undefined;
      const notSent =
        matchingMode === "drive" && !event.isError && deniedBeforeTyping(lines, event.content);
      if (call.pointer) {
        if (!settledPointer(lines, event, matchingMode)) return;
      } else if (!notSent && !confirmedAct(lines, event, matchingMode)) return;
      for (const key of call.keys) {
        const count = uncertain.get(key);
        if (count === 1) uncertain.delete(key);
        else if (count) uncertain.set(key, count - 1);
      }
    },
  };
}
