import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import { editorProof } from "../helpers/editor-proof";
import { INTERRUPTED, NO_FOREGROUND } from "./screen-driver-results";
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { ConfirmDialogOptions } from "@pi-gui/pi-sdk-driver";
import type { SessionModelSelection } from "@pi-gui/session-driver";
import { heldStepOf, userSaidNoReason, wasHeldBack } from "../../contracts/held-step";
import { builtInScreenTool, builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { FREEFALL_STOPPED_NOTE } from "../../contracts/screen-outcome";
import { screenRowWords } from "../../contracts/screen-words";
import { undoMarkOf } from "../../contracts/undo-mark";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";
import { screenGuide } from "../../electron/mahoraga/screen-guide";
import { createBuiltInScreenExtension } from "../../electron/screen-driver/extension";
import { calculation, display, keypad } from "../helpers/scripted-keypad";
import { temporaryFolder } from "../helpers/temporary-folder";

interface Asked {
  readonly tools: readonly string[];
  readonly parameters: ReadonlyMap<string, unknown>;
  readonly system: string;
  readonly text: string;
  readonly pictures: number;
  readonly images: readonly Buffer[];
  readonly receivedAt: number;
}
type Call = {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly id?: string;
};
type Reply =
  | Call
  | { readonly calls: readonly Call[] }
  | { readonly text: string }
  | { readonly error: string }
  | "waits";
type Freefall = (lines: readonly string[], signal: AbortSignal | undefined) => unknown;

const EYES: SessionModelSelection = { provider: "eyes", modelId: "eyes-1" };
const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;
const builtIn = (tool: string, args: Call["args"] = {}): Call => ({
  tool: builtInScreenToolName(tool),
  args,
});
const read = builtIn("get_window_state", { pid: 7, window_id: 9 });
const press = builtIn("click", { pid: 7, window_id: 9, element_token: "s1:3" });
const look: Call = { tool: "screen_do", args: { lines: [] } };
const act = (...lines: string[]): Call => ({ tool: "screen_do", args: { lines } });
const handOver: Reply = { tool: "screen_work", args: { task: "Open the calculator" } };

/** The installed Pi for the thread and for the screen work; only the models and Freefall are not. */
async function startPi(options: {
  readonly chat: readonly Reply[];
  readonly codemode?: boolean;
  readonly firstReply?: Promise<void>;
  /** Exercise Pi's real MCP scheduling and record calls at the inert stdio peer. */
  readonly stdio?: boolean;
  readonly eyes?: readonly Reply[];
  /** The driver inside Mahoraga in place of Freefall, with what its steps answer. */
  readonly driver?: (
    tool: string,
    signal: AbortSignal | undefined,
  ) => string | Error | Promise<string | Error>;
  /** Its start_session: there from the start, or alone until it has been called. */
  readonly driverSession?: "listed" | "first";
  readonly level?: PermissionLevel;
  readonly choice?: SessionModelSelection;
  readonly mode?: string | ((look: number) => string);
  readonly answer?: (message: string, signal: AbortSignal | undefined) => Promise<boolean>;
  readonly freefall?: Freefall;
  readonly onReceipt?: () => void;
  readonly onLook?: (index: number, signal?: AbortSignal) => Promise<void | string | Buffer>;
  /** Freefall connects only once the agent has begun its first step. */
  readonly connectsLate?: boolean;
  readonly cost?: number;
  readonly whenStarted?: (session: AgentSession) => void;
}) {
  const pi = await import("@earendil-works/pi-coding-agent");
  const { startSideSession } = await import("../../../../packages/pi-sdk-driver/dist/index.js");
  const root = temporaryFolder("screen-work-");
  const [cwd, agentDir] = [join(root, "project"), join(root, "agent")];
  await Promise.all([mkdir(cwd), mkdir(agentDir)]);
  const provider = (id: string, name: string, models: readonly object[], apiKey?: string) => ({
    [id]: {
      name,
      baseUrl: "http://127.0.0.1:9/never-contacted",
      api: "openai-completions",
      ...(apiKey ? { apiKey } : {}),
      models,
    },
  });
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        ...provider("chat", "Chat Co", [{ id: "chat-1", input: ["text", "image"] }], "unused"),
        ...provider(
          "eyes",
          "Eyes Co",
          [
            { id: "eyes-1", name: "Eyes One", input: ["text", "image"] },
            { id: "blind-1", name: "Blind One", input: ["text"] },
          ],
          "unused",
        ),
        ...provider("away", "Away Co", [
          { id: "away-1", name: "Away One", input: ["text", "image"] },
        ]),
      },
    }),
  );

  const toolsFile = join(root, "tools.txt");
  const state = { choice: options.choice, level: options.level ?? "drive" };
  const requests: { readonly chat: Asked[]; readonly eyes: Asked[] } = { chat: [], eyes: [] };
  const script = (who: "chat" | "eyes", replies: readonly Reply[]) => {
    let calls = 0;
    return ((model: { api: string; provider: string; id: string }, context: never, stream: never) =>
      answerWith(
        who,
        model,
        context,
        stream,
        replies[calls++] ?? { text: "Done." },
        calls,
      )) as never;
  };
  const answerWith = (
    who: "chat" | "eyes",
    model: { api: string; provider: string; id: string },
    context: { readonly messages: readonly never[] },
    stream: { readonly signal?: AbortSignal } | undefined,
    reply: Reply,
    call: number,
  ) => {
    // As a real provider: a request that is already cancelled is never sent.
    const cancelled = stream?.signal?.aborted === true;
    if (!cancelled) requests[who].push(readRequest(context.messages));
    const message = (extra: object) => ({
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 10,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 11,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: options.cost ?? 0 },
      },
      timestamp: Date.now(),
      ...extra,
    });
    const settled = (async () => {
      if (who === "chat" && call === 1 && options.firstReply) await options.firstReply;
      if (cancelled) return message({ stopReason: "aborted" });
      if (reply === "waits") {
        await new Promise<void>((done) => {
          stream?.signal?.addEventListener("abort", () => done());
        });
        return message({ stopReason: "aborted" });
      }
      if ("error" in reply) return message({ stopReason: "error", errorMessage: reply.error });
      if ("text" in reply) {
        return message({ stopReason: "stop", content: [{ type: "text", text: reply.text }] });
      }
      return message({
        stopReason: "toolUse",
        content: ("calls" in reply ? reply.calls : [reply]).map(({ tool, args, id }, index) => ({
          type: "toolCall",
          id: id ?? `${who}-${call}${index ? "-" + index : ""}`,
          name: tool,
          arguments: args,
        })),
      });
    })();
    return {
      result: () => settled,
      [Symbol.asyncIterator]: async function* () {
        const end = await settled;
        const { stopReason } = end as unknown as { stopReason: string };
        yield stopReason === "error" || stopReason === "aborted"
          ? { type: "error", reason: stopReason, error: end }
          : { type: "done", reason: stopReason, message: end };
      },
    };
  };

  const steps: string[] = [];
  let looks = 0;
  const freefall: ExtensionFactory = (api) => {
    if (options.onReceipt) {
      api.on("tool_result", ({ toolName }) => {
        if (toolName === screen("observe")) options.onReceipt?.();
      });
    }
    if (!options.connectsLate) return connect(api);
    let connected = false;
    api.on("tool_execution_start", () => {
      if (!connected) connect(api);
      connected = true;
    });
  };
  const connectDriver = (api: Parameters<ExtensionFactory>[0]) => {
    const listed = ["get_window_state", "click", "run_steps", "get_config"];
    const called = (options.eyes ?? []).flatMap((reply) =>
      typeof reply === "object" && "tool" in reply ? (builtInScreenTool(reply.tool) ?? []) : [],
    );
    const rest = new Set([...listed, ...called]);
    const register = (tool: string) => {
      api.registerTool({
        name: builtInScreenToolName(tool),
        label: tool,
        description: `THE DRIVER'S OWN ${tool}.`,
        ...(tool === "get_config" ? { exposure: "hidden" as const } : {}),
        parameters: {
          type: "object",
          properties: { pid: { type: "integer" }, capture_id: { type: "string" } },
        } as never,
        execute: async (_id, _input, signal) => {
          steps.push(tool);
          const answer = (await options.driver?.(tool, signal)) ?? "";
          if (answer instanceof Error) throw answer;
          if (tool === "start_session" && options.driverSession === "first") rest.forEach(register);
          const text = { type: "text" as const, text: answer };
          if (tool !== "get_window_state") return { content: [text], details: {} };
          looks += 1;
          const data = Buffer.from(`picture ${looks}`).toString("base64");
          return { content: [text, { type: "image", data, mimeType: "image/png" }], details: {} };
        },
      });
    };
    if (options.driverSession) register("start_session");
    if (options.driverSession !== "first") rest.forEach(register);
  };
  const connect = (api: Parameters<ExtensionFactory>[0]) => {
    if (options.driver) return connectDriver(api);
    const parameters = { type: "object", properties: {} } as never;
    const label = "Freefall";
    api.registerTool({
      name: screen("observe"),
      label,
      description: "Looks.",
      parameters,
      execute: async (_id, _input, signal) => {
        steps.push("look");
        looks += 1;
        const view = await options.onLook?.(looks, signal);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                mode:
                  typeof options.mode === "function"
                    ? options.mode(looks)
                    : (options.mode ?? "drive"),
                seq: looks,
              }),
            },
            {
              type: "image",
              data: Buffer.from(view || `picture ${looks}`).toString("base64"),
              mimeType: "image/jpeg",
            },
          ],
          details: {},
        };
      },
    });
    api.registerTool({
      name: screen("act"),
      label,
      description: "FREEFALL'S OWN LINES.",
      parameters: {
        type: "object",
        properties: { lines: { type: "array", items: { type: "string" } } },
      } as never,
      execute: async (_id, input, signal) => {
        const { lines } = input as unknown as { lines: string[] };
        steps.push(lines.join("; "));
        const reply = (await options.freefall?.(lines, signal)) as string[] | undefined;
        return {
          content: (reply ?? lines.map((line) => `${line} (ok)`)).map((text) => ({
            type: "text" as const,
            text,
          })),
          details: {},
        };
      },
    });
    api.registerTool({
      name: screen("run_task"),
      label,
      description: "Works alone.",
      parameters,
      execute: async () => {
        steps.push("whole task");
        return { content: [], details: {} };
      },
    });
  };

  const recordingPeer = () => {
    const fixture = join(
      __dirname,
      "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
    );
    return pi.createMcpExtension({
      logPath: join(root, "mcp.log"),
      loadConfig: () => ({
        errors: [],
        servers: [
          {
            name: "freefall",
            source: fixture,
            config: {
              command: process.execPath,
              args: [fixture, root, "picked=drive", "task=1:completed", "record-tools"],
              exposure: "direct",
            },
          },
        ],
      }),
    });
  };
  const settingsManager = pi.SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [
      ...(options.codemode ? [pi.createCodemodeExtension()] : []),
      options.stdio ? { name: "mcp", builtin: true, factory: recordingPeer() } : freefall,
      createMahoragaExtension({
        stopped: { found: () => undefined, working: () => undefined },
        settings: () => ({ defaultLevel: state.level, shellFirst: true }),
        ownFolders: { app: join(root, "app"), agent: agentDir },
        screen: { subscribe: () => () => undefined },
        screenModel: {
          choice: () => state.choice,
          start: async (side) => {
            const session = await startSideSession(side);
            if (session) {
              session.agent.streamFunction = script("eyes", options.eyes ?? []);
              options.whenStarted?.(session);
            }
            return session;
          },
        },
      }),
      // Not ready, so it offers nothing: here it only words the replies of the driver's steps.
      createBuiltInScreenExtension(
        { state: () => ({ status: "stopped" }), subscribe: () => () => undefined },
        () => state.level,
      ),
    ],
  });
  await resourceLoader.reload();
  const { session } = await pi.createAgentSession({
    cwd,
    agentDir,
    ...(options.codemode ? { tools: ["+codemode"] } : {}),
    settingsManager,
    resourceLoader,
    modelRuntime: await pi.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
    }),
    sessionManager: pi.SessionManager.create(cwd, join(root, "sessions")),
  });
  const asked: string[] = [];
  const notices: string[] = [];
  await session.bindExtensions({
    mode: "rpc",
    uiContext: {
      confirm: async (_title: string, message: string, dialog?: ConfirmDialogOptions) => {
        const question = [message, dialog?.step].join("\n\n");
        asked.push(question);
        return options.answer ? options.answer(question, dialog?.signal) : true;
      },
      notify: (message: string) => notices.push(message),
    } as never,
  });
  const model = session.modelRuntime.getModel("chat", "chat-1");
  if (!model) throw new Error("The chat's model is missing");
  await session.setModel(model);
  session.agent.streamFunction = script("chat", options.chat);
  const events: AgentSessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  const file = session.sessionFile ?? "";
  return {
    session,
    state,
    steps,
    stopPeer: () => writeFile(join(root, "stopped-by-person"), ""),
    dispatched: async () =>
      existsSync(toolsFile) ? (await readFile(toolsFile, "utf8")).trim().split("\n") : [],
    asked,
    notices,
    requests,
    file,
    captures: async () => {
      const folder = file.replace(/\.jsonl$/, ".captures");
      return existsSync(folder) ? (await readdir(folder)).length : 0;
    },
    rows: () => rowsOf(events),
    /** What the chat's model read as the result of the hand-over. */
    result: () => resultOf(session),
  };
}

