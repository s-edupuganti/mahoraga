import type {
  AgentSession,
  AgentSessionEvent,
  ContextEvent,
  ExtensionFactory,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { resultInText } from "./session-history.js";

/**
 * A step without a saved result: the app closed while it ran, or there was no room for its result.
 * Nothing in the thread's file tells whether it ran, so nothing is claimed. The desktop knows such a
 * step by its details.
 */
export const UNREPORTED_OUTPUT = {
  content: [
    {
      type: "text",
      text: "No result was saved for this step, so it is not known whether it ran. Check before doing it again.",
    },
  ],
  details: { unreported: true },
} as const;

type AgentMessage = ContextEvent["messages"][number];
type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;

/** Changes only what the model is asked with. Nothing of it is saved. */
export const unreportedStepsExtension: ExtensionFactory = (pi) => {
  pi.on("context", ({ messages }, { sessionManager }) => ({
    messages: withUnreported(messages, savedSteps(sessionManager.getBranch())),
  }));
};

/** An ID can be used again in a later reply, even within one moment. */
const stepOf = (id: string, reply: AssistantMessage) => `${reply.timestamp} ${id}`;
/** For each such step, in the order of the thread, whether it has a result there. */
type SavedSteps = ReadonlyMap<string, readonly boolean[]>;

/**
 * The steps whose results are in the thread. The model may not see them there: an extension can leave
 * one out, and in a damaged thread it can be told as text. A result belongs to the newest reply. After
 * the next message of the person it belongs to a reply that is lost.
 */
function savedSteps(branch: readonly SessionEntry[]): SavedSteps {
  const saved = new Map<string, boolean[]>();
  let open = new Map<string, () => void>();
  for (const entry of branch) {
    const message = entry.type === "message" ? entry.message : resultInText(entry);
    if (message?.role === "assistant" || message?.role === "user") open = new Map();
    if (message?.role === "assistant") {
      for (const part of message.content) {
        if (part.type !== "toolCall") continue;
        const steps = saved.get(stepOf(part.id, message)) ?? [];
        const at = steps.push(false) - 1;
        saved.set(stepOf(part.id, message), steps);
        open.set(part.id, () => (steps[at] = true));
      }
    } else if (message?.role === "toolResult") {
      open.get(message.toolCallId)?.();
    }
  }
  return saved;
}

/**
 * Gives every step without a result the words that the person reads too. Left to Pi, it would say
 * "No result provided", which reads as a failure and invites a second try. No step of this thread
 * runs now: Pi asks the model only once all of them are over. One in `saved` has a result after all.
 */
export function withUnreported(
  messages: readonly AgentMessage[],
  saved: SavedSteps = new Map(),
): AgentMessage[] {
  const isSaved = inThread(messages, saved);
  const told: AgentMessage[] = [];
  let open: { readonly id: string; readonly name: string }[] = [];
  const close = () => {
    for (const { id: toolCallId, name: toolName } of open) {
      const { content, details } = UNREPORTED_OUTPUT;
      told.push({
        role: "toolResult",
        toolCallId,
        toolName,
        content: [...content],
        details,
        isError: true,
        timestamp: Date.now(),
      });
    }
    open = [];
  };
  for (const message of messages) {
    if (message.role === "toolResult") {
      open = open.filter(({ id }) => id !== message.toolCallId);
    } else {
      close();
    }
    told.push(message);
    if (message.role !== "assistant") continue;
    const missing = message.content.flatMap((part) =>
      part.type === "toolCall" && !isSaved(part.id, message) ? [part] : [],
    );
    // Pi leaves out a reply that was stopped or failed, with its calls. A result would be alone.
    if (message.stopReason !== "aborted" && message.stopReason !== "error") open = missing;
  }
  close();
  return told;
}

/**
 * Finds the steps of a request in the thread. A request can begin later than the thread, so they are
 * matched from the end. It is asked for each step once, in order.
 */
function inThread(messages: readonly AgentMessage[], saved: SavedSteps) {
  const left = new Map<string, number>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "toolCall") continue;
      const step = stepOf(part.id, message);
      left.set(step, (left.get(step) ?? 0) + 1);
    }
  }
  return (id: string, reply: AssistantMessage): boolean => {
    const step = stepOf(id, reply);
    const fromEnd = left.get(step) ?? 0;
    left.set(step, fromEnd - 1);
    return saved.get(step)?.at(-fromEnd) ?? false;
  };
}

/** The steps of the newest reply with one ID, which nearly always is a single one. */
interface StepNow {
  readonly calls: number;
  over: number;
  /** How it ended. Pi saves its result only once every step of the reply is over. */
  outcome?: Pick<Extract<AgentSessionEvent, { type: "tool_execution_end" }>, "isError" | "result">;
}
export type StepsUnderWay = ReadonlyMap<string, StepNow>;

const underWay = new WeakMap<object, Map<string, StepNow>>();

/**
 * The steps that an open thread still waits for, or whose results are not saved yet. Two with one ID
 * stay open until both are over, and then nobody can say which result belongs to which.
 */
export function stepsUnderWay(thread: object): StepsUnderWay | undefined {
  return underWay.get(thread);
}

/** Called for each event of an open thread. */
export function followSteps({ sessionManager }: AgentSession, event: AgentSessionEvent): void {
  if (event.type === "agent_settled") underWay.delete(sessionManager);
  if (event.type === "message_end" && event.message.role === "assistant") {
    const steps = new Map<string, StepNow>();
    for (const part of event.message.content) {
      if (part.type !== "toolCall") continue;
      steps.set(part.id, { calls: (steps.get(part.id)?.calls ?? 0) + 1, over: 0 });
    }
    underWay.set(sessionManager, steps);
  }
  if (event.type !== "tool_execution_end" || event.parentToolCallId !== undefined) return;
  const steps = underWay.get(sessionManager);
  const step = steps?.get(event.toolCallId);
  if (!step) return;
  step.over += 1;
  if (step.calls === 1) step.outcome = event;
  else if (step.over === step.calls) steps?.delete(event.toolCallId);
}
