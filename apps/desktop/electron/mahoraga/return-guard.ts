import type { ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { notRunReason } from "../../contracts/held-step";
import { parseScreenCommandLine } from "../../contracts/screen-command";
import { screenOutcomeOf } from "../../contracts/screen-outcome";
import {
  freefallToolName,
  isOwnScreenTool,
  onlyPoints,
  SCREEN_DO,
  screenToolName,
  type ScreenMode,
} from "../../contracts/screen-tools";
import type { Message } from "./captures";
import { physicalKeys } from "./screen-keys";
import { isPacingWait } from "./screen-pacing";
import type { ToolCallClass } from "./surface";

const HINT =
  "Freefall may ask outside this chat. Check the folder and action before choosing Now or Cancel.";
export const RETURN_UNCONFIRMED =
  "Return was not confirmed. Earlier input may have run. Stop and report what is uncertain. Do not repeat it or try another action.";
const HOLD = notRunReason("screen", RETURN_UNCONFIRMED);
const UNVERIFIED_MODIFIER = notRunReason(
  "screen",
  "Mahoraga cannot verify a held modifier key across steps. Check the screen and use one press command for the complete shortcut. Do not replay earlier input.",
);
const READ_OR_STOP = new Set(["observe", "task_status", "tasks", "stop"]);

// Freefall 0.4 commands.py _clean changes the issued line before echoing it.
// Leave the receipt untouched, including all its punctuation and status text.
function commandEcho(line: string) {
  return line
    .replace(/[“”„]/g, '"')
    .replace(/[‘’]/g, "'")
    .trim()
    .replace(/^(?:[-*•>]+\s*|\p{Nd}+[.)]\s+|`+)/u, "")
    .replace(/(?<!`)`+$/, "")
    .trim()
    .replace(/^([A-Za-z_]+)\((.*)\)\s*;?$/, "$1 $2");
}

// gate.py LINE_BREAKS and commands.py _unquote. In quotes, each pair of
// backslashes is literal. Outside them, even a single backslash is literal.
function typesReturn(args: string) {
  const tail = args.trim();
  const payload = tail
    .replace(/^#\p{Nd}{1,6}/u, "")
    .trimStart()
    .replace(/^:/, "")
    .trimStart();
  // For type #N the controller may drop a repeated "on textfield ..." from
  // its history. Only the quoted payload is typed. Keep the full expected echo.
  const quoted =
    tail.startsWith("#") && /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')(?=\s+on )/s.exec(payload);
  const text = quoted ? quoted[0] : payload;
  if (/[\n\r\u0003\v\f\u001c-\u001e\u0085\u2028\u2029]/u.test(text)) return true;
  return /^["']/.test(text) && text.at(-1) === text[0] && text.replace(/\\\\/g, "").includes("\\n");
}

// Match command verbs only. Text, comments and field labels aren't key presses.
function stepOf(line: string) {
  const match = /^(press|key|hotkey|keypress|hold|type|write|wait|sleep)\b(.*)/isu.exec(
    commandEcho(line),
  );
  if (!match) return;
  const verb = match[1]?.toLowerCase();
  if (verb === "type" || verb === "write") return typesReturn(match[2] ?? "") ? "return" : "type";
  if (verb === "wait" || verb === "sleep") return "wait";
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
    keys.some((key) => /^(?:control|ctrl|ctl|⌃|rightcontrol|rightctrl)$/.test(key)) &&
    keys.some((key) => /^[mjo]$/.test(key))
  )
    return "return";
  if (
    keys.length === 3 &&
    keys.includes("g") &&
    keys.some((key) => /^(?:cmd|command|meta|super|win|⌘|rightcmd|rightwin)$/.test(key)) &&
    keys.some((key) => /^(?:shift|⇧|rightshift)$/.test(key))
  )
    return "folder";
}

/** Freefall dispatches the whole batch in its current mode, which can differ from our last look. */
export function inputBatchRefusal(lines: readonly unknown[]) {
  let boundary: "folder" | "return" | undefined;
  for (const line of lines) {
    const step = typeof line === "string" ? stepOf(line) : undefined;
    if (step === "wait") continue;
    if (boundary === "return")
      return notRunReason(
        "screen",
        "Return must be the last input in a batch. Nothing from this batch ran. Check its receipt and the screen before planning any further input.",
      );
    if (boundary === "folder") {
      return notRunReason(
        "screen",
        "the folder shortcut changes focus. No input from this batch was sent. Open Go to Folder alone, then take a new look and verify the sheet and focus before typing. Recheck the path before pressing Return separately.",
      );
    }
    if (step === "return" || step === "folder") boundary = step;
  }
}

// Freefall 0.4 commands.py takes the first comma/space-delimited key, even
// when more arguments follow. act/keys.py aliases count on either side.
const MODIFIERS =
  /^(?:cmd|command|meta|super|win|⌘|rightcmd|rightwin|shift|⇧|rightshift|fn|control|ctrl|ctl|⌃|rightcontrol|rightctrl|option|opt|alt|⌥|rightoption|rightalt)$/i;
function holdsModifier(name: string, input: Readonly<Record<string, unknown>>) {
  if ((name !== SCREEN_DO && screenToolName(name) !== "act") || !Array.isArray(input.lines))
    return false;
  return input.lines.some((line: unknown) => {
    if (typeof line !== "string") return false;
    const { verb, args } = parseScreenCommandLine(line);
    if (verb !== "hold") return false;
    const key = /[^\p{White_Space}\u001c-\u001f,]+/u.exec(args)?.[0];
    return key !== undefined && MODIFIERS.test(key);
  });
}

function fastInput(name: string, args: Readonly<Record<string, unknown>>) {
  return (
    isOwnScreenTool(name) &&
    (name !== SCREEN_DO ||
      !Array.isArray(args.lines) ||
      args.lines.some((line: unknown) => typeof line !== "string" || stepOf(line) !== "wait"))
  );
}

/** A script cannot give its model a new turn by looking, or by awaiting an
 * acknowledgement. Track actual calls and their descendants, never script text. */
function scriptGuard(scripts: number, competing: boolean) {
  const parents = new Set<string>();
  const running = new Set<string>();
  let needsTurn = false;
  const nested = ({ parentToolCallId }: ToolCallEvent) =>
    parentToolCallId !== undefined && parents.has(parentToolCallId);
  const boundary = ({ toolName, input }: ToolCallEvent) => {
    const tool = screenToolName(toolName);
    // run_task can return while the job is active. Keep the rest of this
    // script read-only on screen, even after a task ID arrives.
    if (tool === "run_task") return true;
    return (
      tool === "act" &&
      "lines" in input &&
      Array.isArray(input.lines) &&
      input.lines.some((line: unknown) => {
        const step = typeof line === "string" && stepOf(line);
        return step === "return" || step === "folder";
      })
    );
  };
  const inputCall = ({ toolName }: ToolCallEvent, step: ToolCallClass) => {
    const tool = screenToolName(toolName);
    return (step.surface === "shell" && step.kind === "drive") || (tool && !READ_OR_STOP.has(tool));
  };
  return {
    refusal(event: ToolCallEvent, step: ToolCallClass) {
      // A sibling shell click can be approved before the script even starts.
      if (
        scripts &&
        event.parentToolCallId === undefined &&
        step.surface === "shell" &&
        step.kind === "drive"
      )
        return notRunReason(
          "shell",
          "screen input cannot run beside a script. Check the screen before planning further input.",
        );
      if (!nested(event) || !(inputCall(event, step) || fastInput(event.toolName, event.input)))
        return;
      // A script can catch a refusal and send the rest of the shortcut.
      // The rejected call never reaches dispatched(), so retire input here.
      if (holdsModifier(event.toolName, event.input)) {
        needsTurn = true;
        return UNVERIFIED_MODIFIER;
      }
      if (needsTurn || scripts > 1 || competing || (running.size && boundary(event)))
        return notRunReason(
          "screen",
          "this script cannot combine screen input with another action here. Stop the script. Do not replay input. Check the latest screen and receipts before choosing the next step.",
        );
    },
    dispatched(event: ToolCallEvent, step: ToolCallClass) {
      if (!nested(event)) {
        if (event.toolName === "codemode") parents.add(event.toolCallId);
        return;
      }
      // A fast tool carries the script's identity. Reserve input at its actual raw call.
      parents.add(event.toolCallId);
      if (inputCall(event, step)) running.add(event.toolCallId);
      needsTurn ||= boundary(event);
    },
    received(id: string) {
      running.delete(id);
    },
  };
}

/** Inspect the complete reply before any sibling is approved. Even sequential execution
 * cannot give the model a new look between calls it has already issued. */
export function screenReply(message?: Extract<Message, { role: "assistant" }>) {
  const calls = message?.content.filter((part) => part.type === "toolCall") ?? [];
  const multipleCalls = calls.length > 1;
  const counts = new Map<string, number>();
  for (const { id } of calls) counts.set(id, (counts.get(id) ?? 0) + 1);
  const actions = multipleCalls
    ? calls.filter(({ name, arguments: args }) => fastInput(name, args))
    : [];
  // A split shortcut may span sibling calls scheduled in either order.
  const splitShortcut =
    multipleCalls && calls.some(({ name, arguments: args }) => holdsModifier(name, args));
  // A raw hold can compete with a script or shell action too.
  const competing = actions.length > 0 || splitShortcut;
  const conflict =
    actions.length > 1 &&
    actions.some(
      ({ name, arguments: args }) =>
        name !== SCREEN_DO ||
        !Array.isArray(args.lines) ||
        args.lines.some((line: unknown) => {
          const step = typeof line === "string" && stepOf(line);
          return step === "return" || step === "folder";
        }),
    );
  return {
    multipleCalls,
    script: scriptGuard(calls.filter(({ name }) => name === "codemode").length, competing),
    parallelScreenAction: competing,
    refusal(name: string, args: Readonly<Record<string, unknown>>, topLevelId?: string) {
      // Check the actual call too, including a single raw action inside a script.
      // A mode change can make a simulated hold real before it reaches Freefall.
      if (holdsModifier(name, args) || (splitShortcut && fastInput(name, args)))
        return UNVERIFIED_MODIFIER;
      if (conflict && fastInput(name, args))
        return notRunReason(
          "screen",
          "you must separate screen actions when opening Go to Folder, pressing Return or handing off a job. Check the screen after each action before choosing the next.",
        );
      // Pi keys child receipts as parent/1, parent/2, etc. A sibling look
      // with the same or an ancestor ID could consume the action's receipts.
      if (
        topLevelId !== undefined &&
        (isOwnScreenTool(name) || name === "codemode") &&
        ((counts.get(topLevelId) ?? 0) > 1 ||
          calls.some(
            ({ id }) =>
              typeof id === "string" &&
              (id.startsWith(topLevelId + "/") || topLevelId.startsWith(id + "/")),
          ))
      )
        return notRunReason(
          "screen",
          "calls in this reply have overlapping tool call IDs. This call did not run. Check the screen before planning one call at a time.",
        );
    },
  };
}

// Freefall 0.4 verified_focus and element_describe report a role, optionally
// followed by a quoted name (80 characters). Only accept known editable Mac roles. The
// timeline's broader outcome labels cannot establish that the entire reply succeeded.
const TYPED_INTO =
  /^ \(ok, into (?:textfield|textarea|searchfield|combobox)(?: "((?:[^"\\\p{C}\p{Zl}\p{Zp}]|\\["\\]){1,80})")?\)$/u;

const GUIDE_REFUSED = " (refused: guide mode never acts)";
const WINDOW_RAISED = " (ok, its window came to the front first)";

function confirmed(
  lines: readonly string[],
  content: ToolResultEvent["content"],
  nonActing?: "guide" | "dry-run",
): boolean {
  // dispatch.py ends the batch at the first hard Guide refusal. This
  // exception never credits a missing action after a live or mixed reply.
  if (nonActing === "guide" && content.length && content.length < lines.length) {
    const end = content.length - 1;
    const last = content[end];
    return (
      last?.type === "text" &&
      !/[\r\n\u2028\u2029]/.test(last.text) &&
      last.text === lines[end] + GUIDE_REFUSED &&
      lines.slice(0, end).every((line) => onlyPoints({ lines: [line] })) &&
      // Include the refusal so an earlier one cannot appear terminal.
      confirmed(lines.slice(0, content.length), content, nonActing)
    );
  }
  return (
    content.length === lines.length &&
    lines.every((line, index) => {
      const part = content[index];
      if (part?.type !== "text" || !part.text.startsWith(line)) return false;
      const status = part.text.slice(line.length);
      const typing = /^(?:type|write)\b/i.test(line);
      // Only the exact text we asked to type may span lines. A status never can.
      if (/[\r\n\u2028\u2029]/.test(typing ? status : part.text)) return false;
      // A whole non-acting batch must account for each line. A plain "ok" on
      // another key or edit could have been a live action after a menu switch.
      if (nonActing) {
        if (status === " (ok)") return onlyPoints({ lines: [line] });
        if (nonActing === "guide")
          return (
            (status === GUIDE_REFUSED && index === content.length - 1) ||
            status === " (error: guide_mode: Guide never acts)"
          );
        return (
          status === " (simulated)" ||
          status === " (ok, simulated)" ||
          status === " (ok, would ask user)" ||
          status === " (ok, simulated, would ask user)"
        );
      }
      if (status === " (ok)") return true;
      if (status === WINDOW_RAISED) return /^(?:press|click)\s+#\d{1,6}$/i.test(line);
      if (!typing) return false;
      const match = TYPED_INTO.exec(status);
      return match !== null && (match[1] === undefined || match[1].trim() === match[1]);
    })
  );
}

// Match Freefall's full echo, including any retained comment. Python strips
// NEL and ASCII separators but leaves a BOM in the text. This comparison is
// separate from the conservative shortcut detection and Return checks.
const SPACE = /[\p{White_Space}\u001c-\u001f]/u;
function strip(text: string) {
  let start = 0;
  let end = text.length;
  while (start < end && SPACE.test(text.charAt(start))) start++;
  while (end > start && SPACE.test(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

function replayEcho(text: string) {
  const unlisted = strip(text).replace(
    /^(?:[-*•>]+|\p{Nd}+[.)](?=[\p{White_Space}\u001c-\u001f])|`+)/u,
    "",
  );
  return strip(unlisted.replace(/(?<!`)`+$/, "")).replace(
    /^([A-Za-z_]+)\(([^\r\n]*)\)[\p{White_Space}\u001c-\u001f]*;?$/u,
    "$1 $2",
  );
}

