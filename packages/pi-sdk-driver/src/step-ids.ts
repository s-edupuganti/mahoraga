import { randomUUID } from "node:crypto";
import type { ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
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
    const content = message.content.map((part) => {
      if (part.type !== "toolCall") return part;
      const id = ownId(part.id, taken);
      for (const own of partsOf(id)) taken.add(own);
      return id === part.id ? part : { ...part, id };
    });
    const isChanged = content.some((part, at) => part !== message.content[at]);
    return isChanged ? { message: { ...message, content } } : undefined;
  });
};

/**
 * With the Responses API, Pi keeps the ID of a step as `call|item`. It sends the two apart, and a
 * result with the call alone.
 */
function partsOf(id: string | undefined): string[] {
  return (id ?? "").split("|");
}

/** The ID itself, unless its call is missing or taken. */
function ownId(id: string, taken: ReadonlySet<string>): string {
  const parts = partsOf(id);
  const isFree = (part: string | undefined) => Boolean(part) && !taken.has(part!);
  if (isFree(parts[0])) return id;
  return parts.map((part) => (isFree(part) ? part : freeId(part, taken))).join("|");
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
 * Counts on from an ID that ends in a number of its own. A model can depend on the form of its IDs,
 * as Kimi does on `functions.bash:0`. Else nine letters and digits, which every service accepts.
 */
function freeId(id: string, taken: ReadonlySet<string>): string {
  const [, name, number] = /^(.*[^a-zA-Z0-9])(\d{1,9})$/.exec(id) ?? [];
  for (let next = Number(number) + 1; ; next += 1) {
    const free = name ? `${name}${next}` : randomUUID().replaceAll("-", "").slice(0, 9);
    if (!taken.has(free)) return free;
  }
}
