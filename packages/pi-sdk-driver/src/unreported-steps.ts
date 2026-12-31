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

/** An ID can be used again in a later reply. */
const stepOf = (id: string, reply: { readonly timestamp: number } | undefined) =>
  `${reply?.timestamp} ${id}`;

/**
 * The steps whose results are in the thread. The model may not see them there: an extension can leave
 * one out, and in a damaged thread it can be told as text.
 */
function savedSteps(branch: readonly SessionEntry[]): ReadonlySet<string> {
  const askedIn = new Map<string, AssistantMessage>();
  const saved = new Set<string>();
  for (const entry of branch) {
    const message = entry.type === "message" ? entry.message : resultInText(entry);
    if (message?.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall") askedIn.set(part.id, message);
      }
    } else if (message?.role === "toolResult") {
      saved.add(stepOf(message.toolCallId, askedIn.get(message.toolCallId)));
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
  saved: ReadonlySet<string> = new Set(),
): AgentMessage[] {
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
    // Pi leaves out a reply that was stopped or failed, with its calls. A result would be alone.
    if (
      message.role === "assistant" &&
      message.stopReason !== "aborted" &&
      message.stopReason !== "error"
    ) {
      open = message.content.flatMap((part) =>
        part.type === "toolCall" && !saved.has(stepOf(part.id, message)) ? [part] : [],
      );
    }
  }
  close();
  return told;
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
