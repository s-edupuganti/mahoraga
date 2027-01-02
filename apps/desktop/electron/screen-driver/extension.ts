import type {
  ExtensionFactory,
  ExtensionUIContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { BuiltInPermissions } from "../../contracts/built-in-permissions";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { builtInReply, NO_ANSWER } from "../../contracts/built-in-screen-reply";
import {
  BUILT_IN_SCREEN_BATCH_TOOL,
  BUILT_IN_SCREEN_SERVER_NAME,
  builtInScreenStepKind,
  builtInScreenTakeover,
  builtInScreenTool,
  builtInScreenToolName,
} from "../../contracts/screen-driver-tools";
import { surfaceOf } from "../../contracts/tool-surface";
import { shortenScreenTools } from "../mahoraga/screen-tool-fields";
import { whyNotReady, type BuiltInScreenDriver, type BuiltInScreenState } from "./host";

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

/** What Pi says when it could not start the helper again for a step. Then it sent nothing. */
const NOT_CONNECTED = `MCP server "${BUILT_IN_SCREEN_SERVER_NAME}" failed to connect`;

/** A driver that went away or got stuck, for example while the Mac slept. */
const LOST_DRIVER = [
  { said: "MCP connection closed", means: "The screen driver stopped in the middle of this step" },
  {
    said: "MCP request timed out",
    means: "The screen driver did not answer, so this step was ended",
  },
];
const ENDED = "This screen step was ended before it was done";

const MAY_HAVE_ACTED =
  ", and it may have acted. Nobody knows how far it got. The screen driver starts again with the next step. Read the window again before you go on, and do not repeat the step unseen.";

const LOOK_AGAIN =
  "This step ended with an error but may have acted, so read the window again before you repeat it.";

const ONLY_LOOKED =
  ". It only looked, so nothing was done on the screen. The screen driver starts again with the next step.";

const MAY_BE_HELD =
  "A mouse button or a key may still be held down, because macOS no longer lets Mahoraga control apps. Click once, and press ⌘, ⌥, ⌃ and ⇧ once.";

const NEVER_SENT =
  "Stopped while the screen driver was starting again, so this step was never sent. Nothing was done on the screen.";

const FOREGROUND_ADVISED = /delivery_mode:\s*"foreground"/;

export const FRONT_FIRST =
  'This step already asked for delivery_mode "foreground", so the same request gets the same answer. Call bring_to_front for the window and read it again. Then send the step once more, if that read shows it is still needed. If you have already done that for this step, do not go round again: say what was refused and stop.';

export function frontFirst(
  tool: string,
  input: unknown,
  content: readonly { readonly type: string; readonly text?: string }[],
): boolean {
  return (
    tool !== BUILT_IN_SCREEN_BATCH_TOOL &&
    tool !== "bring_to_front" &&
    builtInScreenTakeover(tool, input).foreground &&
    content.some(({ type, text }) => type === "text" && FOREGROUND_ADVISED.test(text ?? ""))
  );
}

const notStarted = (state: BuiltInScreenState) =>
  `${whyNotReady(state) ?? "The screen driver did not start. Try again, or quit Mahoraga and open it again."} Nothing was done on the screen. Tell the person, and do not replace the tools with scripts or commands.`;

export function failedMidway(tool: string, input: unknown, output: unknown): boolean {
  const reply = builtInReply(tool, input, output, true);
  return (
    reply?.came === "unclear" ||
    (reply?.came === "partly" && reply.steps.at(-1)?.came === "unclear")
  );
}

const orStopped = (done: Promise<unknown>, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) resolve();
    signal?.addEventListener("abort", () => resolve(), { once: true });
    done.then(
      () => resolve(),
      () => resolve(),
    );
  });

/** Numbers the starts of a thread. Pi keeps a server whose settings are the same. */
const START_NUMBER = "MAHORAGA_SCREEN_START";

/**
 * Gives a thread the driver's tools once it uses the screen. Pi starts the helper when its server is
 * registered and ends it with the session, so a thread that never uses the screen has none. When a
 * step is stopped, Pi tells the helper, which ends the driver and then itself. Pi starts a new one
 * for the next step.
 */
