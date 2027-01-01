import {
  batchStep,
  BUILT_IN_SCREEN_BATCH_TOOL,
  builtInScreenLooks,
  isRecord,
} from "./screen-driver-tools";

export type BuiltInResult = "done" | "partly" | "unclear" | "refused" | "failed";

export interface BuiltInStep {
  readonly came: BuiltInResult;
  readonly said: string;
}

export interface BuiltInReply {
  readonly came: BuiltInResult;
  readonly steps: readonly BuiltInStep[];
}

/** What Pi says when no answer came. The words for a driver that could not start are others. */
export const NO_ANSWER = /^MCP (?:request aborted|request timed out|connection closed)/;

const DELIVERED = /^(?:✅ |Sent, effect not verified: )/;
const DONE: ReadonlyMap<string, RegExp> = new Map([
  ["agent_display", /^(?:✅ |\d+ virtual display\(s\)\.)/],
  ["browser_cdp", /^ok$/],
  ["browser_prepare", /^browser_prepare: /],
  ["check_for_update", /^(?:Up to date |Update available: )/],
  ["clipboard_write", /^Clipboard write succeeded /],
  ["select_browser_tab", /^\{.*"tab_ref":"/],
  ["set_agent_cursor", /^Updated cursor for session '/],
  ["set_config", /^Config updated: /],
  ["set_window_frame", /^Set and verified the requested window frame\./],
]);
const REFUSED = /^(?:Refused:|refused \()/;
const REFUSED_BY_ERROR = /^run_steps rejected before running anything: |\bNothing was done\b/;
const FOREGROUND_RETRY = /^background delivery was refused, and the foreground retry failed: /;
/** Errors of the driver that can come after input went out, each by its own sentence. */
const MAY_HAVE_ACTED: readonly RegExp[] = [
  /^input interrupted: /,
  /^input may have been sent(?:, but restoring focus failed: |; native focus cleanup still pending)/,
  /[.\]] It may have taken effect: read the target again before you repeat it\./,
  /^Unexpected output from \w+\. The operation may have executed\. /,
  /^internal (?:output|result) mismatch for \w+: [^]*; the tool may have executed\. /,
  /^AXUIElementPerformAction\([^)]+\) returned -2520[0456]\b/,
  /^task error: /,
  /^CDP \S+ (?:timed out after|reply could not be decoded:) /,
  /^CDP socket closed during /,
  /^CDP \S+ failed \(-?\d+\): (?:Execution context was destroyed|Inspected target navigated or closed)\b/,
];

function textsOf(output: unknown): readonly string[] {
  const content = isRecord(output) ? output.content : undefined;
  const parts: readonly unknown[] = Array.isArray(content) ? content : [];
  return parts.flatMap((part) =>
    isRecord(part) && typeof part.text === "string" ? [part.text] : [],
  );
}

/** Whether a step was sent and no answer to it came, so it may have acted. */
export function gotNoAnswer(output: unknown): boolean {
  return textsOf(output).some((text) => text.split("\n").some((line) => NO_ANSWER.test(line)));
}

function readStep(tool: string, said: string, isError: boolean): BuiltInStep {
  const came = (): BuiltInResult => {
    if (REFUSED.test(said)) return "refused";
    if (isError) {
      if (REFUSED_BY_ERROR.test(said)) return "refused";
      if (builtInScreenLooks(tool)) return "failed";
      const error = said.replace(FOREGROUND_RETRY, "");
      return MAY_HAVE_ACTED.some((sentence) => sentence.test(error)) ? "unclear" : "failed";
    }
    if (said.startsWith("Partly done:")) return "partly";
    return (DONE.get(tool) ?? DELIVERED).test(said) ? "done" : "unclear";
  };
  return { came: came(), said };
}

function together(steps: readonly BuiltInStep[], brokeOff: boolean): BuiltInResult {
  const some = (...results: readonly BuiltInResult[]) =>
    steps.some(({ came }) => results.includes(came));
  if (some("partly") || (some("done") && (brokeOff || some("refused", "failed")))) return "partly";
  if (steps.length === 0 || some("unclear")) return "unclear";
  if (some("failed")) return "failed";
  return some("refused") ? "refused" : "done";
}

function batchTools(input: unknown): readonly (string | undefined)[] {
  const steps: readonly unknown[] =
    isRecord(input) && Array.isArray(input.steps) ? input.steps : [];
  const tools = steps.map((step) => batchStep(step)?.[0]);
  return tools.length > 1 && tools.at(-1) === "get_window_state" ? tools.slice(0, -1) : tools;
}

function readBatch(
  tools: readonly (string | undefined)[],
  text: string,
  isError: boolean,
): BuiltInReply {
  const [head = "", ...lines] = text.split("\n");
  const brokeAt = isError ? /^run_steps: step (\d+) of \d+ failed; /.exec(head)?.[1] : undefined;
  if (isError && brokeAt === undefined) {
    const { came } = readStep(BUILT_IN_SCREEN_BATCH_TOOL, text, true);
    return { came, steps: [] };
  }
  const fits = isError || head === `run_steps: ${tools.length}/${tools.length} steps ok`;
  const told = brokeAt === undefined ? tools : tools.slice(0, Number(brokeAt));
  const steps = told.map((tool = "", index): BuiltInStep => {
    const broke = index + 1 === Number(brokeAt);
    const line = fits ? (lines[index] ?? "") : "";
    const start = `${index + 1}. ${tool} `;
    const rest = line.startsWith(start) ? line.slice(start.length) : undefined;
    const [, said = ""] =
      (rest !== undefined && (broke ? /^ERROR \(\w+\): (.*)$/ : /^ok: (.*)$/).exec(rest)) || [];
    const looked =
      !broke && builtInScreenLooks(tool) && (rest === "ok" || rest?.startsWith("ok: "));
    return looked ? { came: "done", said } : readStep(tool, said, broke);
  });
  return { came: together(steps, brokeAt !== undefined), steps };
}

/** What a step of the built-in driver came to by its reply; undefined for one that only looks. */
export function builtInReply(
  tool: string,
  input: unknown,
  output: unknown,
  isError: boolean,
): BuiltInReply | undefined {
  const batch = tool === BUILT_IN_SCREEN_BATCH_TOOL;
  const tools = batch ? batchTools(input) : [tool];
  if (tools.length > 0 && tools.every((name) => name !== undefined && builtInScreenLooks(name))) {
    return undefined;
  }
  if (isError && gotNoAnswer(output)) return { came: "unclear", steps: [] };
  const text = textsOf(output)[0] ?? "";
  if (batch) return readBatch(tools, text, isError);
  const step = readStep(tool, text, isError);
  return { came: step.came, steps: [step] };
}
