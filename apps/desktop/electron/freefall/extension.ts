import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { notRunReason } from "../../contracts/held-step";
import { type PermissionLevel, SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  freefallToolName,
  SCREEN_ACT_TOOLS,
  SCREEN_LOOK_TOOLS,
  SCREEN_TASK,
  SCREEN_WORK,
  screenModeFromResult,
  screenToolName,
  type ScreenMode,
} from "../../contracts/screen-tools";
import { surfaceOf } from "../../contracts/tool-surface";
import { missedOn, type FreefallCompanion, type FreefallState } from "./companion";

const PRACTISING =
  "Freefall is in practice mode: it shows what it would do, but never clicks or types. To let it act, go to Settings > General > Open setup and choose Turn on Drive.";
/** Freefall's own words when its app offers it no such mode, as with its Demo model. */
const MODE_REFUSED = "mode unavailable on this client";
const NOT_ANSWERING = notRunReason(
  "screen",
  "Freefall did not answer its last check. No input was sent. Take a new look, then decide on the next step.",
);
const WHOLE_TASKS: ReadonlySet<string> = new Set([freefallToolName("run_task"), SCREEN_TASK]);

/**
 * Gives every session Freefall's screen tools while Freefall is ready, and tells the model only
 * about those that can work. Pi keeps the registration in memory, so the user's mcp.json is never
 * written; a server of the same name there wins.
 */
export function createFreefallExtension(
  companion: Pick<FreefallCompanion, "state" | "subscribe" | "runsTasks">,
  level: () => PermissionLevel,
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
      } else if (
        state.status !== "ready" &&
        registeredPort !== undefined &&
        // A step may be running there, and Stop has to reach it. The next answer decides.
        missedOn(state) !== registeredPort
      ) {
        pi.unregisterMcpServer(SCREEN_MCP_SERVER_NAME);
        registeredPort = undefined;
      }
    };
    let unsubscribe: (() => void) | undefined;
    // Pi also loads extensions just to list them, and those loads never start or end a session.
    apply(companion.state());
    pi.on("session_start", () => {
      unsubscribe?.();
      unsubscribe = companion.subscribe(apply);
      apply(companion.state());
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
    // Every step counts on the last answer. While that one is missing, only looks, status and Stop go
    // through: input could wait there and land on a screen that has changed.
    pi.on("tool_call", ({ toolName }) => {
      const tool = screenToolName(toolName);
      const input = tool !== undefined && !SCREEN_LOOK_TOOLS.has(tool);
      return input && missedOn(companion.state()) !== undefined
        ? { block: true, reason: NOT_ANSWERING }
        : undefined;
    });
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
    });
  };
}