// Freefall commands.py accepts the press aliases but rejects right clicks
// on elements. Test the command without comments, keeping the full echo
// separate for matching the receipt. Decimal blocks run from 0 to 9.
function elementPress(command: string, echo: string) {
  if (/[\r\n\u2028\u2029]/.test(echo)) return false;
  const verb = /^(?:click|press|key|hotkey|keypress)\b/i.exec(command)?.[0];
  if (!verb) return false;
  const digits = /^#(\p{Nd}{1,6})$/u.exec(strip(command.slice(verb.length)))?.[1];
  return digits !== undefined && validElementId(digits);
}

// Python accepts every Unicode decimal digit. Decimal sets always run from
// zero to nine, sometimes adjacent to another set. NFKC alone misses e.g. ٣.
export function decimalDigit(digit: string): string {
  const code = digit.codePointAt(0)!;
  if (code <= 57) return digit;
  let first = code;
  while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--;
  return String((code - first) % 10);
}

function validElementId(digits: string) {
  const id = Number(digits.replace(/\p{Nd}/gu, decimalDigit));
  return id >= 1 && id <= 100_000;
}

// Use the same quote translation for replay fingerprints and acknowledgements.
export function straightQuotes(line: string) {
  return line.replace(/[“”„]/g, '"').replace(/[‘’]/g, "'");
}

