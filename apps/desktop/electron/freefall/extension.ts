import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type PermissionLevel, SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  freefallToolName,
  SCREEN_ACT_TOOLS,
  SCREEN_TASK,
  SCREEN_WORK,
  screenModeFromResult,
  screenToolName,
  type ScreenMode,
} from "../../contracts/screen-tools";
import { StartReports } from "./start-reports";
import { surfaceOf } from "../../contracts/tool-surface";
import type { FreefallCompanion, FreefallState } from "./companion";

const PRACTISING =
  "Freefall is in practice mode: it shows what it would do, but never clicks or types. To let it act, go to Settings > General > Open setup and choose Turn on Drive.";
/** Freefall's own words when its app offers it no such mode, as with its Demo model. */
const MODE_REFUSED = "mode unavailable on this client";
const WHOLE_TASKS: ReadonlySet<string> = new Set([freefallToolName("run_task"), SCREEN_TASK]);
/** How long a message waits at most for screen tools that are starting. */
const START_WAIT_MS = 10_000;
/** The pause before each new try when the screen tools did not start. */
const START_AGAIN_MS = [1_000, 4_000];
const STILL_STARTING =
  "Freefall's screen tools are still starting, so the agent cannot use your screen yet.";
const NOT_STARTED =
  "Freefall's screen tools did not start, so the agent cannot use your screen. Start a new thread to try again, or reopen Mahoraga.";

/**
 * Gives every session Freefall's screen tools while Freefall is ready, and tells the model only
 * about those that can work. Pi keeps the registration in memory, so the user's mcp.json is never
 * written; a server of the same name there wins.
 */
