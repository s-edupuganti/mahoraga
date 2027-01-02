import type { MessageEndEvent, ToolExecutionEndEvent } from "@earendil-works/pi-coding-agent";
import type { NestedOutput, NestedOutputs } from "@pi-gui/session-driver";
import { notRunReason } from "../../contracts/held-step";
import { SCREEN_DO } from "../../contracts/screen-tools";
import { surfaceOf } from "../../contracts/tool-surface";
import { fitNestedOutputs } from "./inner-steps";

type ToolResultMessage = Extract<MessageEndEvent["message"], { role: "toolResult" }>;

/** What Pi saves for a step that a Stop kept from running, over any reason an extension gave. */
const ABORTED = "Operation aborted";

/** Why steps never ran, for the thread to keep instead of Pi's words, which a step that ran can use too. */
export function unstartedSteps() {
  // Undefined for a step that ran: another one of the reply with the same ID must not speak for it.
  const reasons = new Map<string, string | undefined>();
  return {
    questionEnded: (callId: string, reason: string) => {
      if (!reasons.has(callId)) reasons.set(callId, reason);
    },
    ended: ({ toolCallId, toolName, durationMs }: ToolExecutionEndEvent) => {
      if (durationMs !== undefined) reasons.set(toolCallId, undefined);
      else if (!reasons.has(toolCallId)) {
        reasons.set(
          toolCallId,
          notRunReason(surfaceOf(toolName), "the run ended before this step began."),
        );
      }
    },
    clear: () => reasons.clear(),
    /** The result to save when it, or a step made inside it, never ran. */
    reworded: (message: ToolResultMessage): ToolResultMessage | undefined => {
      const { toolCallId, toolName, content, nestedCalls } = message;
      const calls = nestedCalls?.calls ?? [];
      const nested: Record<string, NestedOutput> = {};
      for (const { id, status, error } of calls) {
        const text = reasons.get(id);
        if (text !== undefined && (status === "unfinished" || error === ABORTED)) {
          nested[id.slice(toolCallId.length + 1)] = { content: [{ type: "text", text }] };
        }
      }
      // screen_do ends well even then, and answers with what its first step was told.
      const told = toolName === SCREEN_DO ? calls[0]?.id : undefined;
      const own = reasons.get(toolCallId) ?? (told && reasons.get(told));
      reasons.delete(toolCallId);
      for (const { id } of calls) reasons.delete(id);
      const [part, ...others] = content;
      const rewords = own !== undefined && part?.type === "text" && part.text === ABORTED;
      const inside = Object.keys(nested).length > 0;
      if (!rewords && !inside) return undefined;
      const kept = message.details as { nestedOutputs?: NestedOutputs } | undefined;
      const details: unknown = inside
        ? { ...kept, nestedOutputs: fitNestedOutputs({ ...kept?.nestedOutputs, ...nested }) }
        : kept;
      return {
        ...message,
        ...(rewords ? { content: [{ type: "text", text: own }, ...others] } : {}),
        details: details as ToolResultMessage["details"],
      };
    },
  };
}