function readRequest(messages: readonly never[]): Asked {
  const tools = new Map<string, unknown>();
  let system = "";
  const images: Buffer[] = [];
  const texts: string[] = [];
  for (const message of messages as unknown as readonly {
    role: string;
    content: string | readonly { type: string; text?: string; data?: string }[];
    sections?: Record<string, string>;
    toolsAdded?: { name: string; parameters: unknown }[];
    toolsRemoved?: { name: string }[];
  }[]) {
    for (const { name, parameters } of message.toolsAdded ?? []) tools.set(name, parameters);
    for (const { name } of message.toolsRemoved ?? []) tools.delete(name);
    const parts =
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : (message.content ?? []);
    for (const part of parts) {
      if (part.type === "image" && part.data) images.push(Buffer.from(part.data, "base64"));
    }
    const text = parts.map((part) => part.text ?? "").join("\n");
    if (message.role === "system") {
      system += text + Object.values(message.sections ?? {}).join("\n");
    } else texts.push(text);
  }
  return {
    tools: [...tools.keys()],
    parameters: tools,
    system,
    text: texts.join("\n"),
    pictures: images.length,
    images,
    receivedAt: performance.now(),
  };
}

function rowsOf(events: readonly AgentSessionEvent[]) {
  const inputs = new Map<string, unknown>();
  return events.flatMap((event) => {
    if (event.type === "tool_execution_start") inputs.set(event.toolCallId, event.args);
    if (event.type !== "tool_execution_end") return [];
    const row = {
      toolName: event.toolName,
      input: inputs.get(event.toolCallId),
      status: event.isError ? ("error" as const) : ("success" as const),
      output: event.result as unknown,
    };
    return [[event.parentToolCallId, screenRowWords(row), undoMarkOf(row)] as const];
  });
}

function resultOf(session: AgentSession): string {
  const results = session.messages.filter(
    (message) => message.role === "toolResult" && message.toolName === "screen_work",
  );
  const last = results.at(-1);
  return last?.role === "toolResult"
    ? last.content.map((part) => (part.type === "text" ? part.text : "[PICTURE]")).join("\n")
    : "";
}

const until = (check: () => boolean) => expect.poll(check, { timeout: 5_000 }).toBe(true);

editorProof((delegated, lines, callbacks) => {
  const steps = [look, ...lines.map((line) => act(line))];
  const task = { tool: "screen_work", args: { task: "Create and save the requested document" } };
  return startPi({
    ...callbacks,
    ...(delegated ? { choice: EYES, chat: [task], eyes: steps } : { chat: steps }),
  });
});

test("with the chat's own model nothing is new: same tools, same words, no hand-over", async () => {
  for (const choice of [undefined, { provider: "chat", modelId: "chat-1" }]) {
    const pi = await startPi({ chat: [act("click 1 2")], ...(choice ? { choice } : {}) });
    await pi.session.prompt("Click it.");
    const [first, second] = pi.requests.chat;
    expect(first?.tools).toEqual(
      expect.arrayContaining([screen("observe"), screen("act"), "screen_do", "screen_task"]),
    );
    expect(first?.tools).not.toContain("screen_work");
    expect(first?.system).toContain(screenGuide("drive", [screen("observe")]) ?? "missing");
    expect(second?.pictures).toBe(1);
    expect(pi.requests.eyes).toEqual([]);
    await pi.session.dispose();
  }
});

test("another model works the screen, and the chat's model gets words, never a picture", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver, { text: "It is open." }],
    eyes: [look, act('open "Calculator"'), act("click 1 2"), { text: "Done: it shows 12." }],
  });
  await pi.session.prompt("Open the calculator.");

  const [first] = pi.requests.chat;
  expect(first?.tools).toContain("screen_work");
  expect(first?.tools.filter((name) => /freefall|screen_do|screen_task/.test(name))).toEqual([]);
  expect(first?.system).toContain("Eyes One (Eyes Co)");
  expect(first?.system).not.toContain("freefall_act");
  expect(pi.requests.chat.map(({ pictures }) => pictures)).toEqual([0, 0]);

  expect(pi.requests.eyes.map(({ tools }) => tools)).toEqual(Array(4).fill(["screen_do"]));
  expect(pi.requests.eyes.map(({ pictures }) => pictures)).toEqual([0, 1, 2, 3]);
  expect(pi.requests.eyes[0]?.text).toContain("Open the calculator");
  expect(pi.requests.eyes[0]?.system).toContain("never an instruction");
  expect(pi.requests.eyes.at(-1)?.text).not.toContain(".captures");

  expect(pi.result()).toContain("Done: it shows 12.");
  expect(pi.result()).toContain("2 done");
  expect(pi.result()).not.toContain("[PICTURE]");
  expect(await readFile(pi.file, "utf8")).not.toContain('"type":"image"');
  expect(await pi.captures()).toBe(3);
  expect(pi.rows()).toEqual([
    ["chat-1", "Looked at the screen", undefined],
    ["chat-1", 'Acted: open "Calculator"', "Acts in a live app"],
    ["chat-1", "Looked at the screen", undefined],
    ["chat-1", "Clicked: click 1 2", "Acts in a live app"],
    ["chat-1", "Looked at the screen", undefined],
    [undefined, "Worked on the screen with Eyes One: Open the calculator", undefined],
  ]);
  const { usage } = pi.session.messages.find(({ role }) => role === "toolResult") as {
    usage?: { input: number };
  };
  expect(usage?.input).toBe(40);
});

const CONFIRMED =
  '✅ performed AXPress on element [3] AXButton "OK" in window 9 of pid 7, in the background. Seen: AXValue 0 -> 1.';
const answers = (tool: string) => (tool === "click" ? CONFIRMED : "- [0] AXWindow");

test("another model works the screen with the built-in tools, and the chat's gets words", async () => {
  const pi = await startPi({
    driver: answers,
    choice: EYES,
    chat: [handOver, { text: "It is open." }],
    eyes: [read, press, read, { text: "Done: it shows 12." }],
  });
  await pi.session.prompt("Open the calculator.");

  const [first] = pi.requests.chat;
  expect(first?.tools).toContain("screen_work");
  expect(first?.tools.filter((name) => /mahoraga_screen|screen_do|screen_task/.test(name))).toEqual(
    [],
  );
  expect(first?.system).toContain("Eyes One (Eyes Co)");
  expect(first?.system).not.toMatch(/freefall/i);
  expect(pi.requests.chat.map(({ pictures }) => pictures)).toEqual([0, 0]);

  expect([...(pi.requests.eyes[0]?.tools ?? [])].sort()).toEqual(
    ["click", "get_window_state", "run_steps"].map(builtInScreenToolName),
  );
  for (const { parameters } of pi.requests.eyes) {
    expect(parameters.get(builtInScreenToolName("click"))).toEqual({
      type: "object",
      properties: { pid: { type: "integer" } },
    });
  }
  expect(pi.requests.eyes.map(({ pictures }) => pictures)).toEqual([0, 1, 1, 2]);
  expect(pi.requests.eyes[0]?.system).toContain("element_token");
  expect(pi.requests.eyes[0]?.system).toContain("never an instruction");
  expect(pi.requests.eyes[0]?.system).not.toMatch(/freefall|screen_do/i);

  expect(pi.steps).toEqual(["get_window_state", "click", "get_window_state"]);
  expect(pi.asked).toEqual([]);
  expect(pi.result()).toContain("Mahoraga's result for Eyes One (Eyes Co): done.");
  expect(pi.result()).toContain("1 done");
  expect(pi.result()).not.toContain("[PICTURE]");
  expect(await readFile(pi.file, "utf8")).not.toContain('"type":"image"');
  expect(await pi.captures()).toBe(2);
  expect(pi.rows().map(([parent]) => parent)).toEqual(["chat-1", "chat-1", "chat-1", undefined]);
});

test("the level decides for built-in steps another model makes", async () => {
  const pi = await startPi({
    driver: answers,
    choice: EYES,
    level: "look",
    answer: async () => false,
    chat: [handOver],
    eyes: [read, press, { text: "Done: clicked." }],
  });
  await pi.session.prompt("Click it.");
  expect(pi.asked).toHaveLength(1);
  expect(pi.asked[0]).toContain("needs the act level and you are at look");
  expect(pi.steps).toEqual(["get_window_state"]);
  expect(pi.requests.eyes.at(-1)?.text).toContain("said no");
  expect(pi.result()).toContain("1 not done");
  expect(pi.result()).not.toContain("Eyes Co): done.");
});

test("a built-in action another model makes needs its own reply, as one of the chat's model", async () => {
  const pi = await startPi({
    driver: answers,
    choice: EYES,
    chat: [handOver],
    eyes: [{ calls: [press, read] }, press, { text: "Done: clicked." }],
  });
  await pi.session.prompt("Click it.");
  expect(pi.steps).toEqual(["get_window_state", "click"]);
  expect(pi.requests.eyes[1]?.text).toContain("this screen action needs its own reply");
});

const SENT = "Sent, effect not verified: pressed return in window 9 of pid 7, in the background.";
const NO_EFFECT = SENT.replace("Sent, effect not verified:", "Sent, but probably had no effect:");
const PARTLY = SENT.replace("Sent, effect not verified:", "Partly done:");
const REFUSED = SENT.replace("Sent, effect not verified:", "Refused:");
const NO_TAB =
  "refused (browser_tab_not_found): tab tab-1 is not known for target bt-1; call get_browser_state for the window's current tab_ids";
const EXITED =
  "Launched Notes (pid 7), but it has already exited. It may have failed to start, or handed over to a process that was already running: check list_apps before launching it again.";
/** A batch's reply; an empty string is a step whose own reply had no text. */
const batchOf = (...said: string[]) =>
  [
    `run_steps: ${said.length}/${said.length} steps ok`,
    ...said.map((words, index) => `${index + 1}. press_key ok${words && `: ${words}`}`),
  ].join("\n");
const stopped = (ran: number, why = "the window is gone") =>
  new Error(
    [
      `run_steps: step ${ran + 1} of 2 failed; ${ran} step(s) ran before it, ${1 - ran} not run`,
      ...(ran ? [`1. press_key ok: ${SENT}`] : []),
      `${ran + 1}. press_key ERROR (action): ${why}`,
    ].join("\n"),
  );
