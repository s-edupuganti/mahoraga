import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { everyTimeReasons } from "../../contracts/undo-mark";
import { surfaceOf } from "../../contracts/tool-surface";
import { orchestrationToolNames } from "../orchestration/orchestration-runtime";

const COSTLY_WORDS: ReadonlySet<string> = new Set([
  ...["delete", "remove", "destroy", "drop", "erase", "purge", "trash"],
  ...["publish", "post", "push", "merge", "deploy"],
  ...["send", "reply"],
  ...["pay", "payment", "purchase", "buy", "charge", "refund", "transfer"],
]);

/** The words of a tool's own name, without its MCP server's: `mcp__mail__sendDraft` is send, draft. */
function nameWords(toolName: string): readonly string[] {
  return toolName
    .replace(/^mcp__.+?__/, "")
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z]+/);
}

/**
 * What a step deletes, publishes or sends, to follow "This …"; undefined for any other step. Such a
 * step asks at every level, and a yes to it is never remembered.
 *
 * For the tools of MCP servers and extensions this is a tripwire, not a wall: nobody can tell for
 * sure what they do, so it goes by their maker's hint and the words in their name. Screen steps are
 * left out because Freefall asks before it sends, deletes or pays.
 */
export function everyTimeReason(
  toolName: string,
  { command }: Readonly<Record<string, unknown>>,
  allTools: () => readonly ToolInfo[],
): string | undefined {
  if (toolName === "bash" && typeof command === "string") {
    const reasons = everyTimeReasons(command);
    return reasons.length > 0
      ? reasons.map((reason) => reason.charAt(0).toLowerCase() + reason.slice(1)).join(" and ")
      : undefined;
  }
  if (surfaceOf(toolName) !== "chat" || orchestrationToolNames.has(toolName)) return undefined;
  const words = nameWords(toolName);
  const word = words.find((part) => COSTLY_WORDS.has(part));
  if (word) return `may delete, publish, send or pay for something (its name says “${word}”)`;
  // "create" alone also covers local drafts. Match the object of the action too.
  if (
    /(?:^| )(?:create (?:issue|pull request|tweet)|add (?:issue )?comment|share file)(?: |$)/.test(
      words.join(" "),
    )
  ) {
    return "may publish or share something";
  }
  return allTools().find(({ name }) => name === toolName)?.annotations?.destructiveHint
    ? "may delete or overwrite something (its maker says so)"
    : undefined;
}
