import type { ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { notRunReason } from "../../contracts/held-step";
import { expectedScreenCommandEcho, parseScreenCommandLine } from "../../contracts/screen-command";
import { screenOutcomeOf } from "../../contracts/screen-outcome";
import { builtInScreenTool } from "../../contracts/screen-driver-tools";
import {
  isOwnScreenTool,
  onlyPoints,
  SCREEN_DO,
  screenToolName,
  type ScreenMode,
} from "../../contracts/screen-tools";
import type { Message } from "./captures";
import { isPacingWait } from "./screen-fast-tools";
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

// commands.py recognises history before removing an optional colon. Only a
// complete quoted payload and a recognised element description can drop the
// suffix. Otherwise "on ..." may itself be part of the text being typed.
const TYPE_HISTORY =
  /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')[\p{White_Space}\u001c-\u001f]+(on .*)$/su;
const HISTORY_DESCRIPTION =
  /^on [a-z][a-z ]{0,40}(?: (?:in )?"(?:[^"\\]|\\[^\n])*")?(?:[\p{White_Space}\u001c-\u001f]*\([^()\r\n]{1,300}\))?$/u;
const LINE_BREAKS = /[\n\r\u0003\v\f\u001c-\u001e\u0085\u2028\u2029]/u;

function escapedReturn(text: string) {
  // In quotes each pair of backslashes is literal. Outside them, even one is.
  return /^["']/.test(text) && text.at(-1) === text[0] && text.replace(/\\\\/g, "").includes("\\n");
}

function typesReturn(args: string, echo: string) {
  const tail = args.replace(/[“”„]/g, '"').replace(/[‘’]/g, "'");
  const payload = tail.replace(/^#\p{Nd}{1,6}[\p{White_Space}\u001c-\u001f]*/u, "");
  const element = payload !== tail;
  const history = element ? TYPE_HISTORY.exec(payload) : undefined;
  if (history) {
    // Even an unusual description can exactly match the live element. Check
    // that shorter payload first. For an uncertain suffix check both readings.
    const quoted = history[1]!;
    if (LINE_BREAKS.test(quoted) || escapedReturn(quoted)) return true;
    if (HISTORY_DESCRIPTION.test(history[2]!)) return false;
  }
  const text = payload.replace(/^:[\p{White_Space}\u001c-\u001f]*/u, "");
  // Python re-quotes element text, but the Swift client reparses the whole
  // ordinary line and its whitespace trim can leave a literal line break.
  return LINE_BREAKS.test(element ? text : echo) || escapedReturn(text);
}

// Match command verbs only. Text, comments and field labels aren't key presses.
function stepOf(line: string) {
  // Parse the original with Freefall's whitespace and aliases. Never replace
  // separators in a quoted payload, where some of them actually type Return.
  const { verb, args, echo } = parseScreenCommandLine(line);
  if (verb === "type") return typesReturn(args, echo) ? "return" : "type";
  if (verb === "wait") return "wait";
  if (verb !== "press" && verb !== "hold") return;
  const chord = args.toLowerCase().replace(/[();`]/g, "");
  // Freefall 0.4 commands.py uses only the first token unless pressing a chord.
  const keys =
    verb !== "hold" && chord.includes("+")
      ? chord.replace(/[\p{White_Space}\u001c-\u001f]/gu, "").split("+")
      : [/[^\p{White_Space}\u001c-\u001f,]+/u.exec(chord)?.[0] ?? ""];
  if (keys.some((key) => /^(?:return|enter|ret|↩)$/.test(key))) return "return";
  if (
    keys.some((key) => /^(?:control|ctrl|ctl|⌃|rightcontrol|rightctrl)$/.test(key)) &&
    keys.some((key) => /^[mjo]$/.test(key))
  )
    return "return";
  if (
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

export function needsOwnReply(toolName: string): string {
  return notRunReason(
    "screen",
    `this ${builtInScreenTool(toolName) === undefined ? "Freefall" : "screen"} action needs its own reply. Other steps may have run. Do not replay them. Take a fresh look and follow the latest request with one tool call at a time.`,
  );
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

function confirmed(
  lines: readonly string[],
  content: ToolResultEvent["content"],
  nonActing?: "guide" | "dry-run",
): boolean {
  // Python accepts these separators before a key, but the native Mac parser
  // rejects them. Only a complete, non-acting echo can settle this Return.
  const inertReturn = (line: string) =>
    nonActing &&
    /^(?:press|key|hotkey|keypress|hold)[ \t\u2028\u2029]+(?:return|ret|enter|↩)$/i.test(line);

  // dispatch.py ends the batch at the first hard Guide refusal. This
  // exception never credits a missing action after a live or mixed reply.
  if (nonActing === "guide" && content.length && content.length < lines.length) {
    const end = content.length - 1;
    const last = content[end];
    return (
      last?.type === "text" &&
      !/[\r\n\u2028\u2029]/.test(last.text) &&
      last.text === lines[end] + " (refused: guide mode never acts)" &&
      lines.slice(0, end).every((line) => onlyPoints({ lines: [line] })) &&
      confirmed(lines.slice(0, end), content.slice(0, end), nonActing)
    );
  }
  return (
    content.length === lines.length &&
    lines.every((line, index) => {
      const part = content[index];
      if (part?.type !== "text" || !part.text.startsWith(line)) return false;
      const status = part.text.slice(line.length);
      const typing = /^(?:type|write)\b/i.test(line);
      // Allow a break only inside the matching issued text. A status never spans lines.
      if (/[\r\n\u2028\u2029]/.test(typing || inertReturn(line) ? status : part.text)) return false;
      // A whole non-acting batch must account for each line. A plain "ok" on
      // another key or edit could have been a live action after a menu switch.
      if (nonActing) {
        if (status === " (ok)") return onlyPoints({ lines: [line] });
        if (nonActing === "guide")
          return (
            status === " (refused: guide mode never acts)" ||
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
      if (status === " (ok, its window came to the front first)")
        return /^(?:press|click)\s+#\d{1,6}$/i.test(line);
      if (!typing) return false;
      const match = TYPED_INTO.exec(status);
      return match !== null && (match[1] === undefined || match[1].trim() === match[1]);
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
  if (!line || !last.text.startsWith(line)) return false;
  const status = last.text.slice(line.length);
  // One status, possibly containing the controller's nested "(not confirmed)".
  if (!/^ \((?:[^()\r\n\u2028\u2029]|\([^()\r\n\u2028\u2029]*\))*\)$/u.test(status)) return false;
  return (
    screenOutcomeOf({
      toolName: event.toolName,
      input: { lines: [line] },
      output: { content: [last] },
      status: "success",
    }) === "stopped"
  );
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
      pending = { id: toolCallId, lines: lines.map(expectedScreenCommandEcho), select, folder };
    },
    received(event: ToolResultEvent, mode: ScreenMode | undefined) {
      if (!pending || pending.id !== event.toolCallId || screenToolName(event.toolName) !== "act")
        return;
      const { lines, select, folder } = pending;
      pending = undefined;
      if (event.isError) return;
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