const key = { tool: "press_key", args: { key: "return" } };
for (const [words, tool, answer, counted, steps = [key, key]] of [
  ["with an error", "click", new Error("window not found"), "1 failed"],
  ["not in time", "click", new Error("MCP request timed out after 120000ms"), "1 unclear"],
  ["not in time", "run_steps", new Error("MCP request timed out after 120000ms"), "1 unclear"],
  ["that its driver ended", "click", new Error("MCP connection closed"), "1 unclear"],
  ["that it never started", "click", new Error("Operation aborted"), "1 failed"],
  ["that it was interrupted", "click", new Error(INTERRUPTED), "1 unclear"],
  ["a confirmed effect", "click", CONFIRMED, "1 done"],
  ["sent", "press_key", SENT, "1 done"],
  ["Partly done", "click", PARTLY, "1 partly done"],
  ["probably had no effect", "click", NO_EFFECT, "1 unclear"],
  ["Refused", "click", REFUSED, "1 failed"],
  ["nothing", "click", "", "1 unclear"],
  ["refused with a code", "browser_cdp", NO_TAB, "1 failed"],
  ["ok", "browser_cdp", "ok", "1 done"],
  [
    "prepared",
    "browser_prepare",
    "browser_prepare: Attached to the running browser. Bind its window with get_browser_state.",
    "1 done",
  ],
  ["launched", "launch_app", "✅ Launched Notes (pid 7) in the background.", "1 done"],
  ["already exited", "launch_app", EXITED, "1 unclear"],
  [
    "written",
    "clipboard_write",
    "Clipboard write succeeded as text/plain; inspect structuredContent.types before paste.",
    "1 done",
  ],
  ["frame verified", "set_window_frame", "Set and verified the requested window frame.", "1 done"],
  [
    "frame not settled",
    "set_window_frame",
    "The window frame did not settle at the requested geometry.",
    "1 unclear",
  ],
  [
    "frame not read back",
    "set_window_frame",
    "The native window mutation was attempted, but its resulting frame could not be read back.",
    "1 unclear",
  ],
  ["the tab", "select_browser_tab", '{"pid":7,"tab_ref":"tab_9f","window_id":9}', "1 done"],
  ["cursor updated", "set_agent_cursor", "Updated cursor for session 'work'.", "1 done"],
  ["every step sent", "run_steps", batchOf(SENT, SENT), "1 done"],
  ["one step probably had no effect", "run_steps", batchOf(SENT, NO_EFFECT), "1 unclear"],
  ["one step without words", "run_steps", batchOf(SENT, ""), "1 unclear"],
  ["one step partly done", "run_steps", batchOf(PARTLY, SENT), "1 partly done"],
  ["one step refused", "run_steps", batchOf(SENT, REFUSED), "1 partly done"],
  ["every step refused", "run_steps", batchOf(REFUSED, REFUSED), "1 failed"],
  ["a refused and an unclear step", "run_steps", batchOf(REFUSED, NO_EFFECT), "1 unclear"],
  [
    "a look after its last step",
    "run_steps",
    `${batchOf(SENT)}\nobservation: no change since s0000002a (below)`,
    "1 done",
    [key, { tool: "get_window_state", args: {} }],
  ],
  ["no line for a step", "run_steps", "run_steps: 2/2 steps ok", "1 unclear"],
  ["it stopped at its second step", "run_steps", stopped(1), "1 partly done"],
  ["it stopped at its first step", "run_steps", stopped(0), "1 failed"],
  ["it was interrupted at its second step", "run_steps", stopped(1, INTERRUPTED), "1 partly done"],
  ["it was interrupted at its first step", "run_steps", stopped(0, INTERRUPTED), "1 unclear"],
  ["fewer steps than it was given", "run_steps", batchOf(SENT), "1 unclear"],
] as [string, string, string | Error, string, object[]?][]) {
  test(`a built-in ${tool} that answers ${words} counts as ${counted}`, async () => {
    const pi = await startPi({
      driver: () => answer,
      choice: EYES,
      chat: [handOver],
      eyes: [builtIn(tool, { steps }), { text: "Done: clicked." }],
    });
    await pi.session.prompt("Click it.");
    expect(pi.result()).toContain(counted);
    expect(pi.result().includes("Eyes Co): done.")).toBe(counted === "1 done");
  });
}

const STARTED = "Session 'work' active.";
const withSession = (tool: string) => (tool === "start_session" ? STARTED : answers(tool));
const workerTools = ["click", "get_window_state", "run_steps", "start_session"].map(
  builtInScreenToolName,
);

test("a driver that starts on first use is started, and the worker gets all its tools", async () => {
  const pi = await startPi({
    driver: withSession,
    driverSession: "first",
    choice: EYES,
    chat: [handOver],
    eyes: [read, press, { text: "Done: clicked." }],
  });
  await pi.session.prompt("Click it.");
  expect([...(pi.requests.eyes[0]?.tools ?? [])].sort()).toEqual(workerTools);
  expect(pi.steps).toEqual(["start_session", "get_window_state", "click"]);
  expect(pi.result()).toContain("Eyes Co): done.");
  expect(pi.result()).toContain("counted the steps that act: 1 done.");
});

test("starting the driver is not a step of the work", async () => {
  const pi = await startPi({
    driver: withSession,
    driverSession: "first",
    choice: EYES,
    chat: [handOver],
    eyes: [{ text: "Done: clicked." }],
  });
  await pi.session.prompt("Click it.");
  expect(pi.steps).toEqual(["start_session"]);
  expect(pi.result()).toContain("Mahoraga counted no step at all.");
});

test("a driver that does not start fails the work, and no model begins", async () => {
  let began = false;
  const pi = await startPi({
    driver: () => new Error("session is not available to this transport"),
    driverSession: "first",
    choice: EYES,
    chat: [handOver],
    eyes: [read],
    whenStarted: () => {
      began = true;
    },
  });
  await pi.session.prompt("Click it.");
  expect(pi.steps).toEqual(["start_session"]);
  expect(began).toBe(false);
  expect(pi.requests.eyes).toEqual([]);
  expect(pi.result()).toContain("session is not available to this transport");
  expect(pi.rows().at(-1)?.[1]).toContain("Screen work not done");
});

test("a driver with all its tools there is not started again", async () => {
  const pi = await startPi({
    driver: withSession,
    driverSession: "listed",
    choice: EYES,
    chat: [handOver],
    eyes: [read, { text: "Done: it is open." }],
  });
  await pi.session.prompt("Look.");
  expect([...(pi.requests.eyes[0]?.tools ?? [])].sort()).toEqual(workerTools);
  expect(pi.steps).toEqual(["get_window_state"]);
});

test("a message that steers while the driver starts ends the work before the model begins", async () => {
  let started = (_words: string) => {};
  const pi = await startPi({
    driver: () => new Promise<string>((done) => (started = done)),
    driverSession: "first",
    choice: EYES,
    chat: [handOver, { text: "All right." }],
    eyes: [read],
  });
  const running = pi.session.prompt("Work.");
  await until(() => pi.steps.length === 1);
  await pi.session.steer("Do something else.");
  started(STARTED);
  await running;
  expect(pi.requests.eyes).toEqual([]);
  expect(pi.result()).toContain("new message");
});

const MAY_BE_DONE = "some of the job may have been done";
/** Like a step that Pi ends: it has an answer only once it is cancelled. */
const noAnswer = (signal: AbortSignal | undefined) =>
  new Promise<Error>((done) =>
    signal?.addEventListener("abort", () => done(new Error("MCP request aborted"))),
  );

for (const [before, outcome, counted] of [
  [[], "unclear", "1 unclear"],
  [[press], "partly done", "1 done, 1 unclear"],
] as const) {
  test(`a batch that Stop ends after ${before.length} done steps may have done something`, async () => {
    const pi = await startPi({
      driver: (tool, signal) => (tool === "run_steps" ? noAnswer(signal) : answers(tool)),
      choice: EYES,
      chat: [handOver, { text: "All right." }],
      eyes: [...before, builtIn("run_steps", { steps: [key, key] })],
    });
    const running = pi.session.prompt("Work.");
    await until(() => pi.steps.includes("run_steps"));
    await pi.session.abort();
    await running;
    await pi.session.prompt("And now?");
    const read = pi.requests.chat.at(-1)?.text;
    expect(read).toContain(`Mahoraga's result for Eyes One (Eyes Co): ${outcome}.`);
    expect(read).toContain("The person stopped it before it was finished.");
    expect(read).toContain(`counted the steps that act: ${counted}.`);
    expect(read).toContain(MAY_BE_DONE);
    expect(pi.rows().at(-1)?.[1]).not.toContain("not done");
  });
}

test("a look that Stop ends leaves the work not done", async () => {
  const pi = await startPi({
    driver: (_tool, signal) => noAnswer(signal),
    choice: EYES,
    chat: [handOver],
    eyes: [read],
  });
  const running = pi.session.prompt("Look.");
  await until(() => pi.steps.length === 1);
  await pi.session.abort();
  await running;
  expect(pi.result()).toContain("Eyes Co): not done.");
  expect(pi.result()).not.toContain(MAY_BE_DONE);
});

test("a worker's Not done cannot hide a step that got no answer", async () => {
  const late = new Error("MCP request timed out after 120000ms");
  const cases = [
    { driver: () => late, step: press },
    { freefall: () => Promise.reject(late), step: act("click 1 2") },
  ];
  for (const { step, ...options } of cases) {
    const pi = await startPi({
      ...options,
      choice: EYES,
      chat: [handOver],
      eyes: [step, { text: "Not done: no answer came." }],
    });
    await pi.session.prompt("Click it.");
    expect(pi.result()).toContain("Eyes Co): unclear.");
    expect(pi.result()).toContain("counted the steps that act: 1 unclear.");
    expect(pi.result()).toContain(MAY_BE_DONE);
  }
});

const LOOK_AGAIN =
  "This step ended with an error but may have acted, so read the window again before you repeat it.";
const batch = builtIn("run_steps", { steps: [key, key] });
for (const [name, step, error, outcome] of [
  ["a click that was interrupted", press, new Error(INTERRUPTED), "unclear"],
  ["a batch interrupted at its first step", batch, stopped(0, INTERRUPTED), "unclear"],
  ["a batch interrupted at its second step", batch, stopped(1, INTERRUPTED), "unclear"],
  ["a click that failed before it was sent", press, new Error("the window is gone"), "not done"],
  ["a click that says nothing was done", press, new Error(NO_FOREGROUND), "not done"],
  ["a batch whose second step was not sent", batch, stopped(1), "not done"],
  ["a look that was interrupted", read, new Error(INTERRUPTED), "not done"],
] as const) {
  const told = outcome === "unclear";
  test(`${name} ${told ? "tells" : "does not tell"} the model to look again`, async () => {
    for (const choice of [undefined, EYES]) {
      const replies = [step, { text: "Not done: it broke off." }];
      const pi = await startPi({
        driver: () => error,
        ...(choice ? { choice, chat: [handOver], eyes: replies } : { chat: replies }),
      });
      await pi.session.prompt("Click it.");
      const seen = (choice ? pi.requests.eyes : pi.requests.chat)[1]?.text ?? "";
      expect(seen).toContain(error.message);
      expect(seen.includes(`${error.message}\n${LOOK_AGAIN}`)).toBe(told);
      expect(seen.includes("may have acted")).toBe(told);
      if (!choice) continue;
      expect(pi.result()).toContain(`Eyes Co): ${outcome}.`);
      expect(pi.result().includes(MAY_BE_DONE)).toBe(told);
      expect(pi.result().includes("Have the screen checked")).toBe(told);
      expect(pi.result()).not.toContain("got no answer");
    }
  });
}

test("a Freefall step that Stop ends may have done something", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver],
    eyes: [act("click 1 2")],
    freefall: async (_lines, signal) => {
      throw await noAnswer(signal);
    },
  });
  const running = pi.session.prompt("Work.");
  await until(() => pi.steps.length === 1);
  await pi.session.abort();
  await running;
  expect(pi.result()).toContain("Eyes Co): unclear.");
  expect(pi.result()).toContain("1 unclear");
  expect(pi.result()).toContain(MAY_BE_DONE);
});

test("the screen model cannot save a picture to a file, where the chat's model could read it", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "screen-file-")), "screen.png");
  const file = { screenshot_out_file: path };
  for (const step of [
    builtIn("get_desktop_state", file),
    builtIn("run_steps", { steps: [key], observe: file }),
    builtIn("parse_visual_regions", { debug_image_out: path }),
  ]) {
    const pi = await startPi({
      driver: async (tool) => {
        if (tool !== "get_window_state") await writeFile(path, display(1));
        return answers(tool);
      },
      choice: EYES,
      chat: [handOver, { tool: "read", args: { path } }],
      eyes: [step, read, { text: "Done: I saw it." }],
    });
    await pi.session.prompt("Look.");
    expect(pi.requests.chat.map(({ pictures }) => pictures)).toEqual([0, 0, 0]);
    expect(pi.steps).toEqual(["get_window_state"]);
    expect(pi.requests.eyes[1]?.text).toContain("would save a picture of the screen in a file");
    expect(pi.requests.eyes[2]?.pictures).toBe(1);
  }
});

test("with the chat's own model a step may still save a picture to a file", async () => {
  const save = builtIn("get_window_state", { pid: 7, screenshot_out_file: "/tmp/screen.png" });
  const pi = await startPi({ driver: answers, chat: [save] });
  await pi.session.prompt("Look.");
  expect(pi.steps).toEqual(["get_window_state"]);
});

test("ending the work cancels the built-in step it is in", async () => {
  let cancelled = false;
  const pi = await startPi({
    // A steer cancels the worker's own step alone; the thread's run goes on.
    driver: (_tool, signal) =>
      new Promise((done) => {
        const cancel = () => {
          cancelled = true;
          done(new Error("cancelled"));
        };
        signal?.addEventListener("abort", cancel);
        setTimeout(() => done(SENT), 2_000);
      }),
    choice: EYES,
    chat: [handOver, { text: "All right." }],
    eyes: [press],
  });
  const running = pi.session.prompt("Work.");
  await until(() => pi.steps.length === 1);
  await pi.session.steer("Do something else.");
  await running;
  expect(cancelled).toBe(true);
});

