import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Message,
} from "@earendil-works/pi-ai";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import type { SessionDriverEvent, SessionQueuedMessage } from "@pi-gui/session-driver";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";

type StreamFunction = AgentSessionRuntime["session"]["agent"]["streamFunction"];

const words = ({ content }: Message) =>
  typeof content === "string"
    ? content
    : content.map((part) => ("text" in part ? part.text : "")).join("");
const users = (messages: readonly Message[]) =>
  messages.filter(({ role }) => role === "user").map(words);
const turn = () => new Promise<void>((done) => setImmediate(done));
const pause = () => new Promise<void>((done) => setTimeout(done, 100));

async function until(check: () => boolean, what: string) {
  for (let left = 2_000; !check(); left -= 1) {
    assert.ok(left > 0, `Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 5));
  }
}

/** A thread whose messages wait until `letGo`. `asked` is what the model was sent each time. */
async function thread(t: TestContext, beforePrompt?: () => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-before-prompt-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  await mkdir(agentDir);
  await mkdir(cwd);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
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
        scripted: {
          baseUrl: "http://127.0.0.1:9/never-contact",
          apiKey: "unused",
          api: "openai-completions",
          models: [{ id: "scripted", input: ["text"], contextWindow: 128_000, maxTokens: 4_096 }],
        },
      },
    }),
  );
  const asked: string[][] = [];
  let reply = Promise.resolve();
  const streamFunction: StreamFunction = (model, { messages }, options) => {
    const stream = createAssistantMessageEventStream();
    const aborted = () => options?.signal?.aborted === true;
    if (!aborted()) asked.push(users(messages));
    const message = (): AssistantMessage => ({
      role: "assistant",
      content: aborted() ? [] : [{ type: "text", text: "Done." }],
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
      stopReason: aborted() ? "aborted" : "stop",
      timestamp: Date.now(),
    });
    const abort = new Promise<void>((done) => {
      if (aborted()) done();
      else options?.signal?.addEventListener("abort", () => done(), { once: true });
    });
    Promise.race([reply, abort])
      .then(() => {
        if (aborted()) stream.push({ type: "error", reason: "aborted", error: message() });
        else stream.push({ type: "done", reason: "stop", message: message() });
      })
      .catch(assert.ifError);
    return stream;
  };

  let held: { readonly stopped: AbortSignal; readonly letGo: () => void } | undefined;
  let holding = false;
  let compaction = Promise.resolve();
  let compacting = false;
  let onInput: (() => Promise<void>) | undefined;
  let runtime!: AgentSessionRuntime;
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    beforePrompt:
      beforePrompt ??
      ((_ref, stopped) => {
        if (!holding) return undefined;
        return new Promise<void>((done) => {
          const letGo = () => {
            held = undefined;
            done();
          };
          held = { stopped, letGo };
          stopped.addEventListener("abort", letGo, { once: true });
        });
      }),
    createAgentSessionRuntimeImpl: async (options) => {
      runtime = await createAgentSessionRuntimeWithNpmFallback({
        ...options,
        tools: [],
        resourceLoaderOptions: {
          ...options?.resourceLoaderOptions,
          extensionFactories: [
            ...(options?.resourceLoaderOptions?.extensionFactories ?? []),
            (pi) => {
              pi.on("session_shutdown", () => held?.letGo());
              pi.on("input", () => onInput?.());
              pi.on("session_before_compact", async ({ preparation }) => {
                compacting = true;
                await compaction;
                const { firstKeptEntryId } = preparation;
                return { compaction: { summary: "Short.", firstKeptEntryId, tokensBefore: 1 } };
              });
            },
          ],
        },
      });
      runtime.session.agent.streamFunction = streamFunction;
      return runtime;
    },
  });
  const { ref } = await driver.createSession(
    { workspaceId: "workspace", path: cwd },
    { initialModel: { provider: "scripted", modelId: "scripted" } },
  );
  const events: SessionDriverEvent[] = [];
  let onRunning: (() => Promise<void>) | undefined;
  const unsubscribe = driver.subscribe(ref, async (event) => {
    events.push(event);
    if (event.type !== "sessionUpdated" || event.snapshot.status !== "running") return;
    const act = onRunning;
    onRunning = undefined;
    await act?.();
  });
  t.after(async () => {
    unsubscribe();
    await driver.closeSession(ref);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  const send = (text: string) => driver.sendUserMessage(ref, { text });
  return {
    driver,
    ref,
    asked,
    send,
    session: () => runtime.session,
    /** Sends it and comes back once it waits. */
    hold: async (text: string) => {
      holding = true;
      const sent = send(text);
      await until(() => held !== undefined, `"${text}" to wait`);
      return sent.then(() => "sent");
    },
    letGo: () => {
      holding = false;
      held?.letGo();
    },
    /** Runs once pi has the message, before it counts as running. */
    whenPiHasIt: (act: () => Promise<void>) => {
      onInput = act;
    },
    /** Once, as the driver says that the thread runs and before the message goes further. */
    whenRunning: (act: () => Promise<void>) => {
      holding = true;
      onRunning = act;
    },
    isHeld: () => held !== undefined,
    /** Every reply takes until the promise settles. */
    replyAfter: (promise: Promise<void>) => {
      reply = promise;
    },
    compactAfter: (promise: Promise<void>) => {
      compaction = promise;
    },
    isCompacting: () => compacting,
    status: () =>
      events.flatMap((event) => (event.type === "sessionUpdated" ? [event.snapshot.status] : [])),
    failures: () => events.filter(({ type }) => type === "runFailed").length,
    /** What the person sees after the thread is opened again. */
    saved: async () =>
      (await driver.getTranscript(ref)).flatMap((item) =>
        item.kind === "message" ? [`${item.role}: ${item.text}`] : [],
      ),
  };
}

const queued = (text: string, mode: SessionQueuedMessage["mode"]): SessionQueuedMessage => {
  const at = new Date().toISOString();
  return { id: text, mode, text, createdAt: at, updatedAt: at };
};
const deferred = () => {
  let settle!: () => void;
  return { promise: new Promise<void>((done) => (settle = done)), settle };
};

await test("a message waits before pi gets it, and the thread counts as running", async (t) => {
  const all = await thread(t);
  const sent = all.hold("First");
  await until(all.isHeld, "the wait");
  await until(() => all.status().at(-1) === "running", "the running state");
  assert.deepEqual(all.asked, []);
  all.letGo();
  await sent;
  assert.deepEqual(all.asked, [["First"]]);
});

await test("a message stopped while it waits stays in the thread, and the next one comes after it", async (t) => {
  const all = await thread(t);
  const sent = all.hold("The long task");
  await until(all.isHeld, "the wait");
  await all.driver.cancelCurrentRun(all.ref);
  assert.equal(await sent, "sent");
  assert.equal(all.session().isIdle, true);
  assert.deepEqual(all.asked, [], "a stopped message starts no request");
  all.letGo();
  await all.send("Go on without it");
  assert.deepEqual(all.asked, [["The long task", "Go on without it"]]);
  assert.deepEqual(
    (await all.saved()).filter((line) => line.startsWith("user")),
    ["user: The long task", "user: Go on without it"],
  );
  assert.equal(all.failures(), 0);
});

await test("Stop is over only once the message is saved, so the next one cannot get ahead of it", async (t) => {
  const all = await thread(t);
  const sent = all.hold("The long task");
  await until(all.isHeld, "the wait");
  let stopped = false;
  let tooEarly = false;
  all.whenPiHasIt(async () => {
    await pause();
    tooEarly = stopped;
  });
  await all.driver.cancelCurrentRun(all.ref).then(() => (stopped = true));
  assert.equal(tooEarly, false);
  assert.deepEqual(users(all.session().messages as Message[]), ["The long task"]);
  await sent;
});

await test("a message stopped before its wait begins does not wait at all", async (t) => {
  const all = await thread(t);
  all.whenRunning(() => all.driver.cancelCurrentRun(all.ref));
  await all.send("The long task");
  assert.equal(all.isHeld(), false);
  assert.deepEqual(all.asked, []);
  assert.deepEqual(users(all.session().messages as Message[]), ["The long task"]);
});

await test("a message sent while another one waits goes after it, once", async (t) => {
  const all = await thread(t);
  const first = all.hold("First");
  await until(all.isHeld, "the wait");
  const second = all.send("Second");
  // Time enough to overtake, if it could.
  await pause();
  all.letGo();
  await Promise.all([first, second]);
  assert.deepEqual(all.asked, [["First"], ["First", "Second"]]);
  assert.equal(all.failures(), 0);
});

await test("what is queued behind a message that waits is sent after it, in order", async (t) => {
  const all = await thread(t);
  const first = all.hold("First");
  await until(all.isHeld, "the wait");
  await all.driver.replaceQueuedMessages(all.ref, [
    queued("Second", "followUp"),
    queued("Third", "followUp"),
  ]);
  all.letGo();
  await first;
  await until(() => all.asked.flat().includes("Third"), "all of them");
  assert.deepEqual(all.asked.at(-1), ["First", "Second", "Third"]);
  assert.equal(all.asked.length, 3);
});

await test("Stop while a message waits also clears what is queued behind it", async (t) => {
  const all = await thread(t);
  const first = all.hold("First");
  await until(all.isHeld, "the wait");
  await all.driver.replaceQueuedMessages(all.ref, [queued("Second", "followUp")]);
  await all.driver.cancelCurrentRun(all.ref);
  await first;
  all.letGo();
  await all.send("Third");
  assert.deepEqual(all.asked, [["First", "Third"]]);
});

await test("a queued message that starts by itself does not wait", async (t) => {
  const all = await thread(t);
  await all.send("First");
  const waits = all.hold("Second");
  await until(all.isHeld, "the wait");
  await all.driver.cancelCurrentRun(all.ref);
  await waits;
  await all.driver.replaceQueuedMessages(all.ref, [queued("Queued", "followUp")]);
  await until(() => all.asked.length === 2, "the queued one");
  assert.deepEqual(all.asked.at(-1), ["First", "Second", "Queued"]);
});

await test("a message still goes when a compaction runs as its wait ends", async (t) => {
  const all = await thread(t);
  await all.send("Before");
  await all.send("Before too");
  const first = all.hold("Look");
  await until(all.isHeld, "the wait");
  const compaction = deferred();
  all.compactAfter(compaction.promise);
  const compacted = all.driver.compactSession(all.ref);
  await until(all.isCompacting, "the compaction");
  all.letGo();
  await turn();
  assert.equal(all.asked.length, 2, "not while the compaction runs");
  compaction.settle();
  await compacted;
  assert.equal(await first, "sent");
  assert.equal(all.asked.length, 3);
  assert.equal(all.asked.at(-1)?.at(-1), "Look");
  assert.equal(all.failures(), 0);
});

await test("a message still goes when an extension's own run is going as its wait ends", async (t) => {
  const all = await thread(t);
  const first = all.hold("Look");
  await until(all.isHeld, "the wait");
  const reply = deferred();
  all.replyAfter(reply.promise);
  const own = all
    .session()
    .sendCustomMessage(
      { customType: "own", content: "By an extension", display: true },
      { triggerTurn: true },
    );
  await until(() => all.asked.length === 1, "the extension's run");
  all.letGo();
  await turn();
  reply.settle();
  await Promise.all([own, first]);
  assert.deepEqual(all.asked, [["By an extension"], ["By an extension", "Look"]]);
  assert.equal(all.failures(), 0);
});

await test("Stop during an extension's own run also stops the message that waits for it", async (t) => {
  const all = await thread(t);
  const first = all.hold("Look");
  await until(all.isHeld, "the wait");
  all.replyAfter(new Promise(() => undefined));
  const own = all
    .session()
    .sendCustomMessage(
      { customType: "own", content: "By an extension", display: true },
      { triggerTurn: true },
    );
  await until(() => all.asked.length === 1, "the extension's run");
  all.letGo();
  await turn();
  await all.driver.cancelCurrentRun(all.ref);
  await Promise.all([own, first]);
  assert.equal(all.asked.length, 1);
  assert.deepEqual(users(all.session().messages as Message[]), ["Look"]);
});

await test("only a thread that closes drops a message that waits", async (t) => {
  const all = await thread(t);
  const first = all.hold("Look");
  await until(all.isHeld, "the wait");
  await all.driver.closeSession(all.ref);
  assert.equal(await first, "sent");
  assert.deepEqual(all.asked, []);
});

await test("a wait that fails does not keep the message from pi", async (t) => {
  const warned = t.mock.method(console, "warn", () => undefined);
  const all = await thread(t, () => Promise.reject(new Error("no")));
  await all.send("Look");
  assert.deepEqual(all.asked, [["Look"]]);
  assert.match(String(warned.mock.calls[0]?.arguments[0]), /waiting failed/);
});
