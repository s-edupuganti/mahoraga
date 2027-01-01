import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { BUILT_IN_SCREEN_SERVER_NAME } from "../../contracts/screen-driver-tools";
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

export function createBuiltInScreenExtension(
  driver: Pick<BuiltInScreenDriver, "state" | "subscribe">,
  level: () => PermissionLevel,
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