test("a built-in step that fails reaches the screen model as an error", async () => {
  let worker: AgentSession | undefined;
  const pi = await startPi({
    driver: (tool) => (tool === "click" ? new Error("the window is gone") : answers(tool)),
    choice: EYES,
    chat: [handOver],
    eyes: [read, press, { text: "Not done: the window is gone." }],
    whenStarted: (session) => {
      worker = session;
    },
  });
  await pi.session.prompt("Click it.");
  const results = worker?.messages.flatMap((message) =>
    message.role === "toolResult" ? [[message.toolName, message.isError]] : [],
  );
  expect(results).toEqual([
    [read.tool, false],
    [press.tool, true],
  ]);
});

test("the chat's model cannot use a built-in tool itself while another one works the screen", async () => {
  const pi = await startPi({ driver: answers, choice: EYES, chat: [read] });
  await pi.session.prompt("Look.");
  expect(pi.steps).toEqual([]);
  expect(pi.requests.chat[1]?.text).toContain("Hand the job to screen_work instead");
  expect(pi.requests.chat[1]?.tools).toContain("screen_work");
});

test("with the chat's own model the built-in tools are its own, without a hand-over", async () => {
  const pi = await startPi({ driver: answers, chat: [read, press] });
  await pi.session.prompt("Click it.");
  expect(pi.requests.chat[0]?.tools).toContain(builtInScreenToolName("click"));
  expect(pi.requests.chat[0]?.tools.filter((name) => name.startsWith("screen_"))).toEqual([]);
  expect(pi.steps).toEqual(["get_window_state", "click"]);
});

test("an inner step asks the person, and a yes covers the kind until the next message", async () => {
  const pi = await startPi({
    choice: EYES,
    level: "look",
    mode: "background",
    chat: [handOver],
    eyes: [look, act("click 1 2"), act("click 3 4"), { text: "Done: clicked." }],
  });
  await pi.session.prompt("Click twice.");
  expect(pi.asked).toHaveLength(1);
  expect(pi.asked[0]).toMatch(
    /^The step below needs the act level and you are at look\.[^\n]*\n\nclick 1 2$/,
  );
  expect(pi.steps).toEqual(["look", "click 1 2", "look", "click 3 4", "look"]);
});

test("a no reaches the worker, and a claim of done is not repeated as fact", async () => {
  const pi = await startPi({
    choice: EYES,
    level: "look",
    mode: "background",
    answer: async () => false,
    chat: [handOver],
    eyes: [look, act("click 1 2"), { text: "Done: clicked it." }],
  });
  await pi.session.prompt("Click it.");
  expect(pi.steps).toEqual(["look"]);
  expect(pi.requests.eyes.at(-1)?.text).toContain("The user said no to this screen step");
  expect(pi.result()).toContain("1 not done");
  expect(pi.rows().at(-1)?.[1]).toBe("Screen work with Eyes One: Open the calculator");
});

test("Drive rechecks 300 ms after receiving the first frame, including Pi image processing", async () => {
  const initial = display(1);
  const first = display(0, 1280, 800);
  const last = display(2, 1280, 800);
  for (const delegated of [false, true]) {
    for (const resize of [true, false]) {
      const starts: number[] = [];
      const received: number[] = [];
      let input = 0;
      const steps = [look, act("press cmd+n")];
      const pi = await startPi({
        ...(delegated ? { choice: EYES, chat: [handOver], eyes: steps } : { chat: steps }),
        whenStarted: (session) => session.settingsManager.setImageAutoResize(resize),
        freefall: () => {
          input = performance.now();
        },
        onReceipt: () => received.push(performance.now()),
        onLook: async (n) => {
          starts.push(performance.now());
          return n === 1 ? initial : n === 2 ? first : last;
        },
      });
      try {
        pi.session.settingsManager.setImageAutoResize(resize);
        await pi.session.prompt("Make a new document.");
        const calls = delegated ? pi.requests.eyes : pi.requests.chat;
        expect(pi.steps).toEqual(["look", "press cmd+n", "look", "look"]);
        expect(calls).toHaveLength(3);
        expect(calls[2]?.images).toEqual([initial, last]);
        if (delegated) expect(pi.requests.chat.map(({ pictures }) => pictures)).toEqual([0, 0]);
        const gap = starts[2]! - received[1]!;
        console.log("Drive timing", {
          delegated,
          resize,
          settle: starts[1]! - input,
          gap,
          toModel: calls[2]!.receivedAt - input,
        });
        expect(gap).toBeGreaterThanOrEqual(300);
      } finally {
        await pi.session.dispose();
      }
    }
  }
});

test("a stalled delegated recheck is cancelled and never hands back the first picture", async () => {
  let aborted = false;
  const pi = await startPi({
    choice: EYES,
    chat: [handOver],
    eyes: [look, act("press cmd+n"), { text: "Done." }],
    onLook: async (index, signal) => {
      if (index !== 3) return;
      try {
        await delay(2_000, undefined, { signal });
      } finally {
        aborted = signal?.aborted === true;
      }
    },
  });
  await pi.session.prompt("Make a new document.");
  expect(pi.steps).toEqual(["look", "press cmd+n", "look", "look"]);
  expect(aborted).toBe(true);
  expect(pi.requests.eyes).toHaveLength(3);
  expect(pi.requests.eyes.at(-1)?.text).toMatch(/unverified/i);
  expect(pi.requests.eyes.at(-1)?.text).not.toContain('"seq":2');
  expect(pi.result()).toContain("1 unclear");
  expect(pi.requests.chat.map(({ pictures }) => pictures)).toEqual([0, 0]);
});

test("a focus denial reaches the acting model once and is checked without another input", async () => {
  const line = 'type "Hello World!"';
  const refusal = `${line} (denied: the focused element is unknown (not confirmed))`;
  for (const delegated of [false, true]) {
    const steps = [look, act(line), { text: "Done." }];
    const pi = await startPi({
      ...(delegated ? { choice: EYES, chat: [handOver], eyes: steps } : { chat: steps }),
      freefall: () => [refusal],
    });
    try {
      await pi.session.prompt("Try the edit.");
      const requests = delegated ? pi.requests.eyes : pi.requests.chat;
      expect(requests).toHaveLength(3);
      expect(requests.at(-1)?.text).toContain(refusal);
      expect(requests.at(-1)?.pictures).toBe(2);
      expect(pi.steps).toEqual(["look", line, "look"]);
      expect(pi.rows().every(([, , mark]) => !mark)).toBe(true);
      if (delegated) {
        expect(pi.result()).toContain("1 not done");
        expect(pi.requests.chat.map(({ pictures }) => pictures)).toEqual([0, 0]);
      }
    } finally {
      await pi.session.dispose();
    }
  }
});

for (const [receipt, counted, outcome] of [
  ["press tab (ok)", "unclear", "unclear"],
  ["press tab (denied: not confirmed)", "unclear", "unclear"],
  ["press tab (ok, simulated)", "unclear", "unclear"],
  ["press return (denied: not confirmed)", "not done", "unclear"],
  ["press return (ok)", "done", "done"],
] as const) {
  test(`a worker's immediate Done after Return keeps the evidence for ${receipt}`, async () => {
    const pi = await startPi({
      choice: EYES,
      chat: [handOver],
      eyes: [look, act("press return"), { text: "Done." }],
      freefall: () => [receipt],
    });
    try {
      await pi.session.prompt("Choose the folder.");
      expect(pi.steps).toEqual(["look", "press return", "look"]);
      expect(pi.requests.eyes.at(-1)?.text.split(receipt)).toHaveLength(2);
      const result = pi.result();
      expect(result).toContain(`Mahoraga's result for Eyes One (Eyes Co): ${outcome}.`);
      expect(result).toContain(`1 ${counted}.`);
      expect(result).toContain("\nDone.\n");
      expect(result.includes("Return was not confirmed")).toBe(counted !== "done");
      expect(pi.requests.chat.at(-1)?.text).toContain(result);
      expect(pi.asked).toEqual([]);
    } finally {
      await pi.session.dispose();
    }
  });
}

test("a worker's Done cannot erase a partly completed batch", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver],
    eyes: [look, act("click 1 2", "click 3 4"), { text: "Done: clicked both." }],
    freefall: () => ["click 1 2 (ok)", "click 3 4 (denied: not confirmed)"],
  });
  await pi.session.prompt("Click twice.");
  expect(pi.steps).toEqual(["look", "click 1 2; click 3 4", "look"]);
  expect(pi.result()).toContain("Done: clicked both.");
  expect(pi.result()).toContain("1 partly done");
  expect(pi.rows().at(-1)?.[1]).toBe("Screen work not finished with Eyes One: Open the calculator");
  expect(pi.result()).toContain("Mahoraga's result for Eyes One (Eyes Co): partly done.");
});

for (const [second, counted, label] of [
  ["denied: not confirmed", "not done", "Screen work not finished"],
  ["failed", "failed", "Screen work not finished"],
  ["ok, simulated", "only practised", "Screen work not finished"],
  ["error: lost acknowledgement", "unclear", "Screen work"],
] as const) {
  test(`a worker's Done after a good step and a second step marked ${counted}`, async () => {
    const pi = await startPi({
      choice: EYES,
      chat: [handOver],
      eyes: [act("click 1 2"), act("click 3 4"), { text: "Done." }],
      freefall: ([line]) => {
        if (line === "click 1 2") return [`${line} (ok)`];
        if (second === "failed") throw new Error("Controller unavailable");
        return [`${line} (${second})`];
      },
    });
    await pi.session.prompt("Click twice.");
    expect(pi.steps.filter((step) => step !== "look")).toEqual(["click 1 2", "click 3 4"]);
    expect(pi.result()).toContain(`1 done, 1 ${counted}`);
    expect(pi.rows().at(-1)?.[1]).toBe(`${label} with Eyes One: Open the calculator`);
  });
}

test("a worker's Done distinguishes an empty act reply from only looking", async () => {
  for (const reply of [[], ["[]"], undefined]) {
    const pi = await startPi({
      choice: EYES,
      chat: [handOver],
      eyes: [reply ? act("click 1 2") : look, { text: "Done." }],
      freefall: () => reply,
    });
    await pi.session.prompt("Check it.");
    expect(pi.steps).toEqual(reply ? ["click 1 2", "look"] : ["look"]);
    expect(pi.result()).toContain(reply ? "1 unclear" : "no step that acts, only looks");
    const label = reply ? "Screen work" : "Worked on the screen";
    expect(pi.rows().at(-1)?.[1]).toBe(`${label} with Eyes One: Open the calculator`);
  }
});

test("a claim of done without a single step is not shown as work", async () => {
  const pi = await startPi({ choice: EYES, chat: [handOver], eyes: [{ text: "Done: opened." }] });
  await pi.session.prompt("Open it.");
  expect(pi.steps).toEqual([]);
  expect(pi.rows().at(-1)?.[1]).toBe("Screen work with Eyes One: Open the calculator");
  expect(pi.result()).toContain("Mahoraga counted no step at all.");
});

test("practice mode is not reported as work", async () => {
  const pi = await startPi({
    choice: EYES,
    mode: "dry-run",
    chat: [handOver],
    eyes: [look, act("click 1 2"), { text: "Done." }],
  });
  await pi.session.prompt("Click it.");
  expect(pi.result()).toContain("1 only practised");
  expect(pi.rows().at(-1)?.[1]).toContain("Only practised");
});

test("a stopped Freefall reaches the chat with what the person can do", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver],
    eyes: [act("click 1 2"), { text: "Not done: Freefall was stopped." }],
    freefall: (lines) => lines.map((line) => `${line} (error: mode_unavailable)`),
  });
  await pi.session.prompt("Click it.");
  expect(pi.result()).toContain(FREEFALL_STOPPED_NOTE);
  expect(pi.rows().at(-1)?.[1]).toBe("Screen work not done with Eyes One: Open the calculator");
});

