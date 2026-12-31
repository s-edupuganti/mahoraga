import type { ExtensionFactory, ToolInfo } from "@earendil-works/pi-coding-agent";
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
const OTHER_FREEFALL = notRunReason(
  "screen",
  "the Freefall it was meant for has not shown that it is still there. A task it was doing may still be running. Look before you start it again.",
);
const STOP_NOT_CONFIRMED =
  "Freefall did not confirm that it got this Stop. A task it was doing may still be running. Look before you start it again.";
const TAKES_PICTURE: ReadonlySet<string> = new Set(["observe", "decide"]);
/** These are about what runs already. So they are for the Freefall that has it, and for no other. */
const ABOUT_RUNNING: ReadonlySet<string> = new Set(["task_status", "tasks", "stop"]);
/** The next check begins a quarter of a second after a missed answer, and takes five seconds at most. */
const NEXT_ANSWER_MS = 6_000;
/** Whoever stops a task waits five seconds for it. The reason has to come before that. */
const STOP_WAITS_MS = 4_500;
const WHOLE_TASKS: ReadonlySet<string> = new Set([freefallToolName("run_task"), SCREEN_TASK]);

/** Pi gives this with each tool of the server, and so tells it from another one of the same name. */
const DESCRIPTION = "See and act on this Mac's screen through Freefall";

/**
 * Whether a tool is one of the Freefall that Mahoraga connected. A server of the same name in the
 * person's own mcp.json wins, and what Mahoraga knows of its Freefall says nothing about that one.
 */
function isManaged(tool: Pick<ToolInfo, "name" | "namespace"> | undefined): boolean {
  return (
    screenToolName(tool?.name ?? "") !== undefined && tool?.namespace?.description === DESCRIPTION
  );
}

/** Whether a tool of Freefall's own does more than look, tell a status or stop. */
function isInput(toolName: string): boolean {
  const tool = screenToolName(toolName);
  return tool !== undefined && !SCREEN_LOOK_TOOLS.has(tool);
}

/**
 * Why a step may not go to Freefall now, for the last moment before it runs. While an answer is
 * missing the connection is still there, but nobody knows whose input or picture it would be:
 * without the app, `freefall mcp` captures the screen itself. `called` is what Pi's `getAllTools`
 * says about the tool.
 */
export function missedAnswerRefusal(
  companion: Pick<FreefallCompanion, "state">,
  called: Pick<ToolInfo, "name" | "namespace"> | undefined,
): string | undefined {
  if (missedOn(companion.state()) === undefined || !isManaged(called)) return undefined;
  const tool = screenToolName(called?.name ?? "");
  if (tool === undefined || ABOUT_RUNNING.has(tool)) return undefined;
  return TAKES_PICTURE.has(tool) ? NO_PICTURE : NO_INPUT;
}

/**
 * Gives every session Freefall's screen tools while Freefall is ready, and tells the model only
 * about those that can work. Pi keeps the registration in memory, so the user's mcp.json is never
 * written; a server of the same name there wins.
 */
