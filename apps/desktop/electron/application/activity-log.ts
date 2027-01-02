/**
 * Turns what the app already reports into log lines. It names steps, decisions and outcomes; what
 * people and agents wrote, and what a step read or changed, stays out.
 */
import type {
  HostUiResponse,
  SessionDriverEvent,
  SessionRef,
  SessionTokenCounts,
} from "@pi-gui/session-driver";
import type { DesktopAppState } from "../../contracts/desktop-state";
import { type HeldStep, heldStepOf, wasHeldBack } from "../../contracts/held-step";
import type { ScreenCompanionState } from "../../contracts/mahoraga";
import { builtInScreenTool } from "../../contracts/screen-driver-tools";
import { freefallStepOf, screenOutcomeOf, screenReplyWords } from "../../contracts/screen-outcome";
import {
  asScreenMode,
  isFastScreenTool,
  SCREEN_WORK,
  screenModeOf,
  screenToolName,
} from "../../contracts/screen-tools";
import { groupScreenSteps } from "../../contracts/screen-work-steps";
import { classifyToolCall } from "../mahoraga/surface";
import type { LogValue, WriteLog } from "../platform/run-log";

type Fields = Record<string, LogValue>;

interface RunningStep {
  readonly toolName: string;
  readonly parentCallId: string | undefined;
  readonly input: Readonly<Record<string, unknown>>;
  readonly startedAt: number;
  /** The `screen_do` or `screen_task` call that made this one. */
  readonly partOf?: RunningStep | undefined;
  /** Whether a look this step made was counted already. */
  looked?: boolean;
}

interface Run {
  readonly startedAt: number;
  readonly tokensBefore: SessionTokenCounts | undefined;
  tokens: SessionTokenCounts | undefined;
  roundTrips: number;
  readonly screenCalls: {
    readonly callId: string;
    readonly toolName: string;
    readonly parentCallId: string | undefined;
    readonly startedAt: number;
    readonly endedAt: number;
    readonly held: boolean;
    readonly output?: unknown;
  }[];
  /** Freefall's number of the picture in the newest look. */
  lastSeq?: number;
  staleFrames: number;
}

