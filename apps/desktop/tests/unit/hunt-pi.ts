import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { SessionModelSelection } from "@pi-gui/session-driver";
import { wasHeldBack } from "../../contracts/held-step";
import { FREEFALL_STOPPED_NOTE } from "../../contracts/screen-outcome";
import { screenRowWords } from "../../contracts/screen-words";
import { undoMarkOf } from "../../contracts/undo-mark";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

interface Asked {
  readonly tools: readonly string[];
  readonly system: string;
  readonly text: string;
  readonly pictures: number;
  readonly images: readonly Buffer[];
  readonly receivedAt: number;
}
export type Call = {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly id?: string;
};
export type Reply =
  | Call
  | { readonly calls: readonly Call[] }
  | { readonly text: string }
  | { readonly error: string }
  | "waits";
export type Freefall = (lines: readonly string[], signal: AbortSignal | undefined) => unknown;

export const EYES: SessionModelSelection = { provider: "eyes", modelId: "eyes-1" };
export const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;
export const look: Call = { tool: "screen_do", args: { lines: [] } };
export const act = (...lines: string[]): Call => ({ tool: "screen_do", args: { lines } });
export const handOver: Reply = { tool: "screen_work", args: { task: "Open the calculator" } };

/** The installed Pi for the thread and for the screen work; only the models and Freefall are not. */
export async function startPi(options: {
  readonly chat: readonly Reply[];
  readonly codemode?: boolean;
  readonly firstReply?: Promise<void>;
  /** Exercise Pi's real MCP scheduling and record calls at the inert stdio peer. */
  readonly stdio?: boolean;
  readonly eyes?: readonly Reply[];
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
  /** Added for the hunt: inert extra tools, registered before Mahoraga. */
  readonly extra?: readonly ExtensionFactory[];
  readonly peer?: readonly string[];
  readonly task?: string;
  readonly whenStarted?: (session: AgentSession) => void;
}) {
  const pi = await import("@earendil-works/pi-coding-agent");
  const { startSideSession } = await import("../../../../packages/pi-sdk-driver/dist/index.js");
  const root = await mkdtemp(join(tmpdir(), "screen-work-"));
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
  const connect = (api: Parameters<ExtensionFactory>[0]) => {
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
              args: [
                fixture,
                root,
                "picked=drive",
                options.task ?? "task=1:completed",
                "record-tools",
                ...(options.peer ?? []),
              ],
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
      ...(options.extra ?? []),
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
      confirm: async (_title: string, message: string, dialog?: { signal?: AbortSignal }) => {
        asked.push(message);
        return options.answer ? options.answer(message, dialog?.signal) : true;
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
    root,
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
  const tools = new Set<string>();
  let system = "";
  const images: Buffer[] = [];
  const texts: string[] = [];
  for (const message of messages as unknown as readonly {
    role: string;
    content: string | readonly { type: string; text?: string; data?: string }[];
    sections?: Record<string, string>;
    toolsAdded?: { name: string }[];
    toolsRemoved?: { name: string }[];
  }[]) {
    for (const { name } of message.toolsAdded ?? []) tools.add(name);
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
    tools: [...tools],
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

export const until = (check: () => boolean) => expect.poll(check, { timeout: 5_000 }).toBe(true);
