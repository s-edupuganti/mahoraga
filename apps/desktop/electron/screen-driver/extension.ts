import type { ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PermissionLevel } from "../../contracts/mahoraga";
import {
  BUILT_IN_SCREEN_SERVER_NAME,
  builtInScreenStepKind,
  builtInScreenTool,
  builtInScreenToolName,
} from "../../contracts/screen-driver-tools";
import { surfaceOf } from "../../contracts/tool-surface";
import { shortenScreenTools } from "../mahoraga/screen-tool-fields";
import type { BuiltInScreenDriver, BuiltInScreenState } from "./host";

const HIDDEN_TOOLS = [
  "set_config",
  "get_config",
  "check_for_update",
  "start_recording",
  "stop_recording",
  "get_recording_state",
  "agent_display",
  "list_sessions",
  "get_session",
  "screen_lock",
  "health_report",
  "check_permissions",
  "end_session",
  "set_agent_cursor",
  "get_agent_cursor_state",
  "parse_visual_regions",
];

/** One of the driver's own tools. Its name stands for all of them until the driver runs. */
const START_TOOL = builtInScreenToolName("start_session");

/** A batch may take 60 seconds. Its last step and the look at the end can go on after that. */
const ANSWER_LIMIT_SECONDS = 120;

/** What Pi says when no answer came. The words for a driver that could not start are others. */
export const NO_ANSWER = /^MCP (?:request aborted|request timed out|connection closed)/;

const MAY_HAVE_ACTED =
  "This screen step was ended before it was done, and it may have acted. Nobody knows how far it got. The screen driver starts again with the next step. Read the window again before you go on, and do not repeat the step unseen.";

const NEVER_SENT =
  "Stopped while the screen driver was starting again, so this step was never sent. Nothing was done on the screen.";

/** Numbers the starts of a thread. Pi keeps a server whose settings are the same. */
const START_NUMBER = "MAHORAGA_SCREEN_START";

/**
 * Gives a thread the driver's tools once it uses the screen. Pi starts the helper when its server is
 * registered and ends it with the session, so a thread that never uses the screen has none. When a
 * step is stopped, Pi tells the helper, which ends the driver and then itself. Pi starts a new one
 * for the next step.
 */