export function createFreefallExtension(
  companion: Pick<
    FreefallCompanion,
    "state" | "subscribe" | "runsTasks" | "readyIdentity" | "isStillThere" | "check"
  >,
  level: () => PermissionLevel,
): ExtensionFactory {
  return (pi) => {
    let registeredPort: number | undefined;
    let waiting = false;
    // Pi lets every call of a reply through before it runs the first. So one can wait for the
    // person's answer to another, where nothing but the end of the connection stops it.
    let severalCalls = false;
    const letThrough = new Set<string>();
    /** The Freefall that a call gave its last whole task to, and the one that each Stop is for. */
    const tasksOn = new Map<string, object>();
    const stopsFor = new Map<string, object>();
    const apply = (state: FreefallState) => {
      // A step may be running there, and Stop has to reach it, so connected tools stay until the next
      // answer. New input finds no tool meanwhile, just as when Freefall is gone.
      if (
        missedOn(state) !== undefined &&
        missedOn(state) === registeredPort &&
        isConnected() &&
        letThrough.size === 0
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
          description: DESCRIPTION,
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
    const declared = () =>
      pi
        .getAllTools()
        .filter(
          ({ name, exposure }) =>
            surfaceOf(name) === "screen" && (exposure === "direct" || exposure === "model-only"),
        );
    const screenTools = () => declared().map(({ name }) => name);
    const isConnected = () => declared().some(isManaged);
    /** The person's own server of that name, which won over Mahoraga's. */
    const hasOwnServer = () =>
      declared().some((tool) => screenToolName(tool.name) !== undefined && !isManaged(tool));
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
      const waits = missedOn(companion.state()) !== undefined && isConnected();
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
        // An answer that is missing says nothing about a server that is not Mahoraga's.
        const isOwn = missedOn(companion.state()) !== undefined && hasOwnServer();
        runsTasks = (answer || isOwn) && mayRunTasks(screenTools());
      }
      // Reads everything after the wait, so nothing that changed meanwhile is undone.
      arrange(runsTasks);
    };
    pi.on("before_agent_start", offer);
    pi.on("turn_end", offer);
    // Looks stay offered, so that the model is told why there is no picture. Of input only a call that
    // was already on its way gets here, after the level check has noted it. It would go out without
    // this. When Freefall is gone it is noted and fails too.
    pi.on("tool_call", async ({ toolCallId, toolName, parentToolCallId }, { signal }) => {
      const tool = screenToolName(toolName);
      const called = pi.getAllTools().find(({ name }) => name === toolName);
      if (tool === undefined || !isManaged(called)) return undefined;
      const reason = missedAnswerRefusal(companion, called);
      if (reason !== undefined) return { block: true, reason };
      const now = companion.readyIdentity();
      if (tool === "run_task" && now !== undefined && parentToolCallId !== undefined)
        tasksOn.set(parentToolCallId, now);
      const isAboutRunning = ABOUT_RUNNING.has(tool);
      const identity = tasksOn.get(parentToolCallId ?? "") ?? now;
      // Freefall's own MCP server asks whoever has the socket at each call, and when nobody has, it
      // answers by itself. A Stop names no task, so elsewhere it would end somebody else's work.
      if (isAboutRunning) {
        const isThere = (freefall: object) =>
          tool === "stop"
            ? companion.isStillThere(freefall, STOP_WAITS_MS)
            : companion.isStillThere(freefall, NEXT_ANSWER_MS, signal);
        if (identity === undefined || !(await isThere(identity)))
          return { block: true, reason: OTHER_FREEFALL };
        if (tool === "stop") stopsFor.set(toolCallId, identity);
      }
      const isAlone = parentToolCallId !== undefined || !severalCalls;
      if (!isAlone && (isAboutRunning || TAKES_PICTURE.has(tool))) letThrough.add(toolCallId);
      return undefined;
    });
    /** Freefall got a Stop if the one it was sent to answers after it too. */
    const confirmStop = async (identity: object) => {
      const checked = await companion.check().then(
        () => true,
        () => false,
      );
      if (checked && (await companion.isStillThere(identity, 0))) return undefined;
      return { content: [{ type: "text" as const, text: STOP_NOT_CONFIRMED }], isError: true };
    };
    pi.on("message_end", ({ message }) => {
      if (message.role !== "assistant") return;
      letThrough.clear();
      tasksOn.clear();
      stopsFor.clear();
      severalCalls = message.content.filter(({ type }) => type === "toolCall").length > 1;
    });
    pi.on("session_tree", () => {
      taken = undefined;
    });
    let mode: ScreenMode | undefined;
    let told = false;
    pi.on("tool_result", ({ toolCallId, toolName, content, isError }, ctx) => {
      letThrough.delete(toolCallId);
      const tool = screenToolName(toolName);
      if (tool === undefined) return undefined;
      const stopFor = stopsFor.get(toolCallId);
      if (stopFor !== undefined) return isError ? undefined : confirmStop(stopFor);
      const refused =
        isError && content.some((part) => part.type === "text" && part.text.includes(MODE_REFUSED));
      if (!isError && (tool === "observe" || tool === "set_mode")) {
        mode = screenModeFromResult(content);
      }
      if (told || !ctx.hasUI) return undefined;
      const cannotAct = mode === "dry-run" || (mode === undefined && refused);
      if (cannotAct && (refused || SCREEN_ACT_TOOLS.has(tool))) {
        told = true;
        ctx.ui.notify(PRACTISING, "warning");
      }
      return undefined;
    });
    pi.on("session_shutdown", () => {
      unsubscribe?.();
      unsubscribe = undefined;
    });
  };
}
