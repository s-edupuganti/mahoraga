import type {
  AgentSession,
  AgentSessionEvent,
  ContextEvent,
  ExtensionFactory,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { NOT_SAVED, resultInText } from "./session-history.js";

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
 * one out, and in a damaged thread it can be told as text. A result belongs to the first step of the
 * newest reply that has its ID and no result yet: Pi saves them in the order of the steps. After the
 * next message of the person, or a note that something is lost, it belongs to nobody.
 */
function savedSteps(branch: readonly SessionEntry[]): SavedSteps {
  const saved = new Map<string, boolean[]>();
  let open: { readonly id: string; readonly save: () => void }[] = [];
  for (const entry of branch) {
    const message = entry.type === "message" ? entry.message : resultInText(entry);
    const isNote = entry.type === "custom_message" && entry.customType === NOT_SAVED;
    if (message?.role === "assistant" || message?.role === "user" || isNote) open = [];
    if (message?.role === "assistant") {
      // An old or damaged thread can hold a reply without content.
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part.type !== "toolCall") continue;
        const steps = saved.get(stepOf(part.id, message)) ?? [];
        const at = steps.push(false) - 1;
        saved.set(stepOf(part.id, message), steps);
        open.push({ id: part.id, save: () => (steps[at] = true) });
      }
    } else if (message?.role === "toolResult") {
      takeFirst(open, message.toolCallId)?.save();
    }
  }
  return saved;
}

function takeFirst<T extends { readonly id: string }>(open: T[], id: string): T | undefined {
  const at = open.findIndex((step) => step.id === id);
  return at === -1 ? undefined : open.splice(at, 1)[0];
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
  let open: { readonly id: string; readonly name: string; readonly isSaved: boolean }[] = [];
  const close = () => {
    for (const { id: toolCallId, name: toolName, isSaved } of open) {
      if (isSaved) continue;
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
      takeFirst(open, message.toolCallId);
    } else {
      close();
    }
    told.push(message);
    if (message.role !== "assistant") continue;
    const steps = message.content.flatMap((part) =>
      part.type === "toolCall"
        ? [{ id: part.id, name: part.name, isSaved: isSaved(part.id, message) }]
        : [],
    );
    // Pi leaves out a reply that was stopped or failed, with its calls. A result would be alone.
    if (message.stopReason !== "aborted" && message.stopReason !== "error") open = steps;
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

/** How a step ended, or undefined while it runs. Pi saves results only once the whole reply is over. */
type StepNow =
  | Pick<Extract<AgentSessionEvent, { type: "tool_execution_end" }>, "isError" | "result">
  | undefined;
export type StepsUnderWay = ReadonlyMap<string, StepNow>;

const underWay = new WeakMap<object, Map<string, StepNow>>();

/** The steps that an open thread still waits for, or whose results are not saved yet. */
export function stepsUnderWay(thread: object): StepsUnderWay | undefined {
  return underWay.get(thread);
}

/** Called for each event of an open thread. */
export function followSteps({ sessionManager }: AgentSession, event: AgentSessionEvent): void {
  if (event.type === "agent_settled") underWay.delete(sessionManager);
  if (event.type === "message_end" && event.message.role === "assistant") {
    const steps = new Map<string, StepNow>();
    const { content, stopReason } = event.message;
    // Pi runs no step of a reply that was stopped or failed, and can wait long before it asks again.
    const runs = stopReason !== "aborted" && stopReason !== "error";
    for (const part of runs ? content : []) {
      if (part.type === "toolCall") steps.set(part.id, undefined);
    }
    underWay.set(sessionManager, steps);
  }
  if (event.type !== "tool_execution_end" || event.parentToolCallId !== undefined) return;
  const steps = underWay.get(sessionManager);
  if (steps?.has(event.toolCallId)) steps.set(event.toolCallId, event);
}
