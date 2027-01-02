import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type AgentSession,
  type AgentSessionRuntime,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { JsonCatalogStore } from "@pi-gui/catalogs/node";
import {
  isMessageSent,
  type SessionEventListener,
  type SessionQueuedMessage,
  type SessionSnapshot,
} from "@pi-gui/session-driver";
import { createAgentSessionRuntimeWithNpmFallback } from "../../dist/npm-package-fallback.js";
import { PiSdkDriver } from "../../dist/pi-sdk-driver.js";

type StreamFunction = AgentSessionRuntime["session"]["agent"]["streamFunction"];

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : (content as readonly { readonly text?: string }[]).map(({ text }) => text ?? "").join("");

interface QueueOptions {
  readonly mode?: "steer" | "followUp";
  readonly id?: string;
}

/** What each test still holds back. */
const releases = new WeakMap<TestContext, readonly (() => void)[]>();

/** A moment that a test can wait for, and that waits until the test goes on. */
export function pause(t: TestContext) {
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  // A test that failed must not wait for ever.
  releases.set(t, [...(releases.get(t) ?? []), release]);
  let used = false;
  return {
    arrived,
    release,
    here: async () => {
      if (used) return;
      used = true;
      arrive();
      await released;
    },
  };
}

/** A thread with one answered message, whose file can be made impossible to write. */
export async function setUp(t: TestContext, extension?: ExtensionFactory) {
  // By the name that a project is added with, so that it finds its threads.
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-gui-sent-message-")));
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
    JSON.stringify({
      packages: [],
      compaction: { enabled: false, keepRecentTokens: 1 },
      cacheWarming: "off",
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "sent-test": {
          baseUrl: "http://127.0.0.1:9/never-contact",
          apiKey: "unused",
          api: "openai-completions",
          models: [
            { id: "scripted", reasoning: true },
            { id: "second", reasoning: true },
          ],
        },
      },
    }),
  );
  /** What a person had said, each time the model was asked. */
  const asked: string[][] = [];
  let whenAsked: () => Promise<void> = async () => undefined;
  let whenSaved: (status: string) => Promise<void> = async () => undefined;
  let session!: AgentSession;
  const streamFunction: StreamFunction = async (model, { messages }, options) => {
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
    if (options?.signal?.aborted) {
      const error = { ...message, content: [], stopReason: "aborted" as const };
      stream.push({ type: "error", reason: "aborted", error });
      return stream;
    }
    stream.push({ type: "start", partial: { ...message, content: [] } });
    stream.push({ type: "done", reason: "stop", message });
    return stream;
  };
  const start = () => {
    const catalogs = new JsonCatalogStore({ catalogFilePath: join(root, "catalogs.json") });
    const { upsertSession } = catalogs.sessions;
    catalogs.sessions.upsertSession = async (entry) => {
      await whenSaved(entry.status);
      await upsertSession.call(catalogs.sessions, entry);
    };
    return new PiSdkDriver({
      agentDir,
      catalogStorage: catalogs,
      createAgentSessionRuntimeImpl: async (options) => {
        const runtime = await createAgentSessionRuntimeWithNpmFallback({
          ...options,
          resourceLoaderOptions: {
            ...options.resourceLoaderOptions,
            extensionFactories: [
              ...(options.resourceLoaderOptions?.extensionFactories ?? []),
              ...(extension ? [extension] : []),
            ],
          },
        });
        session = runtime.session;
        session.agent.streamFunction = streamFunction;
        return runtime;
      },
    });
  };
  let driver = start();
  let quits = false;
  const { ref } = await driver.createSession(
    { workspaceId: "sent-workspace", path: cwd },
    { initialModel: { provider: "sent-test", modelId: "scripted" } },
  );
  t.after(() => {
    for (const release of releases.get(t) ?? []) release();
    // The app closes no thread when it quits either.
    return quits ? undefined : driver.closeSession(ref);
  });
  const send = (text: string) =>
    driver.sendUserMessage(ref, { text }).then(
      () => "sent" as const,
      (error: unknown) => (isMessageSent(error) ? ("sent, with an error" as const) : "not sent"),
    );
  let snapshot: SessionSnapshot | undefined;
  const errors: string[] = [];
  const returned: SessionQueuedMessage[] = [];
  const started: string[] = [];
  const notices: string[] = [];
  const listen = () =>
    driver.subscribe(ref, (event) => {
      if (event.type === "sessionUpdated") snapshot = event.snapshot;
      if (event.type === "runFailed") errors.push(event.error.message);
      if (event.type === "queuedMessageReturned") returned.push(event.message);
      if (event.type === "queuedMessageStarted") started.push(event.message.text);
      if (event.type === "hostUiRequest" && event.request.kind === "notify")
        notices.push(event.request.message);
    });
  let stopListening = listen();
  return {
    asked,
    send,
    ref,
    driver: () => driver,
    /** What the thread tells beside its conversation. */
    notices,
    /** Quits, unless the app is just gone, and opens the thread in a new start of it. */
    restart: async ({ killed = false, inUse = false } = {}) => {
      if (!killed) {
        driver.stopSending();
        await driver.releaseSessionLeases();
      } else if (!inUse) {
        // Nobody holds the thread for a process that is gone.
        await rm(`${await driver.getSessionFilePath(ref)}.lease`);
      }
      // An app that is gone tells nothing any more, but here it goes on beside the new one.
      stopListening();
      snapshot = undefined;
      driver = start();
      await driver.openSession(ref);
      stopListening = listen();
    },
    /** Another copy of the app beside this one, with the same threads. It has none of them open. */
    another: () => {
      const other = start();
      t.after(() => other.closeSession(ref));
      return other;
    },
    /** Lets nobody save the next message of a person, once. */
    refuseNextMessage: () => {
      const manager = session.sessionManager;
      const persist = manager._persist.bind(manager);
      manager._persist = (entry) => {
        if (entry.type !== "message" || entry.message.role !== "user") return persist(entry);
        manager._persist = persist;
        throw new Error("no room for the message");
      };
    },
    /** Adds a message to those that wait, or changes the one that has this name. */
    queue: (text: string, { mode = "followUp", id = "waiting" }: QueueOptions = {}) => {
      const message = { id, mode, text, createdAt: "", updatedAt: "" };
      return driver.changeQueuedMessages(ref, (waiting) =>
        waiting.some((each) => each.id === id)
          ? waiting.map((each) => (each.id === id ? message : each))
          : [...waiting, message],
      );
    },
    /** Removes one of those that wait, and tells whether it still did. */
    remove: async (id: string) => {
      let found = false;
      await driver.changeQueuedMessages(ref, (waiting) => {
        found = waiting.some((each) => each.id === id);
        return waiting.filter((each) => each.id !== id);
      });
      return found;
    },
    hold: (id = "waiting") => driver.holdQueuedMessage(ref, id, true),
    letGo: (id = "waiting") => driver.holdQueuedMessage(ref, id, false),
    waiting: () => (snapshot?.queuedMessages ?? []).map(({ text }) => text),
    /** Waiting messages that started, could not be sent and wait again. */
    returned,
    /** Waiting messages that the thread shows now. */
    started,
    snapshot: () => snapshot,
    /** As the list of threads shows it. */
    listed: async () => (await driver.listSessions()).sessions.map(({ status }) => status),
    /** What the person was told about failures. */
    errors,
    /** What happens when the thread's state is saved outside its file. */
    whenSaved: (then: (status: string) => Promise<void>) => {
      whenSaved = then;
    },
    stop: (runId?: string) => driver.cancelCurrentRun(ref, runId),
    close: () => driver.closeSession(ref),
    rename: (title: string) => driver.renameSession(ref, title),
    open: () => driver.openSession(ref),
    /** As an agent does, which may do so only once everything in it is over. */
    archiveIfIdle: () => driver.archiveSessionIfIdle(ref),
    /** Everything the thread tells from now on, beginning with what it does now. */
    hear: (listener: SessionEventListener) => driver.subscribe(ref, listener),
    /** As when the app quits. Answers how many threads have what was sent to them. */
    stopSending: () => {
      quits = true;
      return driver.stopSending().size;
    },
    stopRuns: () => driver.stopRuns(),
    compact: () => driver.compactSession(ref),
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

export const until = async (done: () => boolean) => {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, "it never happened");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

export const noRoom = async () => {
  throw new Error("no room for the thread's state");
};
