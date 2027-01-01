import { createHash } from "node:crypto";
import type {
  ContextEvent,
  ExtensionContext,
  ExtensionFactory,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { resultInText } from "./session-history.js";

/**
 * Gives a step a new ID if the model gave it none, or one that this thread already has. Everything
 * finds a step by its ID: the open thread, the scripts, the extensions and the model itself. With one
 * ID for two steps, the result of one is taken for the result of the other. Pi calls this before the
 * reply is saved and before its steps run, so from then on there is only the new ID.
 */
export const ownStepIdsExtension: ExtensionFactory = (pi) => {
  pi.on("message_end", ({ message }, { sessionManager }) => {
    if (message.role !== "assistant") return undefined;
    if (!message.content.some((part) => part.type === "toolCall")) return undefined;
    const taken = new Set(sessionManager.getEntries().flatMap(stepIdsIn).flatMap(partsOf));
    const content = withOwnIds(message.content, taken);
    const isChanged = content.some((part, at) => part !== message.content[at]);
    return isChanged ? { message: { ...message, content } } : undefined;
  });
};

type AgentMessage = ContextEvent["messages"][number];
type Content = Extract<AgentMessage, { role: "assistant" }>["content"];

/** OpenAI's older API takes no longer ID. The others take 64 signs or more. */
const LONGEST = 40;

/**
 * What the model is asked with. In an older thread steps can share an ID. And for the steps of
 * another model Pi makes IDs that the service takes: it cuts long ones, and finds the new one by the
 * old one alone. So two steps could go out as one, or a result with no step. Here each has an ID of
 * its own that needs no cutting. Nothing of it is saved. A thread gets the same IDs in each request,
 * so a service can go on with what it has read before.
 */
export function withOwnStepIds(
  messages: readonly AgentMessage[],
  model: ExtensionContext["model"],
): AgentMessage[] {
  const taken = new Set<string>();
  let open: { readonly id: string; readonly own: string }[] = [];
  return messages.map((message) => {
    if (message.role === "toolResult") {
      const own = takeFirst(open, message.toolCallId)?.own ?? message.toolCallId;
      return own === message.toolCallId ? message : { ...message, toolCallId: own };
    }
    if (message.role !== "assistant") return message;
    // Pi leaves the IDs of the model's own steps as they are, and a model can depend on their form.
    const isOwn =
      !model ||
      (message.provider === model.provider &&
        message.api === model.api &&
        message.model === model.id);
    const content = withOwnIds(message.content, taken, isOwn ? Infinity : LONGEST);
    open = message.content.flatMap((part, at) => {
      const own = content[at];
      return part.type === "toolCall" && own?.type === "toolCall"
        ? [{ id: part.id, own: own.id }]
        : [];
    });
    return { ...message, content };
  });
}

/** The first step that waits for a result with this ID: Pi saves them in the order of the steps. */
export function takeFirst<T extends { readonly id: string }>(open: T[], id: string): T | undefined {
  const at = open.findIndex((step) => step.id === id);
  return at === -1 ? undefined : open.splice(at, 1)[0];
}

/** Also adds the IDs of these steps to those that are taken. */
function withOwnIds(content: Content, taken: Set<string>, longest = Infinity): Content {
  return content.map((part) => {
    if (part.type !== "toolCall") return part;
    const id = ownId(part.id, taken, longest);
    for (const own of partsOf(id)) taken.add(own);
    return id === part.id ? part : { ...part, id };
  });
}

/**
 * With the Responses API, Pi keeps the ID of a step as `call|item`. It sends the two apart, and a
 * result with the call alone.
 */
function partsOf(id: string | undefined): string[] {
  return (id ?? "").split("|");
}

/** The ID itself, unless its call is missing, taken or too long. */
function ownId(id: string, taken: ReadonlySet<string>, longest: number): string {
  const parts = partsOf(id);
  const isFree = (part = "") => part !== "" && part.length <= longest && !taken.has(part);
  if (isFree(parts[0])) return id;
  return parts.map((part) => (isFree(part) ? part : freeId(part, taken, longest))).join("|");
}

/**
 * Also of a result whose step is lost. It has a row of its own. An old or damaged thread can hold a
 * reply without content.
 */
function stepIdsIn(entry: SessionEntry): string[] {
  const message = entry.type === "message" ? entry.message : resultInText(entry);
  if (message?.role === "toolResult") return [message.toolCallId];
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []));
}

/**
 * The IDs that a model gave to more than one step of this thread, on any of its branches. New steps
 * get IDs of their own, so for a thread this stays the same.
 */
export function repeatedStepIds(entries: readonly SessionEntry[]): ReadonlySet<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const entry of entries) {
    const isReply = entry.type === "message" && entry.message.role === "assistant";
    for (const id of stepIdsIn(entry)) {
      // A step and its result have one ID. Two results are of two steps, also if one of these is lost.
      const key = `${isReply ? "step" : "result"} ${id}`;
      if (seen.has(key)) repeated.add(id);
      seen.add(key);
    }
  }
  return repeated;
}

/**
 * Counts on from an ID that ends in a number of its own. A model can depend on the form of its IDs,
 * as Kimi does on `functions.bash:0`. Else nine letters and digits, which every service accepts.
 */
function freeId(id: string, taken: ReadonlySet<string>, longest: number): string {
  const [, name, number] = /^(.*[^a-zA-Z0-9])(\d{1,9})$/.exec(id) ?? [];
  for (let more = 1; ; more += 1) {
    const next = name && `${name}${Number(number) + more}`;
    const free =
      next && next.length <= longest
        ? next
        : createHash("sha256")
            .update(`${id} ${taken.size + more}`)
            .digest("hex")
            .slice(0, 9);
    if (!taken.has(free)) return free;
  }
}