export function createBuiltInScreenExtension(
  driver: Pick<BuiltInScreenDriver, "state" | "subscribe">,
  level: () => PermissionLevel,
): ExtensionFactory {
  return (pi) => {
    let offered = false;
    let used = false;
    let registered: number | undefined;
    let starts = 0;
    let settled: (() => void) | undefined;
    /** Pi's servers right after the latest start, in the words in which Pi tells of that change. */
    let change = "";
    const apply = (state: BuiltInScreenState) => {
      const ready = state.status === "ready";
      if (ready !== offered) {
        offered = ready;
        pi.registerTool({ ...startTool, exposure: ready ? "direct" : "hidden" });
      }
      if (ready && used) {
        if (state.generation === registered) return;
        registered = state.generation;
        starts += 1;
        pi.registerMcpServer(BUILT_IN_SCREEN_SERVER_NAME, {
          command: state.mcp.command,
          args: [...state.mcp.args],
          env: { [START_NUMBER]: String(starts) },
          description: "See and act on this Mac's screen",
          exposure: "direct",
          toolExposure: Object.fromEntries(HIDDEN_TOOLS.map((tool) => [tool, "hidden"])),
          timeout: ANSWER_LIMIT_SECONDS,
        });
        change = JSON.stringify(pi.getMcpServers());
      } else if (registered !== undefined) {
        registered = undefined;
        pi.unregisterMcpServer(BUILT_IN_SCREEN_SERVER_NAME);
      }
    };
    const hasDriverTools = () =>
      pi
        .getAllTools()
        .some(
          ({ name, exposure }) =>
            name !== START_TOOL && exposure === "direct" && builtInScreenTool(name) !== undefined,
        );
    const start = async (signal: AbortSignal | undefined): Promise<void> => {
      const over = new Promise<void>((resolve) => {
        settled = resolve;
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      used = true;
      apply(driver.state());
      if (registered !== undefined && !signal?.aborted) await over;
      settled = undefined;
      if (!signal?.aborted && hasDriverTools()) return;
      used = false;
      apply(driver.state());
      throw new Error(
        signal?.aborted
          ? "Stopped before the screen tools were there. Nothing was done on the screen."
          : "The screen driver did not start, so there are no screen tools. Nothing was done on the screen. Tell the person, and do not replace the tools with scripts or commands.",
      );
    };
    let starting: Promise<void> | undefined;
    const startTool: ToolDefinition = {
      name: START_TOOL,
      label: "Start the screen tools",
      description:
        "Starts the tools for this Mac's screen in this thread: list_windows, get_window_state, click, type_text, run_steps and the others. Call it before the first screen step, alone in its reply. The others are there from your next reply on.",
      parameters: { type: "object", properties: {} },
      async execute(_toolCallId, _params, signal) {
        if (!hasDriverTools()) {
          starting ??= start(signal).finally(() => (starting = undefined));
          await starting;
        }
        const text = "The screen tools are there from your next reply on. Look first.";
        return { content: [{ type: "text", text }], details: {} };
      },
    };
    let unsubscribe: (() => void) | undefined;
    // Not before: Pi leaves out what a thread was once told is gone, unless it is registered anew.
    pi.on("session_start", () => {
      unsubscribe?.();
      unsubscribe = driver.subscribe(apply);
      apply(driver.state());
    });
    // Pi connects in its own handler, which comes first. After that the tools are there, or never.
    // A change of another server is told while ours still connects.
    pi.on("mcp_servers_change", ({ servers }) => {
      if (JSON.stringify(servers) === change) settled?.();
    });
    // Pi registers the driver's tools anew each time it has connected, and sends a step only then.
    const connection = () => pi.getAllTools().find(({ name }) => name === START_TOOL)?.parameters;
    const steps = new Map<string, { before: unknown; waiting: boolean; done(): void }>();
    pi.on("tool_call", ({ toolCallId, toolName }, { signal }) => {
      if (builtInScreenTool(toolName) === undefined) return;
      const before = connection();
      const stop = () => (step.waiting = connection() === before);
      const done = () => signal?.removeEventListener("abort", stop);
      const step = { before, waiting: false, done };
      steps.set(toolCallId, step);
      signal?.addEventListener("abort", stop, { once: true });
    });
    pi.on("tool_result", ({ toolCallId, toolName, input, isError, content }) => {
      const step = steps.get(toolCallId);
      steps.delete(toolCallId);
      step?.done();
      const tool = builtInScreenTool(toolName);
      if (tool === undefined || !isError || builtInScreenStepKind(tool, input) === "observe") {
        return undefined;
      }
      const unanswered = content.some((part) => part.type === "text" && NO_ANSWER.test(part.text));
      if (!unanswered) return undefined;
      // Pi goes on connecting after Stop, and then sends nothing. So the connection is a new one, and
      // was not there yet at Stop.
      const neverSent = step?.waiting === true && connection() !== step.before;
      // Without Pi's words, which count as a step that got no answer.
      if (neverSent) return { content: [{ type: "text", text: NEVER_SENT }] };
      // First, because a row has place for the start only.
      return { content: [{ type: "text", text: MAY_HAVE_ACTED }, ...content] };
    });
    // A step that was refused has no result.
    pi.on("turn_end", () => {
      for (const { done } of steps.values()) done();
      steps.clear();
    });
    // The tools this took from the model. Unknown when Pi has just restored a thread's own list,
    // which lacks what an earlier run took.
    let taken: Set<string> | undefined;
    const offer = () => {
      const tools = pi
        .getAllTools()
        .filter(
          ({ name, exposure }) =>
            surfaceOf(name) === "screen" && (exposure === "direct" || exposure === "model-only"),
        )
        .map(({ name }) => name);
      const active = new Set(pi.getActiveTools());
      taken ??= new Set(tools.filter((name) => !active.has(name)));
      let changed = false;
      for (const name of tools) {
        if (level() === "talk") {
          if (!active.delete(name)) continue;
          taken.add(name);
        } else {
          if (!taken.delete(name) || active.has(name)) continue;
          active.add(name);
        }
        changed = true;
      }
      if (changed) pi.setActiveTools([...active]);
    };
    pi.on("context_with_system", ({ messages }) => ({ messages: shortenScreenTools(messages) }));
    pi.on("before_agent_start", offer);
    pi.on("turn_end", offer);
    pi.on("session_tree", () => {
      taken = undefined;
    });
    pi.on("session_shutdown", () => {
      unsubscribe?.();
      unsubscribe = undefined;
    });
  };
}
