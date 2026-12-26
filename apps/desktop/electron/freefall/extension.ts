import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  SCREEN_MCP_SERVER_NAME,
  type ScreenCompanion,
  type ScreenCompanionState,
} from "../../contracts/mahoraga";
import { SCREEN_ACT_TOOLS, screenToolName } from "../../contracts/screen-tools";
import { screenModeFromResult, type ScreenMode } from "../mahoraga/surface";

const PRACTISING =
  "Freefall is in practice mode: it shows what it would do, but never clicks or types. To let it act, choose a real model in Freefall.";
/** Freefall's own words when its app offers it no such mode, as with its Demo model. */
const MODE_REFUSED = "mode unavailable on this client";

/**
 * Gives every session Freefall's screen tools while Freefall is ready. Pi keeps the registration
 * in memory, so the user's mcp.json is never written; a server of the same name there wins.
 */
export function createFreefallExtension(companion: ScreenCompanion): ExtensionFactory {
  return (pi) => {
    let registered = false;
    const apply = (state: ScreenCompanionState) => {
      if (state.status === "ready" && !registered) {
        pi.registerMcpServer(SCREEN_MCP_SERVER_NAME, {
          command: state.mcp.command,
          args: [...state.mcp.args],
          description: "See and act on this Mac's screen through Freefall",
          // Declared like built-in tools: the default would hide them behind code mode.
          exposure: "direct",
        });
        registered = true;
      } else if (state.status !== "ready" && registered) {
        pi.unregisterMcpServer(SCREEN_MCP_SERVER_NAME);
        registered = false;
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
