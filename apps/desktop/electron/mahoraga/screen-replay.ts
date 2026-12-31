import { createHmac, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import { parseScreenCommandLine } from "../../contracts/screen-command";
import type { ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { asScreenMode, screenToolName, type ScreenMode } from "../../contracts/screen-tools";
import { confirmedAct, straightQuotes } from "./return-guard";
import { classifyToolCall } from "./surface";
import { documentShortcut, physicalKeys } from "./screen-keys";
import { coordinatePair, deniedBeforeTyping, MAX_ACT_LINES } from "./screen-fast-tools";

export { documentShortcut } from "./screen-keys";

// One possible layout for a shifted key, never a claim about the user's layout.
const US_SHIFT = new Map(
  "1! 2@ 3# 4$ 5% 6^ 7& 8* 9( 0) -_ =+ ++ [{ ]} \\| ;: '\" ,< .> /? `~"
    .split(" ")
    .map((pair) => ["shift+" + pair[0], pair[1]!]),
);

/** Only the last risky step in this request. No pictures, typed text or saved approval. */
export type Transition = { readonly clicks: readonly string[] } | { readonly newDocument: true };

function isClick(verb: string): boolean {
  return verb === "click" || verb === "double";
}

// A drag starts with a button press even when its two endpoints coincide.
// Releasing a button or moving the pointer alone must stay available.
function pressesTarget(command: ReturnType<typeof parseScreenCommandLine>) {
  const { verb, args } = command;
  return (
    isClick(verb) ||
    (verb === "point" && pointerInstruction(command)) ||
    (verb === "press" && args.startsWith("#")) ||
    verb === "drag" ||
    (verb === "hold" && physicalKeys(verb, args).includes("mouse"))
  );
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
  return pixelPair(args);
}

// Compare a retry with the button-down pixel of a drag or a move and hold.
// A wait or overlay does not move the pointer. Never infer a cursor position
// from another call, an element number or an intervening action.
function mouseDowns(lines: ReturnType<typeof parseScreenCommandLine>[]) {
  const downs: string[] = [];
  const gestures: string[] = [];
  let moved: string | undefined;
  for (const command of lines) {
    const { verb, args, display } = command;
    if (display || verb === "wait" || (verb === "point" && !pointerInstruction(command))) continue;
    if (verb === "move") {
      moved = pixelPair(args);
      continue;
    }
    const down =
      verb === "hold" && pressesTarget(command)
        ? moved
        : verb === "drag"
          ? pixelPair(args)
          : position(command);
    if (down) {
      downs.push(down);
      if (!isClick(verb)) gestures.push(down);
    }
    moved = undefined;
  }
  return { downs, gestures };
}

function pixelPair(args: string) {
  const click = coordinatePair(args.normalize("NFKC").replace(/\p{Nd}/gu, decimalDigit));
  if (!click) return;
  // Freefall converts a fractional JPEG coordinate to the nearest pixel, with ties to even.
  const pixel = (n: number) => (Math.abs(n % 1) === 0.5 ? 2 * Math.round(n / 2) : Math.round(n));
  return `${pixel(Number(click[1]))} ${pixel(Number(click[2]))}`;
}

/** A repeat of the sequence, or one more press on its final control. A pair of menu clicks
 * alone isn't enough to single out a final control. Ordinary single clicks never arm this. */
function repeated(
  prior: readonly string[],
  clicks: readonly string[],
  gestures: readonly string[] = [],
): boolean {
  // Preserve ordinary multi-click navigation. A drag or mapped hold directly
  // on the protected target still presses it, even among unrelated clicks.
  const final = prior.at(-1);
  const targets = clicks.length === 1 ? clicks : gestures;
  if (final && targets.includes(final) && (prior.length === 1 || new Set(prior).size >= 3))
    return true;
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
  event: ToolCallEvent,
  mode: ScreenMode | undefined,
): { reason?: string; next?: Transition } | undefined {
  // Guide and dry-run are cached observations. The controller may already
  // be acting. Only its own matched non-acting receipt can undo a reservation.
  // Background bypasses neither a pending Drive check nor the person's existing level.
  if (mode === "background" && !previous) return;
  const raw = inputLines(event);
  if (!raw) return;
  const lines = raw.flatMap((line) =>
    typeof line === "string" ? [parseScreenCommandLine(line)] : [],
  );
  const clicks = lines.map(position).filter((point) => point !== undefined);
  const document = lines.some((line) => documentShortcut(line) === "cmd+n");
  const next = document ? ({ newDocument: true } as const) : { clicks };
  if (previous && "newDocument" in previous) {
    if (document) return { reason: "may repeat New Document", next };
    if (lines.some(pressesTarget)) {
      return {
        reason: "may click a target that disappeared when the document changed",
        // An element number alone cannot identify the target of a later retry.
        ...(clicks.length ? { next } : {}),
      };
    }
  }
  // Keep the literal comparison too: an extra drag must not hide a click retry.
  let repeats = false;
  if (previous && "clicks" in previous) {
    const { downs, gestures } = mouseDowns(lines);
    repeats = repeated(previous.clicks, clicks) || repeated(previous.clicks, downs, gestures);
  }
  return {
    ...(repeats ? { reason: "may repeat an earlier click or batch" } : {}),
    ...(mode !== "background" && (document || clicks.length > 1) ? { next } : {}),
  };
}

function inputLines({ toolName, input }: ToolCallEvent | ToolResultEvent): unknown[] | undefined {
  if (screenToolName(toolName) === "point" && input && "instruction" in input) {
    // MCP rejects non-printable instructions, then quotes even a numeric instruction.
    const text = input.instruction;
    if (typeof text === "string" && printable(text))
      return ["point " + JSON.stringify(text.trim())];
    return;
  }
  if (screenToolName(toolName) !== "act" || !input || !("lines" in input)) return;
  const lines: unknown[] | undefined = Array.isArray(input.lines) ? input.lines : undefined;
  if (lines && lines.length <= MAX_ACT_LINES) return lines;
}

function actLines(event: ToolCallEvent | ToolResultEvent): string[] | undefined {
  const lines = inputLines(event);
  if (lines?.every((line): line is string => typeof line === "string")) return lines;
}

// Freefall 0.4.0 refuses these commands before dispatch. It can still
// release held keys, so retire only this one claim, never a whole batch.
function refusedBeforeDispatch(
  lines: readonly string[],
  event: ToolResultEvent,
  mode?: ScreenMode,
) {
  const [line] = lines;
  const [reply] = event.content;
  if (
    lines.length !== 1 ||
    !line ||
    event.isError !== false ||
    event.content.length !== 1 ||
    reply?.type !== "text"
  )
    return false;
  if (mode === "drive") {
    const verb = /^(press|focus) #(?:[1-9]\d{0,4}|100000)$/.exec(line)?.[1];
    // _probe_back_window can refuse focus before the field receives input.
    if (verb === "focus")
      return reply.text === `${line} (refused: a field in a window behind the one in front)`;
    return (
      verb === "press" && reply.text === `${line} (skipped: on the edge of the page's visible area)`
    );
  }
  return (
    mode === "background" &&
    (line === "press cmd+tab" ||
      line === "press cmd+shift+tab" ||
      line === "press cmd+space" ||
      line === "press cmd+option+space") &&
    reply.text === `${line} (refused: background mode)`
  );
}

function printable(text: string) {
  return !/(?! )[\p{C}\p{Z}]/u.test(text);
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
  // An inference duration gives no evidence about the number of gestures.
  if (!steps && rows.length !== 1) return false;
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

// Pi exposes the raw MCP result alongside its model-facing text. Neither a
// wrapper summary nor a lone task ID says that the job finished. This checks
// dispatch through Pi, not the native controller identity or the screen effect.
function taskReceipt(event: ToolResultEvent, tool: "run_task" | "task_status") {
  const { content, structuredContent: raw } = event;
  const part = content[0];
  const source = { server: SCREEN_MCP_SERVER_NAME, tool: "freefall_" + tool };
  if (
    event.isError !== false ||
    !isDeepStrictEqual(event.details, source) ||
    content.length !== 1 ||
    part?.type !== "text" ||
    !raw ||
    typeof raw !== "object" ||
    !("content" in raw)
  )
    return;
  try {
    const value: unknown = JSON.parse(part.text);
    // Canonicalize individual strings, including escaped keys. Rebuilding the
    // whole object would drop duplicate keys and normalize ambiguous numbers.
    const compact = part.text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (token) => {
      if (!token.startsWith('"')) return "";
      return token.includes("\\") ? JSON.stringify(JSON.parse(token)) : token;
    });
    if (
      JSON.stringify(value) !== compact ||
      !value ||
      typeof value !== "object" ||
      !("task_id" in value) ||
      !("title" in value) ||
      !("notes" in value)
    )
      return;
    const { task_id: id, title, notes } = value;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      typeof title !== "string" ||
      !title.trim() ||
      // UTF-8 would substitute U+FFFD and could match a different job.
      /\p{Cs}/u.test(title) ||
      !Array.isArray(notes) ||
      !notes.every((note) => typeof note === "string")
    )
      return;
    // A list start carries all the IDs. Its first job cannot settle the others.
    const status = tool === "task_status";
    const done = status && "state" in value && value.state === "done";
    if (
      !isDeepStrictEqual(value, {
        task_id: id,
        title,
        notes,
        origin: "model",
        state: done ? "done" : "active",
        ...(status ? { outcome: done ? "completed" : null } : {}),
      }) ||
      !isDeepStrictEqual(raw, {
        content,
        ...(raw.isError === false ? { isError: false } : {}),
        ...(raw.structuredContent !== undefined ? { structuredContent: value } : {}),
      })
    )
      return;
    return { id, title, done };
  } catch {
    return;
  }
}

// Pi reports Bash exit status separately from stdout. A successful process
// settles this dispatch only. It cannot establish the effect on the screen.
function shellCompleted(event: ToolResultEvent) {
  const result = event.structuredContent;
  if (!result || typeof result !== "object" || !("wall_time_seconds" in result)) return false;
  const time = result.wall_time_seconds;
  const [reply] = event.content;
  return (
    event.toolName === "bash" &&
    event.isError === false &&
    event.details === undefined &&
    event.content.length === 1 &&
    reply?.type === "text" &&
    typeof reply.text === "string" &&
    "output" in result &&
    typeof result.output === "string" &&
    reply.text === (result.output || "(no output)") &&
    typeof time === "number" &&
    Number.isFinite(time) &&
    time >= 0 &&
    isDeepStrictEqual(result, {
      output: result.output,
      truncated: false,
      exit_code: 0,
      wall_time_seconds: time,
    })
  );
}

/** One request only. Keep no text, screenshots or approvals. Each unresolved
 * dispatch has its own claim, even when an approved retry overlaps the original. */
export function replayGuard() {
  const key = randomBytes(32);
  const digest = (text: string) => createHmac("sha256", key).update(text).digest("hex");
  const uncertain = new Map<string, number>();
  // Like a task, a shell screen command can act anywhere. A missing
  // result must protect both tools, including an equivalent Freefall edit.
  const shellCalls = new WeakMap<object, string | null>();
  // A whole task can do any input. A lost start stays counted without an ID
  // and no later poll can claim it. IDs stay reserved even after completion.
  let outstanding = 0;
  // An explicit mode invalidates the cache. Polling may finish before the
  // next observation. Keep that completion provisional until the mode agrees.
  let awaitingMode: ScreenMode | undefined;
  type Job = {
    title: string;
    parent?: string;
    mode?: ScreenMode;
    selected?: ScreenMode;
    polling: boolean;
  };
  const jobs = new Map<number, Job | null>();
  const taskCalls = new WeakMap<object, { issued: string; mode?: ScreenMode; job?: Job }>();
  const signature = (event: ToolCallEvent | ToolResultEvent) =>
    digest(JSON.stringify([event.toolName, event.toolCallId, event.parentToolCallId, event.input]));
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
  // A possible practice step must not overwrite the previous live risk.
  // Keep only transition objects, never arguments. Overlapping calls can
  // finish in either order, including when Pi reuses an ID.
  const provisional = new WeakMap<Transition, { before?: Transition; skipped: boolean }>();
  function current(step?: Transition): Transition | undefined {
    while (step) {
      const link = provisional.get(step);
      if (!link?.skipped) break;
      step = link.before;
    }
    return step;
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
      reserved?: Transition;
    }
  >();

  function folded(value: string) {
    return value
      .toUpperCase()
      .normalize("NFC")
      .replace(/[\p{White_Space}\u001c-\u001f\p{Sentence_Terminal},;:…]/gu, "");
  }
  const part = (s: string) => digest("edit:" + s);
  const exact = (value: string) => digest("type:" + value.normalize("NFC"));
  function whole(value: string, text = folded(value)) {
    const keys = [exact(value)];
    if (text) keys.push(part(text));
    return keys;
  }

  // Compare a retry's whole edit with the earlier edit or either end of it.
  // Bound the index, including for a large paste. Longer fragments compare
  // by their first or last 16 scalars. Never index individual characters.
  type JoinEnds = { first: string; last: string };
  function edges(text: string, retry: boolean, literal: boolean, joined?: JoinEnds) {
    const keys: string[] = [];
    const limit = 16;
    // Two UTF-16 units per scalar, plus a neighbour to check a cut.
    const width = 2 * (limit + 1);
    const head = Array.from(text.slice(0, width));
    const tail = text.length <= width ? head : Array.from(text.slice(-width));
    if (head.length > limit) {
      const start = head.slice(0, limit).join("");
      const end = tail.slice(-limit).join("");
      // Exactly 16 scalars generated only a whole key on the individual
      // line. A longer retry crossing that boundary needs an end key too.
      if (!joined?.first.startsWith(start) || joined.first === start)
        keys.push(digest((literal ? "exact-start:" : "start:") + start));
      if (!joined?.last.endsWith(end) || joined.last === end)
        keys.push(digest((literal ? "exact-end:" : "end:") + end));
    }
    if (retry) return keys;
    // Don't manufacture a plain field value by cutting off a literal
    // quote in a longer payload or a format mark such as a leading BOM.
    const cut = (chars: string[], i: number) =>
      !/["'\p{Cf}]/u.test(chars.slice(i - 1, i + 1).join(""));
    const fragment = literal ? exact : part;
    for (let n = 2; n <= limit && n < head.length; n++) {
      const start = head.slice(0, n).join("");
      const end = tail.slice(-n).join("");
      if (!joined?.first.startsWith(start) && cut(head, n)) keys.push(fragment(start));
      if (!joined?.last.endsWith(end) && cut(tail, tail.length - n)) keys.push(fragment(end));
    }
    return keys;
  }

  function typing(value: string, retry: boolean, joined?: JoinEnds) {
    const text = folded(value);
    const keys = whole(value, text);
    if (!value) return keys;
    keys.push(...edges(text, retry, false, joined));
    const multiple = /^.{2}/su.test(text);
    if (retry) {
      if (!multiple) keys.push("edit:split");
      if (!text) keys.push("edit:separator");
      const glyph = value.normalize("NFC");
      keys.push(...edges(glyph, true, true));
      if (/^.\p{M}*$/u.test(glyph)) {
        keys.push("edit:modified");
        if (/\P{ASCII}/u.test(glyph)) keys.push("edit:layout");
      }
      return keys;
    }
    if (!joined) {
      keys.push("edit:printable");
      if (multiple) keys.push("edit:split");
      // Folding can leave zero or one scalar. Protect a split-off punctuation or
      // whitespace fragment without treating every unrelated letter as a retry.
      else if (/^.{2}/su.test(value.normalize("NFC"))) keys.push("edit:separator");
    }
    return keys;
  }

  function claims(
    lines: readonly string[],
    retry: boolean,
    reading: "base" | "space" | "us" = "base",
  ) {
    let pointer = false;
    let shiftedSpace = false;
    let shiftedSymbol = false;
    // Keep at most four readings per contiguous edit per pass. The two possible
    // element echoes are independent of the Plus key's fallback to Equal.
    // Apply each interpretation across the batch, never branch per line.
    const edits: { field: number | undefined; forms: string[] }[] = [];
    // A release of all keys can also finish a drag. Remember whether
    // each outstanding hold in this batch is a printable key.
    const held = new Map<string, boolean>();
    // A joined edit adds only fragments crossing a line boundary. Do not
    // invent substrings inside a physical chord or broaden a retry's keys.
    function joined(value: string, first: string, last: string) {
      // Compare only literal fragments across a shifted punctuation boundary.
      // Folding can turn A!B into AB even though the key between them was sent.
      if (reading === "us") {
        const seam = { first: first.normalize("NFC"), last: last.normalize("NFC") };
        return [exact(value), ...edges(value.normalize("NFC"), false, true, seam)];
      }
      return retry
        ? whole(value)
        : typing(value, false, { first: folded(first), last: folded(last) });
    }
    function combine(keys: string[], parts: [string, string, string, string], field?: number) {
      const edit = { field, forms: parts };
      let forms: string[] = parts;
      for (let j = edits.length - 1; j >= 0; j--) {
        const previous = edits[j]!;
        if (field !== undefined && previous.field !== undefined && field !== previous.field) break;
        field ??= previous.field;
        forms = forms.map((value, k) => previous.forms[k]! + value);
        for (const [k, value] of forms.entries()) {
          if (forms.indexOf(value) === k)
            keys.push(...joined(value, previous.forms[k]!, edit.forms[k]!));
        }
      }
      edits.push(edit);
    }

    const keys = lines.flatMap((line, i) => {
      const command = parseScreenCommandLine(line);
      const { verb, args, display } = command;
      // The controller accepts Unicode digits in point overlays. Preserve
      // the edit across those too, without changing the permission parser.
      if (display || (verb === "point" && !pointerInstruction(command))) return [];
      // A matching key-up adds no text and does not move focus. Only join
      // across printable holds seen in this batch, never a mouse release.
      if (verb === "release") {
        const [key] = physicalKeys(verb, args);
        if (key === "all") {
          const onlyPrintable = held.size > 0 && [...held.values()].every(Boolean);
          held.clear();
          if (onlyPrintable) return [];
        } else if (key) {
          const printable = held.get(key);
          held.delete(key);
          if (printable) return [];
        }
      }
      const physical = (verb === "press" && !args.startsWith("#")) || verb === "hold";
      if (!physical && verb !== "type" && verb !== "wait") edits.length = 0;
      // Always leave a release available, even if its own reply was lost.
      // It neither repeats nor clears the batch's uncertain key down.
      if (verb === "release") return [];
      if (verb === "point") {
        pointer = true;
        return ["click:*", digest("drag"), digest("scroll"), digest("move")];
      }
      if (pressesTarget(command)) {
        if (verb === "drag") return [digest(verb), "click:" + (pixelPair(args) ?? "*")];
        if (verb === "hold") {
          edits.length = 0;
          held.set("mouse", false);
          // Only a move immediately before the hold in this batch gives us
          // an intended pixel. A separate call has no reliable cursor position.
          const before = parseScreenCommandLine(lines[i - 1] ?? "");
          const point = before.verb === "move" ? pixelPair(before.args) : undefined;
          return [digest("press:mouse"), "click:" + (point ?? "*")];
        }
        return ["click:" + (position(command) ?? "*")];
      }
      if (verb === "type") {
        const values = payloads(args);
        const keys = values.flatMap((value) => typing(value, retry));
        const id = /^#(\p{Nd}{1,6})/u.exec(args)?.[1];
        const field = id ? Number(id.replace(/\p{Nd}/gu, decimalDigit)) : undefined;
        const short = values[0]!;
        const full = values[1] ?? short;
        combine(keys, [short, full, short, full], field);
        return keys;
      }
      if (verb === "open")
        return payloads(args).map((value) =>
          digest("open:" + value.toLowerCase().normalize("NFC")),
        );
      if (physical) {
        const presses = physicalKeys(verb, args);
        const distinct = new Set(presses);
        // Compare shortcuts by physical key, but keep + and = distinct
        // when counting actual key-downs and joining text below.
        const keys = [...distinct].map((key) => digest("press:" + key.replace(/\+$/, "=")));
        const printable = new Map<string, string>();
        const shortcutHeld =
          held.has("cmd") || held.has("ctrl") || held.has("alt") || held.has("fn");
        for (const key of distinct) {
          const main = /^(?:alt\+)?(?:shift\+)?(.|space)$/u.exec(key)?.[1];
          if (!main) continue;
          if (retry) {
            keys.push("edit:printable");
            break;
          }
          // Freefall resolves characters on the active layout, with an ASCII
          // fallback. Neither that fallback nor an extra Shift/Option layer
          // establishes the actual glyph. Command and Control are shortcuts.
          const glyph = main === "space" ? " " : main;
          keys.push(...whole(glyph));
          if (main === "=" || main === "+") keys.push(...whole(main === "=" ? "+" : "="));
          if (main !== "space") keys.push("edit:layout");
          if (key !== main) keys.push("edit:modified");
          const symbol = !shortcutHeld && US_SHIFT.get(key);
          if (symbol) {
            shiftedSymbol = true;
            if (reading === "us") printable.set(key, symbol);
          } else if (key === "shift+space") {
            shiftedSpace = true;
            if (reading !== "base") printable.set(key, glyph);
          } else if (key === main) printable.set(key, glyph);
          else if (/^shift\+[a-z]$/.test(key))
            printable.set(key, reading === "us" ? glyph.toUpperCase() : glyph);
        }
        if (verb === "hold") {
          // The controller sends no second key-down until a release.
          // Keep the key claim without inserting that glyph twice.
          const key = presses[0]!;
          if (held.get(key)) return keys;
          held.set(key, printable.has(key));
        }
        if (!printable.size) {
          edits.length = 0;
          return keys;
        }
        // Freefall sends the main keys in order. A Tab or other boundary
        // ends one run, leaving the next free to join only later input.
        const seen = new Set<string>();
        const run: string[] = [];
        const ansi: string[] = [];
        const finish = () => {
          if (!run.length) return;
          const text = run.join("");
          const fallback = ansi.join("");
          if (run.length > 1 && !seen.has(text)) {
            seen.add(text);
            if (reading === "us") keys.push(exact(text));
            else keys.push(...whole(text));
            if (fallback !== text) keys.push(...whole(fallback));
          }
          combine(keys, [text, text, fallback, fallback]);
          run.length = 0;
          ansi.length = 0;
        };
        for (const key of presses) {
          const glyph = printable.get(key);
          if (glyph !== undefined) {
            run.push(glyph);
            // Only a bare Plus can fall back to Equal. A plus produced by
            // Shift+Equal must stay intact even next to a bare Plus.
            ansi.push(key === "+" ? "=" : glyph);
          } else {
            finish();
            edits.length = 0;
          }
        }
        finish();
        return keys;
      }
      // A lost drag or scroll cannot be located reliably from a later picture.
      return [digest(verb)];
    });
    return { keys, pointer, shiftedSpace, shiftedSymbol };
  }
  return {
    current,
    check(
      previous: Transition | undefined,
      event: ToolCallEvent,
      mode?: ScreenMode,
      step = classifyToolCall(event.toolName, event.input, mode),
    ) {
      let check = checkReplay(previous, event, mode);
      // While a non-acting reply is missing, either target can still matter.
      for (let step = previous; step && !check?.reason;) {
        step = current(provisional.get(step)?.before);
        if (step) {
          const earlier = checkReplay(step, event, mode);
          if (earlier?.reason) check = earlier;
        }
      }
      const unresolved = outstanding > 0 || (awaitingMode && awaitingMode !== mode);
      if (check?.reason || (!uncertain.size && !unresolved)) return check;
      const lines = actLines(event);
      // A shell command known to drive the screen can repeat any unresolved
      // input. Its target cannot be compared to a Freefall coordinate or field.
      const repeat =
        (step.surface === "shell" && step.kind === "drive") ||
        screenToolName(event.toolName) === "run_task" ||
        (lines &&
          claims(lines, true).keys.some(
            (key) =>
              unresolved || uncertain.has(key) || (key.startsWith("click:") && nearbyClick(key)),
          ));
      return repeat
        ? { ...check, reason: "may repeat an earlier action whose result is unknown" }
        : check;
    },
    dispatched(
      event: ToolCallEvent,
      mode?: ScreenMode,
      next?: Transition,
      before?: Transition,
      step = classifyToolCall(event.toolName, event.input, mode),
    ) {
      if (step.surface === "shell" && step.kind === "drive") {
        outstanding++;
        // Two dispatches sharing the same argument object are ambiguous.
        shellCalls.set(event.input, shellCalls.has(event.input) ? null : signature(event));
        return;
      }
      if (mode && mode === awaitingMode) awaitingMode = undefined;
      const tool = screenToolName(event.toolName);
      if (tool === "run_task") {
        outstanding++;
        // An explicit task mode deliberately invalidates the previous cache.
        const explicit = "mode" in event.input && event.input.mode != null;
        taskCalls.set(event.input, { issued: signature(event), mode: explicit ? undefined : mode });
        return;
      }
      if (tool === "task_status") {
        const { input } = event;
        if (!("id" in input) || typeof input.id !== "number" || Object.keys(input).length !== 1)
          return;
        const job = jobs.get(input.id);
        if (job && job.parent === event.parentToolCallId) {
          // Only a poll begun after acknowledgement can settle the job. If a
          // poll overlaps, fails or disappears, a later reply cannot speak for it.
          if (
            job.polling ||
            (job.mode && job.mode !== mode) ||
            (mode && job.selected && job.selected !== mode)
          )
            jobs.set(input.id, null);
          else {
            job.polling = true;
            taskCalls.set(input, { issued: signature(event), mode, job });
          }
        }
        return;
      }
      const lines = actLines(event);
      if (!lines) return;
      const { keys, pointer, shiftedSpace, shiftedSymbol } = claims(lines, false);
      // Preserve the original runs and the Shift+Space reading. Add at most
      // one US interpretation of the entire batch, never branch per symbol.
      const spaces = shiftedSpace ? claims(lines, false, "space").keys : [];
      const symbols = shiftedSymbol ? claims(lines, false, "us").keys : [];
      const actions =
        shiftedSpace || shiftedSymbol ? [...new Set(keys.concat(spaces, symbols))] : keys;
      if (!actions.length) return;
      for (const key of actions) uncertain.set(key, (uncertain.get(key) ?? 0) + 1);
      const reserved = mode === "guide" || mode === "dry-run" ? next : undefined;
      if (reserved) provisional.set(reserved, { before, skipped: false });
      pending.set(event.input, {
        id: event.toolCallId,
        tool: event.toolName,
        pointer,
        parent: event.parentToolCallId,
        mode,
        issued: digest(JSON.stringify(pointer ? event.input : lines)),
        keys: actions,
        reserved,
      });
    },
    received(event: ToolResultEvent, mode?: ScreenMode) {
      const tool = screenToolName(event.toolName);
      if (shellCalls.has(event.input)) {
        const issued = shellCalls.get(event.input);
        shellCalls.set(event.input, null);
        if (issued && issued === signature(event) && shellCompleted(event)) outstanding--;
        return;
      }
      const task = taskCalls.get(event.input);
      if (task) {
        taskCalls.delete(event.input);
        if (
          (tool !== "run_task" && tool !== "task_status") ||
          task.issued !== signature(event) ||
          (task.mode && task.mode !== mode)
        )
          return;
        const row = taskReceipt(event, tool);
        if (!row) return;
        if (tool === "run_task") {
          const selected = asScreenMode(event.input.mode);
          if (event.input.mode != null && (!selected || (mode && selected !== mode))) return;
          const accepted = row.title === event.input.text && !jobs.has(row.id);
          jobs.set(
            row.id,
            accepted
              ? {
                  title: digest(row.title),
                  parent: event.parentToolCallId,
                  selected,
                  mode,
                  polling: false,
                }
              : null,
          );
        } else if (
          task.job &&
          task.job === jobs.get(row.id) &&
          (!mode || !task.job.selected || mode === task.job.selected) &&
          digest(row.title) === task.job.title
        ) {
          if (row.done) {
            jobs.set(row.id, null);
            if (!mode && task.job.selected) {
              if (awaitingMode && awaitingMode !== task.job.selected) return;
              awaitingMode = task.job.selected;
            }
            outstanding--;
          } else {
            task.job.polling = false;
            task.job.mode = mode;
          }
        }
        return;
      }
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
        (matchingMode === "drive" && !event.isError && deniedBeforeTyping(lines, event.content)) ||
        refusedBeforeDispatch(lines, event, matchingMode);
      if (call.pointer) {
        if (!settledPointer(lines, event, matchingMode)) return;
      } else if (!notSent && !confirmedAct(lines, event, matchingMode)) return;
      if (call.reserved) {
        // A plain live (ok) is valid even if the cached mode was Guide.
        // Only a whole matched practice/refusal can retire this transition.
        if (confirmedAct(lines, event)) provisional.delete(call.reserved);
        else {
          const link = provisional.get(call.reserved);
          if (link) link.skipped = true;
        }
      }
      for (const key of call.keys) {
        const count = uncertain.get(key);
        if (count === 1) uncertain.delete(key);
        else if (count) uncertain.set(key, count - 1);
      }
    },
  };
}
