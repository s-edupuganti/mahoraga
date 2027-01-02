import { parseScreenCommandLine } from "../../contracts/screen-command";
import type {
  ExtensionContext,
  ExtensionFactory,
  ToolCallEvent,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { ConfirmDialogOptions } from "@pi-gui/pi-sdk-driver";
import type { NestedOutput } from "@pi-gui/session-driver";
import {
  levelTooLowReason,
  nobodyAnsweredReason,
  nobodyToAskReason,
  notRunReason,
  userSaidNoReason,
} from "../../contracts/held-step";
import type {
  MahoragaSettings,
  PermissionLevel,
  ScreenCompanion,
  Surface,
} from "../../contracts/mahoraga";
import {
  type AskedStep,
  quoted,
  type ScreenElementsDetails,
  type ScreenNames,
} from "../../contracts/built-in-screen-words";
import { builtInScreenPictures, builtInScreenTool } from "../../contracts/screen-driver-tools";
import {
  FREEFALL_STOPPED_NOTE,
  foundFreefallStopped,
  screenOutcomeOf,
} from "../../contracts/screen-outcome";
import {
  SCREEN_ACT_TOOLS,
  SCREEN_LOOK_TOOLS,
  screenToolName,
  withScreenMode,
} from "../../contracts/screen-tools";
import { screenRequestWords } from "../../contracts/screen-words";
import { dropScreenPictures, isScreenCapture, saveCapture, shortenOlderCaptures } from "./captures";
import { everyTimeReason } from "./every-time";
import { fileChange } from "./file-change";
import { innerStepOutput, takeNestedOutputs } from "./inner-steps";
import { decide, requiredLevel } from "./levels";
import { ownFolderHit, ownSettingsHit, type OwnFolders, type OwnSettingsHit } from "./own-settings";
import {
  inputBatchRefusal,
  needsOwnReply,
  RETURN_UNCONFIRMED,
  returnGuard,
  screenReply,
} from "./return-guard";
import { batchRefusal, fastScreenTools } from "./screen-fast-tools";
import { handOverGuide, screenGuide, wholeGuideWithTools } from "./screen-guide";
import { checkReplay, type Transition } from "./screen-replay";
import { createScreenWork, type ScreenModel } from "./screen-work";
import { screenHelperServers } from "./screen-helper-servers";
import { createScreenHold, usesScreen } from "./screen-hold";
import { createScreenNames, stepElements } from "./screen-names";
import type { StoppedScreen } from "./stopped-screen";
import {
  changesScreenMode,
  classifyToolCall,
  screenModeFromResult,
  type ScreenMode,
  type ToolCallClass,
} from "./surface";

const SUPERSEDED_STEP = notRunReason(
  "screen",
  "the person sent a new message. Do not retry the earlier step.",
);

/** Freefall loses the previous focus evidence on a switch, even if the batch waits. */
function actRefusal({ toolName, input }: ToolCallEvent): string | undefined {
  if (screenToolName(toolName) !== "act" || !("lines" in input)) return undefined;
  const { lines } = input;
  if (!Array.isArray(lines)) return undefined;
  const oversized = batchRefusal(lines.length);
  if (oversized || lines.length < 2) return oversized;

  // The user can switch Freefall to Drive after the last look. Even a cached
  // dry run cannot guarantee that typing after a focus change is simulated.
  const split = inputBatchRefusal(lines);
  if (split) return split;

  let needsLook = false;
  for (const line of lines) {
    if (typeof line !== "string") continue;
    const { verb, shortcut } = parseScreenCommandLine(line);
    if (needsLook && verb === "type") {
      return notRunReason(
        "screen",
        "typing follows an app or document change. No input was sent. Make the change first. If a new look confirms the target and keyboard focus, type separately. Verify the text before saving.",
      );
    }
    needsLook ||= verb === "open" || shortcut === "cmd+n" || shortcut === "cmd+shift+t";
  }
  return undefined;
}

interface Question {
  readonly title: string;
  readonly message: string;
  /** Exactly what a yes is for, shown apart from the message. */
  readonly step?: string;
}

function describeCall(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  names: ScreenNames,
  cwd: string,
): Partial<AskedStep> {
  if (toolName === "bash" && typeof input.command === "string") {
    return { step: input.command };
  }
  return (
    screenRequestWords(toolName, input, names) ??
    fileChange(toolName, input, cwd) ?? {
      step: typeof input.path === "string" ? `${toolName} ${input.path}` : toolName,
    }
  );
}

function keeperOf(owner: OwnSettingsHit["owner"]): string {
  return owner === "Pi" ? "Pi, the agent inside Mahoraga," : "Mahoraga";
}

function pictureRefusal(
  { toolName, input }: ToolCallEvent,
  cwd: string,
  folders: OwnFolders,
): string | undefined {
  if (builtInScreenTool(toolName) === undefined) return undefined;
  for (const path of builtInScreenPictures(input)) {
    const hit = ownFolderHit(path, cwd, folders);
    if (hit) {
      return notRunReason(
        "screen",
        `it would save a picture in the folder where ${keeperOf(hit.owner)} keeps its own settings. Choose another folder for the picture.`,
      );
    }
  }
  return undefined;
}

function ownSettingsQuestion(
  { owner, path }: OwnSettingsHit,
  { toolName, input }: ToolCallEvent,
  cwd: string,
): Question {
  const change = fileChange(toolName, input, cwd);
  const said = change ? `${change.words} ` : "";
  return {
    title: `Allow a change to ${owner}'s own settings?`,
    message: `${said}This step may change ${quoted(path)}. It is in the folder where ${keeperOf(owner)} keeps its own settings, including what the agent is allowed to do. You are asked every time, at every level, and a yes covers this one step only.`,
    step: "command" in input && typeof input.command === "string" ? input.command : change?.step,
  };
}

function stepQuestion(
  { toolName, input }: ToolCallEvent,
  surface: Surface,
  needed: PermissionLevel,
  level: PermissionLevel,
  everyTime: string | undefined,
  names: ScreenNames,
  cwd: string,
): Question {
  const { words, step } = describeCall(toolName, input, names, cwd);
  const job = screenToolName(toolName) === "run_task";
  const said = words === undefined ? "" : `${words} `;
  const called = toolName === "bash" ? "command" : job ? "job" : "step";
  const subject = words === undefined ? `The ${called} below` : `${said}This`;
  const covers = job ? "One yes covers this whole job, and" : "A yes covers";
  const steps =
    surface === "screen"
      ? `screen steps up to the ${needed} level`
      : `${surface} steps of this kind`;
  return {
    title: `Allow this ${surface} step?`,
    message: everyTime
      ? `${said}This ${everyTime}, and Mahoraga cannot undo it. You are asked every time, and a yes covers this one step.`
      : `${subject} needs the ${needed} level and you are at ${level}. ${covers} ${steps} until your next message.`,
    step,
  };
}

export function createMahoragaExtension(options: {
  /** Told what a step found. It has no way to lift a stop from here. */
  readonly stopped: Pick<StoppedScreen, "found" | "working">;
  readonly settings: () => MahoragaSettings;
  readonly ownFolders: OwnFolders;
  readonly screen: Pick<ScreenCompanion, "subscribe">;
  /** Asked after any question, right before a step is noted and runs, with what Pi lists for its tool. A reason keeps it from both. */
  readonly lastCheck?: (event: ToolCallEvent, tool: ToolInfo | undefined) => string | undefined;
  /** How long a question may wait in this thread now; without one it waits for the person. */
  readonly answerLimitMs?: (sessionId: string) => number | undefined;
  /** Lets the person give the screen to another model than the chat's. */
  readonly screenModel?: ScreenModel;
  /** Mahoraga's own screen helper, which no server in `mcp.json` may start. */
  readonly screenHelper?: string;
}): ExtensionFactory {
  // Unknown from the moment it may have changed until Freefall next reports one.
  let screenMode: ScreenMode | undefined;
  // Order looks, mode changes and inputs so evidence cannot outlive a later screen step.
  let clock = 0;
  let modeSetAt = 0;
  // Input, and a known mode that ended. A look alone changes nothing, whoever took it.
  let changes = 0;
  const setMode = (mode: ScreenMode | undefined, at = ++clock) => {
    if (screenMode !== undefined && mode !== screenMode) changes++;
    screenMode = mode;
    modeSetAt = at;
  };
  const screenHold = createScreenHold();
  // Freefall starts again in a mode of its own choosing.
  options.screen.subscribe(() => {
    setMode(undefined);
    screenHold.forgetJob();
  });
  return (pi) => {
    const hold = screenHold.forThread(pi);
    const fast = fastScreenTools(pi);
    const seenNames = createScreenNames();
    const helperServers = screenHelperServers(options.screenHelper);
    let returns = returnGuard();
    const screenWork =
      options.screenModel &&
      createScreenWork(
        pi,
        {
          ...options.screenModel,
          agentDir: options.ownFolders.agent,
          level: () => options.settings().defaultLevel,
          heldReturn: (id) => returns.heldBy(id),
        },
        fast,
      );
    let offeredFor: string | undefined;
    /** Offers the screen tools for whoever works the screen now, and says who that is. */
    const offerTools = (ctx: ExtensionContext) => {
      const reachable = pi.getAllTools().filter(({ exposure }) => exposure !== "hidden");
      const hasFreefall = reachable.some(({ name }) => screenToolName(name) !== undefined);
      const hasBuiltIn = reachable.some(({ name }) => builtInScreenTool(name) !== undefined);
      const otherModel = hasFreefall || hasBuiltIn ? screenWork?.other(ctx) : undefined;
      fast.offer(hasFreefall && otherModel === undefined);
      screenWork?.offer(otherModel !== undefined);
      offeredFor = otherModel;
      return { names: reachable.map(({ name }) => name), hasBuiltIn, otherModel };
    };
    // The level each yes was for. One for the screen covers its lesser steps too. Elsewhere it covers
    // its own kind only: a yes to a command that clicks says nothing about changing files.
    const granted = new Map<string, PermissionLevel>();
    let transition: Transition | undefined;
    let request = 0;
    // Pi can still offer the old reply's tools after accepting a steer, before it
    // takes up the new message. Keep the hold local to this thread and request.
    let screenRequest = new AbortController();
    let pendingSteers = 0;
    pi.on("session_start", (_event, ctx) => helperServers.read(options.ownFolders.agent, ctx));
    pi.on("input", ({ streamingBehavior }, ctx) => {
      // The desktop serializes inputs and clears Pi's queue before rebuilding
      // it after edits. This event precedes insertion, including for follow-ups.
      if (!ctx.hasPendingMessages()) pendingSteers = 0;
      if (streamingBehavior === "steer") {
        pendingSteers++;
        screenRequest.abort();
      }
    });
    let lastQuestion: Promise<unknown> = Promise.resolve();
    // Nobody is there, so the rest of the run is not asked about: each question would wait again.
    let unanswered = false;
    const endedQuestions = new Map<string, string>();
    const stepModes = new Map<string, ScreenMode>();
    const lookStarts = new Map<string, number>();
    const innerOutputs = new Map<string, NestedOutput>();
    const elementsOf = new Map<string, ScreenElementsDetails>();
    let reply = screenReply();
    const letRun = (event: ToolCallEvent, step: ToolCallClass, next?: Transition) => {
      const reason = options.lastCheck?.(
        event,
        pi.getAllTools().find(({ name }) => name === event.toolName),
      );
      if (reason !== undefined) return reason;
      const { toolCallId, toolName, input } = event;
      const elements = stepElements(toolName, input, seenNames.followed);
      if (elements) elementsOf.set(toolCallId, elements);
      reply.script.dispatched(event, step);
      returns.dispatched(event, screenMode);
      // Even a lost reply can follow a completed action. Reserve the risk before dispatch.
      if (next) transition = next;
      hold.dispatched(event, step);
      if (usesScreen(step)) changes++;
      const screenTool = screenToolName(toolName);
      if (changesScreenMode(screenTool, input)) {
        setMode(undefined);
      } else if (screenTool === "observe") {
        lookStarts.set(toolCallId, ++clock);
      } else if (screenTool && SCREEN_ACT_TOOLS.has(screenTool)) {
        ++clock;
        if (screenMode) stepModes.set(toolCallId, screenMode);
      }
      return undefined;
    };
    pi.on("tool_result", (event, ctx) => {
      reply.script.received(event.toolCallId);
      seenNames.received(event);
      const heldByAnother = hold.received(event);
      const screenTool = screenToolName(event.toolName);
      const startMode = stepModes.get(event.toolCallId);
      stepModes.delete(event.toolCallId);
      const stepMode = startMode === screenMode ? startMode : undefined;
      const receipt = returns.received(event, stepMode);
      if (receipt?.hint && ctx.hasUI) ctx.ui.notify(receipt.hint, "info");
      if (screenTool && event.isError) {
        // Freefall may be gone, or back in another mode.
        setMode(undefined);
      } else if (screenTool === "set_mode") {
        setMode(screenModeFromResult(event.content));
      } else if (changesScreenMode(screenTool, event.input)) {
        setMode(undefined);
      } else if (screenTool === "observe") {
        const start = lookStarts.get(event.toolCallId) ?? ++clock;
        if (start > modeSetAt) setMode(screenModeFromResult(event.content), start);
      }
      lookStarts.delete(event.toolCallId);
      const step = {
        toolName: event.toolName,
        input: event.input,
        output: event,
        status: event.isError ? "error" : "success",
      } as const;
      const stopped = foundFreefallStopped(step);
      if (stopped) options.stopped.found(event.toolCallId);
      else if (stopped === false) options.stopped.working();
      const notes = stopped ? [FREEFALL_STOPPED_NOTE] : [];
      if (!event.isError && screenTool === "act" && returns.heldBy(event.toolCallId)) {
        // Classify the receipts alone. A missing pacing wait can look partial here but
        // complete once screen_do removes the wait. Only aligned commands prove refusal.
        const reported = screenOutcomeOf({ ...step, input: undefined });
        if (reported !== "unclear" && !receipt?.refused) notes.push(RETURN_UNCONFIRMED);
      }
      const said = heldByAnother ? [] : event.content;
      if (heldByAnother) notes.push(heldByAnother);
      const content = notes.length
        ? [...said, ...notes.map((text) => ({ type: "text" as const, text }))]
        : event.content;
      let details = stepMode ? withScreenMode(event.details, stepMode) : undefined;
      const elements = elementsOf.get(event.toolCallId);
      elementsOf.delete(event.toolCallId);
      if (event.parentToolCallId !== undefined) {
        const output = innerStepOutput({ ...event, content }, stepMode, elements);
        if (output) innerOutputs.set(event.toolCallId, output);
      } else {
        const nestedOutputs = takeNestedOutputs(event.toolCallId, innerOutputs);
        if (nestedOutputs) {
          details = { ...(details ?? (event.details as object | undefined)), nestedOutputs };
        }
      }
      if (elements) {
        details = { ...(details ?? (event.details as object | undefined)), ...elements };
      }
      if (!details && !notes.length) return undefined;
      return {
        ...(notes.length ? { content } : {}),
        ...(details ? { details } : {}),
      };
    });
    // Pi can approve a raw call, pause for another tool's question, then dispatch
    // both without rechecking a correction. Count calls because their IDs can repeat.
    pi.on("message_end", async ({ message }, ctx) => {
      if (message.role === "assistant") reply = screenReply(message);
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (sessionFile && isScreenCapture(message)) {
        await saveCapture(sessionFile, message);
      }
      if (message.role !== "toolResult") return undefined;
      const text = endedQuestions.get(message.toolCallId);
      endedQuestions.delete(message.toolCallId);
      const [part, ...others] = message.content;
      return text !== undefined &&
        others.length === 0 &&
        part?.type === "text" &&
        part.text === "Operation aborted"
        ? { message: { ...message, content: [{ type: "text", text }] } }
        : undefined;
    });
    pi.on("context", async ({ messages }, ctx) => {
      if (screenWork?.other(ctx)) return { messages: dropScreenPictures(messages) };
      const sessionFile = ctx.sessionManager.getSessionFile();
      return sessionFile
        ? { messages: await shortenOlderCaptures(sessionFile, messages) }
        : undefined;
    });
    pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
      const { names, hasBuiltIn, otherModel } = offerTools(ctx);
      const level = options.settings().defaultLevel;
      const guide =
        otherModel !== undefined && level !== "talk"
          ? handOverGuide(otherModel, hasBuiltIn)
          : screenGuide(level, names);
      if (guide) systemPromptOptions.sections.screen = guide;
    });
    pi.on("context_with_system", ({ messages }) => ({ messages: wholeGuideWithTools(messages) }));
    // A changed choice counts from the very next request.
    if (screenWork) {
      pi.on("turn_end", (_event, ctx) => {
        if (screenWork.other(ctx) !== offeredFor) offerTools(ctx);
      });
    }
    // Pi reports a user message when the agent takes it up: a prompt, a queued or steering message,
    // or one from another thread. A retry or a compaction starts the agent again without one.
    pi.on("message_start", ({ message }, ctx) => {
      if (message.role !== "user") return;
      granted.clear();
      transition = undefined;
      returns = returnGuard();
      request++;
      // Pi removes each steer before this event and consumes steers first,
      // usually one per turn. A follow-up left in the queue must not hold the correction.
      if (pendingSteers) pendingSteers = ctx.hasPendingMessages() ? pendingSteers - 1 : 0;
      if (!pendingSteers) screenRequest = new AbortController();
      unanswered = false;
    });
    pi.on("agent_start", () => {
      endedQuestions.clear();
      stepModes.clear();
      innerOutputs.clear();
      elementsOf.clear();
    });
    pi.on("tool_call", async (event, ctx) => {
      const refusal =
        helperServers.refusal(event.toolName, () => pi.getAllTools()) ??
        screenWork?.refusal(event, ctx);
      if (refusal) return { block: true, reason: refusal };
      const work = screenWork?.of(event);
      const { surface, kind } = classifyToolCall(event.toolName, event.input, screenMode);
      // Stop and status checks must still reach a job that already started.
      const steer =
        surface === "screen" && !SCREEN_LOOK_TOOLS.has(screenToolName(event.toolName) ?? "")
          ? screenRequest.signal
          : undefined;
      if (steer?.aborted) return { block: true, reason: SUPERSEDED_STEP };
      const yesFor = surface === "screen" ? surface : `${surface} ${kind}`;
      const picture = pictureRefusal(event, ctx.cwd, options.ownFolders);
      if (picture) return { block: true, reason: picture };
      const ownSettings =
        surface === "screen" || kind === "read"
          ? undefined
          : ownSettingsHit(event.input, ctx.cwd, options.ownFolders);
      const askedFor = request;
      const previous = transition;
      const check = checkReplay(previous, event, screenMode);
      const askedAfter = changes;
      const everyTime =
        everyTimeReason(event.toolName, event.input, () => pi.getAllTools()) ?? check?.reason;
      // Never remembered: a yes to one settings change or delete must not open the next.
      const remembered = !ownSettings && !everyTime;
      // Judged afresh each time: the level and the screen's mode can change while a question waits or
      // is open.
      const judge = (saidYes = remembered ? granted.get(yesFor) : undefined) => {
        const level = options.settings().defaultLevel;
        const step = classifyToolCall(event.toolName, event.input, screenMode);
        const needs = ownSettings ? "drive" : step.kind;
        const covered = saidYes !== undefined && decide(saidYes, needs) === "allow";
        const decision = decide(level, needs, covered);
        return {
          level,
          step,
          needed: requiredLevel(needs),
          returnHold:
            returns.refusal(screenToolName(event.toolName), step, reply.parallelScreenAction) ??
            reply.script.refusal(event, step) ??
            reply.refusal(
              event.toolName,
              event.input,
              event.parentToolCallId === undefined ? event.toolCallId : undefined,
            ),
          decision: decision === "allow" && !remembered && !covered ? "ask" : decision,
        };
      };
      const first = judge();
      if (first.decision !== "block") {
        const reason =
          hold.refusal(event.toolName, first.step) ?? first.returnHold ?? actRefusal(event);
        if (reason) return { block: true, reason };
        // Nested actions (including screen_do) pass this hook at execution.
        if (
          reply.multipleCalls &&
          event.parentToolCallId === undefined &&
          surface === "screen" &&
          kind !== "observe"
        ) {
          return {
            block: true,
            reason: needsOwnReply(event.toolName),
          };
        }
      }
      if (first.decision === "allow") {
        const reason = letRun(event, first.step, check?.next);
        if (reason !== undefined) return { block: true, reason };
        hold.take(first.step);
        return undefined;
      }
      if (check?.reason && !ctx.hasUI && first.decision !== "block") {
        return {
          block: true,
          reason: notRunReason(
            "screen",
            "the target may have changed or the action may already have happened. Nobody can confirm this step. Do not retry.",
          ),
        };
      }
      if (first.decision === "block" || !ctx.hasUI) {
        return {
          block: true,
          reason:
            first.decision !== "block" && !remembered
              ? nobodyToAskReason(
                  surface,
                  ownSettings && "may change Mahoraga's or Pi's own settings",
                )
              : levelTooLowReason(surface, first.needed, first.level),
        };
      }
      // Read now: once this run is stopped, ctx no longer has the signal that says so.
      const signals = [ctx.signal, work?.ended.signal, steer].filter(
        (entry): entry is AbortSignal => entry !== undefined,
      );
      const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
      const confirm = async ({ title, message, step }: Question): Promise<boolean> => {
        const limitMs = options.answerLimitMs?.(ctx.sessionManager.getSessionId());
        const dialog = (until: AbortSignal | undefined): ConfirmDialogOptions => ({
          signal: until,
          step,
        });
        if (limitMs === undefined) return ctx.ui.confirm(title, message, dialog(signal));
        // Pi's own timeout answers with a no, which would look like the person's.
        const limit = new AbortController();
        const timer = setTimeout(() => {
          unanswered = true;
          limit.abort();
        }, limitMs);
        const either = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal;
        try {
          return await ctx.ui.confirm(title, message, dialog(either));
        } finally {
          clearTimeout(timer);
        }
      };
      /** Why the step may not run, or undefined once it may. */
      const askUntilCovered = async (agreed?: PermissionLevel): Promise<string | undefined> => {
        if (steer?.aborted) return SUPERSEDED_STEP;
        const { level, needed, decision, returnHold, step } = judge(agreed);
        // Lowered to Talk meanwhile, which a yes does not lift.
        if (decision === "block") return levelTooLowReason(surface, needed, level);
        // A dry run can become real while an approval is pending.
        const reason = returnHold ?? actRefusal(event);
        if (reason) return reason;
        const current = checkReplay(transition, event, screenMode);
        if (
          (check && askedFor !== request) ||
          current?.reason !== check?.reason ||
          (check?.reason && (previous !== transition || askedAfter !== changes))
        ) {
          return notRunReason(
            "screen",
            "the screen or request changed while waiting. Do not retry.",
          );
        }
        if (agreed && remembered) granted.set(yesFor, agreed);
        if (decision === "allow") return letRun(event, step, current?.next);
        if (unanswered) return nobodyAnsweredReason(surface);
        const question = ownSettings
          ? ownSettingsQuestion(ownSettings, event, ctx.cwd)
          : stepQuestion(event, surface, needed, level, everyTime, seenNames, ctx.cwd);
        let approved: boolean;
        try {
          approved = await confirm(question);
        } catch {
          if (steer?.aborted) return SUPERSEDED_STEP;
          // A failed dialog must return an explicit block to Pi, just like a refusal.
          return notRunReason(
            surface,
            "approval was unavailable. Do not try another way to do it.",
          );
        }
        if (steer?.aborted) return SUPERSEDED_STEP;
        if (unanswered) return nobodyAnsweredReason(surface);
        if (signal?.aborted) {
          const ended = notRunReason(surface, "the run ended before the question was answered.");
          endedQuestions.set(event.toolCallId, ended);
          return ended;
        }
        if (approved !== true) return userSaidNoReason(surface);
        return askUntilCovered(needed);
      };
      hold.take(first.step);
      // One question at a time, so a yes also answers a step of its kind that a script asked with it.
      const answer = lastQuestion.then(() => askUntilCovered());
      lastQuestion = answer.catch(() => undefined);
      const askedAt = Date.now();
      const reason = await answer;
      if (work) work.waitedMs += Date.now() - askedAt;
      if (reason === undefined && steer?.aborted) return { block: true, reason: SUPERSEDED_STEP };
      return reason === undefined ? undefined : { block: true, reason };
    });
  };
}
