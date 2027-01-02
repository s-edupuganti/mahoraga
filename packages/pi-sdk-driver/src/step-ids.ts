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
    const previous = sessionManager.getEntries().flatMap(stepIdsIn);
    const content = newStepIds(message.content, previous);
    return content === message.content ? undefined : { message: { ...message, content } };
  });
};

type AgentMessage = ContextEvent["messages"][number];
type Content = Extract<AgentMessage, { role: "assistant" }>["content"];

/** Pi gives the steps inside a script IDs like script/1, script/2 and script/2/1. */
function parentsOf(id: string): string[] {
  const parents: string[] = [];
  while (id) {
    const slash = id.lastIndexOf("/");
    if (slash <= 0 || !/^[1-9]\d*$/.test(id.slice(slash + 1))) break;
    id = id.slice(0, slash);
    parents.push(id);
  }
  return parents;
}

function newStepIds(content: Content, previous: string[]): Content {
  // Check whole IDs before splitting Responses IDs. Look ahead so the script keeps its ID
  // even when the model puts the step named "script/1" first.
  const incoming = content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []));
  const roots = new Set([...previous, ...incoming]);
  const taken = new Set(previous.flatMap(partsOf));
  const parents = new Set(previous.flatMap(parentsOf));
  // When counting on from a duplicate, skip names the model still needs later in this reply.
  const reserved = new Set([...roots, ...parents, ...incoming.flatMap(parentsOf)].flatMap(partsOf));
  const nested = (id: string) => parentsOf(id).some((parent) => roots.has(parent));
  return withOwnIds(content, taken, (id) => {
    const own = ownId(id, taken, Infinity, reserved);
    // Counting on from script/1 would give script/2, another inner step. Use an ID
    // without a slash instead. A new script cannot adopt an earlier step either.
    const next =
      nested(id) || parents.has(own) || (own !== id && nested(own))
        ? freeId("", reserved, Infinity)
        : own;
    roots.add(next);
    for (const parent of parentsOf(next)) {
      parents.add(parent);
      reserved.add(parent);
    }
    for (const part of partsOf(next)) reserved.add(part);
    return next;
  });
}

/** Pi cuts an ID at 40 signs for OpenAI's older API, and at 64 for most others. */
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
    const content = withOwnIds(message.content, taken, (id) =>
      ownId(id, taken, isOwn ? Infinity : LONGEST),
    );
    open = message.content.flatMap((part, at) => {
      const own = content[at];
      return part.type === "toolCall" && own?.type === "toolCall"
        ? [{ id: part.id, own: own.id }]
        : [];
    });
    return content === message.content ? message : { ...message, content };
  });
}

/** The first step that waits for a result with this ID: Pi saves them in the order of the steps. */
export function takeFirst<T extends { readonly id: string }>(open: T[], id: string): T | undefined {
  const at = open.findIndex((step) => step.id === id);
  return at === -1 ? undefined : open.splice(at, 1)[0];
}

/** The same content if nothing changes. Also adds the IDs of these steps to those that are taken. */
function withOwnIds(content: Content, taken: Set<string>, assign: (id: string) => string): Content {
  let isChanged = false;
  const own = content.map((part) => {
    if (part.type !== "toolCall") return part;
    const id = assign(part.id);
    for (const one of partsOf(id)) taken.add(one);
    if (id === part.id) return part;
    isChanged = true;
    return { ...part, id };
  });
  return isChanged ? own : content;
}

/**
 * With the Responses API, Pi keeps the ID of a step as `call|item`. It sends the two apart, and a
 * result with the call alone.
 */
function partsOf(id: string | undefined): string[] {
  return (id ?? "").split("|");
}

/** The ID itself, unless its call is missing, taken or too long. */
function ownId(id: string, taken: ReadonlySet<string>, longest: number, reserved = taken): string {
  const parts = partsOf(id);
  const isFree = (part = "") => part !== "" && part.length <= longest && !taken.has(part);
  if (isFree(parts[0])) return id;
  return parts.map((part) => (isFree(part) ? part : freeId(part, reserved, longest))).join("|");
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
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    for (const id of stepIdsIn(entry)) (seen.has(id) ? repeated : seen).add(id);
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
