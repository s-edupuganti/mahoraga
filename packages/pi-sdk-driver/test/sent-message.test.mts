import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type AgentSession,
  type AgentSessionRuntime,
} from "@earendil-works/pi-coding-agent";
import { isMessageSent } from "@pi-gui/session-driver";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";

type StreamFunction = AgentSessionRuntime["session"]["agent"]["streamFunction"];

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : (content as readonly { readonly text?: string }[]).map(({ text }) => text ?? "").join("");

/** A thread with one answered message, whose file can be made impossible to write. */
async function setUp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-sent-message-"));
  const [agentDir, cwd] = [join(root, "agent"), join(root, "workspace")];
  await mkdir(agentDir);
  await mkdir(cwd);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ packages: [], compaction: { enabled: false }, cacheWarming: "off" }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "sent-test": {
          baseUrl: "http://127.0.0.1:9/never-contact",
          apiKey: "unused",
          api: "openai-completions",
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  /** What a person had said, each time the model was asked. */
  const asked: string[][] = [];
  let whenAsked: () => Promise<void> = async () => undefined;
  let session!: AgentSession;
  const streamFunction: StreamFunction = async (model, { messages }) => {
    asked.push(
      messages.filter(({ role }) => role === "user").map(({ content }) => textOf(content)),
    );
    await whenAsked();
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: `Answer ${asked.length}` }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    stream.push({ type: "start", partial: { ...message, content: [] } });
    stream.push({ type: "done", reason: "stop", message });
    return stream;
  };
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    createAgentSessionRuntimeImpl: async (options) => {
      const runtime = await createAgentSessionRuntimeWithNpmFallback(options);
      session = runtime.session;
      session.agent.streamFunction = streamFunction;
      return runtime;
    },
  });
  const { ref } = await driver.createSession(
    { workspaceId: "sent-workspace", path: cwd },
    { initialModel: { provider: "sent-test", modelId: "scripted" } },
  );
  t.after(() => driver.closeSession(ref));
  const send = (text: string) =>
    driver.sendUserMessage(ref, { text }).then(
      () => "sent" as const,
      (error: unknown) => (isMessageSent(error) ? ("sent, with an error" as const) : "not sent"),
    );
  return {
    asked,
    send,
    session: () => session,
    file: async () => (await driver.getSessionFilePath(ref))!,
    whenAsked: (then: () => Promise<void>) => {
      whenAsked = then;
    },
    /** The conversation as Pi has it, which is what the model is told. */
    said: () => saidIn(session.sessionManager),
    /** The conversation as it is after a restart. */
    saved: async () => saidIn(SessionManager.open((await driver.getSessionFilePath(ref))!)),
  };
}

const saidIn = (manager: SessionManager) =>
  manager.getBranch().flatMap((entry) => {
    if (entry.type !== "message") return [];
    const { message } = entry;
    return message.role === "user" || message.role === "assistant" ? [textOf(message.content)] : [];
  });

await test("a message whose answer cannot be saved is sent, and is not sent again", async (t) => {
  const { asked, send, file, whenAsked, said } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const path = await file();
  whenAsked(() => chmod(path, 0o444));
  assert.equal(await send("Second"), "sent, with an error");
  assert.deepEqual(asked, [["First"], ["First", "Second"]]);
  assert.deepEqual(said().slice(0, 4), ["First", "Answer 1", "Second", "Answer 2"]);
  whenAsked(() => chmod(path, 0o644));
  await chmod(path, 0o644);
  assert.equal(await send("Third"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second", "Third"]);
});

await test("a message that cannot be saved is not sent, and Pi forgets it", async (t) => {
  const { asked, send, file, said, saved } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const path = await file();
  await chmod(path, 0o444);
  assert.equal(await send("Second"), "not sent");
  assert.equal(await send("Second"), "not sent");
  assert.equal(asked.length, 1);
  assert.deepEqual(said(), ["First", "Answer 1"]);
  await chmod(path, 0o644);
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second"]);
  assert.deepEqual(said(), ["First", "Answer 1", "Second", "Answer 2"]);
  assert.deepEqual(await saved(), said());
});

await test("a message is not sent if only it cannot be saved, though Pi reports no error", async (t) => {
  const { asked, send, session, said, saved } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const manager = session().sessionManager;
  const persist = manager._persist.bind(manager);
  manager._persist = (entry) => {
    if (entry.type !== "message" || entry.message.role !== "user") return persist(entry);
    manager._persist = persist;
    throw new Error("no room for the picture");
  };
  assert.equal(await send("Second"), "not sent");
  assert.equal(asked.length, 1);
  assert.deepEqual(said(), ["First", "Answer 1"]);
  assert.deepEqual(await saved(), said());
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second"]);
  assert.deepEqual(await saved(), said());
});

await test("a saved message stays in the thread when Pi fails before it asks the model", async (t) => {
  const { asked, send, session, file, said } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const { agent } = session();
  const { prepareRequest } = agent;
  agent.prepareRequest = async () => {
    agent.prepareRequest = prepareRequest;
    throw new Error("preparing failed");
  };
  assert.equal(await send("Second"), "sent");
  assert.equal(asked.length, 1);
  assert.match(await readFile(await file(), "utf8"), /"Second"/);
  assert.deepEqual(said().slice(0, 3), ["First", "Answer 1", "Second"]);
});

await test("a message counts as sent once the model was asked, also when its thread cannot be read", async (t) => {
  const { asked, send, file, whenAsked, said } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const path = await file();
  whenAsked(() => chmod(path, 0o000));
  assert.equal(await send("Second"), "sent, with an error");
  assert.equal(asked.length, 2);
  assert.deepEqual(said().slice(0, 3), ["First", "Answer 1", "Second"]);
  await chmod(path, 0o644);
});

await test("a message that never reaches Pi is not sent, and leaves the thread alone", async (t) => {
  const { asked, send, session, said } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const before = said();
  const original = session().prompt.bind(session());
  session().prompt = async () => {
    session().prompt = original;
    throw new Error("no key");
  };
  assert.equal(await send("Second"), "not sent");
  assert.deepEqual(said(), before);
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second"]);
});