/** The level check's own questions; any other extension's title may quote what someone wrote. */
const PERMISSION_TITLE =
  /^Allow (?:this (?:chat|shell|screen) step|a change to (?:Mahoraga|Pi)'s own settings)\?$/;

export interface ActivityLog {
  sessionEvent(event: SessionDriverEvent): void;
  questionAnswered(sessionRef: SessionRef, response: HostUiResponse): void;
  settings(now: {
    readonly level: string;
    readonly defaultModel: string | undefined;
    /** Undefined while each chat's own model works the screen. */
    readonly screenModel?: string | undefined;
  }): void;
  /** `port` is where a ready Freefall was found; it moves when another program has its usual one. */
  screen(state: ScreenCompanionState & { readonly port?: number }): void;
  /** Notes how a provider was connected and how that ended, around the action itself. */
  connecting(
    how: "key" | "sign-in",
    provider: string,
    action: () => Promise<DesktopAppState>,
  ): Promise<DesktopAppState>;
  /** Notes who picked the next default model. */
  choosingModel(
    by: "person" | "recommended",
    action: () => Promise<DesktopAppState>,
  ): Promise<DesktopAppState>;
}

export function createActivityLog(
  write: WriteLog,
  sessionFileOf?: (sessionRef: SessionRef) => Promise<string | undefined>,
): ActivityLog {
  const steps = new Map<string, RunningStep>();
  const questions = new Map<string, { readonly thread: string; readonly title: string }>();
  const filed = new Set<string>();
  const runs = new Map<string, Run>();
  let level: string | undefined;
  let defaultModel: string | undefined;
  let screenModel: string | undefined;
  let modelBy: "person" | "recommended" | undefined;

  /** A stopped run may never report how its steps and questions ended. */
  const forgetRun = (thread: string) => {
    runs.delete(thread);
    for (const key of steps.keys()) if (key.startsWith(`${thread}/`)) steps.delete(key);
    for (const [id, question] of questions) if (question.thread === thread) questions.delete(id);
  };

  const endRun = (thread: string, timestamp: string): Fields => {
    const run = runs.get(thread);
    forgetRun(thread);
    if (!run) return {};
    const ms = Date.parse(timestamp) - run.startedAt;
    return { roundTrips: run.roundTrips, ms, ...screenNumbers(run) };
  };

  const noteFile = (sessionRef: SessionRef) => {
    const thread = sessionRef.sessionId;
    if (!sessionFileOf || filed.has(thread)) return;
    filed.add(thread);
    sessionFileOf(sessionRef).then(
      (file) => {
        if (file) write("thread.file", { thread, file });
        else filed.delete(thread);
      },
      () => filed.delete(thread),
    );
  };

  const choosingModel: ActivityLog["choosingModel"] = async (by, action) => {
    modelBy = by;
    try {
      return await action();
    } finally {
      modelBy = undefined;
    }
  };

  return {
    choosingModel,
    sessionEvent: (event) => {
      const thread = event.sessionRef.sessionId;
      switch (event.type) {
        case "sessionUpdated": {
          const { status, config, usage } = event.snapshot;
          const run = runs.get(thread);
          if (status !== "running") forgetRun(thread);
          else if (run) run.tokens = usage?.totals;
          else {
            runs.set(thread, {
              startedAt: Date.parse(event.timestamp),
              tokensBefore: usage?.totals,
              tokens: usage?.totals,
              roundTrips: 0,
              screenCalls: [],
              staleFrames: 0,
            });
            write("run.started", {
              thread,
              model: config?.modelId && `${config.provider ?? "?"}:${config.modelId}`,
            });
          }
          break;
        }
        case "assistantMessageEnded": {
          const run = runs.get(thread);
          if (run) run.roundTrips += 1;
          break;
        }
        case "toolStarted": {
          const parent = steps.get(`${thread}/${event.parentCallId}`);
          steps.set(`${thread}/${event.callId}`, {
            toolName: event.toolName,
            parentCallId: event.parentCallId,
            input: isRecord(event.input) ? event.input : {},
            startedAt: Date.parse(event.timestamp),
            partOf: parent && isFastScreenTool(parent.toolName) ? parent : undefined,
          });
          write("step.started", { thread, call: event.callId, tool: event.toolName });
          noteFile(event.sessionRef);
          break;
        }
        case "toolFinished": {
          const key = `${thread}/${event.callId}`;
          const step = steps.get(key);
          steps.delete(key);
          if (!step) break;
          const run = runs.get(thread);
          if (run) countScreenStep(run, step, event);
          write("step.finished", {
            thread,
            call: event.callId,
            ...finishedStep(step, event.success, event.output),
            ms: Date.parse(event.timestamp) - step.startedAt,
          });
          break;
        }
        case "hostUiRequest":
          if (event.request.kind === "dismiss") {
            questions.delete(event.request.requestId);
          } else if (
            event.request.kind === "confirm" &&
            PERMISSION_TITLE.test(event.request.title)
          ) {
            questions.set(event.request.requestId, { thread, title: event.request.title });
            write("permission.asked", { thread, question: event.request.title });
          }
          break;
        case "runCompleted": {
          const run = runs.get(thread);
          if (run) run.tokens = event.snapshot.usage?.totals;
          write("run.finished", { thread, ...endRun(thread, event.timestamp) });
          noteFile(event.sessionRef);
          break;
        }
        case "runFailed":
          write("run.failed", {
            thread,
            error: event.error.message,
            ...endRun(thread, event.timestamp),
          });
          noteFile(event.sessionRef);
          break;
        case "sessionClosed":
          forgetRun(thread);
          break;
        default:
          break;
      }
    },
    questionAnswered: ({ sessionId }, response) => {
      const question = questions.get(response.requestId);
      if (question === undefined) return;
      questions.delete(response.requestId);
      const yes = "confirmed" in response && response.confirmed;
      write("permission.answered", {
        thread: sessionId,
        question: question.title,
        answer: yes ? "yes" : "no",
      });
    },
    settings: (now) => {
      if (now.level !== level) write("level.set", { level: now.level });
      if (now.defaultModel !== undefined && now.defaultModel !== defaultModel) {
        write("model.default", { model: now.defaultModel, by: modelBy });
      }
      if (now.screenModel !== screenModel) {
        write("screen.model", { model: now.screenModel ?? "same-as-chat" });
      }
      level = now.level;
      screenModel = now.screenModel;
      defaultModel = now.defaultModel ?? defaultModel;
    },
    screen: (state) =>
      write("freefall.state", {
        status: state.status,
        port: state.port,
        ...(state.status === "needs-permission" ? { missing: state.missing.join(",") } : {}),
        ...(state.status === "failed" ? { reason: state.message } : {}),
      }),
    connecting: async (how, provider, action) => {
      write("provider.connecting", { provider, how });
      const state = await (how === "key" ? choosingModel("recommended", action) : action());
      write(state.lastError ? "provider.failed" : "provider.connected", {
        provider,
        how,
        error: state.lastError,
      });
      return state;
    },
  };
}

/**
 * `screen_do` and `screen_task` count as one step each, with the steps they make inside. A script
 * and `screen_work` do more than work the screen, so there only the steps they make count. A step
 * that was held back never reached the screen, and its time is that of the question.
 */
function countScreenStep(
  run: Run,
  step: RunningStep,
  { callId, success, output, timestamp }: Extract<SessionDriverEvent, { type: "toolFinished" }>,
): void {
  const { toolName, input, partOf, startedAt, parentCallId } = step;
  const fast = isFastScreenTool(toolName);
  if (
    !fast &&
    toolName !== SCREEN_WORK &&
    screenToolName(toolName) === undefined &&
    builtInScreenTool(toolName) === undefined
  )
    return;
  const real = freefallStepOf({ toolName, input, output, status: success ? "success" : "error" });
  const held = real.status === "error" && wasHeldBack(real.output);
  if (!partOf) {
    run.screenCalls.push({
      callId,
      toolName,
      parentCallId,
      startedAt,
      endedAt: Date.parse(timestamp),
      held,
      ...(toolName === SCREEN_WORK ? { output } : {}),
    });
  }
  if (held) return;

  // The look of `screen_do` is also in its own result, and it is still one look.
  if (step.looked || !(fast || screenToolName(toolName) === "observe")) return;
  const seq = textsOf(output)
    .map((text) => parsed([text]).seq)
    .filter((value) => typeof value === "number")
    .at(-1);
  if (seq === undefined) return;
  if (partOf) partOf.looked = true;
  if (seq === run.lastSeq) run.staleFrames += 1;
  run.lastSeq = seq;
}

function screenNumbers({ screenCalls, staleFrames, tokensBefore, tokens }: Run): Fields {
  // Include settling between action and check, but not the worker's pauses between steps.
  const screenSteps = groupScreenSteps(screenCalls).flatMap((group) => {
    const ran = group.filter((call) => !call.held);
    const first = ran[0];
    const last = ran.at(-1);
    return first && last ? [[first.startedAt, last.endedAt] as const] : [];
  });
  if (screenSteps.length === 0) return {};
  let screenMs = 0;
  let countedTo = 0;
  for (const [from, to] of screenSteps.sort(([one], [other]) => one - other)) {
    screenMs += Math.max(0, to - Math.max(from, countedTo));
    countedTo = Math.max(countedTo, to);
  }
  // The totals are the whole session's.
  const read = tokens && tokensBefore ? tokens.cacheRead - tokensBefore.cacheRead : 0;
  // Claude counts what it wrote to the cache apart from the rest of the input.
  const written = tokens && tokensBefore ? tokens.cacheWrite - tokensBefore.cacheWrite : 0;
  const asked = tokens && tokensBefore ? read + written + tokens.input - tokensBefore.input : 0;
  return {
    screenSteps: screenSteps.length,
    screenMs,
    staleFrames,
    cacheHitPct: asked > 0 ? Math.round((read / asked) * 100) : undefined,
  };
}

function decisionOn(held: HeldStep | undefined): string {
  if (!held) return "allowed";
  if (held.kind === "said-no") return "refused";
  // Nobody decided: the run ended first. Every other reason is Mahoraga's own.
  return held.kind === "not-run" && held.because.startsWith("the run ended ")
    ? "not-run"
    : "blocked";
}

function finishedStep({ toolName, input }: RunningStep, success: boolean, output: unknown): Fields {
  const screenTool = screenToolName(toolName);
  const texts = textsOf(output);
  const seen = screenTool === "observe" || screenTool === "set_mode" ? parsed(texts) : {};
  const mode = asScreenMode(screenModeOf(output) ?? seen.mode);
  const { surface, kind } = classifyToolCall(toolName, input, mode);
  const held = success ? undefined : heldStepOf(output);
  const acted = success && (screenTool === "act" || screenTool === "point");
  const refusedMode = screenTool === "set_mode" && !success && !held;
  return {
    tool: toolName,
    surface,
    kind,
    decision: decisionOn(held),
    ok: success,
    mode,
    label:
      typeof seen.label === "string" && /^[A-Za-z]{1,20}$/.test(seen.label)
        ? seen.label
        : undefined,
    outcome: screenOutcomeOf({ toolName, input, output, status: success ? "success" : "error" }),
    replies: acted ? screenReplyWords(output) : undefined,
    asked: refusedMode && typeof input.mode === "string" ? input.mode : undefined,
    reason: refusedMode ? texts.join(" ") : undefined,
  };
}

function textsOf(output: unknown): readonly string[] {
  if (!isRecord(output) || !Array.isArray(output.content)) return [];
  return output.content.flatMap((part: unknown) =>
    isRecord(part) && typeof part.text === "string" ? [part.text] : [],
  );
}

function parsed(texts: readonly string[]): Readonly<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(texts[0] ?? "");
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
