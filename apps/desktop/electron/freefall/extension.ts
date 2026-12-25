import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  SCREEN_MCP_SERVER_NAME,
  type ScreenCompanion,
  type ScreenCompanionState,
} from "../../contracts/mahoraga";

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
    pi.on("session_shutdown", () => {
      unsubscribe?.();
      unsubscribe = undefined;
    });
  };
}
