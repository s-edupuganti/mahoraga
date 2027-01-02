import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { nestedCallsOf } from "./session-supervisor-utils.js";

type Message = AgentSession["messages"][number];
type ResultMessage = Extract<Message, { role: "toolResult" }>;
type EndEvent = Extract<AgentSessionEvent, { type: "tool_execution_end" }>;

/** How a step ended, and when. It is told later if the message that is saved can say it better. */
export interface StepEnd extends Pick<
  EndEvent,
  "toolCallId" | "parentToolCallId" | "isError" | "durationMs" | "result"
> {
  readonly timestamp: string;
}

/** What Pi says of each step that was stopped before it began, and some tools of one that ran. */
const ABORTED = "Operation aborted";

/** Pi times each step that it begins. */
const neverBegan = ({ isError, durationMs }: StepEnd) => isError && durationMs === undefined;

function isPisOwn(result: unknown): boolean {
  const { content } = (result ?? {}) as { readonly content?: readonly { text?: unknown }[] };
  return content?.length === 1 && content[0]?.text === ABORTED;
}

/**
 * Whether an end waits for the message of its step, or for that of the step around it. Pi puts its
 * own words over the reason an extension gave for not letting a step run, and the extension can only
 * put that into the message. One with such a step inside waits too: the message can change what it
 * repeats of it, and it ends after it.
 */
export function waitsForMessage(
  end: StepEnd,
  untold: ReadonlyMap<string, StepEnd>,
  signal: AbortSignal | undefined,
): boolean {
  if (!signal) return false;
  for (const { parentToolCallId } of untold.values()) {
    if (parentToolCallId === end.toolCallId) return true;
  }
  if (!neverBegan(end)) return false;
  // A tool can also give up a step of its own, without a Stop.
  return end.parentToolCallId === undefined ? signal.aborted : isPisOwn(end.result);
}

/** The end as this message has it. Undefined if the message is of another step. */
function endIn(message: ResultMessage, end: StepEnd): StepEnd | undefined {
  if (end.parentToolCallId === undefined) {
    if (message.toolCallId !== end.toolCallId) return undefined;
    return { ...end, isError: message.isError, result: message };
  }
  const call = nestedCallsOf(message, message.toolCallId).find(({ id }) => id === end.toolCallId);
  if (!call) return undefined;
  if (!call.keptOutput || !neverBegan(end)) return end;
  return { ...end, result: { ...(end.result as object), ...call.keptOutput } };
}

/** Takes out the ends that this message tells of, the one of its own step last. */
export function takeEnds(untold: Map<string, StepEnd>, message: ResultMessage): StepEnd[] {
  const inside: StepEnd[] = [];
  const own: StepEnd[] = [];
  for (const [id, waiting] of untold) {
    const end = endIn(message, waiting);
    if (!end) continue;
    untold.delete(id);
    (end.parentToolCallId === undefined ? own : inside).push(end);
  }
  return [...inside, ...own];
}

/** A step can end after the message of the step around it. Then the thread has its words already. */
export function endInThread(messages: readonly Message[], end: StepEnd): StepEnd | undefined {
  if (end.parentToolCallId === undefined || !neverBegan(end)) return undefined;
  for (const message of [...messages].reverse()) {
    // The IDs of an earlier reply can be the same.
    if (message.role === "assistant" && message.stopReason === "toolUse") return undefined;
    const found = message.role === "toolResult" ? endIn(message, end) : undefined;
    if (found) return found;
  }
  return undefined;
}