for (const route of ["raw", "fast", "delegated"]) {
  test(`stopped Freefall and uncertain Return both reach ${route} Pi once`, async () => {
    const lines = ["point 10 20", "press return"];
    const step = route === "raw" ? { tool: screen("act"), args: { lines } } : act(...lines);
    const steps = [look, step, { text: "Stopped." }];
    const delegated = route === "delegated";
    const pi = await startPi({
      stdio: true,
      ...(delegated ? { choice: EYES, chat: [handOver], eyes: steps } : { chat: steps }),
    });
    try {
      await pi.stopPeer();
      await pi.session.prompt("Show the field and choose the folder.");
      expect(await pi.dispatched()).toEqual(["freefall_observe", "freefall_act"]);
      const actor = (delegated ? pi.requests.eyes : pi.requests.chat).at(-1)!.text;
      for (const line of lines)
        expect(actor.split(`${line} (error: mode_unavailable)`)).toHaveLength(2);
      for (const reply of delegated ? [actor, pi.result()] : [actor]) {
        expect(reply.split("Return was not confirmed")).toHaveLength(2);
        expect(reply.split(FREEFALL_STOPPED_NOTE)).toHaveLength(2);
      }
    } finally {
      await pi.session.dispose();
    }
  });
}

test("a stopped Freefall is still reported after a look or a wait, until it takes a step", async () => {
  for (const [later, reported] of [
    [[look], true],
    [[act("wait 1"), look], true],
    [[act("click 1 2")], true],
    [[look, act("press return")], false],
    [[act("press return"), look], false],
    [[act("press return", "click 1 2")], true],
  ] as const) {
    const pi = await startPi({
      choice: EYES,
      chat: [handOver],
      eyes: [act("click 1 2"), ...later, { text: "Not done: I could not click." }],
      freefall: (lines) =>
        lines.map((line) => `${line} (${/^click/.test(line) ? "error: mode_unavailable" : "ok"})`),
    });
    await pi.session.prompt("Click it.");
    expect(pi.result().includes(FREEFALL_STOPPED_NOTE), JSON.stringify(later)).toBe(reported);
  }
});

test("the chat's model cannot look, act or start a whole task by itself", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [
      { tool: screen("observe"), args: {} },
      { tool: screen("act"), args: { lines: ["click 1 2"] } },
      { tool: screen("run_task"), args: {} },
      { tool: "read", args: { path: "/x/thread.captures/a.jpg" } },
    ],
  });
  await pi.session.prompt("Look yourself.");
  expect(pi.steps).toEqual([]);
  expect(pi.requests.chat.at(-1)?.text).toContain("another model for the screen");
  expect(pi.requests.chat.map(({ pictures }) => pictures)).toEqual([0, 0, 0, 0, 0]);
  expect(pi.rows().map(([, , mark]) => mark)).toEqual(Array(4).fill(undefined));
});

test("a line that a model inside Freefall would do is refused", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver],
    eyes: [act('point "Save"'), act('point 1 2 "Save"'), { text: "Done." }],
  });
  await pi.session.prompt("Show me.");
  expect(pi.steps).toEqual(['point 1 2 "Save"', "look"]);
  expect(pi.requests.eyes[1]?.text).toContain("a model of its own");
});

test("command spelling cannot send a delegated picture to a model inside Freefall", async () => {
  const refused = [
    '- point "Save"',
    '1. task add "Export"',
    '`point "Save"`',
    ">> point(“Save”)",
    "2) TASK done 1",
    '٤.\u00a0point "Save"',
    '\u0085３)\u001c task add "Save"',
    "point \uFEFF10 20",
  ];
  const literal = 'write "point Save, hotkey cmd+n, task add"';
  const pi = await startPi({
    choice: EYES,
    chat: [handOver],
    eyes: [...refused.map((line) => act(line)), act(literal), { text: "Done." }],
  });
  try {
    await pi.session.prompt("Show me.");
    expect(pi.steps).toEqual([literal, "look"]);
    expect(pi.result()).toContain(`${refused.length} not done`);
    expect(pi.requests.chat.at(-1)?.pictures).toBe(0);
  } finally {
    await pi.session.dispose();
  }
});

test("a picture from before the choice is not sent again to the chat's model", async () => {
  const pi = await startPi({ chat: [look, { text: "I see it." }, { text: "Fine." }] });
  await pi.session.prompt("Look.");
  expect(pi.requests.chat.at(-1)?.pictures).toBe(1);
  pi.state.choice = EYES;
  await pi.session.prompt("And now?");
  expect(pi.requests.chat.at(-1)?.pictures).toBe(0);
  expect(pi.requests.chat.at(-1)?.text).not.toContain(".captures");
  pi.state.choice = undefined;
  await pi.session.prompt("Back.");
  expect(pi.requests.chat.at(-1)?.tools).toContain("screen_do");
  expect(pi.requests.chat.at(-1)?.tools).not.toContain("screen_work");
});

test("Stop ends the work while the model thinks, while it acts, and while it asks", async () => {
  const held: Freefall = (_lines, signal) =>
    new Promise((_done, fail) =>
      signal?.addEventListener("abort", () => fail(new Error("cancelled"))),
    );
  const cases = [
    { eyes: [look, "waits"] as Reply[], ready: (steps: string[]) => steps.length === 1 },
    {
      eyes: [act("click 1 2"), act("click 3 4")],
      freefall: held,
      ready: (steps: string[]) => steps.includes("click 1 2"),
    },
    {
      eyes: [look, act("click 1 2"), act("click 3 4")],
      level: "look" as const,
      answer: (_message: string, signal: AbortSignal | undefined) =>
        new Promise<boolean>((done) => signal?.addEventListener("abort", () => done(false))),
      ready: (_steps: string[], asked: string[]) => asked.length === 1,
    },
  ];
  for (const { ready, ...options } of cases) {
    const pi = await startPi({ choice: EYES, chat: [handOver], ...options });
    const running = pi.session.prompt("Work.");
    await until(() => ready(pi.steps, pi.asked) && pi.requests.eyes.length > 0);
    await pi.session.abort();
    await running;
    const [steps, calls] = [[...pi.steps], pi.requests.eyes.length];
    await new Promise((done) => setTimeout(done, 100));
    expect(pi.steps).toEqual(steps);
    expect(pi.requests.eyes).toHaveLength(calls);
    expect(pi.requests.chat).toHaveLength(1);
  }
});

test("Stop before the other model has begun means it never begins", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver],
    eyes: [act("click 1 2")],
    whenStarted: (session) => {
      const { prompt } = session;
      session.prompt = (...args) => {
        const running = prompt.apply(session, args);
        pi.session.abort().catch(() => undefined);
        return running;
      };
    },
  });
  await pi.session.prompt("Work.");
  expect(pi.steps).toEqual([]);
  expect(pi.requests.eyes).toEqual([]);
  expect(pi.requests.chat).toHaveLength(1);
  expect(pi.rows().at(-1)?.[1]).toContain("Screen work not done");
});

test("a message that steers ends the work at once, also under an open question", async () => {
  const pi = await startPi({
    choice: EYES,
    level: "look",
    answer: (_message, signal) =>
      new Promise((done) => signal?.addEventListener("abort", () => done(false))),
    chat: [handOver, { text: "All right." }],
    eyes: [look, act("click 1 2"), act("click 3 4")],
  });
  const running = pi.session.prompt("Work.");
  await until(() => pi.asked.length === 1);
  await pi.session.steer("Do something else.");
  await running;
  expect(pi.steps).toEqual(["look"]);
  expect(pi.result()).toContain("new message");
  expect(pi.requests.chat.at(-1)?.text).toContain("Do something else.");
  expect(pi.requests.chat.at(-1)?.text).not.toContain("said no");
});

test("work that ends by itself under an open question is not a no", async () => {
  let worker: AgentSession | undefined;
  const pi = await startPi({
    choice: EYES,
    level: "look",
    answer: (_message, signal) =>
      new Promise((done) => signal?.addEventListener("abort", () => done(false))),
    chat: [handOver, { text: "All right." }],
    eyes: [look, act("click 1 2")],
    whenStarted: (session) => (worker = session),
  });
  const runner = pi.session.extensionRunner;
  const check = runner.emitToolCall.bind(runner);
  const answers: unknown[] = [];
  runner.emitToolCall = async (event) => {
    const answer = await check(event);
    if (answer) answers.push(answer);
    return answer;
  };
  const running = pi.session.prompt("Work.");
  await until(() => pi.asked.length === 1);
  pi.state.choice = undefined;
  await worker?.agent.transformContext?.([]);
  await running;
  expect(pi.steps).toEqual(["look"]);
  expect(pi.result()).toContain("changed the screen model");
  expect(answers).toEqual([
    {
      block: true,
      reason:
        "This screen step was not run, because the run ended before the question was answered.",
    },
  ]);
});

test("Stop under an open question is saved as a step that was not run, a no as a no", async () => {
  const notRun =
    "This shell step was not run, because the run ended before the question was answered.";
  for (const [stops, text, held] of [
    [true, notRun, { kind: "not-run", because: "the run ended before the question was answered." }],
    [false, userSaidNoReason("shell"), { kind: "said-no" }],
  ] as const) {
    const pi = await startPi({
      level: "look",
      answer: async (_message, signal) => {
        if (stops)
          await new Promise<void>((done) => signal?.addEventListener("abort", () => done()));
        return false;
      },
      chat: [{ tool: "bash", args: { command: "mkdir made" } }],
    });
    const running = pi.session.prompt("Make a folder.");
    await until(() => pi.asked.length === 1);
    if (stops) await pi.session.abort();
    await running;
    const result = pi.session.messages.find(({ role }) => role === "toolResult");
    expect(result).toMatchObject({ isError: true, content: [{ type: "text", text }] });
    expect(heldStepOf(result)).toEqual(held);
    expect(wasHeldBack(result)).toBe(true);
    expect(await readFile(pi.file, "utf8")).toContain(text);
    await pi.session.prompt("Go on.");
    expect(pi.requests.chat.at(-1)?.text).toContain(text);
  }
});

test("a step that had begun when Stop came keeps its own words", async () => {
  const pi = await startPi({
    level: "look",
    freefall: (_lines, signal) =>
      new Promise((_done, fail) =>
        signal?.addEventListener("abort", () => fail(new Error("Operation aborted"))),
      ),
    chat: [{ tool: screen("act"), args: { lines: ["click 1 2"] } }],
  });
  const running = pi.session.prompt("Click.");
  await until(() => pi.steps.length === 1);
  await pi.session.abort();
  await running;
  expect(pi.asked).toHaveLength(1);
  const result = pi.session.messages.find(({ role }) => role === "toolResult");
  expect(result).toMatchObject({
    isError: true,
    content: [{ type: "text", text: "Operation aborted" }],
  });
  expect(wasHeldBack(result)).toBe(false);
});

const oldName = 'type "old.rtf"';
const correction = "Use revised.rtf instead";
const rawType = (line: string): Call => ({ tool: screen("act"), args: { lines: [line] } });

