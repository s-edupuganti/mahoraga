import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ConfirmDialogOptions } from "@pi-gui/pi-sdk-driver";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

/** What the scripted model answers: a file to touch, words, or an error in the provider's words. */
type Reply = { readonly touch: string } | { readonly text: string } | { readonly error: string };

const DONE: Reply = { text: "Done." };
const BUSY: Reply = { error: "overloaded_error: Overloaded" };
const TOO_LONG: Reply = { error: "prompt is too long: 213462 tokens > 200000 maximum" };

/** The installed Pi, its own loop and its own bash tool; only the model's stream is scripted. */
async function startPi(replies: Reply[], onAsk: (session: AgentSession) => unknown = () => {}) {
  const pi = await import("@earendil-works/pi-coding-agent");
  const root = await mkdtemp(join(tmpdir(), "yes-lasts-"));
  const [cwd, agentDir] = [join(root, "project"), join(root, "agent")];
  await Promise.all([mkdir(cwd), mkdir(agentDir)]);
  const settingsManager = pi.SettingsManager.inMemory({
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
    compaction: { enabled: true, keepRecentTokens: 1 },
  });
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [
      createMahoragaExtension({
        settings: () => ({ defaultLevel: "look", shellFirst: true }),
        ownFolders: { app: join(root, "app"), agent: agentDir },
        screen: { subscribe: () => () => undefined },
      }),
      (api) => {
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
        });
        api.on("session_before_compact", ({ preparation }) => ({
          compaction: {
            summary: "Earlier steps.",
            firstKeptEntryId: preparation.firstKeptEntryId,
            tokensBefore: preparation.tokensBefore,
          },
        }));
      },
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
    sessionManager: pi.SessionManager.inMemory(cwd),
  });
  const asked: string[] = [];
  await session.bindExtensions({
    mode: "rpc",
    uiContext: {
      confirm: async (_title: string, message: string, { step }: ConfirmDialogOptions = {}) => {
        asked.push(/^touch (\S+)$/.exec(step ?? "")?.[1] ?? message);
        await onAsk(session);
        return true;
      },
    } as never,
  });
  const model = session.modelRuntime.getModel("scripted", "scripted");
  if (!model) throw new Error("The scripted model is missing");
  await session.setModel(model);

  let calls = 0;
  session.agent.streamFunction = ((used: typeof model) => {
    const reply = replies[calls] ?? DONE;
    calls += 1;
    const message = {
      role: "assistant",
      content:
        "touch" in reply
          ? [
              {
                type: "toolCall",
                id: `call-${calls}`,
                name: "bash",
                arguments: { command: `touch ${reply.touch}` },
              },
            ]
          : [{ type: "text", text: "text" in reply ? reply.text : "" }],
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
      stopReason: "touch" in reply ? "toolUse" : "text" in reply ? "stop" : "error",
      ...("error" in reply ? { errorMessage: reply.error } : {}),
      timestamp: Date.now(),
    };
    return {
      result: () => Promise.resolve(message),
      [Symbol.asyncIterator]: async function* () {
        yield "error" in reply
          ? { type: "error", reason: "error", error: message }
          : { type: "done", reason: message.stopReason, message };
      },
    };
  }) as never;

  const events: string[] = [];
  session.subscribe(({ type }) => events.push(type));
  return { session, asked, count: (type: string) => events.filter((seen) => seen === type).length };
}

test("a yes ends with the person's next message", async () => {
  const { session, asked } = await startPi([
    { touch: "a" },
    { touch: "b" },
    DONE,
    { touch: "c" },
    DONE,
  ]);
  await session.prompt("Make a and b.");
  expect(asked).toEqual(["a"]);
  await session.prompt("Make c.");
  expect(asked).toEqual(["a", "c"]);
});

test("a yes ends when a queued follow-up is taken up, not when it is queued", async () => {
  const { session, asked, count } = await startPi(
    [{ touch: "a" }, { touch: "b" }, DONE, { touch: "c" }, DONE],
    (running) => (running.pendingMessageCount ? undefined : running.followUp("Make c.")),
  );
  await session.prompt("Make a and b.");
  expect(asked).toEqual(["a", "c"]);
  expect(count("agent_start")).toBe(1);
});

test("a yes ends with a steering message", async () => {
  let steered = false;
  const { session, asked, count } = await startPi(
    [{ touch: "a" }, { touch: "b" }, DONE],
    async (running) => {
      if (!steered) await running.steer("Make b instead.");
      steered = true;
    },
  );
  await session.prompt("Make a.");
  expect(asked).toEqual(["a", "b"]);
  expect(count("agent_start")).toBe(1);
});

test("a yes outlives a retry", async () => {
  const { session, asked, count } = await startPi([{ touch: "a" }, BUSY, { touch: "b" }, DONE]);
  await session.prompt("Make a and b.");
  expect(count("auto_retry_start")).toBe(1);
  expect(count("agent_start")).toBe(2);
  expect(asked).toEqual(["a"]);
});

test("a yes outlives a compaction in the middle of a task", async () => {
  const { session, asked, count } = await startPi([{ touch: "a" }, TOO_LONG, { touch: "b" }, DONE]);
  await session.prompt("Make a and b.");
  expect(count("compaction_end")).toBe(1);
  expect(count("agent_start")).toBe(2);
  expect(asked).toEqual(["a"]);
});
