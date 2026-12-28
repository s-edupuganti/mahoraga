import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type PermissionLevel, SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  freefallToolName,
  SCREEN_ACT_TOOLS,
  SCREEN_TASK,
  screenToolName,
} from "../../contracts/screen-tools";
import { surfaceOf } from "../../contracts/tool-surface";
import { screenModeFromResult, type ScreenMode } from "../mahoraga/surface";
import type { FreefallCompanion, FreefallState } from "./companion";

const PRACTISING =
  "Freefall is in practice mode: it shows what it would do, but never clicks or types. To let it act, go to Settings > General > Open setup and choose Turn on Drive.";
/** Freefall's own words when its app offers it no such mode, as with its Demo model. */
const MODE_REFUSED = "mode unavailable on this client";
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
      } else if (state.status !== "ready" && registeredPort !== undefined) {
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
    // The server stays connected, so a change counts from the very next request.
    const offer = async () => {
      const talk = level() === "talk";
      const tools = pi
        .getAllTools()
        .filter(
          ({ name, exposure }) =>
            surfaceOf(name) === "screen" && (exposure === "direct" || exposure === "model-only"),
        )
        .map(({ name }) => name);
      if (!taken) {
        const offered = new Set(pi.getActiveTools());
        taken = new Set(tools.filter((name) => !offered.has(name)));
      }
      if (tools.length === 0) return;
      const runsTasks = !talk && (await companion.runsTasks());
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
    });
  };
}