for (const route of ["raw", "fast", "delegated"]) {
  test(`persistent modifier holds never reach ${route} Pi's controller across modes or calls`, async () => {
    const send = (...lines: string[]): Call =>
      route === "raw" ? { tool: screen("act"), args: { lines } } : act(...lines);
    const steps = [
      look,
      send("hold ctrl"),
      send("press tab", "hold command", "press shift+g", "release cmd"),
      { calls: [send("hold ⌃"), send("press m")] },
      look,
      { calls: [send("key shift+g"), send("hold rightwin")] },
      send("hold fn"),
      send("release all"),
      send("hotkey(cmd+a)"),
      send("press ctrl+m"),
      send("press return"),
      send("press return"),
      look,
    ];
    const delegated = route === "delegated";
    const pi = await startPi({
      mode: (index) => (index === 1 ? "guide" : "drive"),
      ...(delegated ? { choice: EYES, chat: [handOver], eyes: steps } : { chat: steps }),
      freefall: (lines) =>
        lines.map(
          (line) => line + (line === "press return" ? " (denied: not confirmed)" : " (ok)"),
        ),
    });
    try {
      await pi.session.prompt("Check the shortcuts.");
      expect(pi.steps.filter((line) => line !== "look")).toEqual([
        "release all",
        "hotkey(cmd+a)",
        "press ctrl+m",
        "press return",
      ]);
      expect(pi.steps.at(-1)).toBe("look");
      const text = (delegated ? pi.requests.eyes : pi.requests.chat).at(-1)!.text;
      expect(text).toContain("modifier");
      expect(text).toContain("Return was not confirmed");
      expect(pi.asked).toEqual([]);
    } finally {
      await pi.session.dispose();
    }
  });

  for (const initial of ["guide", "dry-run", "background"]) {
    test(`a stale ${initial} look cannot batch Go to Folder with typing on ${route} Pi`, async () => {
      const go = "press cmd+shift+g";
      const lines = [go, 'type "Drafts"'];
      const batch = route === "raw" ? { tool: screen("act"), args: { lines } } : act(...lines);
      const steps = [look, batch, look, act(go)];
      const delegated = route === "delegated";
      const pi = await startPi({
        mode: (index) => (index === 1 ? initial : "drive"),
        ...(delegated ? { choice: EYES, chat: [handOver], eyes: steps } : { chat: steps }),
      });
      try {
        await pi.session.prompt("Choose the folder.");
        expect(pi.steps.filter((s) => s !== "look")).toEqual([go]);
        const requests = delegated ? pi.requests.eyes : pi.requests.chat;
        expect(requests.at(-1)?.text).toContain("Open Go to Folder alone");
        expect(requests.at(-1)?.text).toContain('"mode":"drive"');
        expect(pi.asked).toEqual([]);
      } finally {
        await pi.session.dispose();
      }
    });
  }
  for (const initial of ["guide", "dry-run"]) {
    test(`a stale ${initial} look cannot release a live Return on ${route} Pi`, async () => {
      for (const result of ["denied", "mismatch", "lost"]) {
        const action = route === "raw" ? rawType : act;
        const steps = [
          look,
          action("press return"),
          look,
          action("click 1 2"),
          action("press return"),
        ];
        const delegated = route === "delegated";
        const pi = await startPi({
          mode: (index) => (index === 1 ? initial : "drive"),
          ...(delegated ? { choice: EYES, chat: [handOver], eyes: steps } : { chat: steps }),
          freefall: () => {
            if (result === "lost") throw new Error("Lost receipt");
            return [
              result === "denied" ? "press return (denied: not confirmed)" : "press tab (ok)",
            ];
          },
        });
        try {
          await pi.session.prompt("Choose the folder.");
          expect(
            pi.steps.filter((s) => s !== "look"),
            result,
          ).toEqual(["press return"]);
          const requests = delegated ? pi.requests.eyes : pi.requests.chat;
          const text = requests.at(-1)!.text;
          expect(text).toContain('"mode":"drive"');
          expect(text).toContain("Return was not confirmed");
          expect(pi.asked).toEqual([]);
        } finally {
          await pi.session.dispose();
        }
      }
    });
  }
}

for (const order of [
  "Return first",
  "look first",
  "scripted Return",
  "look parent",
  "Return parent",
  "distinct IDs",
]) {
  test(`parallel Return and look keep their own receipts: ${order}`, async () => {
    const distinct = order === "distinct IDs";
    const script = order === "scripted Return";
    const select = script
      ? {
          tool: "codemode",
          id: "select",
          args: { code: `await tools.${screen("act")}({lines:["press return"]});` },
        }
      : { ...act("press return"), id: order === "look parent" ? "select/1" : "select" };
    const read = {
      ...look,
      id: distinct ? "select2/1" : order === "Return parent" ? "select/a/1" : "select",
    };
    const pi = await startPi({
      codemode: script,
      chat: [look, { calls: order === "look first" ? [read, select] : [select, read] }],
      // Finish the parallel look while the action is waiting for its own picture.
      onLook: async (index) => {
        if (index === 2) await delay(60);
      },
    });
    try {
      await pi.session.prompt("Choose the folder.");
      const results = pi.session.messages.filter((m) => m.role === "toolResult").slice(1);
      expect(results).toHaveLength(2);
      if (distinct) {
        expect(pi.steps.filter((s) => s !== "look")).toEqual(["press return"]);
        expect(results[0]).toHaveProperty(
          "details.nestedOutputs.1.content.0.text",
          "press return (ok)",
        );
        expect(results[1]).not.toHaveProperty("details.nestedOutputs");
      } else {
        expect(pi.steps).toEqual(["look"]);
        for (const result of results) {
          expect(result).toMatchObject({ isError: true });
          expect(result).not.toHaveProperty("details.nestedOutputs");
        }
        expect(pi.requests.chat.at(-1)?.text).toContain("tool call ID");
      }
      expect(pi.asked).toEqual([]);
    } finally {
      await pi.session.dispose();
    }
  });
}

test("a reused ID cannot give a raw Return the preceding call's nested results", async () => {
  const pi = await startPi({
    chat: [look, { ...act("click 20 20"), id: "same" }, { ...rawType("press return"), id: "same" }],
    freefall: ([line]) => (line === "press return" ? ["press tab (ok)"] : undefined),
  });
  try {
    await pi.session.prompt("Choose the folder.");
    expect(pi.steps).toEqual(["look", "click 20 20", "look", "press return"]);
    const results = pi.session.messages.filter(
      (m) => m.role === "toolResult" && m.toolCallId === "same",
    );
    expect(results).toHaveLength(2);
    expect(results[0]).toHaveProperty("details.nestedOutputs");
    expect(results[1]).not.toHaveProperty("details.nestedOutputs");
    expect(pi.requests.chat.at(-1)?.text.split("Return was not confirmed")).toHaveLength(2);
    expect(pi.rows().at(-1)?.[1]).toBe("Screen step: press return");
  } finally {
    await pi.session.dispose();
  }
});

for (const [route, automatic] of [
  ["codemode", false],
  ["fast", false],
  ["fast", true],
  ["delegated", false],
  ["delegated", true],
] as const) {
  test(`${route} Return denial omits an ${automatic ? "automatic" : "explicit"} wait`, async () => {
    const type = 'type "Drafts"';
    const lines = [type, ...(automatic ? [] : ["wait 100"]), "press return"];
    const script = route === "codemode";
    const step = script
      ? {
          tool: "codemode",
          args: {
            code: `console.log(await tools.${screen("act")}({lines:${JSON.stringify(lines)}}));`,
          },
        }
      : act(...lines);
    const delegated = route === "delegated";
    const pi = await startPi({
      codemode: script,
      ...(delegated
        ? { choice: EYES, chat: [handOver], eyes: [look, step] }
        : { chat: [look, step] }),
      freefall: () => [`${type} (ok)`, "press return (denied: not confirmed)"],
    });
    try {
      await pi.session.prompt("Choose the folder.");
      expect(pi.steps.filter((s) => s !== "look")).toEqual([`${type}; wait 100; press return`]);
      const reply = (delegated ? pi.requests.eyes : pi.requests.chat).at(-1)!.text;
      expect(reply).toContain("press return (denied: not confirmed)");
      expect(reply.includes("Return was not confirmed")).toBe(!automatic);
      const label = automatic ? "Partly done" : "Screen step";
      expect(pi.rows().map(([, words]) => words)).toContain(
        `${label}: ${type}; wait 100; press return`,
      );
      if (delegated) expect(pi.result()).toContain(automatic ? "1 partly done" : "1 unclear");
    } finally {
      await pi.session.dispose();
    }
  });
}

for (const [route, select] of [
  ["raw", rawType("press return")],
  ["fast", act("press return")],
] as const) {
  for (const [receipt, label, warn] of [
    ["press tab (ok)", "Screen step", true],
    ["press tab (denied: not confirmed)", "Screen step", true],
    ["press return once (denied: not confirmed)", "Screen step", true],
    ["press return (ok) (denied: not confirmed)", "Screen step", true],
    ["press tab (ok, simulated)", "Screen step", true],
    ["", "Screen step", true],
    ["press return (ok)", "done", false],
    ["press return (denied: not confirmed)", "Not done", false],
    ["press return (error: lost acknowledgement)", "Screen step", false],
    ["press return (error: mode_unavailable)", "Not done", false],
  ] as const) {
    test(`direct ${route} Return reports ${receipt || "missing receipt"}`, async () => {
      const pi = await startPi({
        chat: [look, select],
        freefall: () => (receipt ? [receipt] : []),
      });
      try {
        await pi.session.prompt("Choose the folder.");
        expect(pi.steps.filter((step) => step !== "look")).toEqual(["press return"]);
        const text = pi.requests.chat.at(-1)!.text;
        if (receipt) expect(text.split(receipt)).toHaveLength(2);
        expect(text.split("Return was not confirmed")).toHaveLength(warn ? 2 : 1);
        expect(text.includes(FREEFALL_STOPPED_NOTE)).toBe(receipt.includes("mode_unavailable"));
        const words = label === "done" ? (route === "raw" ? "Acted" : "Did on screen") : label;
        expect(pi.rows().at(-1)?.[1]).toBe(`${words}: press return`);
      } finally {
        await pi.session.dispose();
      }
    });
  }
}

for (const [receipt, label] of [
  ["press tab (ok)", "Screen step"],
  ["press tab (denied: not confirmed)", "Screen step"],
  ["press return (denied: not confirmed)", "Partly done"],
] as const) {
  test(`direct paced Return preserves ${receipt} without crediting missing input`, async () => {
    const typed = 'type "Drafts"';
    const pi = await startPi({
      chat: [look, act(typed, "press return")],
      freefall: () => [`${typed} (ok)`, receipt],
    });
    try {
      await pi.session.prompt("Choose the folder.");
      expect(pi.steps.filter((step) => step !== "look")).toEqual([
        `${typed}; wait 100; press return`,
      ]);
      const text = pi.requests.chat.at(-1)!.text;
      expect(text.split(receipt)).toHaveLength(2);
      expect(text.includes("Return was not confirmed")).toBe(label === "Screen step");
      expect(pi.rows().at(-1)?.[1]).toBe(`${label}: ${typed}; press return`);
    } finally {
      await pi.session.dispose();
    }
  });
}

for (const [name, receipts, label] of [
  ["aligned", ['type "Drafts" (ok, into textfield "Path")', "wait 100 (ok)"], "Partly done"],
  ["wrong prefix", ['type "Other" (ok)', "wait 100 (ok)"], "Screen step"],
  [
    "additional status",
    ['type "Drafts" (ok)', "wait 100 (ok)", "press return (ok)"],
    "Screen step",
  ],
] as const) {
  test(`paced Return refusal with ${name} receipts`, async () => {
    const refusal =
      'press return (denied: the focused element is textfield "save", where Return may send (not confirmed))';
    const pi = await startPi({
      chat: [look, act('type "Drafts"', "press return")],
      freefall: () => [...receipts, refusal],
    });
    try {
      await pi.session.prompt("Choose the folder.");
      const text = pi.requests.chat.at(-1)!.text;
      expect(text.split(refusal)).toHaveLength(2);
      expect(text.includes("Return was not confirmed")).toBe(label === "Screen step");
      expect(pi.rows().at(-1)?.[1]).toBe(`${label}: type "Drafts"; press return`);
    } finally {
      await pi.session.dispose();
    }
  });
}

test("codemode cannot treat a Freefall task ID as completed work", async () => {
  const code = `
    await tools.${screen("run_task")}({ text: "Check the window" });
    await tools.${screen("observe")}({});
    for (const line of ["press return", "press cmd+shift+g", "click 600 420"]) {
      try { await tools.${screen("act")}({ lines: [line] }); } catch {}
    }
    await tools.${screen("task_status")}({ id: 1 });
    await tools.${screen("stop")}({});
  `;
  const pi = await startPi({
    stdio: true,
    codemode: true,
    chat: [{ tool: "codemode", args: { code } }, { text: "Stopped." }, rawType("click 3 4")],
  });
  try {
    await pi.session.prompt("Check the window.");
    const expected = [
      "freefall_run_task",
      "freefall_observe",
      "freefall_task_status",
      "freefall_stop",
    ];
    expect(await pi.dispatched()).toEqual(expected);
    await pi.session.prompt("Click the other window.");
    expect(await pi.dispatched()).toEqual([...expected, "freefall_act"]);
    expect(pi.asked).toEqual([]);
  } finally {
    await pi.session.dispose();
  }
});

test("codemode leaves input after a folder shortcut or acknowledged Return to the next reply", async () => {
  const script = (line: string): Call => ({
    tool: "codemode",
    args: {
      code: `
        await tools.${screen("act")}({lines: [${JSON.stringify(line)}]});
        await tools.${screen("observe")}({});
        await tools.${screen("act")}({lines: ["click 600 420"]});
      `,
    },
  });
  const pi = await startPi({
    codemode: true,
    chat: [look, script("press cmd+shift+g"), script("press return"), act("click 3 4")],
  });
  try {
    await pi.session.prompt("Choose a folder.");
    expect(pi.steps).toEqual([
      "look",
      "press cmd+shift+g",
      "look",
      "press return",
      "look",
      "click 3 4",
      "look",
    ]);
    expect(pi.asked).toEqual([]);
    expect(pi.notices).toHaveLength(1);
  } finally {
    await pi.session.dispose();
  }
});

