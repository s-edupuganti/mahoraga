import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { BUILT_IN_SCREEN_SERVER_NAME } from "../../contracts/screen-driver-tools";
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
];

export function createBuiltInScreenExtension(
  driver: Pick<BuiltInScreenDriver, "state" | "subscribe">,
): ExtensionFactory {
  return (pi) => {
    let registered: number | undefined;
    const apply = (state: BuiltInScreenState) => {
      if (state.status === "ready" && state.generation !== registered) {
        pi.registerMcpServer(BUILT_IN_SCREEN_SERVER_NAME, {
          command: state.mcp.command,
          args: [...state.mcp.args],
          description: "See and act on this Mac's screen",
          exposure: "direct",
          toolExposure: Object.fromEntries(HIDDEN_TOOLS.map((tool) => [tool, "hidden"])),
        });
        registered = state.generation;
      } else if (state.status !== "ready" && registered !== undefined) {
        pi.unregisterMcpServer(BUILT_IN_SCREEN_SERVER_NAME);
        registered = undefined;
      }
    };
    let unsubscribe: (() => void) | undefined;
    apply(driver.state());
    pi.on("session_start", () => {
      unsubscribe?.();
      unsubscribe = driver.subscribe(apply);
      apply(driver.state());
    });
    pi.on("session_shutdown", () => {
      unsubscribe?.();
      unsubscribe = undefined;
    });
  };
}
