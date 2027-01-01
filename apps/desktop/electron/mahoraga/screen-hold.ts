import type { ExtensionAPI, ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { notRunReason } from "../../contracts/held-step";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { isOwnScreenTool, screenToolName } from "../../contracts/screen-tools";
import { replyField } from "./screen-fast-tools";
import type { ToolCallClass } from "./surface";

const HELD_BY_ANOTHER =
  "another thread is using the screen. Do not stop its work. Go on without the screen, or end your turn and say what is still to do.";
const LOOK_AGAIN =
  "another thread used the screen since your last look. Take a new look and plan from there.";
/** What Freefall answers, before it does anything, while a whole task runs. */
const BUSY = /\bbusy, stop the active task first\b/;
const START_DRIVER = builtInScreenToolName("start_session");

/** Whether a step can change what is on the screen. */
export function usesScreen({ surface, kind }: ToolCallClass): boolean {
  if (surface === "shell") return kind === "drive";
  return surface === "screen" && kind !== "observe" && kind !== "capture";
}

function looks(toolName: string, { kind }: ToolCallClass): boolean {
  const freefallTool = screenToolName(toolName);
  if (freefallTool !== undefined) return freefallTool === "observe";
  if (isOwnScreenTool(toolName) || toolName === START_DRIVER) return false;
  return kind === "observe" || kind === "capture";
}

/** There is one app in front and one keyboard focus, so one thread's run at a time acts on them. */
export function createScreenHold() {
  let holder: object | undefined;
  /** Whose whole task Freefall still does, as far as known. It can outlast the run. */
  let jobOf: object | undefined;
  // Counts each step that uses the screen twice: when it starts and when it is done.
  let uses = 0;
  return {
    /** Freefall came or went, and its task with it. */
    forgetJob: () => {
      jobOf = undefined;
    },
    forThread: (pi: ExtensionAPI) => {
      const self = {};
      let seen = uses;
      const looksFrom = new Map<string, number>();
      const using = new Set<string>();
      const release = () => {
        if (holder === self) holder = undefined;
        looksFrom.clear();
        using.clear();
      };
      pi.on("agent_settled", release);
      pi.on("session_shutdown", () => {
        release();
        if (jobOf === self) jobOf = undefined;
      });
      return {
        /** Why another thread's use of the screen keeps this step from running. */
        refusal: (toolName: string, step: ToolCallClass): string | undefined => {
          const stop = screenToolName(toolName) === "stop";
          if (!stop && !usesScreen(step)) return undefined;
          const user = (stop ? jobOf : undefined) ?? holder;
          if (user && user !== self) return notRunReason(step.surface, HELD_BY_ANOTHER);
          return stop || seen === uses ? undefined : notRunReason(step.surface, LOOK_AGAIN);
        },
        take: (step: ToolCallClass) => {
          if (usesScreen(step)) holder = self;
        },
        dispatched: ({ toolCallId, toolName }: ToolCallEvent, step: ToolCallClass) => {
          if (usesScreen(step)) {
            using.add(toolCallId);
            seen = ++uses;
          } else if (looks(toolName, step)) looksFrom.set(toolCallId, uses);
        },
        /** What the model is told in place of a reply that says to stop another thread's task. */
        received: ({ toolCallId, toolName, content, isError }: ToolResultEvent) => {
          const lookedFrom = looksFrom.get(toolCallId);
          looksFrom.delete(toolCallId);
          if (using.delete(toolCallId)) seen = ++uses;
          else if (lookedFrom !== undefined && !isError) seen = Math.max(seen, lookedFrom);
          const tool = screenToolName(toolName);
          if (isError) {
            const busy = content.some((part) => part.type === "text" && BUSY.test(part.text));
            if (!tool || !busy || !jobOf || jobOf === self) return undefined;
            seen = -1;
            return notRunReason("screen", HELD_BY_ANOTHER);
          }
          const over =
            tool === "act" ||
            tool === "stop" ||
            (tool === "task_status" && typeof replyField(content, "outcome") === "string");
          if (tool === "run_task") jobOf = self;
          else if (over) jobOf = undefined;
          return undefined;
        },
      };
    },
  };
}
