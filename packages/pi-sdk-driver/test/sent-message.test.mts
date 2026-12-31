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
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { JsonCatalogStore } from "@pi-gui/catalogs/node";
import {
  isMessageSent,
  type SessionQueuedMessage,
  type SessionSnapshot,
} from "@pi-gui/session-driver";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";

type StreamFunction = AgentSessionRuntime["session"]["agent"]["streamFunction"];

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : (content as readonly { readonly text?: string }[]).map(({ text }) => text ?? "").join("");

/** What each test still holds back. */
const releases = new WeakMap<TestContext, readonly (() => void)[]>();

/** A moment that a test can wait for, and that waits until the test goes on. */
function pause(t: TestContext) {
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
async function setUp(t: TestContext, extension?: ExtensionFactory) {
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
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  /** What a person had said, each time the model was asked. */
  const asked: string[][] = [];
  let whenAsked: () => Promise<void> = async () => undefined;
  let whenSaved: () => Promise<void> = async () => undefined;
  const catalogs = new JsonCatalogStore({ catalogFilePath: join(root, "catalogs.json") });
  const { upsertSession } = catalogs.sessions;
  catalogs.sessions.upsertSession = async (entry) => {
    await whenSaved();
    await upsertSession.call(catalogs.sessions, entry);
  };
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
  const driver = new PiSdkDriver({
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
  const { ref } = await driver.createSession(
    { workspaceId: "sent-workspace", path: cwd },
    { initialModel: { provider: "sent-test", modelId: "scripted" } },
  );
  t.after(() => {
    for (const release of releases.get(t) ?? []) release();
    return driver.closeSession(ref);
  });
  const send = (text: string) =>
    driver.sendUserMessage(ref, { text }).then(
      () => "sent" as const,
      (error: unknown) => (isMessageSent(error) ? ("sent, with an error" as const) : "not sent"),
    );
  let snapshot: SessionSnapshot | undefined;
  const errors: string[] = [];
  const returned: SessionQueuedMessage[] = [];
  driver.subscribe(ref, (event) => {
    if (event.type === "sessionUpdated") snapshot = event.snapshot;
    if (event.type === "runFailed") errors.push(event.error.message);
    if (event.type === "queuedMessageReturned") returned.push(event.message);
  });
  return {
    asked,
    send,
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
    queue: (text: string, mode: "steer" | "followUp" = "followUp") => {
      const now = new Date().toISOString();
      return driver.replaceQueuedMessages(ref, [
        { id: "waiting", mode, text, createdAt: now, updatedAt: now },
      ]);
    },
    waiting: () => (snapshot?.queuedMessages ?? []).map(({ text }) => text),
    /** Waiting messages that started, could not be sent and wait again. */
    returned,
    snapshot: () => snapshot,
    /** As the list of threads shows it. */
    listed: async () => (await driver.listSessions()).sessions.map(({ status }) => status),
    /** What the person was told about failures. */
    errors,
    /** What happens when the thread's state is saved outside its file. */
    whenSaved: (then: () => Promise<void>) => {
      whenSaved = then;
    },
    stop: () => driver.cancelCurrentRun(ref),
    close: () => driver.closeSession(ref),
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

await test("a message whose answer cannot be saved is sent, and is not sent again", async (t) => {
  const { asked, send, file, whenAsked, said, snapshot } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const path = await file();
  whenAsked(() => chmod(path, 0o444));
  assert.equal(await send("Second"), "sent, with an error");
  assert.equal(snapshot()?.status, "failed");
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
  const { asked, send, refuseNextMessage, said, saved } = await setUp(t);
  assert.equal(await send("First"), "sent");
  refuseNextMessage();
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

const until = async (done: () => boolean) => {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, "it never happened");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

await test("of two messages with the same words at once, one is sent and the other is not", async (t) => {
  const { asked, send, whenAsked, said, saved } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const answer = pause(t);
  whenAsked(answer.here);
  const second = send("Second");
  assert.equal(await send("Second"), "not sent");
  answer.release();
  assert.equal(await second, "sent");
  assert.deepEqual(asked, [["First"], ["First", "Second"]]);
  assert.deepEqual(said(), ["First", "Answer 1", "Second", "Answer 2"]);
  assert.deepEqual(await saved(), said());
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second", "Second"]);
});

await test("a message is not sent when a turn that something else started comes first", async (t) => {
  let interrupt = false;
  const { asked, send, session, whenAsked, snapshot } = await setUp(t, (pi) => {
    pi.on("input", async () => {
      if (!interrupt) return;
      interrupt = false;
      const before = asked.length;
      pi.sendMessage(
        { customType: "note", content: "Note", display: false },
        { triggerTurn: true },
      );
      await until(() => asked.length > before);
    });
  });
  assert.equal(await send("First"), "sent");
  const answer = pause(t);
  whenAsked(answer.here);
  interrupt = true;
  assert.equal(await send("Second"), "not sent");
  // The other turn goes on, and the thread shows it.
  assert.equal(snapshot()?.status, "running");
  assert.ok(snapshot()?.runningRunId);
  answer.release();
  await session().waitForIdle();
  assert.deepEqual(asked, [["First"], ["First", "Note"]]);
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Note", "Second"]);
});

await test("a message sent while the last turn ends waits for it, and leaves out one that was not sent", async (t) => {
  const settling = pause(t);
  let hold = false;
  const { asked, send, refuseNextMessage, said, saved } = await setUp(t, (pi) => {
    pi.on("agent_settled", () => (hold ? settling.here() : undefined));
  });
  assert.equal(await send("First"), "sent");
  hold = true;
  refuseNextMessage();
  const second = send("Second");
  await settling.arrived;
  const third = send("Third");
  await new Promise((resolve) => setTimeout(resolve, 50));
  settling.release();
  assert.deepEqual(await Promise.all([second, third]), ["not sent", "sent"]);
  assert.deepEqual(asked, [["First"], ["First", "Third"]]);
  assert.deepEqual(said(), ["First", "Answer 1", "Third", "Answer 2"]);
  assert.deepEqual(await saved(), said());
});

await test("a waiting message does not take one along that was not sent", async (t) => {
  const leaving = pause(t);
  const { asked, send, queue, refuseNextMessage, said, saved } = await setUp(t, (pi) => {
    pi.on("session_before_tree", () => leaving.here());
  });
  assert.equal(await send("First"), "sent");
  refuseNextMessage();
  const second = send("Second");
  await leaving.arrived;
  await queue("Third");
  await new Promise((resolve) => setTimeout(resolve, 50));
  leaving.release();
  assert.equal(await second, "not sent");
  await until(() => said().includes("Answer 2"));
  assert.deepEqual(asked, [["First"], ["First", "Third"]]);
  assert.deepEqual(said(), ["First", "Answer 1", "Third", "Answer 2"]);
  assert.deepEqual(await saved(), said());
});

for (const [what, refuse] of [
  ["cancels leaving it", undefined],
  ["aborts leaving it", async () => ({ cancelled: true, aborted: true })],
  [
    "cannot leave it",
    async () => {
      throw new Error("leaving failed");
    },
  ],
] as const)
  for (const reopens of [false, true])
    await test(`a message that was not sent is gone also when Pi ${what}${reopens ? ", and after reopening" : ""}`, async (t) => {
      const { asked, send, session, refuseNextMessage, said, saved, close } = await setUp(
        t,
        (pi) => {
          if (!refuse) pi.on("session_before_tree", () => ({ cancel: true }));
        },
      );
      assert.equal(await send("First"), "sent");
      if (refuse) session().navigateTree = refuse;
      refuseNextMessage();
      assert.equal(await send("Second"), "not sent");
      assert.deepEqual(said(), ["First", "Answer 1"]);
      assert.deepEqual(await saved(), said());
      if (reopens) await close();
      assert.equal(await send("Second"), "sent");
      assert.deepEqual(asked, [["First"], ["First", "Second"]]);
      assert.deepEqual(said(), ["First", "Answer 1", "Second", "Answer 2"]);
      assert.deepEqual(await saved(), said());
    });

await test("a message that was not sent is gone also when Pi noted nothing after it", async (t) => {
  const { asked, send, session, refuseNextMessage, said, saved } = await setUp(t);
  assert.equal(await send("First"), "sent");
  refuseNextMessage();
  const manager = session().sessionManager;
  const append = manager.appendMessage.bind(manager);
  manager.appendMessage = (message) => {
    if (message.role !== "assistant") return append(message);
    manager.appendMessage = append;
    // The message is the last entry, where Pi has nothing to leave.
    assert.equal(manager.getBranch().at(-1)?.type, "message");
    assert.equal(said().at(-1), "Second");
    throw new Error("no room for the note");
  };
  assert.equal(await send("Second"), "not sent");
  assert.deepEqual(said(), ["First", "Answer 1"]);
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked, [["First"], ["First", "Second"]]);
  assert.deepEqual(await saved(), said());
});

await test("a turn that Pi starts at once is followed like any other", async (t) => {
  const { asked, send, session } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const prompt = session().prompt.bind(session());
  session().prompt = (text, options) => {
    options?.preflightResult?.("started");
    return prompt(text, options);
  };
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second"]);
});

await test("a message that was not sent is not left in a summary that is being made", async (t) => {
  const [settling, summing] = [pause(t), pause(t)];
  let hold = false;
  const { asked, send, compact, refuseNextMessage, said, saved } = await setUp(t, (pi) => {
    pi.on("agent_settled", () => (hold ? settling.here() : undefined));
    pi.on("session_before_compact", async ({ preparation }) => {
      await summing.here();
      const { firstKeptEntryId, tokensBefore } = preparation;
      return { compaction: { summary: "Second", firstKeptEntryId, tokensBefore } };
    });
  });
  assert.equal(await send("First"), "sent");
  hold = true;
  refuseNextMessage();
  const second = send("Second");
  await settling.arrived;
  const compacted = compact();
  await summing.arrived;
  settling.release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  summing.release();
  await compacted;
  assert.equal(await second, "not sent");
  assert.deepEqual(said(), ["First", "Answer 1"]);
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked, [["First"], ["First", "Second"]]);
  assert.deepEqual(await saved(), said());
});

await test("a waiting message that could not be saved waits again, and is sent once", async (t) => {
  const settling = pause(t);
  let hold = false;
  const { asked, send, queue, waiting, returned, refuseNextMessage, said, saved } = await setUp(
    t,
    (pi) => {
      pi.on("agent_settled", () => (hold ? settling.here() : undefined));
    },
  );
  assert.equal(await send("First"), "sent");
  hold = true;
  const second = send("Second");
  await settling.arrived;
  await queue("Third");
  refuseNextMessage();
  settling.release();
  assert.equal(await second, "sent");
  await until(() => returned.length > 0 && waiting().length > 0);
  assert.deepEqual(waiting(), ["Third"]);
  assert.equal(asked.length, 2);
  assert.deepEqual(said(), ["First", "Answer 1", "Second", "Answer 2"]);
  await queue("Third");
  await until(() => said().includes("Answer 3"));
  assert.deepEqual(asked.at(-1), ["First", "Second", "Third"]);
  assert.deepEqual(waiting(), []);
  assert.deepEqual(await saved(), said());
});

const noRoom = async () => {
  throw new Error("no room for the thread's state");
};

await test("a waiting message waits again when its thread cannot be saved, and the next change sends it once", async (t) => {
  const settling = pause(t);
  let hold = false;
  const thread = await setUp(t, (pi) => {
    pi.on("agent_settled", () => (hold ? settling.here() : undefined));
  });
  const { asked, send, queue, waiting, returned, snapshot, errors, whenSaved, said, saved } =
    thread;
  assert.equal(await send("First"), "sent");
  hold = true;
  const second = send("Second");
  await settling.arrived;
  whenSaved(noRoom);
  await queue("Third");
  settling.release();
  assert.equal(await second, "sent");
  await until(() => returned.length > 0 && waiting().length > 0);
  assert.deepEqual(errors, ["no room for the thread's state"]);
  assert.deepEqual(waiting(), ["Third"]);
  assert.equal(snapshot()?.status, "failed");
  assert.equal(snapshot()?.runningRunId, undefined);
  assert.deepEqual(await thread.listed(), ["failed"]);
  assert.equal(asked.length, 2);

  whenSaved(async () => undefined);
  await queue("Third, changed");
  await until(() => said().includes("Answer 3") && snapshot()?.status === "idle");
  assert.deepEqual(asked.slice(2), [["First", "Second", "Third, changed"]]);
  assert.deepEqual(waiting(), []);
  assert.deepEqual(await saved(), said());
});

/** Pi with a message whose start waits until its thread is saved, which then fails. */
async function setUpFailingStart(t: TestContext) {
  let pi!: ExtensionAPI;
  const thread = await setUp(t, (api) => {
    pi = api;
  });
  assert.equal(await thread.send("First"), "sent");
  await until(() => thread.snapshot()?.status === "idle");
  const saving = pause(t);
  thread.whenSaved(async () => {
    thread.whenSaved(async () => undefined);
    await saving.here();
    await noRoom();
  });
  const second = thread.send("Second");
  await saving.arrived;
  return {
    ...thread,
    second,
    fail: saving.release,
    /** Another turn, which no person started. */
    note: () =>
      pi.sendMessage(
        { customType: "note", content: "Note", display: false },
        { triggerTurn: true },
      ),
  };
}

await test("a message that could not start leaves a turn alone that something else started since", async (t) => {
  const { asked, send, second, fail, note, whenAsked, snapshot, session } =
    await setUpFailingStart(t);
  const answer = pause(t);
  whenAsked(answer.here);
  note();
  await answer.arrived;
  await until(() => snapshot()?.status === "running");
  const run = snapshot()?.runningRunId;
  fail();
  assert.equal(await second, "not sent");
  assert.equal(snapshot()?.status, "running");
  assert.equal(snapshot()?.runningRunId, run);
  answer.release();
  await session().waitForIdle();
  await until(() => snapshot()?.status === "idle");
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked, [["First"], ["First", "Note"], ["First", "Note", "Second"]]);
});

await test("a Stop for a message that could not start does not stop a later turn", async (t) => {
  const { second, fail, note, stop, said, snapshot } = await setUpFailingStart(t);
  await stop();
  fail();
  assert.equal(await second, "not sent");
  note();
  await until(() => said().includes("Answer 2") && snapshot()?.status === "idle");
});

await test("a thread is told as idle after its turn, also while its state cannot be saved", async (t) => {
  const { send, whenAsked, whenSaved, snapshot, listed, said } = await setUp(t);
  whenAsked(async () => whenSaved(noRoom));
  assert.equal(await send("First"), "sent");
  await until(() => snapshot()?.status === "idle");
  assert.deepEqual(await listed(), ["idle"]);
  assert.deepEqual(said(), ["First", "Answer 1"]);
  whenSaved(async () => undefined);
});

await test("a waiting message that should go first waits like any other when it could not be sent", async (t) => {
  const settling = pause(t);
  let hold = false;
  const { send, queue, returned, refuseNextMessage } = await setUp(t, (pi) => {
    pi.on("agent_settled", () => (hold ? settling.here() : undefined));
  });
  assert.equal(await send("First"), "sent");
  hold = true;
  const second = send("Second");
  await settling.arrived;
  await queue("Third", "steer");
  refuseNextMessage();
  settling.release();
  assert.equal(await second, "sent");
  await until(() => returned.length > 0);
  // No turn is running that it could steer.
  assert.equal(returned[0]?.mode, "followUp");
});