export function createBuiltInScreenExtension(
  driver: Pick<BuiltInScreenDriver, "state" | "subscribe" | "check">,
  level: () => PermissionLevel,
): ExtensionFactory {
  return (pi) => {
    let offered = false;
    let used = false;
    let registered: number | undefined;
    let starts = 0;
    /** Until Pi has connected after the latest start, or could not. */
    let connecting = Promise.resolve();
    let settled: (() => void) | undefined;
    const finishConnection = () => {
      settled?.();
      settled = undefined;
    };
    /** Pi's servers right after the latest start, in the words in which Pi tells of that change. */
    let change = "";
    const apply = (state: BuiltInScreenState) => {
      // Also while it cannot start: calling it is how the thread learns why.
      const offer = state.status !== "stopped";
      if (offer !== offered) {
        offered = offer;
        pi.registerTool({ ...startTool, exposure: offer ? "direct" : "hidden" });
      }
      if (!offer || !used) {
        if (registered === undefined) return;
        registered = undefined;
        pi.unregisterMcpServer(BUILT_IN_SCREEN_SERVER_NAME);
      } else if (state.status === "ready" && state.generation !== registered) {
        registered = state.generation;
        starts += 1;
        if (!settled) connecting = new Promise((resolve) => (settled = resolve));
        try {
          pi.registerMcpServer(BUILT_IN_SCREEN_SERVER_NAME, {
            command: state.mcp.command,
            args: [...state.mcp.args],
            env: { [START_NUMBER]: String(starts) },
            description: "See and act on this Mac's screen",
            exposure: "direct",
            toolExposure: Object.fromEntries(HIDDEN_TOOLS.map((tool) => [tool, "hidden"])),
            timeout: ANSWER_LIMIT_SECONDS,
          });
        } catch (error) {
          // Pi refused the registration. No change will come to release this turn.
          used = false;
          registered = undefined;
          finishConnection();
          throw error;
        }
        change = JSON.stringify(pi.getMcpServers());
      }
      // A thread that has the driver's tools keeps them while it cannot work. Each step says why then.
    };
    const hasDriverTools = () =>
      pi
        .getAllTools()
        .some(
          ({ name, exposure }) =>
            name !== START_TOOL && exposure === "direct" && builtInScreenTool(name) !== undefined,
        );
    const start = async (signal: AbortSignal | undefined): Promise<void> => {
      await orStopped(driver.check(), signal);
      used = !signal?.aborted;
      apply(driver.state());
      await orStopped(connecting, signal);
      if (!signal?.aborted && hasDriverTools()) return;
      used = false;
      apply(driver.state());
      throw new Error(
        signal?.aborted
          ? "Stopped before the screen tools were there. Nothing was done on the screen."
          : notStarted(driver.state()),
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
      if (JSON.stringify(servers) === change) finishConnection();
    });
    // The helper lets go of what the driver pressed, and cannot while macOS keeps it from apps.
    const tellIfHeld = (ui: ExtensionUIContext) => {
      const tell = ({ appControl }: BuiltInPermissions) => {
        if (appControl === "none") ui.notify(MAY_BE_HELD, "error");
      };
      // The thread may be closed by then.
      driver
        .check()
        .then(tell)
        .catch(() => undefined);
    };
    // Pi registers the driver's tools anew each time it has connected, and sends a step only then.
    const connection = () => pi.getAllTools().find(({ name }) => name === START_TOOL)?.parameters;
    const steps = new Map<string, { before: unknown; waiting: boolean; done(): void }>();
    pi.on("tool_call", async ({ toolCallId, toolName }, { signal }) => {
      if (builtInScreenTool(toolName) === undefined) return undefined;
      if (registered !== undefined && driver.state().status !== "ready") {
        await orStopped(driver.check(), signal);
        const state = driver.state();
        if (state.status !== "ready") return { block: true, reason: notStarted(state) };
      }
      // Pi sends no step to a server that is registered anew and has not connected yet.
      if (settled) await orStopped(connecting, signal);
      if (signal?.aborted) return { block: true, reason: NEVER_SENT };
      const before = connection();
      const stop = () => (step.waiting = connection() === before);
      const done = () => signal?.removeEventListener("abort", stop);
      const step = { before, waiting: false, done };
      steps.set(toolCallId, step);
      signal?.addEventListener("abort", stop, { once: true });
      return undefined;
    });
    pi.on("tool_result", async ({ toolCallId, toolName, input, isError, content }, ctx) => {
      const step = steps.get(toolCallId);
      steps.delete(toolCallId);
      step?.done();
      const tool = builtInScreenTool(toolName);
      if (tool === undefined || !isError) return undefined;
      const says = (words: RegExp | string) =>
        content.some((part) => part.type === "text" && part.text.search(words) === 0);
      const part = (text: string) => ({ type: "text" as const, text });
      // Without Pi's words, which count as a step that got no answer.
      const only = (text: string) => ({ content: [part(text)] });
      // First, because a row has place for the start only.
      const first = (text: string) => ({ content: [part(text), ...content] });
      if (says(NOT_CONNECTED)) {
        await orStopped(driver.check(), ctx.signal);
        return only(notStarted(driver.state()));
      }
      if (!says(NO_ANSWER)) {
        const added = [
          ...(failedMidway(tool, input, { content }) ? [LOOK_AGAIN] : []),
          ...(frontFirst(tool, input, content) ? [FRONT_FIRST] : []),
        ];
        // Last, because the outcome of a step is read from the driver's own words in the first part.
        return added.length > 0 ? { content: [...content, ...added.map(part)] } : undefined;
      }
      const lost = LOST_DRIVER.find(({ said }) => says(said))?.means;
      if (builtInScreenStepKind(tool, input) === "observe") {
        return lost ? first(lost + ONLY_LOOKED) : undefined;
      }
      // Pi goes on connecting after Stop, and then sends nothing. So the connection is a new one, and
      // was not there yet at Stop.
      const neverSent = step?.waiting === true && connection() !== step.before;
      if (neverSent) return only(NEVER_SENT);
      tellIfHeld(ctx.ui);
      return first((lost ?? ENDED) + MAY_HAVE_ACTED);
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
    pi.on("turn_end", (_event, ctx) => {
      // The tools are away while a new driver takes the place of one, and the next reply needs them.
      if (settled) return orStopped(connecting, ctx.signal).then(offer);
      offer();
      return undefined;
    });
    pi.on("session_tree", () => {
      taken = undefined;
    });
    pi.on("session_shutdown", () => {
      unsubscribe?.();
      unsubscribe = undefined;
    });
  };
}
