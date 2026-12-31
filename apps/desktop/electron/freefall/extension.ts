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
import { ScreenStarts } from "./screen-starts";
import { surfaceOf } from "../../contracts/tool-surface";
import type { FreefallCompanion, FreefallState } from "./companion";

const PRACTISING =
  "Freefall is in practice mode: it shows what it would do, but never clicks or types. To let it act, go to Settings > General > Open setup and choose Turn on Drive.";
/** Freefall's own words when its app offers it no such mode, as with its Demo model. */
const MODE_REFUSED = "mode unavailable on this client";
const WHOLE_TASKS: ReadonlySet<string> = new Set([freefallToolName("run_task"), SCREEN_TASK]);
/** How long after a start a message still waits for its screen tools, as long as Pi's own wait. */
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
  screenStarts = new ScreenStarts(),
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
    /** While tools are on their way: whether a message still waits for them. */
    let arrival: "soon" | "late" | undefined;
    let limit: NodeJS.Timeout | undefined;
    let endWait: (() => void) | undefined;
    let saidStarting = false;
    let firstRun = true;
    let stoppedRun = false;
    const stopStarting = () => {
      clearTimeout(again);
      clearTimeout(limit);
      if (starting?.begun) screenStarts.cancel(session);
      starting = undefined;
      arrival = undefined;
      endWait?.();
    };
    /** Applies the state, and keeps track of the start this makes. */
    const follow = (state: FreefallState, newTry = false) => {
      const before = registeredPort;
      const start = { begun: false };
      starts.run(start, () => apply(state));
      if (state.status !== "ready") return stopStarting();
      if (registeredPort === before) return;
      if (starting?.begun) screenStarts.cancel(session);
      clearTimeout(again);
      if (!newTry) {
        failures = 0;
        saidStarting = false;
        arrival = "soon";
        clearTimeout(limit);
        limit = setTimeout(() => {
          arrival = "late";
          endWait?.();
        }, START_WAIT_MS);
      }
      starting = start;
      setImmediate(() => {
        if (starting !== start) return;
        start.begun = true;
        screenStarts.expect(session);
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
      // Pi has just reported this one, and would again with the next server that fails.
      starting = undefined;
      pi.unregisterMcpServer(SCREEN_MCP_SERVER_NAME);
      const pause = START_AGAIN_MS[failures];
      if (pause === undefined) {
        stopStarting();
        if (ctx.hasUI) ctx.ui.notify(NOT_STARTED, "warning");
        return;
      }
      failures += 1;
      registeredPort = undefined;
      again = setTimeout(() => follow(companion.state(), true), pause);
    });
    // A new message waits here, before Mahoraga writes the guide from the tools that are there.
    const wait = (stopped: AbortSignal) => {
      // Pi lets the first run of a chat wait for a start itself.
      if (arrival !== "soon" || firstRun || level() === "talk") return undefined;
      return new Promise<void>((done) => {
        endWait = () => {
          endWait = undefined;
          stoppedRun = stopped.aborted;
          done();
        };
        stopped.addEventListener("abort", () => endWait?.(), { once: true });
      });
    };
    pi.on("before_agent_start", (_event, ctx) => {
      // Pi says it itself when its own wait was not enough.
      const piSaid = firstRun && starting !== undefined;
      if (arrival && !saidStarting && !stoppedRun && level() !== "talk") {
        saidStarting = true;
        if (!piSaid && ctx.hasUI) ctx.ui.notify(STILL_STARTING, "info");
      }
      firstRun = false;
      stoppedRun = false;
    });
    let unsubscribe: (() => void) | undefined;
    // Not while loading: Pi would start the server with the session and not say how that ended.
    pi.on("session_start", (_event, ctx) => {
      session = ctx.sessionManager.getSessionId();
      screenStarts.open(session, wait);
      firstRun = true;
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
    pi.on("session_shutdown", () => {
      unsubscribe?.();
      unsubscribe = undefined;
      stopStarting();
      screenStarts.close(session);
    });
  };
}
