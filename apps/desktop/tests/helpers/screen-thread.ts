import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentSession,
  ExtensionFactory,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import type { BuiltInPermissions } from "../../contracts/built-in-permissions";
import type { PermissionLevel } from "../../contracts/mahoraga";
import {
  BUILT_IN_SCREEN_TOOLS,
  builtInScreenTool,
  builtInScreenToolName,
} from "../../contracts/screen-driver-tools";
import { createBuiltInScreenExtension } from "../../electron/screen-driver/extension";
import { createBuiltInScreenDriver } from "../../electron/screen-driver/host";

type Step = string | readonly [tool: string, given: Readonly<Record<string, unknown>>];

export interface ScreenThread {
  readonly session: AgentSession;
  readonly driver: ReturnType<typeof createBuiltInScreenDriver>;
  /** The level, and what the helper would say of macOS's permissions. Nothing here asks macOS. */
  readonly now: {
    level: PermissionLevel;
    permissions: BuiltInPermissions;
    /** The helper answers only after this. */
    answersAfter?: Promise<unknown>;
  };
  /** What the thread was told outside of its steps. */
  readonly notices: readonly string[];
  /** Sends a message. The model answers it with these tools of the driver, one in each reply. A
   * pair is a tool with what it is given. */
  use(...tools: readonly Step[]): Promise<void>;
  /** The screen tools that the model was offered with each of its replies. */
  readonly offered: (readonly string[])[];
  /** What came of each step, in the words that the thread keeps. */
  results(): readonly string[];
  close(): Promise<void>;
}

/** The installed Pi with its own loop and its own MCP client. Only the model's answers are scripted.
 * Opened again in the same folder it goes on with the thread that is there. */
export async function openScreenThread(
  folder: string,
  helperPath: string,
  also: ExtensionFactory = () => undefined,
): Promise<ScreenThread> {
  const pi = await import("@earendil-works/pi-coding-agent");
  const [cwd, agentDir] = [join(folder, "project"), join(folder, "agent")];
  for (const made of [cwd, agentDir]) mkdirSync(made, { recursive: true });
  const now: ScreenThread["now"] = {
    level: "drive",
    permissions: { appControl: "all_apps", screenRecording: "on" },
  };
  const driver = createBuiltInScreenDriver({
    helperPath,
    macOS: "26.0",
    permissions: {
      readScreenPermissions: async () => {
        await now.answersAfter;
        return now.permissions;
      },
    },
  });
  driver.start();
  const settingsManager = pi.SettingsManager.inMemory();
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [
      // As the desktop hands it over: Pi loads its own part before the others.
      { name: "mcp", factory: pi.createMcpExtension(), builtin: true, replaceable: true },
      createBuiltInScreenExtension(driver, () => now.level),
      also,
      (api) =>
        api.registerProvider("scripted", {
          baseUrl: "http://127.0.0.1:9/never-contacted",
          apiKey: "unused",
          api: "openai-completions",
          models: [
            {
              id: "scripted",
              name: "Scripted",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 200_000,
              maxTokens: 4_096,
            },
          ],
        }),
    ],
  });
  await resourceLoader.reload();
  const { session } = await pi.createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    modelRuntime: await pi.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
    }),
    sessionManager: pi.SessionManager.continueRecent(cwd, join(folder, "threads")),
  });
  const notices: string[] = [];
  const uiContext = { notify: (message: string) => notices.push(message) };
  await session.bindExtensions({
    mode: "rpc",
    uiContext: uiContext as unknown as ExtensionUIContext,
  });
  const model = session.modelRuntime.getModel("scripted", "scripted");
  if (!model) throw new Error("The scripted model is missing");
  await session.setModel(model);

  const offered: (readonly string[])[] = [];
  const next: Step[] = [];
  let calls = 0;
  session.agent.streamFunction = ((used: typeof model) => {
    offered.push(session.getActiveToolNames().flatMap((name) => builtInScreenTool(name) ?? []));
    const step = next.shift();
    const [tool, given = {}] = typeof step === "string" ? [step] : (step ?? []);
    const message = {
      role: "assistant",
      content: tool
        ? [
            {
              type: "toolCall",
              id: `call-${(calls += 1)}`,
              name: BUILT_IN_SCREEN_TOOLS.includes(tool) ? builtInScreenToolName(tool) : tool,
              arguments: given,
            },
          ]
        : [{ type: "text", text: "Done." }],
      api: used.api,
      provider: used.provider,
      model: used.id,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: tool ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    return {
      result: () => Promise.resolve(message),
      [Symbol.asyncIterator]: async function* () {
        yield { type: "done", reason: message.stopReason, message };
      },
    };
  }) as never;

  return {
    session,
    driver,
    now,
    notices,
    offered,
    use: (...tools) => {
      next.splice(0, next.length, ...tools);
      return session.prompt("Go on.");
    },
    results: () =>
      session.messages.flatMap((message) =>
        message.role === "toolResult"
          ? [message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n")]
          : [],
      ),
    async close() {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    },
  };
}