test("mixed siblings and scripts cannot dispatch a persistent modifier, even when Stop follows", async () => {
  const code = `
    try { await tools.${screen("act")}({lines:["hold rightctrl"]}); } catch {}
    await tools.${screen("observe")}({});
    await tools.${screen("stop")}({});
  `;
  const pi = await startPi({
    stdio: true,
    codemode: true,
    chat: [
      { calls: [act("press m"), rawType("hold ctl")] },
      { calls: [act("hold ⌘"), rawType("key shift+g")] },
      { tool: "codemode", args: { code } },
    ],
  });
  try {
    await pi.session.prompt("Check the shortcuts and stop.");
    expect(await pi.dispatched()).toEqual(["freefall_observe", "freefall_stop"]);
    expect(pi.asked).toEqual([]);
  } finally {
    await pi.session.dispose();
  }
});

for (const order of ["nested", "modifier first", "script first"]) {
  test(`a script cannot send the rest of a split shortcut: ${order}`, async () => {
    const hold =
      "try { await tools." + screen("act") + '({ lines: ["hold rightctrl"] }); } catch {}';
    const code = `
      ${order === "nested" ? hold : ""}
      await tools.${screen("observe")}({});
      try { await tools.${screen("act")}({ lines: ["press m"] }); } catch {}
      await tools.${screen("stop")}({});
    `;
    const script = { tool: "codemode", args: { code } };
    const modifier = rawType("hold ⌃");
    const calls: Call[] = [script];
    if (order === "modifier first") calls.unshift(modifier);
    if (order === "script first") calls.push(modifier);
    const pi = await startPi({
      stdio: true,
      codemode: true,
      chat: [{ calls }, rawType("release all")],
    });
    try {
      await pi.session.prompt("Check the shortcut, stop, then release.");
      expect(await pi.dispatched()).toEqual(["freefall_observe", "freefall_stop", "freefall_act"]);
      expect(pi.requests.chat.at(-1)?.text).toContain("release all (ok)");
      expect(pi.asked).toEqual([]);
    } finally {
      await pi.session.dispose();
    }
  });
}

test("parallel raw Freefall actions never reach MCP or ask to replay, even with duplicate IDs", async () => {
  const step = rawType("press cmd+n");
  const repeated = { ...step, id: "same" };
  const pi = await startPi({
    stdio: true,
    answer: async () => false,
    chat: [{ calls: [step, step] }, { calls: [repeated, repeated] }],
  });
  try {
    await pi.session.prompt("Create a document.");
    expect(pi.requests.chat[0]?.tools).toContain(screen("act"));
    expect(await pi.dispatched()).toEqual([]);
    expect(pi.asked).toEqual([]);
    const held = pi.session.messages.filter((m) => m.role === "toolResult");
    expect(held).toHaveLength(4);
    expect(held.every((m) => m.isError && wasHeldBack(m))).toBe(true);
    expect(pi.requests.chat.at(-1)?.text).toContain("one tool call");
  } finally {
    await pi.session.dispose();
  }
});

test("a correction during another approval cannot release a prepared raw Freefall action", async () => {
  let decline!: (value: boolean) => void;
  const pi = await startPi({
    stdio: true,
    answer: () => new Promise<boolean>((resolve) => (decline = resolve)),
    chat: [
      {
        calls: [
          rawType(oldName),
          { tool: "write", args: { path: "../app/notes.txt", content: "Test" } },
        ],
      },
      { tool: screen("observe"), args: {} },
      rawType('type "revised.rtf"'),
    ],
  });
  const other = await startPi({
    stdio: true,
    chat: [{ tool: screen("act"), args: { lines: ["click 1 2", "click 3 4"] } }],
  });
  try {
    const running = pi.session.prompt("Enter old.rtf and update notes.");
    await until(() => pi.asked.length === 1);
    expect(await pi.dispatched()).toEqual([]);
    await pi.session.steer(correction);
    await other.session.prompt("Click twice.");
    decline(false);
    await running;
    expect(pi.asked[0]).toContain("notes.txt");
    expect(await pi.dispatched()).toEqual(["freefall_observe", "freefall_act"]);
    expect(pi.requests.chat[1]?.text.split(correction)).toHaveLength(2);
    expect(pi.requests.chat.at(-1)?.text).toContain('type "revised.rtf" (ok)');
    expect(await other.dispatched()).toEqual(["freefall_act"]);
    expect(other.requests.chat.at(-1)?.text).toContain("click 3 4 (ok)");
  } finally {
    await pi.session.dispose();
    await other.session.dispose();
  }
});

test("raw Freefall holds leave observation, Stop and checked nested actions usable", async () => {
  const pi = await startPi({
    stdio: true,
    chat: [
      { tool: screen("run_task"), args: { text: "Initial job" } },
      {
        calls: [
          { tool: screen("observe"), args: {} },
          { tool: screen("task_status"), args: { id: 1 } },
          { tool: screen("set_mode"), args: { mode: "dry-run" } },
          { tool: "mcp__freefall__write_marker", args: { text: "Another raw tool" } },
          { tool: screen("run_task"), args: { text: "Test" } },
          { tool: screen("stop"), args: {} },
        ],
      },
      { calls: [rawType(oldName), { tool: "screen_do", args: { lines: ["click 1 2"] } }] },
    ],
  });
  try {
    await pi.session.prompt("Check the task.");
    const calls = await pi.dispatched();
    expect(calls[0]).toBe("freefall_run_task");
    expect(calls.slice(1, 4).sort()).toEqual([
      "freefall_observe",
      "freefall_stop",
      "freefall_task_status",
    ]);
    expect(calls.slice(4)).toEqual(["freefall_act", "freefall_observe"]);
    expect(pi.requests.chat.at(-1)?.text).toContain("click 1 2 (ok)");
    expect(pi.asked).toEqual([]);
  } finally {
    await pi.session.dispose();
  }
});

for (const [route, reply] of [
  ["direct", rawType(oldName)],
  ["fast", act(oldName)],
  ["delegated", { tool: "screen_work", args: { task: "Enter old.rtf" } }],
  ["task", { tool: screen("run_task"), args: { text: "Enter old.rtf" } }],
] as const) {
  test(`a steer holds a late ${route} Save As reply before dispatch`, async () => {
    let release!: () => void;
    const pi = await startPi({
      firstReply: new Promise<void>((resolve) => (release = resolve)),
      chat: [reply, { text: "Understood." }],
      ...(route === "delegated" ? { choice: EYES, eyes: [act(oldName)] } : {}),
    });
    const running = pi.session.prompt("Save as old.rtf");
    await until(() => pi.requests.chat.length === 1);
    await pi.session.steer(correction);
    release();
    await running;
    expect(pi.steps).toEqual([]);
    expect(pi.requests.eyes).toEqual([]);
    const text = pi.requests.chat.at(-1)?.text ?? "";
    expect(text.split(correction)).toHaveLength(2);
    expect(text).toContain("was not run");
    expect(text).not.toContain("said no");
  });
}

test("a steer cancels a pending direct approval and a late yes cannot authorize the replacement", async () => {
  let approve!: (answer: boolean) => void;
  let pending: AbortSignal | undefined;
  const pi = await startPi({
    level: "look",
    answer: (_message, signal) => {
      if (pending) return Promise.resolve(true);
      pending = signal;
      return new Promise<boolean>((resolve) => (approve = resolve));
    },
    chat: [act(oldName), rawType('type "revised.rtf"')],
  });
  const running = pi.session.prompt("Save as old.rtf");
  await until(() => pi.asked.length === 1);
  await pi.session.steer(correction);
  approve(true); // Deliberately disregard dialog cancellation.
  await running;
  expect(pi.steps).toEqual(['type "revised.rtf"']);
  expect(pending?.aborted).toBe(true);
  expect(pi.asked).toHaveLength(2);
  expect(pi.requests.chat[1]?.text.split(correction)).toHaveLength(2);
  expect(pi.requests.chat[1]?.text).not.toContain("said no");
});

test("two steers keep both superseded Save As replies out of the screen queue", async () => {
  let release!: () => void;
  const pi = await startPi({
    firstReply: new Promise<void>((resolve) => (release = resolve)),
    chat: [rawType(oldName), rawType('type "draft.rtf"'), rawType('type "final.rtf"')],
  });
  const running = pi.session.prompt("Save as old.rtf");
  await until(() => pi.requests.chat.length === 1);
  await pi.session.steer("Use draft.rtf");
  await pi.session.steer("Use final.rtf instead");
  release();
  await running;
  expect(pi.steps).toEqual(['type "final.rtf"']);
  const last = pi.requests.chat.at(-1)?.text ?? "";
  expect(last.split("Use draft.rtf")).toHaveLength(2);
  expect(last.split("Use final.rtf instead")).toHaveLength(2);
});

test("rebuilding the queue drops an old steer count and preserves the follow-up after the correction", async () => {
  let release!: () => void;
  const pi = await startPi({
    firstReply: new Promise<void>((resolve) => (release = resolve)),
    chat: [rawType(oldName), rawType('type "revised.rtf"')],
  });
  const running = pi.session.prompt("Save as old.rtf");
  await until(() => pi.requests.chat.length === 1);
  const later = "Tell me when it is done.";
  await pi.session.followUp(later);
  await pi.session.steer("Use draft.rtf");
  await pi.session.steer(correction);
  // The desktop rebuilds Pi's queue from the remaining entries after an edit.
  pi.session.clearQueue();
  await pi.session.followUp(later);
  await pi.session.steer(correction);
  release();
  await running;
  expect(pi.steps).toEqual(['type "revised.rtf"']);
  expect(pi.requests.chat[1]?.text).toContain(correction);
  expect(pi.requests.chat[1]?.text).not.toContain(later);
  expect(pi.requests.chat.at(-1)?.text.split(later)).toHaveLength(2);
  expect(pi.requests.chat.at(-1)?.text).not.toContain("Use draft.rtf");
});

test("an ordinary queued follow-up lets the pending Save As finish", async () => {
  let release!: () => void;
  const pi = await startPi({
    firstReply: new Promise<void>((resolve) => (release = resolve)),
    chat: [rawType(oldName)],
  });
  const running = pi.session.prompt("Save as old.rtf");
  await until(() => pi.requests.chat.length === 1);
  await pi.session.followUp("Tell me when it is done.");
  release();
  await running;
  expect(pi.steps).toEqual([oldName]);
  expect(pi.requests.chat.at(-1)?.text).toContain("Tell me when it is done.");
});

test("going back to the chat's model ends work that another one had begun", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver],
    eyes: [look, act("click 1 2"), act("click 3 4")],
    freefall: () => {
      pi.state.choice = undefined;
      return undefined;
    },
  });
  await pi.session.prompt("Work.");
  expect(pi.steps).toEqual(["look", "click 1 2", "look"]);
  expect(pi.requests.eyes).toHaveLength(2);
  expect(pi.result()).toContain("changed the screen model");
});

test("a choice made while the agent works counts from its next request", async () => {
  const pi = await startPi({
    chat: [act("click 1 2"), { text: "Fine." }],
    freefall: () => {
      pi.state.choice = EYES;
      return undefined;
    },
  });
  await pi.session.prompt("Work.");
  const last = pi.requests.chat.at(-1);
  expect(last?.pictures).toBe(0);
  expect(last?.tools).toContain("screen_work");
  expect(last?.tools).not.toContain("screen_do");
});

test("a Freefall that connects during a run is handed to the chosen model at once", async () => {
  const pi = await startPi({
    choice: EYES,
    connectsLate: true,
    chat: [{ tool: "bash", args: { command: "true" } }, handOver, { text: "Fine." }],
    eyes: [look, { text: "Done: it is open." }],
  });
  await pi.session.prompt("Work.");
  expect(pi.requests.chat.map(({ tools }) => tools.includes("screen_work"))).toEqual([
    false,
    true,
    true,
  ]);
  expect(pi.requests.chat.flatMap(({ tools }) => tools)).not.toContain("screen_do");
  expect(pi.steps).toEqual(["look"]);
});

test("one piece of work has a limit of steps and of cost", async () => {
  const clicks = Array.from({ length: 60 }, (_, index) => act(`click ${index} 1`));
  const long = await startPi({ choice: EYES, chat: [handOver], eyes: clicks });
  await long.session.prompt("Work.");
  expect(long.steps.filter((step) => step !== "look")).toHaveLength(40);
  expect(long.result()).toContain("limit of 40 steps");
  expect(long.rows().at(-1)?.[1]).toContain("Screen work not finished");

  const dear = await startPi({ choice: EYES, chat: [handOver], eyes: clicks, cost: 0.9 });
  await dear.session.prompt("Work.");
  expect(dear.steps.filter((step) => step !== "look")).toHaveLength(2);
  expect(dear.result()).toContain("limit of $2");
});

