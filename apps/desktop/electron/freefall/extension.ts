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
const NO_INPUT = notRunReason(
  "screen",
  "Freefall did not answer its last check. No input was sent. Look again in a moment, then decide on the next step.",
);
const NO_PICTURE = notRunReason(
  "screen",
  "Freefall did not answer its last check. No picture was taken. Look again in a moment.",
);
const TAKES_PICTURE: ReadonlySet<string> = new Set(["observe", "decide"]);
/** These neither send input nor take a picture. */
const NEEDS_NO_ANSWER: ReadonlySet<string> = new Set(["task_status", "tasks", "stop"]);
const WHOLE_TASKS: ReadonlySet<string> = new Set([freefallToolName("run_task"), SCREEN_TASK]);

/** Whether a tool of Freefall's own does more than look, tell a status or stop. */
function isInput(toolName: string): boolean {
  const tool = screenToolName(toolName);
  return tool !== undefined && !SCREEN_LOOK_TOOLS.has(tool);
}

/**
 * Why a step may not go to Freefall now, for the last moment before it runs. While an answer is
 * missing the connection is still there, but nobody knows whose input or picture it would be:
 * without the app, `freefall mcp` captures the screen itself.
 */
export function missedAnswerRefusal(
  companion: Pick<FreefallCompanion, "state">,
  toolName: string,
): string | undefined {
  const tool = screenToolName(toolName);
  if (tool === undefined || NEEDS_NO_ANSWER.has(tool)) return undefined;
  if (missedOn(companion.state()) === undefined) return undefined;
  return TAKES_PICTURE.has(tool) ? NO_PICTURE : NO_INPUT;
}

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
    let waiting = false;
    // Pi lets every call of a reply through before it runs the first. So a look can wait for the
    // person's answer to another call, where nothing but the end of the connection stops it.
    let severalCalls = false;
    const looking = new Set<string>();
    const apply = (state: FreefallState) => {
      // A step may be running there, and Stop has to reach it, so connected tools stay until the next
      // answer. New input finds no tool meanwhile, just as when Freefall is gone.
      if (
        missedOn(state) !== undefined &&
        missedOn(state) === registeredPort &&
        isConnected() &&
        looking.size === 0
      ) {
        waiting = true;
        return arrange(false);
      }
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
      } else if (waiting) arrange(false);
      waiting = false;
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
    const isConnected = () => screenTools().some((name) => screenToolName(name) !== undefined);
    // The hand-over is offered only while another model works the screen, and that one never does
    // whole tasks. Mahoraga's own handlers run before these, so this is about the next request.
    const mayRunTasks = (tools: readonly string[]) =>
      level() !== "talk" &&
      !tools.includes(SCREEN_WORK) &&
      tools.some((name) => WHOLE_TASKS.has(name));
    const takenOf = (tools: readonly string[]) => {
      const offered = new Set(pi.getActiveTools());
      return (taken ??= new Set(tools.filter((name) => !offered.has(name))));
    };
    /** Takes away what cannot work now, and gives back what this took and works again. */
    const arrange = (runsTasks: boolean) => {
      const tools = screenTools();
      const withheld = takenOf(tools);
      const talk = level() === "talk";
      const waits = missedOn(companion.state()) !== undefined;
      const active = new Set(pi.getActiveTools());
      let changed = false;
      for (const name of tools) {
        if (!talk && (runsTasks || !WHOLE_TASKS.has(name)) && !(waits && isInput(name))) {
          if (!withheld.delete(name) || active.has(name)) continue;
          active.add(name);
        } else {
          if (!active.delete(name)) continue;
          withheld.add(name);
        }
        changed = true;
      }
      if (changed) pi.setActiveTools([...active]);
    };
    // The server stays connected, so a change counts from the very next request.
    const offer = async () => {
      const tools = screenTools();
      takenOf(tools);
      if (tools.length === 0) return;
      let runsTasks = false;
      // Asking can take a second or more, so only when the answer matters.
      if (mayRunTasks(tools)) {
        const answer = await companion.runsTasks();
        runsTasks = answer && mayRunTasks(screenTools());
      }
      // Reads everything after the wait, so nothing that changed meanwhile is undone.
      arrange(runsTasks);
    };
    pi.on("before_agent_start", offer);
    pi.on("turn_end", offer);
    // Looks stay offered, so that the model is told why there is no picture. Of input only a call that
    // was already on its way gets here, after the level check has noted it. It would go out without
    // this. When Freefall is gone it is noted and fails too.
    pi.on("tool_call", ({ toolCallId, toolName, parentToolCallId }) => {
      const reason = missedAnswerRefusal(companion, toolName);
      if (reason !== undefined) return { block: true, reason };
      const takesPicture = TAKES_PICTURE.has(screenToolName(toolName) ?? "");
      if (takesPicture && severalCalls && parentToolCallId === undefined) looking.add(toolCallId);
      return undefined;
    });
    pi.on("message_end", ({ message }) => {
      if (message.role !== "assistant") return;
      looking.clear();
      severalCalls = message.content.filter(({ type }) => type === "toolCall").length > 1;
    });
    pi.on("session_tree", () => {
      taken = undefined;
    });
    let mode: ScreenMode | undefined;
    let told = false;
    pi.on("tool_result", ({ toolCallId, toolName, content, isError }, ctx) => {
      looking.delete(toolCallId);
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