// Freefall can keep one line's comment and strip another's. Choose the echo per line.
// Always parse the original: after unwrapping a shortcut a trailing backtick can be a key.
function issuedCommand(line: string, part: ToolResultEvent["content"][number] | undefined) {
  const text = straightQuotes(line);
  const full = replayEcho(text);
  const { echo, verb, args, display } = parseScreenCommandLine(text);
  const kept = full && part?.type === "text" && part.text.startsWith(full + " (");
  return { verb, args, display, command: echo, echo: kept ? full : echo };
}

function pointOverlay(args: string) {
  const location =
    /^(?:#(\p{Nd}{1,6})|(-?\p{Nd}+(?:\.\p{Nd}+)?)[\p{White_Space}\u001c-\u001f,]+(-?\p{Nd}+(?:\.\p{Nd}+)?))/u.exec(
      args,
    );
  if (!location) return false;
  const [prefix, element, x, y] = location;
  if (element !== undefined) {
    if (!validElementId(element)) return false;
  } else {
    // Freefall bounds the number before rounding it to an unsigned pixel.
    // Ties round to even, so -0.5 can still mean zero. No frame size is known here.
    for (const token of [x, y]) {
      if (!token) return false;
      const value = Number(token.replace(/\p{Nd}/gu, decimalDigit));
      if (!(value >= -0.5 && value <= 2_147_483_647)) return false;
    }
  }
  // Freefall permits a quoted label directly after the location, with an
  // optional colon. Use the controller's whitespace rules, preserving a literal BOM.
  const tail = strip(strip(args.slice(prefix.length)).replace(/^:/, ""));
  if (!tail) return true;
  const label = /^(["'])(.*)\1$/su.exec(tail);
  if (!label) return false;
  const text = strip(
    label[2]!
      .replace(/\\([nt"'\\])/gu, (_, c: string) => (c === "n" || c === "t" ? " " : c))
      .replace(/[\p{White_Space}\u001c-\u001f]+/gu, " "),
  );
  return !/\p{C}/u.test(text) && Array.from(text).length <= 120;
}

const MAX_STROKES = 6;

function isStroke({ verb, args }: { verb: string; args: string }) {
  return verb === "drag" || (verb === "hold" && physicalKeys(verb, args).includes("mouse"));
}

// A bad element reference invalidates the entire batch before the first
// dispatch, even if Guide would normally stop at an earlier command.
function invalidElement({ command, verb, args }: ReturnType<typeof issuedCommand>) {
  if (!args.startsWith("#")) return verb === "focus";
  if (verb === "press" || verb === "click") return !elementPress(command, command);
  if (verb === "point") return !pointOverlay(args);
  if (verb === "focus" || verb === "type") {
    const id = /^#(\p{Nd}{1,6})/u.exec(args);
    if (!id || !validElementId(id[1]!)) return true;
    const tail = strip(args.slice(id[0].length));
    if (verb === "focus") return tail !== "";
    const text = strip(tail.replace(/^:/, ""));
    // Unlike ordinary typing, an element edit requires a nonempty quoted value.
    return text.length < 3 || !/^["']/.test(text) || text.at(-1) !== text[0];
  }
  // Drawing commands have their own syntax. A literal # in speech or a
  // quoted string is not a reference to an editable element.
  return [
    "double",
    "right",
    "move",
    "drag",
    "scroll",
    "hold",
    "release",
    "copy",
    "wait",
    "inspect",
  ].includes(verb);
}

function impossibleSuccess(commands: readonly ReturnType<typeof issuedCommand>[], replies: number) {
  return (
    commands.some(invalidElement) ||
    // A seventh stroke is skipped before dispatch. Only count lines that
    // claim a reply, as a hard Guide refusal can end the batch early.
    (replies > MAX_STROKES && commands.slice(0, replies).filter(isStroke).length > MAX_STROKES)
  );
}

/** Use the same whole-command check for replay and later frames. Never accept an "ok" on another
 * action, or a mixture of simulation and live input, as an acknowledgement. */
export function confirmedAct(
  lines: readonly string[],
  event: Pick<ToolResultEvent, "content" | "isError">,
  mode?: ScreenMode,
) {
  if (event.isError || lines.some((line) => /[\r\n]/.test(line))) return false;
  const commands = lines.map((line, index) => issuedCommand(line, event.content[index]));
  if (impossibleSuccess(commands, event.content.length)) return false;
  const expected = commands.map(({ echo }) => echo);
  if ((mode === "guide" || mode === "dry-run") && confirmed(expected, event.content, mode))
    return true;
  const coordinates =
    /^-?\p{Nd}+(?:\.\p{Nd}+)?[\p{White_Space}\u001c-\u001f,]+-?\p{Nd}+(?:\.\p{Nd}+)?(?:[\p{White_Space}\u001c-\u001f,]+(?:left|right|middle|x[1-3]))*$/iu;
  // Freefall can also report what its menu did. Match
  // whole, known live replies only. These must never loosen the Return guard.
  return (
    event.content.length === lines.length &&
    commands.every(({ echo, command, verb, args }, index) => {
      const part = event.content[index];
      if (part?.type !== "text" || !part.text.startsWith(echo)) return false;
      const status = part.text.slice(echo.length);
      if (/[\r\n\u2028\u2029]/.test(status)) return false;
      // A live pointer phrase expands to gestures and a pointer summary.
      // Only a location overlay can be acknowledged by a plain point echo.
      if (verb === "point" && !pointOverlay(args)) return false;
      if (status === WINDOW_RAISED) return elementPress(command, echo);
      if (confirmed([echo], [part])) return true;
      // A dispatch receipt alone proves neither the field contents nor a safe Return.
      if (status === " (ok, typed into a secure field, not read back)")
        return verb === "type" && args.length > 0;
      // Freefall accepts Unicode separators between coordinates. Keep them
      // out of any retained comment and require one complete target.
      if (/[\u2028\u2029]/.test(echo.slice(command.length))) return false;
      if (status === " (ok)")
        return (verb === "click" || verb === "double") && coordinates.test(args);
      const suggestions =
        " (ok, its list of suggestions is open now: press the suggestion you want to pick it";
      if (verb === "type" && status.startsWith(suggestions)) {
        const tail = status.slice(suggestions.length);
        return (
          tail === ")" ||
          (tail.startsWith(", into ") &&
            confirmed([echo], [{ type: "text", text: echo + " (ok" + tail }]))
        );
      }
      // A keyboard press has no element to raise, select or redraw.
      // Keep the existing plain menu reports for clicks at coordinates.
      const report =
        /^ \(ok, (its window came to the front first, )?(?:(its menu is open now(?:: press an item of it)?|its menu closed|no menu showed)|the file is selected now|the row's look changed after the press)\)$/.exec(
          status,
        );
      if (!report || (verb !== "press" && verb !== "click")) return false;
      if (args.startsWith("#")) return elementPress(command, echo);
      const [, raised, menu] = report;
      return verb === "click" && !raised && !!menu && coordinates.test(args);
    })
  );
}

/** A refusal can end the batch early. Every earlier command still needs its own receipt. */
function alignedRefusal(lines: readonly string[], event: ToolResultEvent) {
  const { content } = event;
  const index = content.length - 1;
  const last = content[index];
  if (last?.type !== "text" || !confirmed(lines.slice(0, index), content.slice(0, index)))
    return false;
  let line = lines[index];
  // Only a refusal can omit a nested tool's automatic wait. Never credit a success this way.
  if (isPacingWait(index) && !last.text.startsWith(`${line} (`)) line = lines[index + 1];
  return singleRefusal(line, last, event.toolName);
}

function singleRefusal(
  line: string | undefined,
  last: ToolResultEvent["content"][number],
  toolName: string,
) {
  if (last.type !== "text") return false;
  if (!line || !last.text.startsWith(line)) return false;
  const status = last.text.slice(line.length);
  // One status, possibly containing the controller's nested "(not confirmed)".
  if (!/^ \((?:[^()\r\n\u2028\u2029]|\([^()\r\n\u2028\u2029]*\))*\)$/u.test(status)) return false;
  return (
    screenOutcomeOf({
      toolName,
      input: { lines: [line] },
      output: { content: [last] },
      status: "success",
    }) === "stopped"
  );
}

/** For the post-action picture only. Unlike a terminal Return refusal this
 * requires every dispatched line, including each inserted wait, in order. */
export function matchesActForPicture(
  lines: readonly string[],
  content: ToolResultEvent["content"],
  outcome: "ran" | "stopped" | "partly",
) {
  if (lines.length !== content.length) return false;
  let refused = false;
  let strokes = 0;
  for (const [index, line] of lines.entries()) {
    const part = content[index];
    if (part?.type !== "text" || /[\r\n]/.test(line)) return false;
    const issued = issuedCommand(line, part);
    if (invalidElement(issued)) return false;
    const { verb, args, echo, display } = issued;
    const stroke = isStroke(issued);
    if (stroke) strokes++;
    // Direct dispatch stops on a hard denial. Only a drawing refusal or
    // the drawing limit can be soft. After the seventh stroke only releases
    // can run. The separate 40-move limit cannot fit in a 12-line call.
    if (confirmedAct([line], { content: [part], isError: false })) {
      if (strokes > MAX_STROKES && verb !== "release") return false;
      continue;
    }
    if (!singleRefusal(echo, part, freefallToolName("act"))) return false;
    const status = part.text.slice(echo.length);
    // The controller checks a drawing's own limits first, even after the cap.
    if (status.startsWith(" (not drawn:")) {
      if (display !== "points" || verb === "point") return false;
    } else if (stroke && strokes === MAX_STROKES + 1) {
      if (status !== ` (skipped: more than ${MAX_STROKES} strokes in one turn)`) return false;
    } else if (strokes > MAX_STROKES) {
      if (status !== " (skipped: an earlier line went past the drawing limit)") return false;
    } else if (
      index !== lines.length - 1 ||
      // Windows Start and planner-only named presses are not direct Mac input.
      /^ \((?:not pressed:|not run:|skipped: (?:more than |an earlier line went past ))/.test(
        status,
      )
    )
      return false;
    refused = true;
  }
  return refused === (outcome !== "ran");
}

/** One Pi request, shared by raw actions, screen_do and delegated work. Reserve first
 * so a missing result is held too. No consent or target identity follows from an ack. */
export function returnGuard() {
  let heldBy: string | undefined;
  let notified = false;
  let pending: { id: string; lines: string[]; select: boolean; folder: boolean } | undefined;
  return {
    heldBy: (id: string) => heldBy === id,
    refusal(tool: string | undefined, step: ToolCallClass, parallelScreenAction: boolean) {
      const shellInput = step.surface === "shell" && step.kind === "drive";
      if (heldBy !== undefined && (shellInput || (tool && !READ_OR_STOP.has(tool)))) return HOLD;
      if (shellInput && parallelScreenAction)
        return notRunReason(
          "shell",
          "another screen action in this reply may have run. Do not replay it. Check the screen before planning further input.",
        );
    },
    dispatched({ toolCallId, toolName, input }: ToolCallEvent, mode: ScreenMode | undefined) {
      if (screenToolName(toolName) !== "act" || !("lines" in input) || !Array.isArray(input.lines))
        return;
      const lines = input.lines.filter((line: unknown): line is string => typeof line === "string");
      const steps = lines.map(stepOf);
      const select = steps.includes("return");
      const folder = mode === "drive" && !notified && steps.includes("folder");
      if (!select && !folder) return;
      if (select) heldBy = toolCallId;
      pending = { id: toolCallId, lines: lines.map(commandEcho), select, folder };
    },
    received(event: ToolResultEvent, mode: ScreenMode | undefined) {
      if (!pending || pending.id !== event.toolCallId || screenToolName(event.toolName) !== "act")
        return;
      const { lines, select, folder } = pending;
      pending = undefined;
      if (
        event.isError ||
        impossibleSuccess(
          lines.map((line) => issuedCommand(line, undefined)),
          event.content.length,
        )
      )
        return;
      const nonActing =
        select && (mode === "guide" || mode === "dry-run") && confirmed(lines, event.content, mode);
      if (!nonActing && !confirmed(lines, event.content))
        return { refused: select && alignedRefusal(lines, event) };
      if (select) heldBy = undefined;
      if (folder && mode === "drive" && !notified) {
        notified = true;
        return { hint: HINT };
      }
    },
  };
}