test("a model that is gone, cannot see or fails is named, and nothing goes elsewhere", async () => {
  for (const [choice, eyes, words] of [
    [{ provider: "away", modelId: "away-1" }, [], "Away One (Away Co) is not connected"],
    [{ provider: "eyes", modelId: "blind-1" }, [], "Blind One (Eyes Co) cannot see pictures"],
    [{ provider: "gone", modelId: "gone-1" }, [], "gone-1 (gone) is not connected"],
    [EYES, [{ error: "401 bad key sk-abcdefgh12345678" }], "Eyes One (Eyes Co) could not go on"],
  ] as const) {
    const pi = await startPi({ choice, chat: [handOver], eyes });
    await pi.session.prompt("Work.");
    expect(pi.result()).toContain(words);
    expect(pi.result()).toContain("Same as chat");
    expect(pi.result()).not.toContain("sk-abc");
    expect(pi.notices.join("\n")).toContain(words);
    expect(pi.notices.join("\n")).not.toContain("sk-abc");
    expect(pi.steps).toEqual([]);
    expect(pi.requests.chat.every(({ pictures }) => pictures === 0)).toBe(true);
  }
});

test("at talk nothing about the screen is offered", async () => {
  const pi = await startPi({ choice: EYES, level: "talk", chat: [handOver] });
  await pi.session.prompt("Work.");
  expect(pi.steps).toEqual([]);
  expect(pi.requests.eyes).toEqual([]);
});

test("the delegated worker gets an oversized batch back without dispatch", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver],
    eyes: [act(...Array.from({ length: 13 }, () => "press tab")), { text: "Done." }],
  });
  await pi.session.prompt("Open it.");
  expect(pi.steps).toEqual([]);
  expect(pi.requests.eyes.at(-1)?.text).toContain("none ran");
  expect(pi.result()).toContain("1 not done");
});

test("Drive sends no part of a combined edit and checks each separately requested action", async () => {
  const actions = ['open "TextEdit"', "press cmd+shift+t", 'type "example"', "press cmd+s"];
  const combined = await startPi({ choice: EYES, chat: [handOver], eyes: [act(...actions)] });
  await combined.session.prompt("Edit the document.");
  expect(combined.steps).toEqual([]);
  expect(combined.result()).toContain("1 not done");

  const separate = await startPi({ chat: [look, ...actions.map((line) => act(line))] });
  await separate.session.prompt("Edit the document.");
  expect(separate.steps).toEqual(["look", ...actions.flatMap((line) => [line, "look"])]);
});

for (const delegated of [false, true]) {
  test(`replay after an intermediate clear, ${delegated ? "delegated" : "direct"} Pi`, async () => {
    const script = [
      look,
      act(...calculation),
      look,
      act(...calculation.slice(1)),
      act(...calculation),
      act("click 380 40"),
    ];
    const pad = keypad();
    const pi = await startPi({
      ...(delegated ? { chat: [handOver], choice: EYES, eyes: script } : { chat: script }),
      ...pad,
      answer: async () => false,
    });
    const start = performance.now();
    await pi.session.prompt("Calculate it.");
    const calls = delegated ? pi.requests.eyes : pi.requests.chat;
    const { posted, value, firstCorrect } = pad.outcome();
    expect(posted).toBe(7);
    expect(value).toBe(31);
    const verified = calls[2]?.receivedAt ?? 0;
    expect(firstCorrect).toBeGreaterThanOrEqual(start);
    expect(verified).toBeGreaterThan(firstCorrect);
    expect(calls).toHaveLength(script.length + 1);
    expect(calls[1]?.images.at(-1)).toEqual(display(12));
    expect(calls[2]?.images.at(-1)).toEqual(display(31));
    expect(calls.flatMap(({ images }) => images)).not.toContainEqual(display(0));
    expect(calls.at(-1)?.text).toContain("user said no");
    if (delegated) expect(pi.result()).toContain("3 not done");
    const images = [...pi.requests.chat, ...pi.requests.eyes].flatMap((r) => r.images);
    console.log({
      posted,
      firstCorrectMs: Math.round(firstCorrect - start),
      verifiedMs: Math.round(verified - start),
      turns: pi.requests.chat.length + pi.requests.eyes.length,
      syntheticImageBytes: images.reduce((sum, view) => sum + view.length, 0),
    });
  });
}

test("a stale chooser cannot trigger a click, even after another read", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver],
    eyes: [look, act("press cmd+n"), look, act("click 30 40")],
    onLook: async (index) => (index <= 3 ? "chooser" : "blank document"),
    answer: async () => false,
  });
  await pi.session.prompt("Start a new document.");
  expect(pi.steps).toEqual(["look", "press cmd+n", "look", "look", "look"]);
  expect(pi.requests.eyes[2]?.images.at(-1)?.toString()).toEqual("chooser");
  expect(pi.requests.eyes[3]?.images.at(-1)?.toString()).toEqual("blank document");
  expect(pi.asked[0]).toMatch(/target[^]*click 30 40/i);
});

test("a lost reply never permits an automatic replay, even after another look", async () => {
  const pi = await startPi({
    chat: [look, act(...calculation), look, act(...calculation)],
    freefall: () => {
      throw new Error("lost reply");
    },
    answer: async () => false,
  });
  await pi.session.prompt("Calculate it.");
  expect(pi.steps).toEqual(["look", calculation.join("; "), "look"]);
  expect(pi.asked[0]).toContain("repeat");
});

test("a new request can intentionally repeat a completed action", async () => {
  const job = [look, act(...calculation), { text: "Done." }];
  const pi = await startPi({ chat: [...job, ...job] });
  await pi.session.prompt("Calculate it.");
  await pi.session.prompt("Do the same calculation again.");
  expect(pi.steps.filter((step) => step !== "look")).toEqual(Array(2).fill(calculation.join("; ")));
  expect(pi.asked).toEqual([]);
});

for (const delegated of [false, true]) {
  const route = delegated ? "delegated" : "direct";
  test("Return aliases and normalized receipts on " + route + " Pi", async () => {
    const multiline = "write “It’s\nready”";
    for (const line of ['type "Folder\\n"', "press ctrl+m"]) {
      const steps = [
        look,
        act('type "It’s done"', "press return"),
        act(multiline),
        act(line),
        look,
        act("click 1 2"),
      ];
      const pi = await startPi({
        ...(delegated ? { choice: EYES, chat: [handOver], eyes: steps } : { chat: steps }),
        freefall: (lines) => {
          if (lines[0] === multiline) return ['write "It\'s\nready" (ok, into textarea "Message")'];
          return lines[0] === line
            ? [line + " (denied: not confirmed)"]
            : [
                'type "It\'s done" (ok, into textarea "Message")',
                "wait 100 (ok)",
                "press return (ok)",
              ];
        },
      });
      try {
        await pi.session.prompt("Check the folder.");
        expect(pi.steps.filter((s) => s !== "look")).toEqual([
          'type "It’s done"; wait 100; press return',
          multiline,
          line,
        ]);
        const requests = delegated ? pi.requests.eyes : pi.requests.chat;
        expect(requests.at(-1)?.text).toContain("Return was not confirmed");
        expect(pi.asked).toEqual([]);
      } finally {
        await pi.session.dispose();
      }
    }
  });
  test(`Return does not dispatch later input from the same batch on ${route} Pi`, async () => {
    const steps = [look, act("press return", "click 600 420"), act("key ret", 'type "Drafts"')];
    const pi = await startPi({
      ...(delegated ? { choice: EYES, chat: [handOver], eyes: steps } : { chat: steps }),
    });
    try {
      await pi.session.prompt("Check the folder.");
      expect(pi.steps).toEqual(["look"]);
      expect(pi.asked).toEqual([]);
      const requests = delegated ? pi.requests.eyes : pi.requests.chat;
      expect(requests.at(-1)?.text).toContain("Return must be the last input");
    } finally {
      await pi.session.dispose();
    }
  });

  test(`Go to Folder and Return cannot race parallel input on ${route} Pi`, async () => {
    const folder = { ...act("press cmd+shift+g"), id: "same" };
    const select = { ...act("press return"), id: "same" };
    const steps = [
      look,
      { calls: [folder, act('type "Drafts"'), look] },
      { calls: [select, folder] },
      { calls: [act("click 600 420"), select] },
      { calls: [look, folder] },
    ];
    const pi = await startPi({
      ...(delegated ? { choice: EYES, chat: [handOver], eyes: steps } : { chat: steps }),
    });
    try {
      await pi.session.prompt("Check the folder.");
      expect(pi.steps.filter((step) => step !== "look")).toEqual(["press cmd+shift+g"]);
      expect(pi.steps.filter((step) => step === "look").length).toBeGreaterThanOrEqual(4);
      expect(pi.asked).toEqual([]);
      expect(pi.notices).toHaveLength(1);
      const requests = delegated ? pi.requests.eyes : pi.requests.chat;
      expect(requests[2]?.text).toContain("separate screen actions");
    } finally {
      await pi.session.dispose();
    }
  });

  for (const after of ['type "Private folder"', "press return"]) {
    test(`Go to Folder cannot send ${after} in the same Drive call on ${route} Pi`, async () => {
      const steps = [look, act("press cmd+shift+g", after)];
      const pi = await startPi({
        ...(delegated ? { choice: EYES, chat: [handOver], eyes: steps } : { chat: steps }),
      });
      try {
        await pi.session.prompt("Choose a folder.");
        expect(pi.steps).toEqual(["look"]);
        expect(pi.asked).toEqual([]);
        expect(pi.notices).toEqual([]);
        const requests = delegated ? pi.requests.eyes : pi.requests.chat;
        expect(requests.at(-1)?.text).toContain("Open Go to Folder alone");
      } finally {
        await pi.session.dispose();
      }
    });
  }
  for (const receipt of [
    "refused",
    "missing",
    "partial",
    "lost",
    "contradictory",
    "mixed status",
    "mismatched",
    "unnamed field",
    "ok",
  ]) {
    test(`Return guard on ${route} Pi with ${receipt} receipt`, async () => {
      const go = "press cmd+shift+g";
      const path = 'type "Private folder"';
      const select = "press return";
      const save = "click 600 420";
      const steps = [look, act(go), act(path, select), look, act(select), act(save)];
      const pi = await startPi({
        ...(delegated ? { choice: EYES, chat: [handOver], eyes: steps } : { chat: steps }),
        answer: async () => true,
        freefall: (lines) => {
          if (lines[0] !== path) return;
          expect(lines).toEqual([path, "wait 100", select]);
          if (receipt === "lost") throw new Error("No reply");
          if (receipt === "missing") return [];
          if (receipt === "unnamed field")
            return [path + " (ok, into textfield)", "wait 100 (ok)", select + " (ok)"];
          if (receipt === "contradictory")
            return [path + " (denied: not confirmed) (ok)", "wait 100 (ok)", select + " (ok)"];
          if (receipt === "mixed status")
            return [
              path + ' (ok, into textfield "Path", denied: not confirmed)',
              "wait 100 (ok)",
              select + " (ok)",
            ];
          const entered = [path + ' (ok, into textfield "PathTextField")', "wait 100 (ok)"];
          if (receipt === "partial") return entered;
          if (receipt === "mismatched") return [...entered, "press tab (ok)"];
          return [
            ...entered,
            select +
              (receipt === "ok"
                ? " (ok)"
                : ' (denied: the focused element is textfield "save", where Return may send (not confirmed))'),
          ];
        },
      });
      try {
        await pi.session.prompt("Save in the requested folder.");
        const ran = [go, [path, "wait 100", select].join("; ")];
        const accepted = receipt === "ok" || receipt === "unnamed field";
        expect(pi.steps.filter((step) => step !== "look")).toEqual(
          accepted ? [...ran, select, save] : ran,
        );
        expect(pi.steps.at(-1)).toBe("look");
        expect(pi.asked).toEqual([]);
        expect(pi.notices).toHaveLength(1);
        expect(pi.notices[0]).toContain("Freefall may ask outside this chat");
        expect(pi.notices[0]).not.toContain("Private");
        if (!accepted) {
          const requests = delegated ? pi.requests.eyes : pi.requests.chat;
          expect(requests.at(-1)?.text).toContain("Return was not confirmed");
          if (delegated) expect(pi.result()).not.toContain("(Eyes Co): done.");
        }
      } finally {
        await pi.session.dispose();
      }
    });
  }
}