export function createFreefallExtension(
  companion: Pick<FreefallCompanion, "state" | "subscribe" | "runsTasks">,
  level: () => PermissionLevel,
  reports = new StartReports(),
): ExtensionFactory {
  return (pi) => {
    let registeredPort: number | undefined;
    const apply = (state: FreefallState) => {
      if (state.status === "ready" && state.port !== registeredPort) {
        // Replaces the one for an earlier port.
        pi.registerMcpServer(SCREEN_MCP_SERVER_NAME, {
          command: state.mcp.command,
          args: [...state.mcp.args],
          // On the wrong port it would not reach Freefall, and capture the screen itself.
          env: { FREEFALL_PORT: String(state.port) },
          description: "See and act on this Mac's screen through Freefall",
          // Declared like built-in tools: the default would hide them behind code mode.
          exposure: "direct",
          // It needs a separate pointing model, and it can click.
          toolExposure: { freefall_point: "hidden" },
        });
        registeredPort = state.port;
      } else if (state.status !== "ready" && registeredPort !== undefined) {
        pi.unregisterMcpServer(SCREEN_MCP_SERVER_NAME);
        registeredPort = undefined;
      }
    };
    // Pi's event does not say which start has ended: earlier starts and other servers have events too.
    const starts = new AsyncLocalStorage<object>();
    let starting: { begun: boolean } | undefined;
    let session = "";
    let failures = 0;
    let again: NodeJS.Timeout | undefined;
    /** Zero when no tools are on their way. */
    let waitUntil = 0;
    /** Ends the wait of the one message that waits, and says whether the agent still gets it. */
    let endWait: ((send: boolean) => void) | undefined;
    const stopStarting = () => {
      clearTimeout(again);
      if (starting?.begun) reports.cancel(session);
      starting = undefined;
      waitUntil = 0;
      endWait?.(true);
    };
    /** Applies the state, and keeps track of the start this makes. */
    const follow = (state: FreefallState, newTry = false) => {
      const before = registeredPort;
      const start = { begun: false };
      starts.run(start, () => apply(state));
      if (state.status !== "ready") return stopStarting();
      if (registeredPort === before) return;
      if (starting?.begun) reports.cancel(session);
      clearTimeout(again);
      if (!newTry) {
        failures = 0;
        waitUntil = Date.now() + START_WAIT_MS;
      }
      starting = start;
      setImmediate(() => {
        if (starting !== start) return;
        start.begun = true;
        reports.expect(session);
      });
    };
    // Pi's own handler runs first and returns once the start has ended, well or not.
    pi.on("mcp_servers_change", (_event, ctx) => {
      const start = starting;
      if (!start || starts.getStore() !== start) return;
      const there = pi
        .getAllTools()
        .some(({ name, exposure }) => screenToolName(name) !== undefined && exposure !== "hidden");
      // Pi answers at once when mcp.json has a server of this name, so it starts nothing.
      if (there || !start.begun) return stopStarting();
      // Pi has just reported this one.
      starting = undefined;
      const pause = START_AGAIN_MS[failures];
      if (pause === undefined) {
        stopStarting();
        if (ctx.hasUI) ctx.ui.notify(NOT_STARTED, "warning");
        return;
      }
      failures += 1;
      pi.unregisterMcpServer(SCREEN_MCP_SERVER_NAME);
      registeredPort = undefined;
      again = setTimeout(() => follow(companion.state(), true), pause);
    });
    // Mahoraga writes the guide for the model after this, from the tools that are there. Later on, Pi
    // would also hold up a Stop until the wait ends.
    pi.on("input", async ({ streamingBehavior }, ctx) => {
      // A running turn gets new tools by itself. A second message is queued behind the one that
      // waits, or was sent after a Stop.
      if (!waitUntil || streamingBehavior || endWait || level() === "talk") return undefined;
      let timer: NodeJS.Timeout | undefined;
      const send = await new Promise<boolean>((end) => {
        endWait = end;
        timer = setTimeout(() => {
          waitUntil = 0;
          if (ctx.hasUI) ctx.ui.notify(STILL_STARTING, "info");
          end(true);
        }, waitUntil - Date.now());
      });
      clearTimeout(timer);
      endWait = undefined;
      return send && ctx.isIdle() ? undefined : { action: "handled" };
    });
    // Another run starts while a message waits, so the person stopped that one.
    pi.on("before_agent_start", () => endWait?.(false));
    let unsubscribe: (() => void) | undefined;
    // Not while loading: Pi would start the server with the session and not say how that ended.
    pi.on("session_start", (_event, ctx) => {
      session = ctx.sessionManager.getSessionId();
      unsubscribe?.();
      unsubscribe = companion.subscribe(follow);
      follow(companion.state());
    });
    // The tools this took from the model. Unknown when Pi has just restored a thread's own list,
    // which lacks what an earlier run took.
    let taken: Set<string> | undefined;
    const screenTools = () =>
      pi
        .getAllTools()
        .filter(
          ({ name, exposure }) =>
            surfaceOf(name) === "screen" && (exposure === "direct" || exposure === "model-only"),
        )
        .map(({ name }) => name);
    // The hand-over is offered only while another model works the screen, and that one never does
    // whole tasks. Mahoraga's own handlers run before these, so this is about the next request.
    const mayRunTasks = (tools: readonly string[]) =>
      level() !== "talk" &&
      !tools.includes(SCREEN_WORK) &&
      tools.some((name) => WHOLE_TASKS.has(name));
    // The server stays connected, so a change counts from the very next request.
    const offer = async () => {
      let tools = screenTools();
      if (!taken) {
        const offered = new Set(pi.getActiveTools());
        taken = new Set(tools.filter((name) => !offered.has(name)));
      }
      if (tools.length === 0) return;
      let runsTasks = false;
      // Asking can take a second or more, so only when the answer matters.
      if (mayRunTasks(tools)) {
        const answer = await companion.runsTasks();
        tools = screenTools();
        runsTasks = answer && mayRunTasks(tools);
      }
      const talk = level() === "talk";
      // Read after the wait, so nothing that changed meanwhile is undone.
      const active = new Set(pi.getActiveTools());
      let changed = false;
      for (const name of tools) {
        if (!talk && (runsTasks || !WHOLE_TASKS.has(name))) {
          if (!taken.delete(name) || active.has(name)) continue;
          active.add(name);
        } else {
          if (!active.delete(name)) continue;
          taken.add(name);
        }
        changed = true;
      }
      if (changed) pi.setActiveTools([...active]);
    };
    pi.on("before_agent_start", offer);
    pi.on("turn_end", offer);
    pi.on("session_tree", () => {
      taken = undefined;
    });
    let mode: ScreenMode | undefined;
    let told = false;
    pi.on("tool_result", ({ toolName, content, isError }, ctx) => {
      const tool = screenToolName(toolName);
      if (tool === undefined) return;
      const refused =
        isError && content.some((part) => part.type === "text" && part.text.includes(MODE_REFUSED));
      if (!isError && (tool === "observe" || tool === "set_mode")) {
        mode = screenModeFromResult(content);
      }
      if (told || !ctx.hasUI) return;
      const cannotAct = mode === "dry-run" || (mode === undefined && refused);
      if (cannotAct && (refused || SCREEN_ACT_TOOLS.has(tool))) {
        told = true;
        ctx.ui.notify(PRACTISING, "warning");
      }
    });
    pi.on("session_shutdown", (event) => {
      unsubscribe?.();
      unsubscribe = undefined;
      // A message for a chat that is closing would still go to the model.
      endWait?.(event.reason === "reload");
      stopStarting();
      reports.forget(session);
    });
  };
}
