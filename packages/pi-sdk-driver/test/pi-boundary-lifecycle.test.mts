import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import files, { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { ModelRegistry, SessionManager } from "@earendil-works/pi-coding-agent";
import type {
  AgentSessionEvent,
  AgentSessionRuntime,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import type { SessionFileCatalogStorage } from "@pi-gui/catalogs";
import { JsonCatalogStore } from "@pi-gui/catalogs/node";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";

type StreamFunction = AgentSessionRuntime["session"]["agent"]["streamFunction"];

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function response(model: Parameters<StreamFunction>[0], text: string, error?: string) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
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
    stopReason: error ? "error" : "stop",
    ...(error ? { errorMessage: error } : {}),
    timestamp: Date.now(),
  };
  stream.push({ type: "start", partial: { ...message, content: [] } });
  if (text) stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
  if (error) stream.push({ type: "error", reason: "error", error: message });
  else stream.push({ type: "done", reason: "stop", message });
  return stream;
}

/**
 * Use the installed Pi runtime, real extension callbacks, and the driver's
 * public API. Only model streaming is replaced. No credentials, remote
 * providers, user session files, or timing-based sleeps are involved.
 */
async function fixture(
  t: TestContext,
  streamFunction: StreamFunction,
  extension?: ExtensionFactory,
  wrapCatalog?: (catalog: JsonCatalogStore) => SessionFileCatalogStorage,
  tools: string[] = [],
) {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-boundary-lifecycle-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  await mkdir(agentDir);
  await mkdir(cwd);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  // SessionSupervisor creates the SessionManager before invoking its factory.
  // Keep that default session-directory resolution inside this test's temp dir.
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Lifecycle regression tests must never use the network");
  });
  t.after(() => assert.equal(fetch.mock.callCount(), 0, "no network request is permitted"));
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      packages: [],
      compaction: { enabled: false },
      cacheWarming: "off",
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "boundary-test": {
          baseUrl: "http://127.0.0.1:9/never-contact",
          apiKey: "LOCAL_TEST_CANARY",
          api: "openai-completions",
          models: ["scripted", "other"].map((id) => ({
            id,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 4096,
          })),
        },
        "z-selected": {
          baseUrl: "http://127.0.0.1:9/never-contact",
          apiKey: "LOCAL_TEST_CANARY",
          api: "openai-completions",
          models: [
            {
              id: "chosen",
              reasoning: true,
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 4096,
            },
          ],
        },
      },
    }),
  );

  const rawEvents: AgentSessionEvent[] = [];
  const events: SessionDriverEvent[] = [];
  const changed = new Set<() => void>();
  let runtime!: AgentSessionRuntime;
  const catalog = new JsonCatalogStore({ catalogFilePath: join(root, "catalogs.json") });
  const driver = new PiSdkDriver({
    agentDir,
    catalogStorage: wrapCatalog ? wrapCatalog(catalog) : catalog,
    createAgentSessionRuntimeImpl: async (options) => {
      runtime = await createAgentSessionRuntimeWithNpmFallback({
        ...options,
        tools,
        resourceLoaderOptions: {
          ...options?.resourceLoaderOptions,
          extensionFactories: [
            ...(options?.resourceLoaderOptions?.extensionFactories ?? []),
            ...(extension ? [extension] : []),
          ],
        },
      });
      runtime.session.agent.streamFunction = streamFunction;
      runtime.session.subscribe((event) => rawEvents.push(event));
      return runtime;
    },
  });
  // The workspace as the app registers it, so a later sync rebuilds this session's entry.
  const { workspace } = await driver.syncWorkspace(cwd, "Boundary");
  const snapshot = await driver.createSession(workspace, {
    initialModel: { provider: "boundary-test", modelId: "scripted" },
  });
  const ref = snapshot.ref;
  const unsubscribe = driver.subscribe(ref, (event) => {
    events.push(event);
    for (const listener of changed) listener();
  });
  t.after(async () => {
    unsubscribe();
    await driver.closeSession(ref);
  });

  function until(predicate: () => boolean) {
    if (predicate()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const check = () => {
        if (!predicate()) return;
        changed.delete(check);
        resolve();
      };
      changed.add(check);
    });
  }

  return {
    driver,
    ref,
    root,
    workspacePath: cwd,
    runtime,
    currentSession: () => runtime.session,
    /** A second driver on the same catalog and agent dir, as after an app restart. */
    restartedDriver: (catalogStorage?: SessionFileCatalogStorage) => {
      const restarted = new PiSdkDriver({
        agentDir,
        ...(catalogStorage ? { catalogStorage } : {}),
        catalogFilePath: join(root, "catalogs.json"),
        createAgentSessionRuntimeImpl: async (options) => {
          const reopened = await createAgentSessionRuntimeWithNpmFallback({
            ...options,
            tools: [],
          });
          reopened.session.agent.streamFunction = streamFunction;
          return reopened;
        },
      });
      t.after(() => restarted.closeSession(ref));
      return restarted;
    },
    events,
    rawEvents,
    until,
    completions: () => events.filter((event) => event.type === "runCompleted"),
    failures: () => events.filter((event) => event.type === "runFailed"),
    initialRunId: () => {
      const first = events.find(
        (event) => event.type === "sessionUpdated" && event.snapshot.status === "running",
      );
      assert.ok(first?.type === "sessionUpdated");
      assert.ok(first.snapshot.runningRunId);
      return first.snapshot.runningRunId;
    },
  };
}

async function assertPersistedAssistantIdentity(h: Awaited<ReturnType<typeof fixture>>) {
  const nativeIds = h.runtime.session.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "message" && entry.message.role === "assistant")
    .map((entry) => entry.id);
  const persisted = h.events.filter((event) => event.type === "assistantMessagePersisted");
  assert.deepEqual(
    persisted.map((event) => event.sourceMessageId),
    nativeIds,
    "each finalized assistant response must publish its actual persisted Pi entry ID",
  );
  assert.deepEqual(
    h.events
      .filter(
        (event) =>
          event.type === "assistantMessageEnded" || event.type === "assistantMessagePersisted",
      )
      .map((event) => event.type),
    nativeIds.flatMap(() => ["assistantMessageEnded", "assistantMessagePersisted"]),
    "message completion precedes persisted identity, including retries and continuations",
  );
  for (const event of persisted) {
    assert.deepEqual(event.sessionRef, h.ref);
    assert.ok(event.runId);
  }
  const transcript = await h.driver.getTranscript(h.ref);
  for (const item of transcript) {
    if (item.kind === "message" && item.role === "assistant") {
      assert.ok(
        nativeIds.includes(item.id),
        "hydrated assistant rows use the same identity as live events",
      );
      assert.equal(
        item.sourceMessageId,
        item.id,
        "hydrated review actions retain the native source ID",
      );
    }
  }
  return persisted;
}

await test(
  "before-settle continuation stays running and completes once with the original run id",
  { timeout: 15000 },
  async (t) => {
    const beforeSettle = gate();
    const continueRun = gate();
    const idleCommandStarted = gate();
    const idleLifecycle: string[] = [];
    let continued = false;
    let requests = 0;
    const contexts: string[] = [];
    const h = await fixture(
      t,
      (model, context) => {
        contexts.push(JSON.stringify(context.messages));
        requests += 1;
        return response(model, requests === 1 ? "First response" : "Continued response");
      },
      (pi) => {
        pi.registerCommand("wait-idle", {
          description: "Wait for the entire session activity to settle",
          handler: async (_args, ctx) => {
            idleCommandStarted.release();
            await ctx.waitForIdle();
            idleLifecycle.push("idle-command-resolved");
          },
        });
        pi.on("agent_settled", () => {
          idleLifecycle.push("agent-settled");
        });
        pi.on("agent_before_settle", async () => {
          if (continued) return;
          continued = true;
          beforeSettle.release();
          await continueRun.promise;
          return {
            entries: [
              {
                type: "custom_message",
                customType: "lifecycle-test",
                content: "Continue checking",
                display: false,
              },
            ],
            continue: true,
          };
        });
      },
    );
    const sending = h.driver.sendUserMessage(h.ref, { text: "Start" });
    let waitingForIdle = Promise.resolve();
    try {
      await beforeSettle.promise;
      const pending = await h.driver.openSession(h.ref);
      assert.equal(pending.status, "running", "agent_end is not a desktop run boundary");
      assert.equal(pending.runningRunId, h.initialRunId());
      assert.equal(h.completions().length, 0);
      assert.equal(h.failures().length, 0);

      waitingForIdle = h.driver.sendUserMessage(h.ref, { text: "/wait-idle" });
      await idleCommandStarted.promise;
      // The first agent-core run is already idle while the before-settle hook
      // is gated. Drain its promise continuations without releasing the gate:
      // an incorrectly bound agent.waitForIdle() would finish this command now.
      await nextEventLoopTurn();
      assert.deepEqual(idleLifecycle, [], "the command must wait through before-settle work");
      assert.equal(h.rawEvents.filter((event) => event.type === "agent_settled").length, 0);
    } finally {
      continueRun.release();
      await Promise.all([sending, waitingForIdle]);
    }
    await h.until(() => h.completions().length > 0);
    assert.equal(requests, 2);
    assert.match(contexts[1]!, /Continue checking/);
    assert.equal(h.rawEvents.filter((event) => event.type === "agent_end").length, 2);
    assert.equal(h.rawEvents.filter((event) => event.type === "agent_settled").length, 1);
    assert.equal(h.completions().length, 1);
    assert.equal(h.completions()[0]?.runId, h.initialRunId());
    assert.equal(h.completions()[0]?.snapshot.preview, "Continued response");
    assert.deepEqual(idleLifecycle, ["agent-settled", "idle-command-resolved"]);
    assert.deepEqual(
      h.events
        .filter(
          (event) =>
            event.type === "assistantDelta" ||
            event.type === "assistantMessageEnded" ||
            event.type === "assistantMessagePersisted" ||
            event.type === "runCompleted",
        )
        .map((event) => [
          event.type,
          event.type === "assistantDelta" ? event.text : undefined,
          event.runId,
        ]),
      [
        ["assistantDelta", "First response", h.initialRunId()],
        ["assistantMessageEnded", undefined, h.initialRunId()],
        ["assistantMessagePersisted", undefined, h.initialRunId()],
        ["assistantDelta", "Continued response", h.initialRunId()],
        ["assistantMessageEnded", undefined, h.initialRunId()],
        ["assistantMessagePersisted", undefined, h.initialRunId()],
        ["runCompleted", undefined, h.initialRunId()],
      ],
    );
    await assertPersistedAssistantIdentity(h);
    const final = await h.driver.openSession(h.ref);
    assert.equal(final.status, "idle");
    assert.equal(final.runningRunId, undefined);
  },
);

await test(
  "a retryable attempt keeps the run id and reports only the eventual success",
  { timeout: 15000 },
  async (t) => {
    const retryStarted = gate();
    const finishRetry = gate();
    let requests = 0;
    const h = await fixture(t, async (model) => {
      requests += 1;
      if (requests === 1) return response(model, "", "overloaded_error");
      retryStarted.release();
      await finishRetry.promise;
      return response(model, "Recovered response");
    });
    const sending = h.driver.sendUserMessage(h.ref, { text: "Retry once" });
    try {
      await retryStarted.promise;
      const pending = await h.driver.openSession(h.ref);
      assert.equal(pending.status, "running");
      assert.equal(pending.runningRunId, h.initialRunId());
      assert.equal(h.completions().length, 0);
      assert.equal(h.failures().length, 0, "a retryable attempt must not announce run failure");
    } finally {
      finishRetry.release();
      await sending;
    }
    await h.until(() => h.completions().length > 0);
    assert.equal(requests, 2);
    assert.deepEqual(
      h.rawEvents.filter((event) => event.type === "agent_end").map((event) => event.willRetry),
      [true, false],
    );
    assert.equal(h.rawEvents.filter((event) => event.type === "agent_settled").length, 1);
    assert.equal(h.completions().length, 1);
    assert.equal(h.completions()[0]?.runId, h.initialRunId());
    assert.equal(h.completions()[0]?.snapshot.preview, "Recovered response");
    assert.equal(h.failures().length, 0);
    const persisted = await assertPersistedAssistantIdentity(h);
    assert.equal(persisted.length, 2, "the failed retry attempt also retains its native identity");
    assert.deepEqual(
      persisted.map((event) => event.runId),
      [h.initialRunId(), h.initialRunId()],
    );
  },
);

await test(
  "an extension turn started after settlement receives a distinct desktop run id",
  { timeout: 15000 },
  async (t) => {
    const secondStarted = gate();
    const finishSecond = gate();
    let requested = false;
    let requests = 0;
    const h = await fixture(
      t,
      async (model) => {
        requests += 1;
        if (requests === 1) return response(model, "Original response");
        secondStarted.release();
        await finishSecond.promise;
        return response(model, "Extension response");
      },
      (pi) => {
        pi.on("agent_settled", () => {
          if (requested) return;
          requested = true;
          pi.sendMessage(
            { customType: "after-settlement", content: "Start a separate turn", display: false },
            { triggerTurn: true },
          );
        });
      },
    );
    const sending = h.driver.sendUserMessage(h.ref, { text: "Start original turn" });
    let extensionRunId: string | undefined;
    try {
      await secondStarted.promise;
      await h.until(() => h.completions().length > 0);
      const pending = await h.driver.openSession(h.ref);
      assert.equal(pending.status, "running");
      extensionRunId = pending.runningRunId;
      assert.ok(extensionRunId, "extension-started turns also need a run id");
      assert.notEqual(extensionRunId, h.initialRunId());
      assert.equal(h.completions().length, 1);
      assert.equal(h.completions()[0]?.runId, h.initialRunId());
    } finally {
      finishSecond.release();
      await sending;
    }
    await h.until(() => h.completions().length === 2);
    assert.equal(requests, 2);
    assert.equal(h.rawEvents.filter((event) => event.type === "agent_settled").length, 2);
    assert.deepEqual(
      h.completions().map((event) => event.runId),
      [h.initialRunId(), extensionRunId],
    );
    assert.deepEqual(
      h.events
        .filter((event) => event.type === "assistantDelta")
        .map((event) => [event.text, event.runId]),
      [
        ["Original response", h.initialRunId()],
        ["Extension response", extensionRunId],
      ],
    );
    assert.equal(h.failures().length, 0);
    const persisted = await assertPersistedAssistantIdentity(h);
    assert.deepEqual(
      persisted.map((event) => event.runId),
      [h.initialRunId(), extensionRunId],
    );
  },
);

await test(
  "a Stop while an extension's before-settle continuation is pending reads as stopped, not completed",
  { timeout: 15000 },
  async (t) => {
    // The pr-review example's pattern: after a normal reply, the extension awaits and then
    // continues the run. pi writes no aborted reply when the user stops during that await.
    const beforeSettle = gate();
    const continueRun = gate();
    let requests = 0;
    const h = await fixture(
      t,
      (model) => {
        requests += 1;
        return response(model, "Review in progress");
      },
      (pi) => {
        pi.on("agent_before_settle", async () => {
          beforeSettle.release();
          await continueRun.promise;
          return {
            entries: [
              {
                type: "custom_message",
                customType: "lifecycle-test",
                content: "Keep reviewing",
                display: false,
              },
            ],
            continue: true,
          };
        });
      },
    );
    const sending = h.driver.sendUserMessage(h.ref, { text: "Review the PR" });
    await beforeSettle.promise;
    const stopping = h.driver.cancelCurrentRun(h.ref);
    continueRun.release();
    await Promise.all([sending, stopping]);
    await h.until(() => h.rawEvents.some((event) => event.type === "agent_settled"));
    assert.equal(requests, 1, "the stopped run is not continued");
    const replies = h.runtime.session.messages.filter((message) => message.role === "assistant");
    assert.deepEqual(
      replies.map((message) => message.stopReason),
      ["stop"],
      "pi adds no aborted reply, so the stop is only known to the driver",
    );
    const snapshot = await h.driver.openSession(h.ref);
    assert.equal(snapshot.status, "idle");
    assert.equal(snapshot.lastRunOutcome, "stopped");
    await assert.rejects(
      h.driver.archiveSessionIfIdle(h.ref, { lastRunOutcome: "completed" }),
      /last run changed/,
    );
    assert.equal((await h.driver.openSession(h.ref)).archivedAt, undefined);

    await h.driver.archiveSession(h.ref);
    await h.driver.unarchiveSession(h.ref);
    const restored = h.events.at(-1);
    assert.ok(restored?.type === "sessionUpdated");
    assert.equal(restored.snapshot.lastRunOutcome, "stopped");

    // pi's session file holds only the normal reply; after a restart the Stop must still count.
    await h.driver.closeSession(h.ref);
    assert.match(
      await readFile(join(h.root, "catalogs.json"), "utf8"),
      /"stoppedReplies": \{\s*"[^"]+": "[^"]+"/,
    );
    const restarted = h.restartedDriver();
    // The app syncs the workspace at startup, which rebuilds every catalog entry.
    const synced = await restarted.syncWorkspace(h.workspacePath, "Boundary");
    assert.equal(synced.workspace.workspaceId, h.ref.workspaceId);
    assert.ok(
      synced.sessions.find((entry) => entry.sessionRef.sessionId === h.ref.sessionId)
        ?.stoppedReplyId,
      "the sync keeps this session's mark",
    );
    // Archiving and restoring the cold session rewrites its catalog entry; the mark stays.
    await restarted.archiveSession(h.ref);
    await restarted.unarchiveSession(h.ref);
    assert.match(
      await readFile(join(h.root, "catalogs.json"), "utf8"),
      /"stoppedReplies": \{\s*"[^"]+": "[^"]+"/,
    );
    const reopened = await restarted.openSession(h.ref);
    assert.equal(reopened.lastRunOutcome, "stopped");
    await assert.rejects(
      restarted.archiveSessionIfIdle(h.ref, { lastRunOutcome: "completed" }),
      /last run changed/,
    );
    assert.equal((await restarted.openSession(h.ref)).archivedAt, undefined);

    // The next run clears it, in memory and in the catalog.
    await restarted.sendUserMessage(h.ref, { text: "Finish the review" });
    const finished = await restarted.openSession(h.ref);
    assert.equal(finished.status, "idle");
    assert.equal(finished.lastRunOutcome, "completed");
    assert.match(await readFile(join(h.root, "catalogs.json"), "utf8"), /"stoppedReplies": \{\}/);
  },
);

await test(
  "a Stop saved during a workspace sync survives when an extension switches session before the sync writes",
  { timeout: 15000 },
  async (t) => {
    const beforeSettle = gate();
    const continueRun = gate();
    let holdReplace: ReturnType<typeof gate> | undefined;
    let replaceReached!: () => void;
    const replaceStarted = new Promise<void>((resolve) => {
      replaceReached = resolve;
    });
    const h = await fixture(
      t,
      (model) => response(model, "Review in progress"),
      (pi) => {
        pi.registerCommand("fresh-thread", {
          description: "Start a new session from an extension",
          handler: async (_args, ctx) => {
            await ctx.newSession();
          },
        });
        pi.on("agent_before_settle", async () => {
          beforeSettle.release();
          await continueRun.promise;
          return { continue: true };
        });
      },
      (catalog) =>
        Object.assign(Object.create(catalog) as JsonCatalogStore, {
          replaceWorkspaceSessions: async (
            ...args: Parameters<JsonCatalogStore["replaceWorkspaceSessions"]>
          ) => {
            if (holdReplace) {
              replaceReached();
              await holdReplace.promise;
            }
            return catalog.replaceWorkspaceSessions(...args);
          },
        }),
    );
    const sending = h.driver.sendUserMessage(h.ref, { text: "Review the PR" });
    await beforeSettle.promise;
    // The sync builds this session's entry now, before the Stop, and waits to write it.
    holdReplace = gate();
    const syncing = h.driver.syncWorkspace(h.workspacePath, "Boundary");
    await replaceStarted;
    const stopping = h.driver.cancelCurrentRun(h.ref);
    continueRun.release();
    await Promise.all([sending, stopping]);
    // An extension moves the thread to a new session before the sync writes.
    await h.driver.sendUserMessage(h.ref, { text: "/fresh-thread" });
    holdReplace.release();
    await syncing;

    const restarted = h.restartedDriver();
    const reopened = await restarted.openSession(h.ref);
    assert.equal(reopened.lastRunOutcome, "stopped");
    await assert.rejects(restarted.archiveSessionIfIdle(h.ref, { lastRunOutcome: "completed" }));
  },
);

await test(
  "after switching away, a Stop another owner saved for the session refuses the archive on return",
  { timeout: 15000 },
  async (t) => {
    const h = await fixture(
      t,
      (model) => response(model, "Review done"),
      (pi) => {
        pi.registerCommand("fresh-thread", {
          description: "Start a new session from an extension",
          handler: async (_args, ctx) => {
            await ctx.newSession();
          },
        });
      },
    );
    await h.driver.sendUserMessage(h.ref, { text: "Review the PR" });
    await h.until(() => h.completions().length > 0);
    const reply = h.runtime.session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "message" && entry.message.role === "assistant")
      .at(-1);
    assert.ok(reply);
    // An extension moves the thread to a new session; this process no longer holds the first.
    await h.driver.sendUserMessage(h.ref, { text: "/fresh-thread" });
    // Another owner opens the first session, stops a run whose newest reply is that one, saves.
    const otherOwner = new JsonCatalogStore({ catalogFilePath: join(h.root, "catalogs.json") });
    await otherOwner.sessions.setStoppedReplyId(h.ref, reply.id);
    // Back to the first session here: the archive must read the catalog, not a stale copy.
    await h.driver.openSession(h.ref);
    await assert.rejects(
      h.driver.archiveSessionIfIdle(h.ref, { lastRunOutcome: "completed" }),
      /last run changed/,
    );
    assert.equal((await h.driver.openSession(h.ref)).archivedAt, undefined);
  },
);

await test(
  "a Stop while extension agent_settled handlers still run is not archived, then reads as stopped",
  { timeout: 15000 },
  async (t) => {
    const settling = gate();
    const finishSettling = gate();
    const h = await fixture(
      t,
      (model) => response(model, "Review done"),
      (pi) => {
        pi.on("agent_settled", async () => {
          settling.release();
          await finishSettling.promise;
        });
      },
    );
    const sending = h.driver.sendUserMessage(h.ref, { text: "Review the PR" });
    await settling.promise;
    // pi already counts the run as over; the user's Stop ends the visible run.
    await h.driver.cancelCurrentRun(h.ref);
    await assert.rejects(
      h.driver.archiveSessionIfIdle(h.ref, { lastRunOutcome: "completed" }),
      /not archived/,
    );
    finishSettling.release();
    await sending;
    await h.until(() => h.rawEvents.some((event) => event.type === "agent_settled"));
    assert.equal((await h.driver.openSession(h.ref)).lastRunOutcome, "stopped");
    await assert.rejects(
      h.driver.archiveSessionIfIdle(h.ref, { lastRunOutcome: "completed" }),
      /last run changed/,
    );
  },
);

await test(
  "archiving during a turn lets it finish and idle archive restores the completed transcript",
  { timeout: 15_000 },
  async (t) => {
    const entered = gate();
    const finish = gate();
    let shutdowns = 0;
    const stopped = gate();
    const h = await fixture(
      t,
      async (model) => {
        entered.release();
        await finish.promise;
        return response(model, "Saved reply");
      },
      (pi) => {
        pi.on("session_shutdown", () => {
          shutdowns++;
          stopped.release();
        });
      },
    );
    const sending = h.driver.sendUserMessage(h.ref, { text: "Keep this message" });
    try {
      await entered.promise;
      await h.driver.archiveSession(h.ref);
      assert.equal(shutdowns, 0);
      assert.ok((await h.driver.openSession(h.ref)).archivedAt);
    } finally {
      finish.release();
      await sending;
    }
    await h.until(() => h.completions().length === 1);
    const transcript = await h.driver.getTranscript(h.ref);
    assert.equal(transcript.length, 2);
    await h.driver.unarchiveSession(h.ref);
    await h.driver.archiveSessionIfIdle(h.ref, { lastRunOutcome: "completed" });
    await stopped.promise;
    assert.equal(shutdowns, 1);
    assert.deepEqual(await h.driver.getTranscript(h.ref), transcript);
    await h.driver.unarchiveSession(h.ref);
    const restored = h.events.at(-1);
    assert.ok(restored?.type === "sessionUpdated");
    assert.equal(restored.snapshot.lastRunOutcome, "completed");
    assert.equal(shutdowns, 1);
    const opened = await h.driver.openSession(h.ref);
    assert.equal(opened.lastRunOutcome, "completed");
    assert.deepEqual(await h.driver.getTranscript(h.ref), transcript);
  },
);

await test(
  "removal from the first catalog read drains a reopen before it touches the workspace",
  { timeout: 15_000 },
  async (t) => {
    let onRead: (() => void) | undefined;
    let shutdowns = 0;
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      (pi) => {
        pi.on("session_shutdown", () => {
          shutdowns++;
        });
      },
      (catalog) => {
        const read = catalog.sessions.getSession;
        t.mock.method(catalog.sessions, "getSession", (ref: Parameters<typeof read>[0]) => {
          onRead?.();
          return read(ref);
        });
        return catalog;
      },
    );
    await h.driver.closeSession(h.ref);
    let removal: Promise<void> | undefined;
    onRead = () => {
      onRead = undefined;
      removal = h.driver.removeWorkspace(h.ref.workspaceId);
    };
    const reopening = h.driver.openSession(h.ref);
    assert.ok(removal);
    await Promise.all([reopening, removal]);
    assert.equal(shutdowns, 2);
    assert.deepEqual((await h.driver.listSessions(h.ref.workspaceId)).sessions, []);
  },
);

await test(
  "archive shutdown finishes before reopening or deleting the workspace",
  { timeout: 15_000 },
  async (t) => {
    const entered = gate();
    const finish = gate();
    let reads = () => 0;
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      (pi) => {
        pi.on("session_shutdown", async () => {
          entered.release();
          await finish.promise;
        });
      },
      (catalog) => {
        const read = t.mock.method(catalog.sessions, "getSession");
        reads = () => read.mock.callCount();
        return catalog;
      },
    );
    const archive = h.driver.archiveSession(h.ref);
    await entered.promise;
    const before = reads();
    const reopen = h.driver.openSession(h.ref);
    const removal = h.driver.removeWorkspace(h.ref.workspaceId);
    await nextEventLoopTurn();
    const during = reads();
    finish.release();
    await Promise.all([archive, reopen, removal]);
    assert.equal(
      during,
      before,
      "reopening started before the archived runtime finished shutting down",
    );
    assert.deepEqual((await h.driver.listSessions(h.ref.workspaceId)).sessions, []);
  },
);

await test(
  "an archive during a transcript stat returns the saved conversation",
  { timeout: 15_000 },
  async (t) => {
    const h = await fixture(t, (model) => response(model, "Saved response"));
    await h.driver.sendUserMessage(h.ref, { text: "Save this turn" });
    await h.until(() => h.completions().length === 1);
    const expected = await h.driver.getTranscript(h.ref);
    assert.equal(expected.length, 2);
    const reading = gate();
    const resume = gate();
    const { supervisor } = h.driver as unknown as {
      supervisor: { statMtimeMs: () => Promise<number | undefined> };
    };
    t.mock.method(supervisor, "statMtimeMs", async () => {
      reading.release();
      await resume.promise;
      return undefined;
    });
    const transcript = h.driver.getTranscript(h.ref);
    await reading.promise;
    await h.driver.archiveSession(h.ref);
    resume.release();
    assert.deepEqual(await transcript, expected);
  },
);

await test(
  "consecutive reload notifications reach all subscribers in order even with a slow listener",
  { timeout: 15_000 },
  async (t) => {
    const entered = gate();
    const release = gate();
    const lastLoad = gate();
    let starts = 0;
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      (pi) => {
        pi.on("session_start", () => {
          if (++starts === 4) lastLoad.release();
        });
      },
    );
    const first: SessionDriverEvent[] = [];
    const second: SessionDriverEvent[] = [];
    let armed = false;
    t.after(
      h.driver.subscribe(h.ref, async (event) => {
        if (!armed || event.type !== "sessionUpdated") return;
        first.push(event);
        if (first.length === 1) {
          entered.release();
          await release.promise;
        }
      }),
    );
    t.after(
      h.driver.subscribe(h.ref, (event) => {
        if (armed && event.type === "sessionUpdated") second.push(event);
      }),
    );
    armed = true;
    const one = h.driver.reloadSession(h.ref);
    await entered.promise;
    const two = h.driver.reloadSession(h.ref);
    const three = h.driver.reloadSession(h.ref);
    // The third load must start even while a listener is still processing the
    // first snapshot. Both listeners must receive snapshots in the same order.
    await lastLoad.promise;
    release.release();
    await Promise.all([one, two, three]);
    assert.equal(first.length, 3);
    assert.equal(second.length, 3);
    first.forEach((event, index) => assert.equal(second[index], event));
  },
);

await test(
  "idle archive resets extension UI for current and future subscribers after shutdown",
  { timeout: 15_000 },
  async (t) => {
    let starts = 0;
    let editorOnReopen: string | undefined;
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      (pi) => {
        pi.on("session_start", (_event, ctx) => {
          if (++starts === 1) {
            ctx.ui.setStatus("fixture", "Old status");
            ctx.ui.setWidget("fixture", ["Old widget"]);
            ctx.ui.setTitle("Old title");
            ctx.ui.setEditorText("Old extension text");
          } else {
            editorOnReopen = ctx.ui.getEditorText();
          }
        });
        pi.on("session_shutdown", (_event, ctx) => {
          ctx.ui.setStatus("closing", "Shutting down");
        });
      },
    );
    const kinds = (events: SessionDriverEvent[]) =>
      events.flatMap((event) => (event.type === "hostUiRequest" ? [event.request.kind] : []));
    assert.deepEqual(kinds(h.events), ["status", "widget", "title", "editorText"]);
    await h.driver.archiveSession(h.ref);
    await h.driver.unarchiveSession(h.ref);
    await h.driver.openSession(h.ref);
    const replay: SessionDriverEvent[] = [];
    t.after(
      h.driver.subscribe(h.ref, (event) => {
        replay.push(event);
      }),
    );
    assert.equal(kinds(h.events).at(-1), "reset");
    assert.equal(editorOnReopen, "");
    assert.deepEqual(kinds(replay), []);
  },
);

await test(
  "retiring a runtime cancels shutdown dialogs without asking a closed session",
  { timeout: 15_000 },
  async (t) => {
    const fallback = new AbortController();
    let confirmed: boolean | undefined;
    const answered = gate();
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      (pi) => {
        pi.on("session_shutdown", async (_event, ctx) => {
          confirmed = await ctx.ui.confirm("Shutting down", "Proceed?", {
            signal: fallback.signal,
          });
          answered.release();
        });
      },
    );
    // A retired runtime can no longer accept a host response.
    // Abort if a dialog leaks, so the regression fails rather than hanging.
    t.after(
      h.driver.subscribe(h.ref, (event) => {
        if (event.type === "hostUiRequest" && event.request.kind === "confirm") fallback.abort();
      }),
    );
    await h.driver.archiveSession(h.ref);
    await answered.promise;
    assert.equal(confirmed, false);
    assert.equal(fallback.signal.aborted, false, "retiring tools must not ask the host");
  },
);

await test(
  "a slow reload listener cannot deliver an old idle snapshot after a new send",
  { timeout: 15_000 },
  async (t) => {
    const listening = gate();
    const release = gate();
    const generating = gate();
    const finish = gate();
    const h = await fixture(t, async (model) => {
      generating.release();
      await finish.promise;
      return response(model, "Saved reply");
    });
    let armed = false;
    t.after(
      h.driver.subscribe(h.ref, async (event) => {
        if (armed && event.type === "sessionUpdated" && event.snapshot.status === "idle") {
          listening.release();
          await release.promise;
        }
      }),
    );
    const statuses: string[] = [];
    t.after(
      h.driver.subscribe(h.ref, (event) => {
        if (armed && event.type === "sessionUpdated") statuses.push(event.snapshot.status);
      }),
    );
    armed = true;
    const first = h.driver.reloadSession(h.ref);
    await listening.promise;
    const second = h.driver.reloadSession(h.ref);
    const sending = h.driver.sendUserMessage(h.ref, { text: "Start" });
    try {
      await generating.promise;
      release.release();
      await Promise.all([first, second]);
      assert.deepEqual(statuses.slice(0, 2), ["idle", "idle"]);
      assert.equal(statuses.at(-1), "running");
    } finally {
      release.release();
      finish.release();
      await sending;
    }
  },
);

await test(
  "external workspace changes cannot slip ahead of a removal draining a reload",
  { timeout: 15_000 },
  async (t) => {
    const entered = gate();
    const finish = gate();
    let starts = 0;
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      (pi) => {
        pi.on("session_start", async () => {
          if (++starts === 2) {
            entered.release();
            await finish.promise;
          }
        });
      },
    );
    const { supervisor } = h.driver as unknown as {
      supervisor: { registerWorkspace(path: string): Promise<unknown> };
    };
    const reload = h.driver.reloadSession(h.ref);
    await entered.promise;
    const removal = h.driver.removeWorkspace(h.ref.workspaceId);
    try {
      await assert.rejects(supervisor.registerWorkspace(h.workspacePath), /being removed/);
      await assert.rejects(h.driver.syncWorkspace(h.workspacePath), /being removed/);
      await assert.rejects(h.driver.renameWorkspace(h.ref.workspaceId, "Changed"), /being removed/);
      await assert.rejects(h.driver.reconcileWorkspace(h.ref.workspaceId), /being removed/);
      const other = join(h.root, "other");
      await mkdir(other);
      await h.driver.syncWorkspace(other, "Different workspace");
    } finally {
      finish.release();
      await Promise.all([reload, removal]);
    }
    assert.equal((await h.driver.listWorkspaces()).workspaces.length, 1);
    await h.driver.syncWorkspace(h.workspacePath, "Added again");
    assert.equal((await h.driver.listWorkspaces()).workspaces.length, 2);
  },
);

await test(
  "answering an active extension dialog works and a late reply cannot reopen archived tools",
  { timeout: 15_000 },
  async (t) => {
    let starts = 0;
    let answer: string | undefined;
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      (pi) => {
        pi.on("session_start", () => {
          starts++;
        });
        pi.registerCommand("fixture-input", {
          description: "Read a synthetic answer",
          handler: async (_args, ctx) => {
            answer = await ctx.ui.input("Fixture");
          },
        });
      },
    );
    let requestId = "";
    t.after(
      h.driver.subscribe(h.ref, async (event) => {
        if (event.type !== "hostUiRequest" || event.request.kind !== "input") return;
        requestId = event.request.requestId;
        await h.driver.respondToHostUiRequest(h.ref, { requestId, value: "fixture answer" });
      }),
    );
    await h.driver.sendUserMessage(h.ref, { text: "/fixture-input", extensionCommandOnly: true });
    assert.equal(answer, "fixture answer");
    await h.driver.archiveSession(h.ref);
    await h.driver.respondToHostUiRequest(h.ref, { requestId, cancelled: true });
    assert.equal(starts, 1);
  },
);

for (const timing of ["before removal", "during shutdown"]) {
  await test(
    `a workspace lookup started ${timing} cannot restore the removed folder`,
    { timeout: 15_000 },
    async (t) => {
      let onShutdown: (() => void) | undefined;
      const h = await fixture(
        t,
        (model) => response(model, "unused"),
        (pi) => {
          pi.on("session_shutdown", () => {
            onShutdown?.();
          });
        },
      );
      // The workspace ID is only known once the alias has been resolved.
      const alias = join(h.root, "alias");
      await symlink(h.workspacePath, alias, "junction");
      const entered = gate();
      const finish = gate();
      const original = files.realpath;
      const lookup = t.mock.method(files, "realpath", async (path: string) => {
        if (path === alias) {
          entered.release();
          await finish.promise;
        }
        return original(path);
      });
      syncBuiltinESMExports();
      let request: Promise<unknown> | undefined;
      try {
        if (timing === "before removal") {
          const { supervisor } = h.driver as unknown as {
            supervisor: { registerWorkspace(path: string): Promise<unknown> };
          };
          request = supervisor.registerWorkspace(alias);
          await entered.promise;
        } else {
          onShutdown = () => {
            request = h.driver.syncWorkspace(alias);
          };
        }
        await h.driver.removeWorkspace(h.ref.workspaceId);
        assert.ok(request);
        await entered.promise;
      } finally {
        lookup.mock.restore();
        syncBuiltinESMExports();
        finish.release();
      }
      await request.catch(() => undefined);
      assert.equal((await h.driver.listWorkspaces()).workspaces.length, 0);
      await assert.rejects(request, /being removed/);
      const retry = await h.driver.syncWorkspace(alias);
      assert.equal(retry.workspace.workspaceId, h.ref.workspaceId);
    },
  );
}

for (const phase of [
  "credentials",
  "failed credentials",
  "model selection",
  "compaction",
  "tree navigation",
]) {
  await test(
    `archive keeps the same runtime during pending ${phase}`,
    { timeout: 15_000 },
    async (t) => {
      const entered = gate();
      const finish = gate();
      let shutdowns = 0;
      let starts = 0;
      const pause = async () => {
        entered.release();
        await finish.promise;
      };
      const h = await fixture(
        t,
        (model) => response(model, "unused"),
        (pi) => {
          pi.on("session_start", () => {
            starts++;
          });
          pi.on("session_shutdown", () => {
            shutdowns++;
          });
          if (phase === "model selection") pi.on("model_select", pause);
        },
      );
      // Pi restores model changes only for existing conversations (a branch with messages).
      await h.driver.sendUserMessage(h.ref, { text: "Start the synthetic conversation" });
      await h.until(() => h.completions().length === 1);
      const session = h.runtime.session;
      const whileCompacting = async () => {
        // Pi marks both a manual compaction and a tree summary as compacting.
        const busy = t.mock.getter(session, "isCompacting", () => true);
        try {
          await pause();
        } finally {
          busy.mock.restore();
        }
      };
      let mutation: Promise<unknown>;
      if (phase === "compaction") {
        t.mock.method(session, "compact", whileCompacting);
        mutation = h.driver.compactSession(h.ref);
      } else if (phase === "tree navigation") {
        t.mock.method(session, "navigateTree", async () => {
          await whileCompacting();
          return { cancelled: false };
        });
        mutation = h.driver.navigateSessionTree(h.ref, "synthetic");
      } else {
        if (phase.endsWith("credentials")) {
          const auth = session.modelRuntime.getAuth.bind(session.modelRuntime);
          t.mock.method(
            session.modelRuntime,
            "getAuth",
            async (...args: Parameters<typeof auth>) => {
              await pause();
              if (phase === "failed credentials") throw new Error("synthetic failure");
              return auth(...args);
            },
          );
        }
        mutation = h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "other" });
      }
      await entered.promise;
      try {
        await h.driver.archiveSession(h.ref);
        assert.equal(shutdowns, 0);
        assert.ok((await h.driver.openSession(h.ref)).archivedAt);
        assert.equal(starts, 1);
        await assert.rejects(h.driver.archiveSessionIfIdle(h.ref), /not archived/);
      } finally {
        finish.release();
        if (phase === "failed credentials") await assert.rejects(mutation, /synthetic failure/);
        else await mutation;
      }
      assert.equal(shutdowns, 1, "deferred retirement runs after the mutation settles");
      await h.driver.unarchiveSession(h.ref);
      const reopened = await h.driver.openSession(h.ref);
      assert.equal(starts, 2);
      if (phase === "credentials" || phase === "model selection")
        assert.equal(reopened.config?.modelId, "other");
    },
  );
}

for (const phase of ["model change", "reload", "removal timeout", "restore"]) {
  await test(
    `failed workspace removal respects a deferred archive after ${phase}`,
    { timeout: 15_000 },
    async (t) => {
      const entered = gate(),
        finish = gate(),
        holder = gate();
      let starts = 0,
        quits = 0;
      const pause = async () => {
        entered.release();
        await finish.promise;
      };
      const h = await fixture(
        t,
        (model) => response(model, "unused"),
        (pi) => {
          pi.on("session_start", async () => {
            if (++starts === 2 && phase === "reload") await pause();
          });
          if (phase !== "reload") pi.on("model_select", pause);
          pi.on("session_shutdown", (event) => {
            if (event.reason === "quit") quits++;
          });
        },
        (catalog) => {
          t.mock.method(catalog.workspaces, "deleteWorkspace", async () => {
            throw new Error("synthetic catalog failure");
          });
          return catalog;
        },
      );
      const mutation =
        phase === "reload"
          ? h.driver.reloadSession(h.ref)
          : h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "other" });
      await entered.promise;
      await h.driver.archiveSession(h.ref);
      if (phase === "restore") await h.driver.unarchiveSession(h.ref);
      const timeout = phase === "removal timeout";
      const { supervisor } = h.driver as unknown as {
        supervisor: { trackRuntimeWork: (id: string, load: () => Promise<void>) => Promise<void> };
      };
      const pending = timeout
        ? supervisor.trackRuntimeWork(h.ref.workspaceId, () => holder.promise)
        : undefined;
      try {
        if (timeout) t.mock.timers.enable({ apis: ["setTimeout"] });
        const refusal = assert.rejects(
          h.driver.removeWorkspace(h.ref.workspaceId),
          timeout ? /still busy/ : /synthetic catalog failure/,
        );
        finish.release();
        await mutation;
        if (timeout) t.mock.timers.tick(10_000);
        await refusal;
      } finally {
        if (timeout) t.mock.timers.reset();
        holder.release();
        await pending;
      }
      const reopened = await h.driver.openSession(h.ref);
      if (phase === "restore") {
        assert.equal(reopened.archivedAt, undefined);
        assert.equal(quits, 0);
        assert.equal(starts, 1);
        return;
      }
      assert.ok(reopened.archivedAt);
      assert.equal(quits, 1);
      assert.equal(starts, phase === "reload" ? 3 : 2);
    },
  );
}

for (const phase of ["restore", "archive", "cold restore", "cold archive", "second restore"]) {
  const archive = phase.endsWith("archive");
  await test(
    `a newer ${phase} wins over a stale catalog read during reopen`,
    { timeout: 15_000 },
    async (t) => {
      const read = gate();
      const resume = gate();
      let hold = false;
      let beforeRead: (() => Promise<void>) | undefined;
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "unused"),
        undefined,
        (catalog) => {
          storage = catalog;
          const get = catalog.sessions.getSession;
          t.mock.method(catalog.sessions, "getSession", async (ref: Parameters<typeof get>[0]) => {
            if (!hold) return get(ref);
            hold = false;
            await beforeRead?.();
            const entry = await get(ref);
            read.release();
            await resume.promise;
            return entry;
          });
          return catalog;
        },
      );
      // Only the same supervisor can join its own pending shutdown.
      // A cold restart begins after the original writer released its lease.
      if (phase.startsWith("cold")) await retire(h);
      else await h.driver.archiveSession(h.ref);
      if (archive || phase === "second restore") await h.driver.unarchiveSession(h.ref);
      if (phase === "second restore") beforeRead = () => h.driver.archiveSession(h.ref);
      const driver = phase.startsWith("cold") ? h.restartedDriver(storage) : h.driver;
      hold = true;
      const opening = driver.openSession(h.ref);
      await read.promise;
      try {
        if (archive) await driver.archiveSession(h.ref);
        else await driver.unarchiveSession(h.ref);
      } finally {
        resume.release();
      }
      assert.equal(Boolean((await opening).archivedAt), archive);
      assert.equal(
        Boolean((await driver.listSessions(h.ref.workspaceId)).sessions[0]?.archivedAt),
        archive,
      );
      await driver.renameSession(h.ref, "Trigger a fresh snapshot");
      const list = await driver.listSessions(h.ref.workspaceId);
      assert.equal(Boolean(list.sessions[0]?.archivedAt), archive);
    },
  );
}

await test(
  "failed selection releases the archive guard and a selection listener can remove its workspace",
  { timeout: 15_000 },
  async (t) => {
    const h = await fixture(t, (model) => response(model, "unused"));
    await assert.rejects(
      h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "missing" }),
      /Unknown model/,
    );
    await h.driver.archiveSessionIfIdle(h.ref);
    await h.driver.openSession(h.ref);
    let removal: Promise<void> | undefined;
    t.after(
      h.driver.subscribe(h.ref, async (event) => {
        if (event.type === "sessionUpdated" && event.snapshot.config?.modelId === "other") {
          removal = h.driver.removeWorkspace(h.ref.workspaceId);
          await removal;
        }
      }),
    );
    await h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "other" });
    assert.ok(removal);
    await removal;
    assert.deepEqual((await h.driver.listWorkspaces()).workspaces, []);
  },
);

for (const intent of [
  "archive",
  "restore",
  "superseded archive",
  "superseded restore",
  "restore after removal",
]) {
  await test(
    `cold open persists a delayed ${intent} only if still current`,
    { timeout: 15_000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "unused"),
        undefined,
        (catalog) => {
          storage = catalog;
          return catalog;
        },
      );
      const archive = intent.endsWith("archive");
      await retire(h);
      if (archive) await h.driver.unarchiveSession(h.ref);
      const driver = h.restartedDriver(storage);
      const opening = gate();
      const writing = gate();
      const publish = gate();
      const commit = gate();
      const get = storage.sessions.getSession;
      let read = 0;
      t.mock.method(storage.sessions, "getSession", async (ref: Parameters<typeof get>[0]) => {
        const entry = await get(ref);
        if (++read === 1) {
          opening.release();
          await publish.promise;
        } else if (read === 2) {
          writing.release();
          await commit.promise;
        }
        return entry;
      });
      const set = (hide: boolean) =>
        hide ? driver.archiveSession(h.ref) : driver.unarchiveSession(h.ref);
      const open = driver.openSession(h.ref);
      await opening.promise;
      const pending = set(archive);
      await writing.promise;
      publish.release();
      assert.equal(Boolean((await open).archivedAt), archive);
      const writes = t.mock.method(storage.sessions, "upsertSession");
      const commits = t.mock.method(storage.sessions, "setArchivedAtForFile");
      const superseded = intent.startsWith("superseded");
      if (superseded) await set(!archive);
      if (intent === "restore after removal") await driver.removeWorkspace(h.ref.workspaceId);
      commit.release();
      await pending;
      assert.equal(writes.mock.callCount(), 0, "a bound thread never overwrites the row");
      const list = await driver.listSessions(h.ref.workspaceId);
      if (intent === "restore after removal") {
        assert.equal(list.sessions.length, 0);
        assert.equal(commits.mock.callCount(), 0);
        return;
      }
      assert.equal(Boolean(list.sessions[0]?.archivedAt), superseded ? !archive : archive);
      assert.equal(commits.mock.callCount(), 1, "only the latest intent persists");
    },
  );
}

for (const phase of ["commit", "legacy commit", "restore", "replace"]) {
  await test(
    `cold archive retires only the original adopted runtime (${phase})`,
    { timeout: 15_000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "unused"),
        undefined,
        (catalog) => (storage = catalog),
      );
      await retire(h);
      await h.driver.unarchiveSession(h.ref);
      const driver = h.restartedDriver(storage);
      const writing = gate(),
        resume = gate();
      const pause = async <T,>(write: Promise<T>) => {
        const result = await write;
        writing.release();
        await resume.promise;
        return result;
      };
      if (phase === "legacy commit") {
        Object.defineProperty(storage.sessions, "setArchivedAtForFile", { value: undefined });
        const upsert = storage.sessions.upsertSession;
        t.mock.method(
          storage.sessions,
          "upsertSession",
          (entry: Parameters<typeof upsert>[0]) => pause(upsert(entry)),
          { times: 1 },
        );
      } else {
        const set = storage.sessions.setArchivedAtForFile;
        t.mock.method(
          storage.sessions,
          "setArchivedAtForFile",
          (...args: Parameters<typeof set>) => pause(set(...args)),
          { times: 1 },
        );
      }
      const restore = phase === "restore";
      const archiving = driver.archiveSession(h.ref);
      try {
        await writing.promise;
        assert.ok((await driver.openSession(h.ref)).archivedAt);
        if (restore) await driver.unarchiveSession(h.ref);
        if (phase === "replace") {
          await driver.closeSession(h.ref);
          assert.ok((await driver.openSession(h.ref)).archivedAt);
        }
      } finally {
        resume.release();
        await archiving;
      }
      const { supervisor } = driver as unknown as {
        supervisor: { records: Map<string, { archiveShutdown?: Promise<void> }> };
      };
      await [...supervisor.records.values()][0]?.archiveShutdown;
      const entry = await storage.sessions.getSession(h.ref);
      assert.equal(Boolean(entry?.archivedAt), !restore);
      assert.ok(entry?.sessionFilePath);
      const lease = entry.sessionFilePath + ".lease";
      if (restore || phase === "replace") await files.access(lease);
      else await assert.rejects(files.access(lease), { code: "ENOENT" });
    },
  );
}

for (const unavailable of ["", "provider", "credentials"]) {
  await test(
    `an archived blank thread retains the exact model and thinking level${unavailable ? ` without ${unavailable}` : ""}`,
    { timeout: 15000 },
    async (t) => {
      const calls: string[] = [];
      const h = await fixture(t, (model) => {
        calls.push(model.provider + "/" + model.id);
        return response(model, "ok");
      });
      await h.driver.setSessionModel(h.ref, { provider: "z-selected", modelId: "chosen" });
      await h.driver.setSessionThinkingLevel(h.ref, "high");
      assert.equal(h.currentSession().thinkingLevel, "high");
      await h.driver.archiveSession(h.ref);
      await h.driver.unarchiveSession(h.ref);
      if (unavailable) {
        const path = join(h.root, "agent", "models.json");
        const saved = await readFile(path, "utf8");
        const config = JSON.parse(saved) as { providers: Record<string, { apiKey?: string }> };
        const selected = config.providers["z-selected"];
        assert.ok(selected);
        if (unavailable === "provider") delete config.providers["z-selected"];
        else delete selected.apiKey;
        await writeFile(path, JSON.stringify(config));
        await assert.rejects(h.driver.openSession(h.ref), /Unknown model|requires authentication/);
        assert.deepEqual(calls, []);
        await writeFile(path, saved);
      }
      await h.driver.openSession(h.ref);
      await h.driver.sendUserMessage(h.ref, { text: "first" });
      await h.until(() => h.completions().length === 1);
      assert.deepEqual(calls, ["z-selected/chosen"]);
      assert.equal(h.currentSession().thinkingLevel, "high");
    },
  );
}

async function retire(h: Awaited<ReturnType<typeof fixture>>) {
  await h.driver.archiveSession(h.ref);
  const { supervisor } = h.driver as unknown as {
    supervisor: { records: Map<string, { archiveShutdown?: Promise<void> }> };
  };
  await [...supervisor.records.values()][0]?.archiveShutdown;
}

await test("a restore committed after a workspace scan survives its bulk replacement", async (t) => {
  let storage!: JsonCatalogStore;
  const h = await fixture(
    t,
    (m) => response(m, "unused"),
    undefined,
    (s) => (storage = s),
  );
  await retire(h);
  const scanned = gate(),
    finish = gate();
  const replace = storage.replaceWorkspaceSessions.bind(storage);
  t.mock.method(
    storage,
    "replaceWorkspaceSessions",
    async (...args: Parameters<typeof replace>) => {
      scanned.release();
      await finish.promise;
      await replace(...args);
    },
  );
  const refreshing = h.driver.syncWorkspace(h.workspacePath, "Boundary");
  try {
    await scanned.promise;
    await h.driver.unarchiveSession(h.ref);
    assert.equal((await storage.sessions.getSession(h.ref))?.archivedAt, undefined);
  } finally {
    finish.release();
    await refreshing;
  }
  assert.equal((await storage.sessions.getSession(h.ref))?.archivedAt, undefined);
});

for (const change of ["updated", "deleted"]) {
  await test(
    "a failed retired bind does not reclaim a thread another writer " + change,
    async (t) => {
      const h = await fixture(t, (m) => response(m, "unused"));
      await retire(h);
      const { supervisor } = h.driver as unknown as {
        supervisor: { statMtimeMs: () => Promise<number | undefined> };
      };
      t.mock.method(
        supervisor,
        "statMtimeMs",
        async () => {
          throw new Error("failed baseline");
        },
        { times: 1 },
      );
      await assert.rejects(h.driver.openSession(h.ref), /failed baseline/);
      const { sessions } = new JsonCatalogStore({ catalogFilePath: join(h.root, "catalogs.json") });
      const entry = await sessions.getSession(h.ref);
      assert.ok(entry?.sessionFilePath);
      await assert.rejects(files.access(entry.sessionFilePath + ".lease"), { code: "ENOENT" });
      if (change === "deleted") {
        await sessions.deleteSession(h.ref);
        await assert.rejects(h.driver.unarchiveSession(h.ref), /not in the catalog/);
        assert.equal(await sessions.getSession(h.ref), undefined);
      } else {
        const newer = { ...entry, title: "Another writer" };
        await sessions.upsertSession(newer);
        await sessions.setStoppedReplyId(h.ref, "stop");
        await h.driver.unarchiveSession(h.ref);
        delete newer.archivedAt;
        assert.deepEqual(await sessions.getSession(h.ref), { ...newer, stoppedReplyId: "stop" });
      }
    },
  );
}

await test(
  "quit releases unrelated leases but retains a detached shutdown's lease",
  { timeout: 15000 },
  async (t) => {
    const entered = gate(),
      finish = gate(),
      released = gate();
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      (pi) => {
        pi.on("session_shutdown", async () => {
          entered.release();
          await finish.promise;
        });
      },
    );
    const file = h.currentSession().sessionManager.getSessionFile();
    assert.ok(file);
    const { supervisor } = h.driver as unknown as {
      supervisor: {
        claimSessionLease(file: string): Promise<string>;
        releaseLeasePath(path: string): Promise<void>;
      };
    };
    const other = await supervisor.claimSessionLease(join(h.root, "other.jsonl"));
    const release = supervisor.releaseLeasePath.bind(supervisor);
    let finished = false;
    const early: string[] = [];
    t.mock.method(supervisor, "releaseLeasePath", async (path: string) => {
      if (!finished && path !== other) early.push(path);
      await release(path);
      if (path === other) released.release();
    });
    await h.driver.archiveSession(h.ref);
    await entered.promise;
    const quitting = h.driver.releaseSessionLeases();
    try {
      await released.promise;
      assert.deepEqual(early, []);
      await files.access(file + ".lease");
    } finally {
      finished = true;
      finish.release();
      await quitting;
    }
    await assert.rejects(files.access(file + ".lease"), { code: "ENOENT" });
  },
);

for (const missing of ["provider", "credentials"]) {
  await test("explicit model recovery after losing " + missing, { timeout: 15000 }, async (t) => {
    const calls: string[] = [];
    const entered = gate(),
      finish = gate();
    const h = await fixture(
      t,
      (model) => {
        calls.push(model.provider + "/" + model.id);
        return response(model, "ok");
      },
      (pi) => {
        pi.on("session_start", async (_event, ctx) => {
          if (ctx.model?.id === "other") {
            entered.release();
            await finish.promise;
          }
        });
      },
    );
    if (missing === "credentials") {
      await h.driver.sendUserMessage(h.ref, { text: "first" });
      await h.until(() => h.completions().length === 1);
      calls.length = 0;
    }
    await h.driver.setSessionModel(h.ref, { provider: "z-selected", modelId: "chosen" });
    await retire(h);
    await h.driver.unarchiveSession(h.ref);
    const path = join(h.root, "agent", "models.json");
    const config = JSON.parse(await readFile(path, "utf8")) as {
      providers: Record<string, { apiKey?: string }>;
    };
    const old = config.providers["z-selected"];
    assert.ok(old);
    if (missing === "provider") delete config.providers["z-selected"];
    else delete old.apiKey;
    await writeFile(path, JSON.stringify(config));
    const send = () => h.driver.sendUserMessage(h.ref, { text: "blocked" });
    await assert.rejects(send(), /Unknown model|requires authentication/);
    await assert.rejects(
      h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "missing" }),
      /Unknown model/,
    );
    await assert.rejects(send(), /Unknown model|requires authentication/);
    // A blank file is especially important: Pi seeds initial choices on open.
    const file = h.currentSession().sessionManager.getSessionFile();
    assert.ok(file);
    const before = await readFile(file, "utf8");
    const target = config.providers["boundary-test"];
    assert.ok(target);
    const saved = JSON.stringify(config);
    delete target.apiKey;
    await writeFile(path, JSON.stringify(config));
    const choose = () =>
      h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "scripted" });
    await assert.rejects(choose(), /No API key|authentication/);
    assert.equal(await readFile(file, "utf8"), before);
    await writeFile(path, saved);
    const { supervisor } = h.driver as unknown as {
      supervisor: { statMtimeMs: () => Promise<number | undefined> };
    };
    t.mock.method(
      supervisor,
      "statMtimeMs",
      async () => {
        throw new Error("failed selection baseline");
      },
      { times: 1 },
    );
    await assert.rejects(choose(), /failed selection baseline/);
    assert.deepEqual(SessionManager.open(file).buildSessionContext().model, {
      provider: "z-selected",
      modelId: "chosen",
    });
    await assert.rejects(send(), /Unknown model|requires authentication/);
    const changing = h.driver.setSessionModel(h.ref, {
      provider: "boundary-test",
      modelId: "other",
    });
    try {
      await Promise.race([entered.promise, changing]);
      await assert.rejects(send(), /model/i);
      await assert.rejects(
        h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "scripted" }),
        /model/i,
      );
    } finally {
      finish.release();
      await changing;
    }
    assert.deepEqual(calls, []);
    await retire(h);
    const chosen = { provider: "boundary-test", modelId: "other" };
    assert.deepEqual(SessionManager.open(file).buildSessionContext().model, chosen);
    await h.driver.unarchiveSession(h.ref);
    const snapshot = await h.driver.openSession(h.ref);
    assert.equal(snapshot.config?.modelId, chosen.modelId);
    await h.driver.sendUserMessage(h.ref, { text: "after choice" });
    await h.until(() => calls.length === 1);
    assert.deepEqual(calls, ["boundary-test/other"]);
  });
}

for (const change of ["close", "delete", "redirect"]) {
  await test(
    "a retired model choice preserves the prior model on " + change,
    { timeout: 15000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      let binding = false;
      const h = await fixture(
        t,
        (m) => response(m, "unused"),
        (pi) => {
          pi.on("session_start", (_event, ctx) => {
            if (ctx.model?.id === "other") binding = true;
          });
        },
        (catalog) => (storage = catalog),
      );
      const file = h.currentSession().sessionManager.getSessionFile();
      assert.ok(file);
      await retire(h);
      await h.driver.unarchiveSession(h.ref);
      const reader = new JsonCatalogStore({ catalogFilePath: join(h.root, "catalogs.json") });
      const saved = await reader.sessions.getSession(h.ref);
      assert.ok(saved);
      const original = () => SessionManager.open(file).buildSessionContext().model;
      const prior = original();
      const paused = gate(),
        resume = gate();
      const get = storage.sessions.getSession;
      t.mock.method(storage.sessions, "getSession", async (...args: Parameters<typeof get>) => {
        const entry = await get(...args);
        // Close after Pi has seeded a blank file, before binding. Replace
        // the catalog row during the first ownership check after binding.
        if (
          args[1]?.fresh &&
          (change === "close" ? !binding && original()?.modelId === "other" : binding)
        ) {
          paused.release();
          await resume.promise;
        }
        return entry;
      });
      const changing = h.driver.setSessionModel(h.ref, {
        provider: "boundary-test",
        modelId: "other",
      });
      const redirected = { ...saved, sessionFilePath: join(h.root, "replacement.jsonl") };
      try {
        await Promise.race([paused.promise, changing]);
        if (change === "close") await h.driver.closeSession(h.ref);
        else if (change === "delete") await reader.sessions.deleteSession(h.ref);
        else await reader.sessions.upsertSession(redirected);
      } finally {
        resume.release();
      }
      await assert.rejects(changing, /closed|changed/);
      assert.deepEqual(original(), prior);
      assert.deepEqual(
        await reader.sessions.getSession(h.ref),
        change === "delete" ? undefined : change === "redirect" ? redirected : saved,
      );
      await assert.rejects(files.access(file + ".lease"), { code: "ENOENT" });
    },
  );
}

for (const phase of ["authentication", "provisional repair", "model hook", "missing token"]) {
  await test(
    "a retired model choice rejects a lease takeover during " + phase,
    { timeout: 15000 },
    async (t) => {
      const entered = gate(),
        resume = gate();
      const pause = async () => {
        entered.release();
        await resume.promise;
      };
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "unused"),
        (pi) => {
          pi.on("model_select", async (event) => {
            if (event.source === "set" && (phase === "model hook" || phase === "missing token"))
              await pause();
          });
        },
        (catalog) => (storage = catalog),
      );
      const file = h.currentSession().sessionManager.getSessionFile()!;
      await retire(h);
      await h.driver.unarchiveSession(h.ref);
      if (phase === "authentication") {
        const auth = ModelRegistry.prototype.getApiKeyAndHeaders;
        t.mock.method(
          ModelRegistry.prototype,
          "getApiKeyAndHeaders",
          async function (this: ModelRegistry, ...args: Parameters<typeof auth>) {
            const result = await auth.apply(this, args);
            await pause();
            return result;
          },
        );
      } else if (phase === "provisional repair") {
        const get = storage.sessions.getSession;
        t.mock.method(storage.sessions, "getSession", async (...args: Parameters<typeof get>) => {
          const row = await get(...args);
          if (
            args[1]?.fresh &&
            SessionManager.open(file).buildSessionContext().model?.modelId === "other"
          )
            await pause();
          return row;
        });
      }
      const changing = h.driver.setSessionModel(h.ref, {
        provider: "boundary-test",
        modelId: "other",
      });
      try {
        await Promise.race([entered.promise, changing.then(() => assert.fail("did not pause"))]);
        const path = file + ".lease";
        const owner = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
        const foreign = JSON.stringify({
          ...owner,
          token: phase === "missing token" ? undefined : "another writer",
        });
        await writeFile(path, foreign);
        const before = await readFile(file, "utf8");
        resume.release();
        await assert.rejects(changing, /lease|changed/);
        assert.equal(await readFile(file, "utf8"), before, "no commit or repair after takeover");
        assert.equal(await readFile(path, "utf8"), foreign, "the new writer keeps its lease");
      } finally {
        resume.release();
      }
    },
  );
}

await test(
  "a retired model choice cannot commit into a replaced file",
  { timeout: 15000 },
  async (t) => {
    const entered = gate(),
      resume = gate();
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      (pi) => {
        pi.on("session_start", async (_event, ctx) => {
          if (ctx.model?.id === "other") {
            entered.release();
            await resume.promise;
          }
        });
      },
    );
    const file = h.currentSession().sessionManager.getSessionFile();
    assert.ok(file);
    await retire(h);
    await h.driver.unarchiveSession(h.ref);
    const changing = h.driver.setSessionModel(h.ref, {
      provider: "boundary-test",
      modelId: "other",
    });
    const original = await readFile(file, "utf8");
    try {
      await Promise.race([entered.promise, changing]);
      await files.rename(file, file + ".prior");
      await writeFile(file, original);
    } finally {
      resume.release();
    }
    await assert.rejects(changing, /changed/);
    assert.equal(await readFile(file, "utf8"), original);
  },
);

async function openOtherWriter(h: Awaited<ReturnType<typeof fixture>>) {
  await retire(h);
  const writer = h.restartedDriver();
  await writer.openSession(h.ref);
  return writer;
}

for (const phase of ["replacement", "changed file"]) {
  await test(
    `original run subscribers receive only matching events (${phase})`,
    { timeout: 15_000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "Original"),
        undefined,
        (catalog) => (storage = catalog),
      );
      const { supervisor } = h.driver as unknown as {
        supervisor: {
          records: Map<
            string,
            {
              eventQueue: Promise<void>;
              sessionFile: string;
              title: string;
              listeners: Set<(event: SessionDriverEvent) => void>;
            }
          >;
        };
      };
      const [key, original] = [...supervisor.records.entries()][0]!;
      const entered = gate(),
        resume = gate();
      const stop = h.driver.subscribe(h.ref, async (event) => {
        if (event.type === "assistantDelta") {
          entered.release();
          await resume.promise;
        }
      });
      try {
        await h.driver.sendUserMessage(h.ref, { text: "First question" });
        await entered.promise;
        const writes = t.mock.method(storage.sessions, "upsertSession");
        const start = h.events.length;
        // A new record owns persistence. Only the old subscribers are awaiting
        // this run, and a different file must never inherit its snapshots.
        const matching = phase === "replacement";
        supervisor.records.set(key, {
          ...original,
          sessionFile: matching ? original.sessionFile : join(h.root, "unrelated.jsonl"),
          title: "Current title",
          listeners: new Set(),
        });
        const late: SessionDriverEvent[] = [];
        const unsubscribe = h.driver.subscribe(h.ref, (event) => {
          late.push(event);
        });
        late.length = 0; // subscribe supplies its own initial snapshot.
        resume.release();
        await original.eventQueue;
        unsubscribe();
        assert.equal(writes.mock.callCount(), 0);
        assert.deepEqual(late, []);
        const delivered = h.events.slice(start);
        if (!matching) {
          assert.deepEqual(delivered, []);
          return;
        }
        const terminal = delivered.filter(
          (event) => event.type === "assistantMessageEnded" || event.type === "runCompleted",
        );
        assert.deepEqual(
          terminal.map((event) => event.type),
          ["assistantMessageEnded", "runCompleted"],
        );
        for (const event of terminal) {
          assert.deepEqual(event.sessionRef, h.ref);
          assert.equal(event.runId, h.initialRunId());
        }
        for (const event of delivered) {
          if (event.type === "runCompleted" || event.type === "sessionUpdated")
            assert.equal(event.snapshot.title, "Current title");
        }
      } finally {
        resume.release();
        await original.eventQueue;
        supervisor.records.set(key, original);
        stop();
      }
    },
  );
}

await test(
  "delayed completion keeps original run facts after a newer failed run",
  { timeout: 15_000 },
  async (t) => {
    let first = true;
    const h = await fixture(t, (model) =>
      first ? response(model, "First reply") : response(model, "", "Later failure"),
    );
    const entered = gate(),
      resume = gate();
    t.after(
      h.driver.subscribe(h.ref, async (event) => {
        if (event.type === "runCompleted") {
          entered.release();
          await resume.promise;
        }
      }),
    );
    const seen: SessionDriverEvent[] = [];
    t.after(
      h.driver.subscribe(h.ref, (event) => {
        seen.push(event);
      }),
    );
    try {
      await h.driver.sendUserMessage(h.ref, { text: "First" });
      await entered.promise;
      await retire(h);
      await h.driver.openSession(h.ref);
      await h.driver.renameSession(h.ref, "Current title");
      first = false;
      await h.driver.sendUserMessage(h.ref, { text: "Second" });
      await retire(h);
    } finally {
      resume.release();
    }
    await h.until(() => h.failures().length === 1);
    const original = h.completions()[0]!;
    assert.ok(original.snapshot.usage?.totals);
    const late = seen.find((event) => event.type === "runCompleted");
    const { sessions } = await h.driver.listSessions(h.ref.workspaceId);
    const current = sessions.find((item) => item.sessionRef.sessionId === h.ref.sessionId);
    assert.ok(current?.archivedAt);
    assert.equal(current.status, "failed");
    assert.deepEqual(late, {
      ...original,
      snapshot: {
        ...original.snapshot,
        title: "Current title",
        archivedAt: current.archivedAt,
      },
    });
  },
);

for (const phase of ["retire", "reopen", "during completion", "switch", "switch failure"]) {
  await test(
    `slow event subscriber preserves current session state (${phase})`,
    { timeout: 15_000 },
    async (t) => {
      const h = await fixture(
        t,
        (model) =>
          response(model, "First reply", phase === "switch failure" ? "Failed reply" : undefined),
        (pi) => {
          pi.registerCommand("fresh-thread", {
            description: "Start a fresh session",
            handler: async (_, ctx) => {
              await ctx.newSession();
            },
          });
        },
      );
      const { supervisor } = h.driver as unknown as {
        supervisor: { records: Map<string, { eventQueue: Promise<void> }> };
      };
      const record = [...supervisor.records.values()][0]!;
      const entered = gate(),
        release = gate();
      const waitFor =
        phase === "switch failure"
          ? "runFailed"
          : phase === "during completion"
            ? "runCompleted"
            : "assistantDelta";
      const stop = h.driver.subscribe(h.ref, async (event) => {
        if (event.type === waitFor) {
          entered.release();
          await release.promise;
        }
      });
      const seen: SessionDriverEvent[] = [];
      const unsubscribe = h.driver.subscribe(h.ref, (event) => {
        seen.push(event);
      });
      const switched = phase.startsWith("switch");
      const late: SessionDriverEvent[] = [];
      const listener = (event: SessionDriverEvent) => {
        late.push(event);
      };
      const disconnect = h.driver.subscribe(h.ref, listener);
      try {
        await h.driver.sendUserMessage(h.ref, { text: "Original" });
        await entered.promise;
        const queued = record.eventQueue;
        if (switched) {
          await h.driver.sendUserMessage(h.ref, { text: "/fresh-thread" });
          const next = { ...h.ref, sessionId: h.currentSession().sessionId };
          assert.notEqual(next.sessionId, h.ref.sessionId);
          t.after(() => h.driver.closeSession(next));
          disconnect();
          t.after(h.driver.subscribe(next, listener));
          t.after(
            h.driver.subscribe(next, (event) => {
              late.push(event);
            }),
          );
          late.length = 0;
        } else if (phase === "retire") {
          await retire(h);
        } else {
          const writer = await openOtherWriter(h);
          await writer.renameSession(h.ref, "New title");
          await writer.closeSession(h.ref);
          await h.driver.openSession(h.ref);
        }
        seen.length = 0;
        release.release();
        await queued;
        if (switched) {
          assert.ok(!late.some((event) => event.sessionRef.sessionId === h.ref.sessionId));
          const run = seen.filter((event) => event.sessionRef.sessionId === h.ref.sessionId);
          // The old run must finish in order. It cannot refresh the destination's UI.
          assert.deepEqual(
            run.map((event) => event.type),
            phase === "switch failure"
              ? ["runFailed"]
              : [
                  "assistantDelta",
                  "assistantMessageEnded",
                  "assistantMessagePersisted",
                  "runCompleted",
                ],
          );
          for (const event of run) assert.equal(event.runId, h.initialRunId());
          return;
        }
        const snapshots = seen.filter(
          (event) => event.type === "runCompleted" || event.type === "sessionUpdated",
        );
        assert.equal(snapshots.filter((event) => event.type === "runCompleted").length, 1);
        assert.equal(snapshots.at(-1)?.type, "sessionUpdated");
        for (const { snapshot } of snapshots) {
          assert.ok(snapshot.archivedAt);
          assert.equal(snapshot.status, "idle");
          if (phase !== "retire") assert.equal(snapshot.title, "New title");
        }
      } finally {
        release.release();
        disconnect();
        stop();
        unsubscribe();
        await record.eventQueue;
      }
    },
  );
}

for (const phase of [
  "before open",
  "after open",
  "archive",
  "sync archive",
  "new restore",
  "send",
  "unsupported",
]) {
  await test(
    `failed archive mutation rolls back only its own request (${phase})`,
    { timeout: 15_000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "Replied"),
        undefined,
        (catalog) => (storage = catalog),
      );
      await retire(h);
      const archive = phase === "archive" || phase === "sync archive";
      if (archive) await h.driver.unarchiveSession(h.ref);
      const previous = (await storage.sessions.getSession(h.ref))?.archivedAt;
      const pause = pauseCatalogRead(t, storage);
      const opening = h.driver.openSession(h.ref);
      await pause.read.promise;
      const writing = gate(),
        fail = gate();
      t.mock.method(
        storage.sessions,
        "setArchivedAtForFile",
        async () => {
          writing.release();
          await fail.promise;
          if (phase === "before open" || archive) return undefined;
          throw new Error("synthetic refusal");
        },
        { times: 1 },
      );
      const rejected = assert.rejects(
        archive ? h.driver.archiveSession(h.ref) : h.driver.unarchiveSession(h.ref),
        /safely|synthetic refusal/,
      );
      try {
        await writing.promise;
        if (phase === "before open") {
          fail.release();
          await rejected;
        }
        pause.resume.release();
        const opened = await opening;
        const superseded = phase === "new restore" || phase === "send";
        if (phase === "new restore") await h.driver.unarchiveSession(h.ref);
        if (phase === "send") await h.driver.sendUserMessage(h.ref, { text: "Revive" });
        if (phase === "after open" || archive)
          await h.driver.renameSession(h.ref, "Concurrent rename");
        if (phase === "sync archive") await h.driver.syncWorkspace(h.workspacePath, "Boundary");
        if (phase === "unsupported") {
          Object.defineProperty(storage.sessions, "updateSessionKeepingArchive", {
            value: undefined,
          });
          const writes = t.mock.method(storage.sessions, "upsertSession");
          await assert.rejects(h.driver.renameSession(h.ref, "Concurrent rename"), /safely/);
          assert.equal(writes.mock.callCount(), 0);
        }
        fail.release();
        await rejected;
        if (phase === "before open") assert.equal(opened.archivedAt, previous);
        const expected = superseded ? undefined : previous;
        if (phase === "after open" || archive) {
          const saved = await storage.sessions.getSession(h.ref);
          assert.equal(saved?.title, "Concurrent rename");
          assert.equal(saved?.archivedAt, expected);
          const corrected = h.events.at(-1);
          assert.ok(corrected?.type === "sessionUpdated");
          assert.equal(corrected.snapshot.archivedAt, expected);
        }
        assert.equal((await h.driver.openSession(h.ref)).archivedAt, expected);
        await h.driver.renameSession(h.ref, "Force a later snapshot");
        assert.equal((await storage.sessions.getSession(h.ref))?.archivedAt, expected);
      } finally {
        fail.release();
        pause.resume.release();
        await Promise.allSettled([opening, rejected]);
      }
    },
  );
}

await test(
  "failed archive preserves a restore committed during the same cold open",
  { timeout: 15000 },
  async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      undefined,
      (catalog) => (storage = catalog),
    );
    await retire(h);
    const driver = h.restartedDriver(storage);
    const pause = pauseCatalogRead(t, storage);
    const opening = driver.openSession(h.ref);
    await pause.read.promise;
    try {
      await driver.unarchiveSession(h.ref);
      t.mock.method(storage.sessions, "setArchivedAtForFile", async () => undefined);
      await assert.rejects(driver.archiveSession(h.ref), /safely/);
    } finally {
      pause.resume.release();
    }
    assert.equal((await opening).archivedAt, undefined);
  },
);

for (const phase of ["listener", "reopened", "writing"]) {
  await test(
    `archive fences queued event writes during ${phase}`,
    { timeout: 15_000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "Original reply"),
        undefined,
        (catalog) => (storage = catalog),
      );
      const { supervisor } = h.driver as unknown as {
        supervisor: {
          records: Map<string, { eventQueue: Promise<void>; archiveShutdown?: Promise<void> }>;
          releaseSessionLease(): Promise<void>;
        };
      };
      const record = [...supervisor.records.values()][0]!;
      const listening = gate(),
        resume = gate(),
        finish = gate();
      const events: string[] = [];
      const unsubscribe = h.driver.subscribe(h.ref, async (event) => {
        if (event.type === "assistantDelta") {
          listening.release();
          await resume.promise;
        }
        if (event.type === "assistantMessageEnded" || event.type === "runCompleted")
          events.push(event.type);
      });
      try {
        await h.driver.sendUserMessage(h.ref, { text: "First question" });
        await listening.promise;
        assert.ok(h.rawEvents.some((event) => event.type === "agent_settled"));
        const queued = record.eventQueue;
        if (phase === "writing") {
          // Let the next queued snapshot start, but hold its conditional write.
          const writing = gate(),
            disposed = gate();
          const save = storage.sessions.updateSessionKeepingArchive;
          t.mock.method(
            storage.sessions,
            "updateSessionKeepingArchive",
            async (...args: Parameters<typeof save>) => {
              writing.release();
              await finish.promise;
              return save(...args);
            },
            { times: 1 },
          );
          const dispose = h.runtime.dispose.bind(h.runtime);
          t.mock.method(h.runtime, "dispose", async () => {
            await dispose();
            disposed.release();
          });
          const release = t.mock.method(supervisor, "releaseSessionLease");
          resume.release();
          await writing.promise;
          await h.driver.archiveSession(h.ref);
          await disposed.promise;
          await nextEventLoopTurn();
          const early = release.mock.callCount();
          finish.release();
          await record.archiveShutdown;
          assert.equal(early, 0, "lease released before the snapshot finished");
          assert.equal(release.mock.callCount(), 1);
        } else {
          // Another driver can reopen while the listener is still waiting.
          const writer = await openOtherWriter(h);
          await writer.renameSession(h.ref, "New owner's title");
          await writer.closeSession(h.ref);
          const latest = await storage.sessions.getSession(h.ref);
          assert.equal(latest?.title, "New owner's title");
          if (phase === "reopened") await h.driver.openSession(h.ref);
          const writes = t.mock.method(storage.sessions, "upsertSession");
          resume.release();
          await queued;
          assert.deepEqual(await storage.sessions.getSession(h.ref), latest);
          assert.equal(writes.mock.callCount(), 0, "old events wrote through another runtime");
        }
        await queued;
        assert.deepEqual(events, ["assistantMessageEnded", "runCompleted"]);
      } finally {
        resume.release();
        finish.release();
        unsubscribe();
        await record.eventQueue;
      }
    },
  );
}

for (const unavailable of ["provider", "credentials"]) {
  await test(
    `another writer's selected model cannot fall back without its ${unavailable}`,
    { timeout: 15_000 },
    async (t) => {
      const calls: string[] = [];
      const starts: string[] = [];
      let file = "";
      let switchError: unknown;
      const h = await fixture(
        t,
        (model) => {
          calls.push(model.id);
          return response(model, "ok");
        },
        (pi) => {
          pi.registerCommand("switch-target", {
            description: "Switch to the retired thread",
            handler: async (_, ctx) => {
              try {
                await ctx.switchSession(file);
              } catch (error) {
                switchError = error;
              }
            },
          });
          pi.on("session_start", (_event, ctx) => {
            starts.push(ctx.model?.id ?? "none");
          });
        },
      );
      await h.driver.sendUserMessage(h.ref, { text: "first" });
      await h.until(() => h.completions().length === 1);
      file = h.currentSession().sessionFile!;
      const writer = await openOtherWriter(h);
      await writer.setSessionModel(h.ref, { provider: "z-selected", modelId: "chosen" });
      await writer.closeSession(h.ref);

      const path = join(h.root, "agent", "models.json");
      const saved = await readFile(path, "utf8");
      const config = JSON.parse(saved) as { providers: Record<string, { apiKey?: string }> };
      const selected = config.providers["z-selected"];
      assert.ok(selected);
      if (unavailable === "provider") delete config.providers["z-selected"];
      else delete selected.apiKey;
      await writeFile(path, JSON.stringify(config));
      await h.driver.unarchiveSession(h.ref);
      await assert.rejects(h.driver.openSession(h.ref), /selected model/i);
      await assert.rejects(h.driver.sendUserMessage(h.ref, { text: "blocked" }), /selected model/i);
      assert.deepEqual(starts, ["scripted"]);
      assert.deepEqual(calls, ["scripted"]);

      const source = await h.driver.createSession({
        workspaceId: h.ref.workspaceId,
        path: h.workspacePath,
      });
      t.after(() => h.driver.closeSession(source.ref));
      await h.driver.sendUserMessage(source.ref, { text: "/switch-target" });
      assert.deepEqual(starts, ["scripted", "scripted"], "no substituted target started");
      assert.match(String(switchError), /selected model/i);
      assert.deepEqual(calls, ["scripted"]);
      await assert.rejects(files.access(file + ".lease"), { code: "ENOENT" });

      await writeFile(path, saved);
      await h.driver.openSession(h.ref);
      await h.driver.sendUserMessage(h.ref, { text: "next" });
      await h.until(() => h.completions().length === 2);
      assert.deepEqual(starts, ["scripted", "scripted", "chosen"]);
      assert.deepEqual(calls, ["scripted", "chosen"]);
    },
  );
}

for (const change of ["model", "thinking", "blank model", "title"]) {
  await test(
    `archived thread uses the right selection after another writer changes ${change}`,
    { timeout: 15_000 },
    async (t) => {
      const h = await fixture(t, (model) => response(model, "ok"));
      const blank = change === "blank model";
      if (!blank) {
        await h.driver.setSessionModel(h.ref, { provider: "z-selected", modelId: "chosen" });
        await h.driver.setSessionThinkingLevel(h.ref, "high");
        await h.driver.sendUserMessage(h.ref, { text: "first" });
        await h.until(() => h.completions().length === 1);
        // A title-only write must not discard the unpersisted runtime choice.
        if (change === "title") h.currentSession().agent.state.thinkingLevel = "low";
      }
      const writer = await openOtherWriter(h);
      if (change === "title") await writer.renameSession(h.ref, "Renamed");
      else if (change === "thinking") await writer.setSessionThinkingLevel(h.ref, "low");
      else await writer.setSessionModel(h.ref, { provider: "boundary-test", modelId: "other" });
      await writer.closeSession(h.ref);
      if (change === "model") {
        // The former provider is no longer available. Reopening must not resolve it.
        const path = join(h.root, "agent", "models.json");
        const config = JSON.parse(await readFile(path, "utf8")) as {
          providers: Record<string, unknown>;
        };
        delete config.providers["z-selected"];
        await writeFile(path, JSON.stringify(config));
      }
      await h.driver.unarchiveSession(h.ref);
      await h.driver.openSession(h.ref);
      const switched = change === "model" || blank;
      assert.equal(h.currentSession().model?.id, switched ? "other" : "chosen");
      assert.equal(h.currentSession().thinkingLevel, switched ? "off" : "low");
    },
  );
}

for (const phase of ["archive", "restore", "pending", "create"]) {
  await test(`archive during extension startup with ${phase}`, { timeout: 15_000 }, async (t) => {
    const entered = gate(),
      resume = gate();
    let starts = 0,
      shutdowns = 0;
    let id = "";
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      (pi) => {
        pi.on("session_start", async (_, ctx) => {
          if (++starts !== 2) return;
          id = ctx.sessionManager.getSessionId();
          entered.release();
          await resume.promise;
        });
        pi.on("session_shutdown", () => {
          shutdowns++;
        });
      },
    );
    const fresh = phase === "create";
    if (!fresh) {
      await h.driver.archiveSession(h.ref);
      await h.driver.unarchiveSession(h.ref);
    }
    const opening = fresh
      ? h.driver.createSession({ workspaceId: h.ref.workspaceId, path: h.workspacePath })
      : h.driver.openSession(h.ref);
    await entered.promise;
    const ref = { ...h.ref, sessionId: id };
    if (fresh) t.after(() => h.driver.closeSession(ref));
    const before = fresh ? 0 : 1;
    try {
      await h.driver.archiveSession(ref);
      if (phase === "restore") await h.driver.unarchiveSession(ref);
      if (phase === "pending") await h.currentSession().followUp("Keep this queued");
      assert.equal(shutdowns, before);
    } finally {
      resume.release();
    }
    if (phase === "archive") await assert.rejects(opening, /closed while reopening/);
    else await opening;
    const retired = fresh || phase === "archive";
    if (retired) await h.driver.unarchiveSession(ref);
    const opened = await h.driver.openSession(ref);
    assert.equal(shutdowns, before + Number(retired));
    assert.equal(starts, retired ? 3 : 2);
    assert.equal(Boolean(opened.archivedAt), phase === "pending");
    if (phase === "pending")
      assert.deepEqual(h.currentSession().getFollowUpMessages(), ["Keep this queued"]);
  });
}

for (const change of ["new failure", "stop", "rename"]) {
  await test(
    `archived outcome after another writer's ${change}`,
    { timeout: 15_000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      let first = true;
      const h = await fixture(
        t,
        (model) => (first ? response(model, "Done") : response(model, "", "Later failure")),
        undefined,
        (catalog) => (storage = catalog),
      );
      await h.driver.sendUserMessage(h.ref, { text: "First" });
      await h.until(() => h.completions().length === 1);
      first = false;
      const reply = h.currentSession().sessionManager.getLeafId();
      assert.ok(reply);
      const writer = await openOtherWriter(h);
      if (change === "new failure") {
        const failed = gate();
        const unsubscribe = writer.subscribe(h.ref, (event) => {
          if (event.type === "runFailed") failed.release();
        });
        await writer.sendUserMessage(h.ref, { text: "Another question" });
        await failed.promise;
        unsubscribe();
      } else if (change === "stop") {
        await storage.sessions.setStoppedReplyId(h.ref, reply);
      } else await writer.renameSession(h.ref, "Renamed");
      await writer.closeSession(h.ref);
      await h.driver.unarchiveSession(h.ref);
      const update = h.events.at(-1);
      assert.ok(update?.type === "sessionUpdated");
      assert.equal(update.snapshot.lastRunOutcome, change === "rename" ? "completed" : undefined);
      const opened = await h.driver.openSession(h.ref);
      assert.equal(
        opened.lastRunOutcome,
        change === "new failure" ? "failed" : change === "stop" ? "stopped" : "completed",
      );
    },
  );
}

for (const change of [
  "tip",
  "root",
  "non-tip",
  "empty",
  "missing header",
  "missing ID",
  "unterminated",
  "during load",
]) {
  await test(
    `retired same-path ${change} replacement fails before history and runtime`,
    { timeout: 15000 },
    async (t) => {
      let starts = 0;
      const h = await fixture(
        t,
        (model) => response(model, "Original answer"),
        (pi) => {
          pi.on("session_start", () => {
            starts++;
          });
        },
      );
      const session = h.currentSession();
      const manager = session.sessionManager;
      const path = manager.getSessionFile();
      const earlier = manager.getLeafId();
      assert.ok(path && earlier);
      const earlierHistory = await h.driver.getTranscript(h.ref);
      await h.driver.sendUserMessage(h.ref, { text: "Original question" });
      await h.until(() => h.completions().length === 1);
      if (change === "root") manager.resetLeaf();
      if (change === "non-tip") manager.branch(earlier);
      const leaf = manager.getLeafId();
      const before =
        change === "root" || change === "non-tip"
          ? earlierHistory
          : await h.driver.getTranscript(h.ref);
      await retire(h);
      assert.deepEqual(await h.driver.getTranscript(h.ref), before);
      const original = await readFile(path, "utf8");
      const replacement = original
        .replace(h.ref.sessionId, "00000000-0000-4000-8000-000000000001")
        .replaceAll("Original answer", "Foreign answer");
      assert.ok(!replacement.split("\n")[0]?.includes(h.ref.sessionId));
      let foreign = replacement;
      if (change === "empty") foreign = "";
      if (change === "missing header") foreign = replacement.slice(replacement.indexOf("\n") + 1);
      if (change === "missing ID") foreign = replacement.replace('"id":', '"other":');
      if (change === "unterminated") foreign = replacement.trimEnd();
      if (change === "during load") {
        // Simulate a valid header being replaced between its check and Pi's own read.
        const open = SessionManager.open;
        t.mock.method(
          SessionManager,
          "open",
          (source: string) => {
            assert.equal(source, path);
            writeFileSync(path, foreign);
            return open(source);
          },
          { times: 2 },
        );
      } else await writeFile(path, foreign);
      const observed = h.events.length;
      const mismatch = /archived thread is missing or has changed/;
      await assert.rejects(h.driver.getTranscript(h.ref), mismatch);
      if (change === "during load") await writeFile(path, original);
      await assert.rejects(h.driver.openSession(h.ref), mismatch);
      assert.equal(h.currentSession(), session, "must refuse before creating a runtime");
      assert.equal(starts, 1);
      assert.equal(h.events.length, observed, "no update reached the original subscribers");
      assert.equal(
        await readFile(path, "utf8"),
        foreign,
        "even an empty or unterminated replacement must stay unchanged",
      );

      // Return the original file to the same path. The lease and branch must still work.
      await writeFile(path, original);
      assert.deepEqual(await h.driver.getTranscript(h.ref), before);
      assert.equal((await h.driver.openSession(h.ref)).ref.sessionId, h.ref.sessionId);
      assert.equal(h.currentSession().sessionManager.getLeafId(), leaf);
      assert.equal(starts, 2);
    },
  );
}

for (const branch of ["root", "non-tip"]) {
  await test(
    `retired ${branch} selection cannot move to a replacement file`,
    { timeout: 15_000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "Saved"),
        undefined,
        (catalog) => (storage = catalog),
      );
      const manager = h.currentSession().sessionManager;
      const earlier = manager.getLeafId();
      assert.ok(earlier);
      await h.driver.sendUserMessage(h.ref, { text: "Question" });
      await h.until(() => h.completions().length === 1);
      if (branch === "root") manager.resetLeaf();
      else manager.branch(earlier);
      await h.driver.archiveSession(h.ref);
      const entry = await storage.sessions.getSession(h.ref);
      assert.ok(entry?.sessionFilePath);
      // Matching entry IDs alone cannot authorize reusing the old branch.
      const replacement = join(h.root, "replacement.jsonl");
      await writeFile(replacement, await readFile(entry.sessionFilePath));
      await storage.sessions.upsertSession({ ...entry, sessionFilePath: replacement });
      await assert.rejects(h.driver.getTranscript(h.ref), /changed in the catalog/);
    },
  );
}

await test(
  "an archive during reopen baseline refresh keeps the newer retirement",
  { timeout: 15_000 },
  async (t) => {
    let starts = 0;
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      (pi) => {
        pi.on("session_start", async () => {
          pi.setActiveTools(++starts === 2 ? ["read"] : ["read", "edit"]);
        });
      },
      undefined,
      ["read", "edit"],
    );
    await h.driver.setSessionModel(h.ref, { provider: "z-selected", modelId: "chosen" });
    await h.driver.setSessionThinkingLevel(h.ref, "high");
    await h.driver.archiveSession(h.ref);
    await h.driver.unarchiveSession(h.ref);

    const reading = gate();
    const resume = gate();
    const { supervisor } = h.driver as unknown as {
      supervisor: { statMtimeMs: () => Promise<number | undefined> };
    };
    t.mock.method(supervisor, "statMtimeMs", async () => {
      reading.release();
      await resume.promise;
      return undefined;
    });
    const opening = h.driver.openSession(h.ref);
    await reading.promise;
    try {
      assert.deepEqual(h.currentSession().getActiveToolNames(), ["read"]);
      await h.driver.archiveSession(h.ref);
    } finally {
      resume.release();
    }
    const [result] = await Promise.allSettled([opening]);
    await h.driver.unarchiveSession(h.ref);
    await h.driver.openSession(h.ref);
    assert.deepEqual(h.currentSession().getActiveToolNames(), ["read"]);
    assert.equal(h.currentSession().model?.id, "chosen");
    assert.equal(h.currentSession().thinkingLevel, "high");
    assert.equal(result.status, "rejected");
    assert.match(String(result.reason), /closed while reopening/);
  },
);

for (const fail of [false, true]) {
  await test(
    `reopened tools cannot accept input during ${fail ? "failed" : "successful"} startup`,
    { timeout: 15000 },
    async (t) => {
      const entered = gate(),
        resume = gate();
      let starts = 0;
      let sent = 0;
      const h = await fixture(
        t,
        (m) => {
          sent++;
          return response(m, "ok");
        },
        (pi) => {
          pi.on("session_start", async () => {
            if (++starts !== 2) return;
            entered.release();
            await resume.promise;
            pi.setActiveTools(["read"]);
          });
        },
        undefined,
        ["read", "edit"],
      );
      await retire(h);
      if (fail) {
        const { supervisor } = h.driver as unknown as {
          supervisor: { statMtimeMs: () => Promise<number | undefined> };
        };
        t.mock.method(
          supervisor,
          "statMtimeMs",
          async () => {
            throw new Error("failed baseline");
          },
          { times: 1 },
        );
      }
      const opening = h.driver.openSession(h.ref);
      await entered.promise;
      try {
        await assert.rejects(h.driver.sendUserMessage(h.ref, { text: "too early" }), /opening/);
        const now = new Date().toISOString();
        await assert.rejects(
          h.driver.replaceQueuedMessages(h.ref, [
            { id: "e", mode: "followUp", text: "also early", createdAt: now, updatedAt: now },
          ]),
          /opening/,
        );
        await h.driver.cancelCurrentRun(h.ref);
      } finally {
        resume.release();
        if (fail) await assert.rejects(opening, /failed baseline/);
        else await opening;
      }
      assert.equal(sent, 0);
      if (!fail) {
        assert.deepEqual(h.currentSession().getActiveToolNames(), ["read"]);
        await h.driver.sendUserMessage(h.ref, { text: "ready" });
        assert.equal(sent, 1);
      }
    },
  );
}

for (const branch of ["populated", "root", "empty"]) {
  await test(
    `switchSession builds the retired ${branch} context before session_start`,
    { timeout: 15000 },
    async (t) => {
      let file = "";
      let startupLeaf: string | null | undefined;
      const h = await fixture(
        t,
        (model) => response(model, "ok"),
        (pi) => {
          pi.registerCommand("switch-target", {
            description: "Switch to the retired thread",
            handler: async (_, ctx) => {
              await ctx.switchSession(file);
            },
          });
          pi.on("session_start", (_, ctx) => {
            if (ctx.sessionManager.getSessionFile() === file)
              startupLeaf = ctx.sessionManager.getLeafId();
          });
        },
      );
      const manager = h.currentSession().sessionManager;
      file = manager.getSessionFile()!;
      await h.driver.setSessionModel(h.ref, { provider: "z-selected", modelId: "chosen" });
      await h.driver.setSessionThinkingLevel(h.ref, "high");
      if (branch === "populated") {
        await h.driver.sendUserMessage(h.ref, { text: "first" });
        await h.until(() => h.completions().length === 1);
      }
      const leaf = branch === "root" ? null : manager.getLeafId();
      const history = h.currentSession().messages.slice();
      await h.driver.sendUserMessage(h.ref, { text: "different branch" });
      await h.until(() => h.completions().length === (branch === "populated" ? 2 : 1));
      if (leaf === null) manager.resetLeaf();
      else manager.branch(leaf);
      await retire(h);
      const before = await h.driver.getTranscript(h.ref);
      const source = await h.driver.createSession({
        workspaceId: h.ref.workspaceId,
        path: h.workspacePath,
      });
      await h.driver.sendUserMessage(source.ref, { text: "/switch-target" });
      assert.equal(h.currentSession().sessionId, h.ref.sessionId);
      assert.equal(startupLeaf, leaf);
      assert.equal(h.currentSession().sessionManager.getLeafId(), leaf);
      assert.equal(h.currentSession().model?.id, "chosen");
      assert.equal(h.currentSession().thinkingLevel, "high");
      assert.deepEqual(h.currentSession().messages, history);
      assert.deepEqual(await h.driver.getTranscript(h.ref), before);
    },
  );
}

for (const change of [
  "path",
  "id",
  "catalog",
  "lease",
  "foreign lease",
  "model",
  "close",
  "close during adoption",
]) {
  await test(
    `switchSession refuses a retired target with changed ${change}`,
    { timeout: 15000 },
    async (t) => {
      let file = "";
      let refusal: unknown;
      let starts = 0;
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "unused"),
        (pi) => {
          pi.registerCommand("switch-target", {
            description: "Switch to the retired thread",
            handler: async (_, ctx) => {
              try {
                await ctx.switchSession(file);
              } catch (error) {
                refusal = error;
              }
            },
          });
          pi.on("session_start", () => {
            starts++;
          });
        },
        (s) => (storage = s),
      );
      file = h.currentSession().sessionFile!;
      if (change === "model")
        await h.driver.setSessionModel(h.ref, { provider: "z-selected", modelId: "chosen" });
      await retire(h);
      const source = await h.driver.createSession({
        workspaceId: h.ref.workspaceId,
        path: h.workspacePath,
      });
      t.after(() => h.driver.closeSession(source.ref));
      const copy = join(h.root, "other.jsonl");
      if (change === "path") {
        await files.copyFile(file, copy);
        file = copy;
      } else if (change === "id") {
        await writeFile(file, (await readFile(file, "utf8")).replace(h.ref.sessionId, "other"));
      } else if (change === "catalog") {
        const row = await storage.sessions.getSession(h.ref);
        assert.ok(row);
        await storage.sessions.upsertSession({ ...row, sessionFilePath: copy });
      } else if (change === "close") {
        const get = storage.sessions.getSession;
        t.mock.method(storage.sessions, "getSession", async (...args: Parameters<typeof get>) => {
          const row = await get(...args);
          if (args[0].sessionId === h.ref.sessionId && args[1]?.fresh)
            await h.driver.closeSession(h.ref);
          return row;
        });
      } else if (change === "close during adoption") {
        const { supervisor } = h.driver as unknown as {
          supervisor: { disposeRecordRuntime: (record: { ref: typeof h.ref }) => Promise<void> };
        };
        const dispose = supervisor.disposeRecordRuntime.bind(supervisor);
        t.mock.method(
          supervisor,
          "disposeRecordRuntime",
          async (record: { ref: typeof h.ref }) => {
            await dispose(record);
            if (record.ref.sessionId === h.ref.sessionId) await h.driver.closeSession(h.ref);
          },
          { times: 1 },
        );
      } else if (change === "model") {
        const path = join(h.root, "agent", "models.json");
        const config = JSON.parse(await readFile(path, "utf8")) as {
          providers: Record<string, unknown>;
        };
        delete config.providers["z-selected"];
        await writeFile(path, JSON.stringify(config));
      } else {
        const managerOpen = SessionManager.open;
        const { supervisor } = h.driver as unknown as {
          supervisor: { heldLeasePaths: Set<string> };
        };
        t.mock.method(
          SessionManager,
          "open",
          (path: string) => {
            if (change === "lease") supervisor.heldLeasePaths.delete(path + ".lease");
            else {
              const lease = JSON.parse(readFileSync(path + ".lease", "utf8")) as Record<
                string,
                unknown
              >;
              writeFileSync(path + ".lease", JSON.stringify({ ...lease, token: "foreign" }));
            }
            return managerOpen(path);
          },
          { times: 1 },
        );
      }
      await h.driver.sendUserMessage(source.ref, { text: "/switch-target" });
      assert.match(String(refusal), change === "model" ? /Unknown model/ : /archived thread/);
      assert.equal(starts, 2);
      if (change === "foreign lease")
        assert.match(await readFile(file + ".lease", "utf8"), /foreign/);
      else await assert.rejects(files.access(file + ".lease"), { code: "ENOENT" });
    },
  );
}

await test(
  "switchSession restricts tools to the retired target before and after extension startup",
  { timeout: 15000 },
  async (t) => {
    let file = "";
    const starts: string[][] = [];
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      (pi) => {
        pi.registerCommand("switch-target", {
          description: "Switch to the retired thread",
          handler: async (_, ctx) => {
            await ctx.switchSession(file);
          },
        });
        pi.on("session_start", async () => {
          starts.push(pi.getActiveTools().sort());
          if (starts.length === 3) pi.setActiveTools(["read", "write"]);
        });
      },
      undefined,
      ["read", "edit", "write"],
    );
    const target = h.currentSession();
    file = target.sessionFile!;
    assert.ok(file);
    target.setActiveToolsByName(["edit", "read"]);
    await retire(h);
    const source = await h.driver.createSession({
      workspaceId: h.ref.workspaceId,
      path: h.workspacePath,
    });
    await h.driver.sendUserMessage(source.ref, { text: "/switch-target" });
    assert.equal(h.currentSession().sessionId, h.ref.sessionId);
    assert.deepEqual(starts[2], ["edit", "read"]);
    assert.deepEqual(h.currentSession().getActiveToolNames(), ["read"]);
    assert.ok((await h.driver.openSession(h.ref)).archivedAt);
  },
);

await test(
  "archive retains tool restrictions without enabling newly disabled tools",
  { timeout: 15000 },
  async (t) => {
    // Only inspect the registry. The scripted responder never requests a tool.
    let starts = 0;
    const h = await fixture(
      t,
      (model) => response(model, "ok"),
      (pi) => {
        pi.on("session_start", async () => {
          pi.setActiveTools(++starts === 1 ? ["read", "edit"] : ["read", "write"]);
        });
      },
      undefined,
      ["read", "edit", "write"],
    );
    assert.deepEqual(h.currentSession().getActiveToolNames().sort(), ["edit", "read"]);
    await h.driver.archiveSession(h.ref);
    await h.driver.unarchiveSession(h.ref);
    await h.driver.openSession(h.ref);
    assert.deepEqual(h.currentSession().getActiveToolNames(), ["read"]);
  },
);

for (const branch of ["populated", "empty", "root"]) {
  await test(
    `archive preserves a non-tip ${branch} branch in history and the reopened runtime`,
    { timeout: 15000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "ok"),
        undefined,
        (catalog) => {
          storage = catalog;
          return catalog;
        },
      );
      if (branch === "populated") {
        await h.driver.sendUserMessage(h.ref, { text: "first" });
        await h.until(() => h.completions().length === 1);
      }
      const before = await h.driver.getTranscript(h.ref);
      const leaf = branch === "root" ? null : h.currentSession().sessionManager.getLeafId();
      await h.driver.sendUserMessage(h.ref, { text: "second" });
      await h.until(() => h.completions().length === (branch === "populated" ? 2 : 1));
      if (branch === "root") h.currentSession().sessionManager.resetLeaf();
      else {
        assert.ok(leaf);
        await h.driver.navigateSessionTree(h.ref, leaf);
      }
      assert.equal(h.currentSession().sessionManager.getLeafId(), leaf);
      await h.driver.archiveSession(h.ref);
      assert.deepEqual(await h.driver.getTranscript(h.ref), before);
      // Reopening consumes the saved branch while an earlier disk read
      // still waits on the catalog.
      const reading = gate(),
        resume = gate();
      const get = storage.sessions.getSession;
      t.mock.method(
        storage.sessions,
        "getSession",
        async (ref: typeof h.ref) => {
          const entry = await get(ref);
          reading.release();
          await resume.promise;
          return entry;
        },
        { times: 1 },
      );
      const pending = h.driver.getTranscript(h.ref);
      await reading.promise;
      try {
        await h.driver.unarchiveSession(h.ref);
        await h.driver.openSession(h.ref);
      } finally {
        resume.release();
      }
      assert.deepEqual(await pending, before);
      assert.equal(h.currentSession().sessionManager.getLeafId(), leaf);
      assert.deepEqual(await h.driver.getTranscript(h.ref), before);
    },
  );
}

await test(
  "archive returns while a shutdown hook waits and retains the writer lease",
  { timeout: 15000 },
  async (t) => {
    const entered = gate(),
      finish = gate();
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      (pi) => {
        pi.on("session_shutdown", async () => {
          entered.release();
          await finish.promise;
        });
      },
    );
    const file = h.runtime.session.sessionManager.getSessionFile();
    assert.ok(file);
    let returned = false;
    const archive = h.driver.archiveSession(h.ref).then(() => {
      returned = true;
    });
    try {
      await entered.promise;
      await nextEventLoopTurn();
      assert.equal(returned, true, "archive held the action queue");
      await files.access(file + ".lease");
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const opening = h.driver.openSession(h.ref);
      const rejected = assert.rejects(opening, /still closing/i);
      await nextEventLoopTurn();
      t.mock.timers.tick(10000);
      await nextEventLoopTurn();
      await rejected;
      await files.access(file + ".lease");
    } finally {
      t.mock.timers.reset();
      finish.release();
      await archive;
    }
    assert.ok((await h.driver.openSession(h.ref)).archivedAt);
  },
);

await test(
  "a removal blocked by startup leaves the workspace available and never commits late",
  { timeout: 15000 },
  async (t) => {
    const entered = gate(),
      finish = gate();
    let starts = 0;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      (pi) => {
        pi.on("session_start", async () => {
          if (++starts === 2) {
            entered.release();
            await finish.promise;
          }
        });
      },
    );
    const reload = h.driver.reloadSession(h.ref);
    await entered.promise;

    try {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const removing = h.driver.removeWorkspace(h.ref.workspaceId);
      const result = removing.then(
        () => "deleted",
        () => "refused",
      );
      await nextEventLoopTurn();
      t.mock.timers.tick(10000);
      await nextEventLoopTurn();
      assert.equal(
        await Promise.race([result, Promise.resolve("blocked")]),
        "refused",
        "removal must fail before deleting a workspace it cannot drain",
      );
      await h.driver.openSession(h.ref);
    } finally {
      t.mock.timers.reset();
      finish.release();
      await reload;
    }
    assert.equal((await h.driver.listWorkspaces()).workspaces.length, 1);
    await h.driver.removeWorkspace(h.ref.workspaceId);
    assert.equal((await h.driver.listWorkspaces()).workspaces.length, 0);
  },
);

await test(
  "removal refuses to answer a live extension question on the user's behalf",
  { timeout: 15000 },
  async (t) => {
    let answer: string | undefined;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      (pi) => {
        pi.registerCommand("ask-first", {
          description: "Wait for a reply",
          handler: async (_, ctx) => {
            answer = await ctx.ui.input("Choose");
          },
        });
      },
    );
    const entered = gate();
    let requestId = "";
    t.after(
      h.driver.subscribe(h.ref, (event) => {
        if (event.type === "hostUiRequest" && event.request.kind === "input") {
          requestId = event.request.requestId;
          entered.release();
        }
      }),
    );
    const asking = h.driver.sendUserMessage(h.ref, {
      text: "/ask-first",
      extensionCommandOnly: true,
    });
    await entered.promise;
    try {
      await assert.rejects(h.driver.removeWorkspace(h.ref.workspaceId), /question/i);
      assert.equal((await h.driver.listWorkspaces()).workspaces.length, 1);
    } finally {
      await h.driver.respondToHostUiRequest(h.ref, { requestId, value: "manual" });
      await asking;
    }
    assert.equal(answer, "manual");
  },
);

await test(
  "archive releases tools after a failed turn settles and preserves its outcome",
  { timeout: 15000 },
  async (t) => {
    const closing = gate();
    const h = await fixture(
      t,
      (m) => response(m, "", "synthetic failure"),
      (pi) => {
        pi.on("session_shutdown", () => closing.release());
      },
    );
    await h.driver.sendUserMessage(h.ref, { text: "Simulate failure" });
    await h.until(() => h.failures().length > 0);
    await nextEventLoopTurn();
    await h.driver.archiveSession(h.ref);
    const shutdown = closing.promise.then(() => true);
    await nextEventLoopTurn();
    assert.equal(await Promise.race([shutdown, Promise.resolve(false)]), true);
    await h.driver.unarchiveSession(h.ref);
    assert.equal((await h.driver.openSession(h.ref)).lastRunOutcome, "failed");
  },
);

for (const race of ["archive", "close", "archive then close", "archive then remove"]) {
  await test(
    `a send paused before reservation across ${race} only resumes from archive`,
    { timeout: 15000 },
    async (t) => {
      const calls: string[] = [];
      let starts = 0;
      const h = await fixture(
        t,
        (model) => {
          calls.push(model.id);
          return response(model, "done");
        },
        (pi) => {
          pi.on("session_start", () => {
            starts++;
          });
        },
      );
      const acquired = gate(),
        release = gate();
      const { supervisor } = h.driver as unknown as {
        supervisor: { ensureRecord: (ref: typeof h.ref) => Promise<unknown> };
      };
      const original = supervisor.ensureRecord.bind(supervisor);
      t.mock.method(
        supervisor,
        "ensureRecord",
        async (ref: typeof h.ref) => {
          const record = await original(ref);
          acquired.release();
          await release.promise;
          return record;
        },
        { times: 1 },
      );
      const sending = h.driver.sendUserMessage(h.ref, { text: "once" });
      await acquired.promise;
      try {
        if (race.startsWith("archive")) await h.driver.archiveSession(h.ref);
        if (race.endsWith("close")) await h.driver.closeSession(h.ref);
        if (race.endsWith("remove")) await h.driver.removeWorkspace(h.ref.workspaceId);
      } finally {
        release.release();
      }
      if (race === "archive") {
        await sending;
        await h.until(() => h.completions().length === 1);
        assert.deepEqual(calls, ["scripted"]);
        assert.equal((await h.driver.openSession(h.ref)).archivedAt, undefined);
      } else {
        await assert.rejects(sending, /not active|closed|changed|removed/i);
        assert.deepEqual(calls, []);
        assert.equal(starts, 1, "no stale reopen");
      }
    },
  );
}

for (const race of ["idle archive", "delayed snapshot", "queued completion"]) {
  for (const change of ["deleted", "replaced"]) {
    await test(`${race} respects a ${change} catalog row`, { timeout: 15_000 }, async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "Done"),
        undefined,
        (catalog) => (storage = catalog),
      );
      const original = await storage.sessions.getSession(h.ref);
      assert.ok(original?.sessionFilePath);
      const replacement =
        change === "deleted"
          ? undefined
          : { ...original, title: "Another owner", sessionFilePath: join(h.root, "other.jsonl") };
      const changeOwner = async () => {
        if (!replacement) await storage.sessions.deleteSession(h.ref);
        else {
          await storage.sessions.upsertSession(replacement);
          await storage.setSessionFile(h.ref, replacement.sessionFilePath);
        }
      };
      try {
        if (race === "idle archive") {
          const archive = storage.sessions.archiveSessionUnlessStopped;
          t.mock.method(
            storage.sessions,
            "archiveSessionUnlessStopped",
            async (...args: Parameters<typeof archive>) => {
              await changeOwner();
              return archive(...args);
            },
          );
          await assert.rejects(h.driver.archiveSessionIfIdle(h.ref), /catalog|changed/);
        } else if (race === "delayed snapshot") {
          // The conditional write succeeded. Replace the row after its follow-up
          // read captured the old owner but before it returns to the driver.
          const pause = pauseCatalogRead(t, storage);
          const rename = h.driver.renameSession(h.ref, "Old owner");
          try {
            await pause.read.promise;
            await changeOwner();
          } finally {
            pause.resume.release();
            await rename;
          }
        } else {
          const { supervisor } = h.driver as unknown as {
            supervisor: { records: Map<string, { eventQueue: Promise<void> }> };
          };
          const [record] = supervisor.records.values();
          const entered = gate(),
            resume = gate();
          const unsubscribe = h.driver.subscribe(h.ref, async (event) => {
            if (event.type === "assistantDelta") {
              entered.release();
              await resume.promise;
            }
          });
          const warn = t.mock.method(console, "warn", () => {});
          try {
            await h.driver.sendUserMessage(h.ref, { text: "Question" });
            await entered.promise;
            assert.ok(h.rawEvents.some((event) => event.type === "agent_settled"));
            await changeOwner();
          } finally {
            resume.release();
            await record!.eventQueue;
            unsubscribe();
          }
          assert.ok(warn.mock.calls.some(({ arguments: args }) => /catalog/.test(String(args[1]))));
          const terminal = h.events.filter(
            (event) => event.type === "assistantMessageEnded" || event.type === "runCompleted",
          );
          assert.deepEqual(
            terminal.map((event) => event.type),
            ["assistantMessageEnded", "runCompleted"],
          );
          assert.ok(terminal.every((event) => event.runId === h.initialRunId()));
        }
        assert.deepEqual(await storage.sessions.getSession(h.ref), replacement);
        assert.equal(await storage.getSessionFile(h.ref), replacement?.sessionFilePath);
      } finally {
        // closeSession persists once more when the fixture releases its lease.
        await storage.sessions.upsertSession(original);
        await storage.setSessionFile(h.ref, original.sessionFilePath);
      }
    });
  }
}

await test("overlapping idle archives cannot roll back to another tentative timestamp", async (t) => {
  let storage!: JsonCatalogStore;
  const h = await fixture(
    t,
    (model) => response(model, "unused"),
    undefined,
    (s) => (storage = s),
  );
  const entered = gate(),
    finish = gate();
  const refusal = t.mock.method(storage.sessions, "archiveSessionUnlessStopped", async () => {
    entered.release();
    await finish.promise;
    return false;
  });
  const first = assert.rejects(h.driver.archiveSessionIfIdle(h.ref));
  await entered.promise;
  const second = assert.rejects(h.driver.archiveSessionIfIdle(h.ref));
  await nextEventLoopTurn();
  finish.release();
  await Promise.all([first, second]);
  assert.equal(refusal.mock.callCount(), 1);
  assert.equal((await h.driver.openSession(h.ref)).archivedAt, undefined);
  assert.equal((await storage.sessions.getSession(h.ref))?.archivedAt, undefined);
});

for (const change of [
  "unchanged",
  "rename",
  "redirected",
  "rename after redirect",
  "replaced after commit",
  "index only after commit",
]) {
  await test(
    `idle archive checks an index-only session (${change})`,
    { timeout: 15_000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "unused"),
        undefined,
        (catalog) => (storage = catalog),
      );
      await h.driver.closeSession(h.ref);
      const entry = await storage.sessions.getSession(h.ref);
      assert.ok(entry?.sessionFilePath);
      const { sessionFilePath, ...legacy } = entry;
      await storage.sessions.upsertSession(legacy);
      const writer = h.restartedDriver(storage);
      await writer.openSession(h.ref);
      const other = join(h.root, "other.jsonl");
      try {
        if (change === "unchanged") {
          await writer.archiveSessionIfIdle(h.ref);
          const archived = await storage.sessions.getSession(h.ref);
          assert.ok(archived?.archivedAt);
          assert.equal(archived.sessionFilePath, sessionFilePath);
          return;
        }
        if (change === "rename") {
          await writer.renameSession(h.ref, "Index owner");
          assert.equal(
            (await storage.sessions.getSession(h.ref))?.sessionFilePath,
            sessionFilePath,
          );
          return;
        }
        const archive = storage.sessions.archiveSessionUnlessStopped;
        const replacement =
          change === "replaced after commit" ? { ...legacy, sessionFilePath: other } : legacy;
        let renameError: unknown;
        t.mock.method(
          storage.sessions,
          "archiveSessionUnlessStopped",
          async (...args: Parameters<typeof archive>) => {
            if (change !== "replaced after commit" && change !== "index only after commit") {
              await storage.setSessionFile(h.ref, other);
              if (change === "rename after redirect") {
                await writer.renameSession(h.ref, "Old owner").catch((error) => {
                  renameError = error;
                });
              }
              return archive(...args);
            }
            const result = await archive(...args);
            await storage.sessions.upsertSession(replacement);
            if (change !== "index only after commit") await storage.setSessionFile(h.ref, other);
            return result;
          },
        );
        await assert.rejects(writer.archiveSessionIfIdle(h.ref), /catalog|changed/);
        if (change === "rename after redirect")
          assert.match(String(renameError), /catalog|changed/);
        await assert.rejects(writer.closeSession(h.ref), /catalog|changed/);
        assert.deepEqual(await storage.sessions.getSession(h.ref), replacement);
        assert.equal(
          await storage.getSessionFile(h.ref),
          change === "index only after commit" ? sessionFilePath : other,
        );
      } finally {
        await storage.sessions.upsertSession(entry);
        await storage.setSessionFile(h.ref, sessionFilePath);
      }
    },
  );
}

for (const action of ["mismatch", "stop", "open", "send"]) {
  await test(
    `refused guarded archive releases only its own metadata borrow after ${action}`,
    { timeout: 15_000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (m) => response(m, "done"),
        undefined,
        (catalog) => (storage = catalog),
      );
      await h.driver.sendUserMessage(h.ref, { text: "first" });
      await h.until(() => h.completions().length === 1);
      const reply = h.currentSession().sessionManager.getLeafId();
      assert.ok(reply);
      await retire(h);
      const row = await storage.sessions.getSession(h.ref);
      assert.ok(row?.sessionFilePath && row.archivedAt);
      const lease = row.sessionFilePath + ".lease";
      if (action === "mismatch") {
        await assert.rejects(
          h.driver.archiveSessionIfIdle(h.ref, { lastRunOutcome: "failed" }),
          /last run changed/,
        );
      } else {
        await storage.sessions.setStoppedReplyId(h.ref, reply);
        const entered = gate(),
          resume = gate();
        const archive = storage.sessions.archiveSessionUnlessStopped;
        t.mock.method(
          storage.sessions,
          "archiveSessionUnlessStopped",
          async (...args: Parameters<typeof archive>) => {
            const result = await archive(...args);
            entered.release();
            await resume.promise;
            return result;
          },
        );
        const pending = h.driver.archiveSessionIfIdle(h.ref, { lastRunOutcome: "completed" });
        try {
          await entered.promise;
          if (action === "open") await h.driver.openSession(h.ref);
          if (action === "send") await h.driver.sendUserMessage(h.ref, { text: "keep working" });
        } finally {
          resume.release();
          await assert.rejects(pending, /last run changed/);
        }
      }
      const { supervisor } = h.driver as unknown as {
        supervisor: { records: Map<string, { archiveShutdown?: Promise<void> }> };
      };
      await [...supervisor.records.values()][0]?.archiveShutdown;
      if (action === "open" || action === "send") await files.access(lease);
      else await assert.rejects(files.access(lease), { code: "ENOENT" });
      assert.equal(
        (await storage.sessions.getSession(h.ref))?.archivedAt,
        action === "send" ? undefined : row.archivedAt,
      );
    },
  );
}

for (const action of ["none", "open", "archive then open"]) {
  await test(
    `overlapping metadata borrows retire only as requested after ${action}`,
    { timeout: 15_000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      let shutdowns = 0;
      const h = await fixture(
        t,
        (model) => response(model, "unused"),
        (pi) =>
          pi.on("session_shutdown", () => {
            shutdowns++;
          }),
        (catalog) => (storage = catalog),
      );
      await retire(h);
      const writing = gate(),
        resume = gate();
      const save = storage.sessions.updateSessionKeepingArchive;
      t.mock.method(
        storage.sessions,
        "updateSessionKeepingArchive",
        async (...args: Parameters<typeof save>) => {
          const result = await save(...args);
          writing.release();
          await resume.promise;
          return result;
        },
        { times: 1 },
      );
      const rename = h.driver.renameSession(h.ref, "Overlapping rename");
      try {
        await writing.promise;
        if (action === "archive then open") await h.driver.archiveSession(h.ref);
        await h.driver.getSessionTree(h.ref);
        if (action !== "none") assert.ok((await h.driver.openSession(h.ref)).archivedAt);
        assert.equal(shutdowns, 1);
      } finally {
        resume.release();
        await rename;
      }
      await h.driver.openSession(h.ref);
      assert.equal(shutdowns, action === "open" ? 1 : 2);
    },
  );
}

for (const operation of ["rename", "tree", "validate", "fork", "invalid fork", "explicit open"]) {
  await test(`archived source tools after ${operation}`, { timeout: 15000 }, async (t) => {
    let starts = 0;
    const live = new Set<string>();
    const stopped = gate();
    const h = await fixture(
      t,
      (m) => response(m, "sent"),
      (pi) => {
        pi.on("session_start", (_event, ctx) => {
          live.add(ctx.sessionManager.getSessionId());
          starts++;
        });
        pi.on("session_shutdown", (_event, ctx) => {
          live.delete(ctx.sessionManager.getSessionId());
          stopped.release();
        });
      },
    );
    await h.driver.sendUserMessage(h.ref, { text: "source" });
    await h.until(() => h.completions().length === 1);
    const tree = await h.driver.getSessionTree(h.ref);
    const workspace = (await h.driver.listWorkspaces()).workspaces[0];
    assert.ok(workspace);
    const options = { targetWorkspace: workspace, userMessageIndex: 0 };
    await h.driver.archiveSession(h.ref);
    await stopped.promise;
    assert.equal(live.size, 0);
    if (operation === "explicit open") await h.driver.openSession(h.ref);
    if (operation === "rename" || operation === "explicit open")
      await h.driver.renameSession(h.ref, "New name");
    else if (operation === "tree") assert.deepEqual(await h.driver.getSessionTree(h.ref), tree);
    else if (operation === "validate") await h.driver.validateForkSession(h.ref, options);
    else if (operation === "invalid fork")
      await assert.rejects(
        h.driver.validateForkSession(h.ref, { ...options, userMessageIndex: 100 }),
        /Cannot fork/,
      );
    else {
      const fork = await h.driver.forkSession(h.ref, options);
      t.after(() => h.driver.closeSession(fork.snapshot.ref));
      assert.ok(live.has(fork.snapshot.ref.sessionId));
    }
    const entry = (await h.driver.listSessions(h.ref.workspaceId)).sessions.find(
      (item) => item.sessionRef.sessionId === h.ref.sessionId,
    );
    assert.ok(entry?.archivedAt);
    if (operation === "rename") assert.equal(entry.title, "New name");
    assert.equal(
      live.has(h.ref.sessionId),
      operation === "explicit open",
      "metadata cannot retain a revived tool process",
    );
    if (operation === "explicit open") assert.equal(starts, 2);
  });
}
for (const phase of ["startup drain", "failed delete", "refused removal"]) {
  await test("a question and delayed archive survive a " + phase, { timeout: 15000 }, async (t) => {
    const started = gate(),
      ask = gate(),
      finished = gate(),
      reading = gate(),
      allowRead = gate(),
      entered = gate();
    let storage!: JsonCatalogStore;
    let answer: string | undefined;
    let launches = 0;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      (pi) => {
        pi.on("session_start", async () => {
          if (++launches === 2) {
            entered.release();
            await finished.promise;
          }
        });
        pi.registerCommand("pause-question", {
          description: "ask after a gate",
          handler: async (_, ctx) => {
            started.release();
            await ask.promise;
            answer = await ctx.ui.input("Continue?");
          },
        });
      },
      (c) => {
        storage = c;
        return c;
      },
    );
    const id = h.ref.workspaceId;
    const cold = { workspaceId: id, sessionId: "closed-thread" };
    const entry = await storage.sessions.getSession(h.ref);
    assert.ok(entry);
    await storage.sessions.upsertSession({ ...entry, sessionRef: cold });
    const get = storage.sessions.getSession;
    t.mock.method(storage.sessions, "getSession", async (ref: typeof cold) => {
      const result = await get(ref);
      if (ref.sessionId === cold.sessionId) {
        reading.release();
        await allowRead.promise;
      }
      return result;
    });
    const archive = h.driver.archiveSession(cold);
    await reading.promise;
    let requestId = "";
    t.after(
      h.driver.subscribe(h.ref, (e) => {
        if (e.type === "hostUiRequest" && e.request.kind === "input")
          requestId = e.request.requestId;
      }),
    );
    const asking = h.driver.sendUserMessage(h.ref, {
      text: "/pause-question",
      extensionCommandOnly: true,
    });
    await started.promise;
    const startup =
      phase === "startup drain"
        ? h.driver.createSession({ workspaceId: id, path: h.workspacePath })
        : undefined;
    if (startup) await entered.promise;
    if (phase === "failed delete")
      t.mock.method(storage.workspaces, "deleteWorkspace", async () => {
        entered.release();
        await finished.promise;
        throw Error("failed delete");
      });
    if (phase === "refused removal") {
      ask.release();
      await nextEventLoopTurn();
      assert.ok(requestId);
    }
    const removal = assert.rejects(
      h.driver.removeWorkspace(id),
      phase === "failed delete" ? /failed delete/ : /question/,
    );
    try {
      if (phase === "failed delete") await entered.promise;
      ask.release();
      await nextEventLoopTurn();
      if (phase === "failed delete") {
        allowRead.release();
        await nextEventLoopTurn();
      }
      finished.release();
      await removal;
      await nextEventLoopTurn();
      assert.ok(requestId, "removal answered an extension without asking");
      allowRead.release();
      await archive;
      assert.ok((await get(cold))?.archivedAt, "failed removal lost a pending archive");
    } finally {
      ask.release();
      finished.release();
      allowRead.release();
      if (requestId) await h.driver.respondToHostUiRequest(h.ref, { requestId, value: "manual" });
      if (startup) await h.driver.closeSession((await startup).ref);
      await Promise.allSettled([asking, archive, removal]);
    }
    assert.equal(answer, "manual");
  });
}

for (const phase of [
  "reload",
  "queued reload",
  "failed reload",
  "restore",
  "send",
  "pending reload",
]) {
  await test(
    `archive during ${phase} retires only after the final reload and if still idle`,
    { timeout: 15000 },
    async (t) => {
      const entered = gate(),
        finish = gate(),
        queued = gate(),
        last = gate(),
        busy = gate(),
        idle = gate();
      let starts = 0,
        quits = 0;
      const h = await fixture(
        t,
        (m) => response(m, "done"),
        (pi) => {
          pi.registerCommand("hold", {
            description: "Hold the thread busy",
            handler: async () => {
              busy.release();
              await idle.promise;
            },
          });
          pi.on("session_start", async () => {
            if (++starts === 2) {
              entered.release();
              await finish.promise;
            } else if (starts === 3) {
              queued.release();
              await last.promise;
            }
          });
          pi.on("session_shutdown", (event) => {
            if (event.reason === "quit") quits++;
          });
        },
      );
      const session = h.runtime.session;
      if (phase === "failed reload") {
        const reload = session.reload.bind(session);
        t.mock.method(session, "reload", async () => {
          await reload();
          throw new Error("synthetic reload failure");
        });
      }
      let first: Promise<unknown>;
      if (phase === "pending reload") {
        const command = h.driver.sendUserMessage(h.ref, {
          text: "/hold",
          extensionCommandOnly: true,
        });
        await busy.promise;
        assert.equal(await h.driver.reloadSessionWhenIdle(h.ref), "deferred");
        await h.driver.archiveSession(h.ref);
        assert.equal(quits, 0);
        idle.release();
        await command;
        await entered.promise;
        const { supervisor } = h.driver as unknown as {
          supervisor: { records: Map<string, { reloadInFlight: Promise<void> }> };
        };
        const active = [...supervisor.records.values()][0]?.reloadInFlight;
        assert.ok(active);
        first = active;
      } else {
        first = h.driver.reloadSession(h.ref);
        await entered.promise;
        await h.driver.archiveSession(h.ref);
      }
      assert.equal(quits, 0);
      if (phase === "restore") await h.driver.unarchiveSession(h.ref);
      const second = phase === "queued reload" ? h.driver.reloadSession(h.ref) : undefined;
      const send =
        phase === "send" ? h.driver.sendUserMessage(h.ref, { text: "continue" }) : undefined;
      // Let the subsequent call take its reservation before the hook returns.
      await nextEventLoopTurn();
      finish.release();
      if (phase === "failed reload") await assert.rejects(first, /synthetic reload failure/);
      else await first;
      if (second) {
        await queued.promise;
        assert.equal(quits, 0);
        last.release();
        await second;
      }
      if (send) {
        await send;
        await h.until(() => h.completions().length === 1);
      }
      const revived = phase === "restore" || phase === "send";
      assert.equal(quits, revived ? 0 : 1);
      if (revived) assert.equal((await h.driver.openSession(h.ref)).archivedAt, undefined);
      else assert.equal(await h.driver.reloadSessionWhenIdle(h.ref), "deferred");
    },
  );
}

function pauseCatalogRead(t: TestContext, storage: JsonCatalogStore) {
  const read = gate();
  const resume = gate();
  const get = storage.sessions.getSession;
  t.mock.method(
    storage.sessions,
    "getSession",
    async (ref: Parameters<typeof get>[0]) => {
      const current = await get(ref);
      read.release();
      await resume.promise;
      return current;
    },
    { times: 1 },
  );
  return { read, resume };
}

for (const refresh of ["commands", "configuration"]) {
  await test(`restoring without selecting keeps tools closed during ${refresh} refresh`, async (t) => {
    let starts = 0;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      (pi) => {
        pi.on("session_start", () => {
          starts++;
        });
      },
    );
    const file = h.currentSession().sessionManager.getSessionFile();
    assert.ok(file);
    await retire(h);
    assert.equal(h.driver.needsReopenAfterRestore(h.ref), false);
    await h.driver.unarchiveSession(h.ref);
    assert.equal(h.driver.needsReopenAfterRestore(h.ref), true);
    if (refresh === "commands") assert.deepEqual(await h.driver.getSessionCommands(h.ref), []);
    else assert.equal(await h.driver.reloadSessionWhenIdle(h.ref), "deferred");
    assert.equal(starts, 1);
    await assert.rejects(files.access(file + ".lease"), { code: "ENOENT" });
    assert.equal((await h.driver.openSession(h.ref)).archivedAt, undefined);
    assert.equal(h.driver.needsReopenAfterRestore(h.ref), false);
    assert.equal(starts, 2);
    await files.access(file + ".lease");
  });
}

for (const change of ["delete", "redirect", "legacy delete", "legacy redirect"]) {
  for (const operation of ["archive", "restore", "send", "queue"]) {
    await test(`a bound ${operation} refuses a catalog ${change}`, async (t) => {
      let storage!: JsonCatalogStore;
      let sends = 0;
      const h = await fixture(
        t,
        (m) => {
          sends++;
          return response(m, "unwanted");
        },
        undefined,
        (s) => (storage = s),
      );
      if (operation !== "archive") {
        await retire(h);
        assert.ok((await h.driver.openSession(h.ref)).archivedAt);
      }
      const entry = await storage.sessions.getSession(h.ref);
      assert.ok(entry?.sessionFilePath);
      if (change.startsWith("legacy")) {
        Object.defineProperty(storage.sessions, "setArchivedAtForFile", { value: undefined });
        Object.defineProperty(storage.sessions, "updateSessionKeepingArchive", {
          value: undefined,
        });
      }
      const replacement = change.endsWith("redirect")
        ? { ...entry, sessionFilePath: join(h.root, "elsewhere.jsonl") }
        : undefined;
      if (replacement) {
        await storage.sessions.upsertSession(replacement);
        await storage.setSessionFile(h.ref, replacement.sessionFilePath);
      } else await storage.sessions.deleteSession(h.ref);
      const now = new Date().toISOString();
      try {
        const write =
          operation === "archive"
            ? h.driver.archiveSession(h.ref)
            : operation === "restore"
              ? h.driver.unarchiveSession(h.ref)
              : operation === "send"
                ? h.driver.sendUserMessage(h.ref, { text: "Rejected" })
                : h.driver.replaceQueuedMessages(h.ref, [
                    {
                      id: "reject",
                      mode: "followUp",
                      text: "Rejected",
                      createdAt: now,
                      updatedAt: now,
                    },
                  ]);
        await assert.rejects(write, /catalog|changed/);
        assert.deepEqual(await storage.sessions.getSession(h.ref), replacement);
        assert.equal(await storage.getSessionFile(h.ref), replacement?.sessionFilePath);
        assert.equal(sends, 0);
        const reopened = await h.driver.openSession(h.ref);
        assert.equal(reopened.archivedAt, entry.archivedAt);
        assert.equal(reopened.status, "idle");
        assert.equal(reopened.runningRunId, undefined);
        assert.deepEqual(h.currentSession().getFollowUpMessages(), []);
      } finally {
        await storage.sessions.upsertSession(entry);
        await storage.setSessionFile(h.ref, entry.sessionFilePath);
      }
    });
  }
}

for (const change of ["rename", "redirect", "delete", "restore"]) {
  await test(`legacy archive still verifies its file after concurrent ${change}`, async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      undefined,
      (s) => (storage = s),
    );
    if (change === "restore") {
      await retire(h);
      await h.driver.openSession(h.ref);
    }
    const entry = await storage.sessions.getSession(h.ref);
    assert.ok(entry?.sessionFilePath);
    Object.defineProperty(storage.sessions, "setArchivedAtForFile", { value: undefined });
    Object.defineProperty(storage.sessions, "updateSessionKeepingArchive", { value: undefined });
    const pause = pauseCatalogRead(t, storage);
    const archive =
      change === "restore" ? h.driver.unarchiveSession(h.ref) : h.driver.archiveSession(h.ref);
    try {
      await pause.read.promise;
      await h.driver.renameSession(h.ref, "New title");
      if (change === "delete") await storage.sessions.deleteSession(h.ref);
      if (change === "redirect")
        await storage.sessions.upsertSession({
          ...entry,
          sessionFilePath: join(h.root, "elsewhere.jsonl"),
        });
      const before = await storage.sessions.getSession(h.ref);
      pause.resume.release();
      if (change === "rename" || change === "restore") {
        await archive;
        const stored = await storage.sessions.getSession(h.ref);
        assert.equal(Boolean(stored?.archivedAt), change !== "restore");
        assert.equal(stored?.title, "New title");
        if (change === "rename")
          assert.equal(await h.driver.reloadSessionWhenIdle(h.ref), "deferred");
      } else {
        await assert.rejects(archive, /catalog|changed/);
        assert.deepEqual(await storage.sessions.getSession(h.ref), before);
        assert.equal((await h.driver.openSession(h.ref)).archivedAt, undefined);
      }
    } finally {
      pause.resume.release();
      if (change !== "rename" && change !== "restore") {
        await storage.sessions.upsertSession(entry);
        await storage.setSessionFile(h.ref, entry.sessionFilePath);
      }
    }
  });
}

for (const operation of ["archive", "idle", "queue"]) {
  await test(`catalog ${operation} commits archive and metadata without a second mutation`, async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      undefined,
      (s) => (storage = s),
    );
    if (operation === "queue") {
      await retire(h);
      await h.driver.openSession(h.ref);
    }
    const before = await storage.sessions.getSession(h.ref);
    assert.ok(before);
    await storage.sessions.upsertSession({ ...before, title: "Stale catalog title" });
    await storage.sessions.setStoppedReplyId(h.ref, "kept");
    const busy = t.mock.getter(h.currentSession(), "isCompacting", () => operation === "queue");
    const split = t.mock.method(storage.sessions, "updateSessionKeepingArchive", async () => {
      throw new Error("partial commit");
    });
    try {
      if (operation === "archive") await h.driver.archiveSession(h.ref);
      else if (operation === "idle") await h.driver.archiveSessionIfIdle(h.ref);
      else {
        const session = h.currentSession();
        const now = new Date().toISOString();
        await h.driver.replaceQueuedMessages(h.ref, [
          {
            id: "new",
            mode: "followUp",
            text: "New",
            createdAt: now,
            updatedAt: now,
          },
        ]);
        assert.deepEqual(session.getFollowUpMessages(), ["New"]);
      }
      const stored = await storage.sessions.getSession(h.ref);
      assert.ok(stored?.sessionFilePath);
      assert.equal(Boolean(stored.archivedAt), operation !== "queue");
      assert.equal(stored.title, before.title);
      assert.equal(stored.stoppedReplyId, "kept");
      if (operation !== "queue")
        assert.equal(await h.driver.reloadSessionWhenIdle(h.ref), "deferred");
      assert.equal(split.mock.callCount(), 0);
    } finally {
      split.mock.restore();
      busy.mock.restore();
    }
  });
}

for (const outcome of ["resolve", "reject", "streaming send"]) {
  await test(`stop fences queue dispatch before slow abort on catalog ${outcome}`, async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      undefined,
      (s) => (storage = s),
    );
    const session = h.currentSession();
    const busy = t.mock.getter(session, "isCompacting", () => true);
    const now = new Date().toISOString();
    const old = {
      id: "old",
      mode: "followUp" as const,
      text: "Old",
      createdAt: now,
      updatedAt: now,
    };
    await h.driver.replaceQueuedMessages(h.ref, [old]);
    const enqueue = t.mock.method(session, "followUp");
    const writing = gate(),
      resume = gate(),
      stopping = gate(),
      finish = gate();
    const commit = storage.sessions.setArchivedAtForFile;
    t.mock.method(
      storage.sessions,
      "setArchivedAtForFile",
      async (...args: Parameters<typeof commit>) => {
        writing.release();
        await resume.promise;
        if (outcome === "reject") throw new Error("rejected write");
        return commit(...args);
      },
      { times: 1 },
    );
    t.mock.method(
      session,
      "abort",
      async () => {
        stopping.release();
        await finish.promise;
      },
      { times: 1 },
    );
    const stream =
      outcome === "streaming send" ? t.mock.getter(session, "isStreaming", () => true) : undefined;
    const pending = stream
      ? h.driver.sendUserMessage(h.ref, { text: "New", deliverAs: "followUp" })
      : h.driver.replaceQueuedMessages(h.ref, [old, { ...old, id: "new", text: "New" }]);
    await writing.promise;
    const stop = h.driver.cancelCurrentRun(h.ref);
    try {
      await stopping.promise;
      resume.release();
      const [result] = await Promise.allSettled([pending]);
      assert.equal(enqueue.mock.callCount(), 0);
      if (!stream) assert.deepEqual(session.getFollowUpMessages(), []);
      assert.equal(result.status, "rejected");
    } finally {
      finish.release();
      await stop;
      stream?.mock.restore();
      busy.mock.restore();
    }
  });
}

await test("idle archive retires after a failed postcommit read", async (t) => {
  let storage!: JsonCatalogStore;
  const h = await fixture(
    t,
    (m) => response(m, "unused"),
    undefined,
    (s) => (storage = s),
  );
  const guard = storage.sessions.archiveSessionUnlessStopped;
  t.mock.method(
    storage.sessions,
    "archiveSessionUnlessStopped",
    async (...args: Parameters<typeof guard>) => {
      const result = await guard(...args);
      t.mock.method(
        storage.sessions,
        "getSession",
        async () => {
          throw new Error("postcommit read failed");
        },
        { times: 1 },
      );
      return result;
    },
  );
  await h.driver.archiveSessionIfIdle(h.ref);
  assert.equal(await h.driver.reloadSessionWhenIdle(h.ref), "deferred");
  const current = await storage.sessions.getSession(h.ref);
  assert.ok(current?.archivedAt);
});

for (const kind of ["guarded", "explicit", "restored"]) {
  await test(`pending Stop protects an idle runtime during archive (${kind})`, async (t) => {
    let shutdowns = 0;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      (pi) => {
        pi.on("session_shutdown", () => {
          shutdowns++;
        });
      },
    );
    const session = h.currentSession();
    const finish = gate();
    let aborts = 0;
    t.mock.method(session, "abort", async () => {
      if (++aborts === 1) await finish.promise;
    });
    const first = h.driver.cancelCurrentRun(h.ref);
    try {
      await h.driver.cancelCurrentRun(h.ref);
      assert.equal(aborts, 2);
      if (kind === "guarded") {
        await assert.rejects(h.driver.archiveSessionIfIdle(h.ref), /not archived/);
      } else {
        await h.driver.archiveSession(h.ref);
        if (kind === "restored") await h.driver.unarchiveSession(h.ref);
      }
      await h.driver.openSession(h.ref);
      assert.equal(shutdowns, 0);
      assert.equal(h.currentSession(), session);
    } finally {
      finish.release();
      await first;
    }
    const snapshot = await h.driver.openSession(h.ref);
    assert.equal(Boolean(snapshot.archivedAt), kind === "explicit");
    assert.equal(shutdowns, Number(kind === "explicit"));
    assert.equal(h.currentSession() === session, kind !== "explicit");
  });
}

for (const state of ["both queues", "abort during write", "SDK only", "mirror only"]) {
  await test(`pending Stop keeps old messages out of a fresh prompt (${state})`, async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      undefined,
      (s) => (storage = s),
    );
    const session = h.currentSession();
    if (state === "SDK only") await session.followUp("Old");
    else {
      const stream = t.mock.getter(session, "isStreaming", () => true);
      try {
        await h.driver.sendUserMessage(h.ref, { text: "Old", deliverAs: "followUp" });
      } finally {
        stream.mock.restore();
      }
      if (state === "mirror only") session.clearQueue();
    }
    const finish = gate();
    t.mock.method(session, "abort", async () => finish.promise, { times: 1 });
    const stopping = h.driver.cancelCurrentRun(h.ref);
    const write = t.mock.method(
      storage.sessions,
      "setArchivedAtForFile",
      async () => {
        if (state === "abort during write") {
          finish.release();
          await stopping;
        }
        throw new Error("first write failed");
      },
      { times: 1 },
    );
    const send = h.driver.sendUserMessage(h.ref, { text: "New" });
    const [result] = await Promise.allSettled([send]);
    finish.release();
    await stopping;
    await nextEventLoopTurn();
    assert.deepEqual(session.getFollowUpMessages(), []);
    assert.equal((await h.driver.openSession(h.ref)).queuedMessages, undefined);
    assert.equal(write.mock.callCount(), 0);
    assert.ok(result.status === "rejected" && result.reason instanceof Error);
    assert.match(result.reason.message, /stopping/);
  });
}

await test("pending Stop protects an unfinished queue write after both queues clear", async (t) => {
  const h = await fixture(t, (m) => response(m, "unused"));
  const session = h.currentSession();
  const entered = gate(),
    finish = gate();
  const follow = session.followUp.bind(session);
  t.mock.method(session, "followUp", async (text: string) => {
    entered.release();
    await finish.promise;
    await follow(text);
  });
  const stream = t.mock.getter(session, "isStreaming", () => true);
  const queued = h.driver.sendUserMessage(h.ref, { text: "Old", deliverAs: "followUp" });
  await entered.promise;
  stream.mock.restore();
  await h.driver.cancelCurrentRun(h.ref);
  try {
    assert.deepEqual(session.getFollowUpMessages(), []);
    assert.equal((await h.driver.openSession(h.ref)).queuedMessages, undefined);
    await assert.rejects(h.driver.sendUserMessage(h.ref, { text: "New" }), /stopping/);
  } finally {
    finish.release();
    await queued;
  }
  await nextEventLoopTurn();
  assert.deepEqual(session.getFollowUpMessages(), []);
  assert.equal((await h.driver.openSession(h.ref)).queuedMessages, undefined);
});

await test("pending Stop and a failed fresh prompt still release a deferred reload", async (t) => {
  let storage!: JsonCatalogStore;
  const h = await fixture(
    t,
    (m) => response(m, "unused"),
    undefined,
    (s) => (storage = s),
  );
  const session = h.currentSession();
  const finish = gate();
  t.mock.method(session, "abort", async () => finish.promise, { times: 1 });
  const stopping = h.driver.cancelCurrentRun(h.ref);
  const reload = t.mock.method(session, "reload", async () => undefined);
  t.mock.method(
    storage.sessions,
    "setArchivedAtForFile",
    async () => {
      assert.equal(await h.driver.reloadSessionWhenIdle(h.ref), "deferred");
      finish.release();
      await stopping;
      throw new Error("first write failed");
    },
    { times: 1 },
  );
  try {
    await assert.rejects(h.driver.sendUserMessage(h.ref, { text: "New" }), /first write failed/);
    await nextEventLoopTurn();
    assert.equal(reload.mock.callCount(), 1);
  } finally {
    finish.release();
    await stopping;
  }
});

await test(
  "pending Stop cannot clear the queue of a later settled turn",
  { timeout: 15000 },
  async (t) => {
    const h = await fixture(t, (m) => response(m, "New reply"));
    const session = h.currentSession();
    const finish = gate();
    t.mock.method(session, "abort", async () => finish.promise, { times: 1 });
    const first = h.driver.cancelCurrentRun(h.ref);
    try {
      await h.driver.sendUserMessage(h.ref, { text: "New turn" });
      await h.until(() => h.completions().length === 1);
      await session.followUp("Keep");
    } finally {
      finish.release();
      await first;
    }
    await nextEventLoopTurn();
    assert.deepEqual(session.getFollowUpMessages(), ["Keep"]);
  },
);

await test("pending Stop cannot clear the queue of a reopened session", async (t) => {
  const h = await fixture(t, (m) => response(m, "unused"));
  const old = h.currentSession();
  const finish = gate();
  t.mock.method(old, "abort", async () => finish.promise, { times: 1 });
  const first = h.driver.cancelCurrentRun(h.ref);
  try {
    await h.driver.closeSession(h.ref);
    await h.driver.openSession(h.ref);
    const replacement = h.currentSession();
    assert.notEqual(replacement, old);
    await replacement.followUp("Keep");
    const clear = t.mock.method(replacement, "clearQueue");
    finish.release();
    await first;
    await nextEventLoopTurn();
    assert.equal(clear.mock.callCount(), 0);
    assert.deepEqual(replacement.getFollowUpMessages(), ["Keep"]);
  } finally {
    finish.release();
    await first;
  }
});

for (const action of ["reopen", "archive"]) {
  await test(
    `pending Stop cleanup behind a queue write respects ${action}`,
    { timeout: 15000 },
    async (t) => {
      const shutdown = gate();
      const h = await fixture(
        t,
        (m) => response(m, "unused"),
        (pi) => {
          pi.on("session_shutdown", () => shutdown.release());
        },
      );
      const old = h.currentSession();
      const entered = gate(),
        finish = gate();
      t.mock.method(old, "followUp", async () => {
        entered.release();
        await finish.promise;
      });
      const now = new Date().toISOString();
      const writing = h.driver.replaceQueuedMessages(h.ref, [
        { id: "old", text: "Old", mode: "followUp", createdAt: now, updatedAt: now },
      ]);
      try {
        await entered.promise;
        // Stop may be called by the input hook itself. It cannot wait on this queue step.
        await h.driver.cancelCurrentRun(h.ref);
        if (action === "archive") {
          await h.driver.archiveSession(h.ref);
          finish.release();
          await writing;
          await shutdown.promise;
          assert.ok((await h.driver.openSession(h.ref)).archivedAt);
          assert.notEqual(h.currentSession(), old);
          return;
        }
        await h.driver.closeSession(h.ref);
        await h.driver.openSession(h.ref);
        const replacement = h.currentSession();
        assert.notEqual(replacement, old);
        await replacement.followUp("Keep");
        finish.release();
        await writing;
        await nextEventLoopTurn();
        assert.deepEqual(replacement.getFollowUpMessages(), ["Keep"]);
      } finally {
        finish.release();
        await Promise.allSettled([writing]);
      }
    },
  );
}

await test("pending Stop is released even when cleanup fails", async (t) => {
  const h = await fixture(t, (m) => response(m, "unused"));
  const session = h.currentSession();
  t.mock.method(session, "abort", async () => undefined, { times: 1 });
  t.mock.method(
    session,
    "clearQueue",
    () => {
      throw new Error("queue cleanup failed");
    },
    { times: 1 },
  );
  await assert.rejects(h.driver.cancelCurrentRun(h.ref), /queue cleanup failed/);
  await h.driver.archiveSessionIfIdle(h.ref);
  assert.ok((await h.driver.openSession(h.ref)).archivedAt);
});

for (const mode of ["steer", "followUp"] as const) {
  for (const edit of ["reorder", "rejected addition", "Stop during failed revival"]) {
    await test(`streaming ${mode} preserves accepted queue on ${edit} after archive`, async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (m) => response(m, "unused"),
        undefined,
        (s) => (storage = s),
      );
      const session = h.currentSession();
      const stream = t.mock.getter(session, "isStreaming", () => true);
      try {
        for (const text of ["First", "Second"]) {
          await h.driver.sendUserMessage(h.ref, { text, deliverAs: mode });
        }
        const entries = (await h.driver.openSession(h.ref)).queuedMessages;
        assert.ok(entries && entries.length === 2);
        const [first, second] = entries;
        assert.ok(first && second);
        await h.driver.archiveSession(h.ref);
        const before = (await storage.sessions.getSession(h.ref))?.archivedAt;
        assert.ok(before);
        const next = edit === "reorder" ? [{ ...second, text: "Edited" }, first] : [first, second];
        const stopped = edit === "Stop during failed revival";
        if (edit === "reorder") {
          await h.driver.replaceQueuedMessages(h.ref, next);
        } else {
          let stop: Promise<void> | undefined;
          if (stopped) t.mock.method(session, "abort", async () => undefined, { times: 1 });
          t.mock.method(
            storage.sessions,
            "setArchivedAtForFile",
            async () => {
              if (stopped) stop = h.driver.cancelCurrentRun(h.ref);
              throw new Error("revival refused");
            },
            { times: 1 },
          );
          await assert.rejects(
            h.driver.replaceQueuedMessages(h.ref, [...next, { ...first, id: "new", text: "New" }]),
            /revival refused/,
          );
          await stop;
        }
        const visible = await h.driver.openSession(h.ref);
        assert.equal(visible.archivedAt, before);
        assert.equal((await storage.sessions.getSession(h.ref))?.archivedAt, before);
        assert.deepEqual(visible.queuedMessages, stopped ? undefined : next);
        assert.deepEqual(
          mode === "steer" ? session.getSteeringMessages() : session.getFollowUpMessages(),
          stopped ? [] : next.map(({ text }) => text),
        );
      } finally {
        stream.mock.restore();
      }
    });
  }
}

await test("stop fences queue dispatch until every pending abort finishes", async (t) => {
  const h = await fixture(t, (m) => response(m, "unused"));
  const session = h.currentSession();
  const busy = t.mock.getter(session, "isCompacting", () => true);
  const now = new Date().toISOString();
  const started = gate(),
    resume = gate();
  let aborts = 0;
  t.mock.method(session, "abort", async () => {
    if (++aborts !== 1) return;
    started.release();
    await resume.promise;
  });
  const slow = h.driver.cancelCurrentRun(h.ref);
  try {
    await started.promise;
    await h.driver.cancelCurrentRun(h.ref);
    await assert.rejects(
      h.driver.replaceQueuedMessages(h.ref, [
        {
          id: "new",
          mode: "followUp",
          text: "New",
          createdAt: now,
          updatedAt: now,
        },
      ]),
      /stopping|stopped/,
    );
    assert.deepEqual(session.getFollowUpMessages(), []);
  } finally {
    resume.release();
    await slow;
    busy.mock.restore();
  }
});

await test(
  "stop fences queue dispatch when an idle start fails after abort",
  { timeout: 15000 },
  async (t) => {
    let storage!: JsonCatalogStore;
    let calls = 0;
    const h = await fixture(
      t,
      (m) => {
        calls++;
        return response(m, "unwanted");
      },
      undefined,
      (s) => (storage = s),
    );
    const session = h.currentSession();
    const now = new Date().toISOString();
    const writing = gate(),
      fail = gate(),
      recovered = gate();
    t.mock.method(console, "warn", (text: unknown) => {
      if (String(text).includes("starting a queued message failed")) recovered.release();
    });
    t.mock.method(
      storage.sessions,
      "updateSessionKeepingArchive",
      async () => {
        writing.release();
        await fail.promise;
        throw new Error("delayed failure");
      },
      { times: 1 },
    );
    await h.driver.replaceQueuedMessages(h.ref, [
      {
        id: "new",
        mode: "followUp",
        text: "New",
        createdAt: now,
        updatedAt: now,
      },
    ]);
    try {
      await writing.promise;
      await h.driver.cancelCurrentRun(h.ref);
    } finally {
      fail.release();
    }
    await recovered.promise;
    await nextEventLoopTurn();
    assert.equal(calls, 0);
    assert.deepEqual(session.getFollowUpMessages(), []);
    const { supervisor } = h.driver as unknown as {
      supervisor: { records: Map<string, { queuedMessages: unknown[] }> };
    };
    assert.deepEqual([...supervisor.records.values()][0]?.queuedMessages, []);
  },
);

await test("stop fences queue dispatch between follow-ups", async (t) => {
  const h = await fixture(t, (m) => response(m, "unused"));
  const session = h.currentSession();
  const busy = t.mock.getter(session, "isCompacting", () => true);
  const now = new Date().toISOString();
  const old = { id: "old", mode: "followUp" as const, text: "Old", createdAt: now, updatedAt: now };
  const writing = gate(),
    resume = gate(),
    stopping = gate(),
    finish = gate();
  const enqueue = t.mock.method(session, "followUp", async () => {
    writing.release();
    await resume.promise;
  });
  t.mock.method(
    session,
    "abort",
    async () => {
      stopping.release();
      await finish.promise;
    },
    { times: 1 },
  );
  const pending = h.driver.replaceQueuedMessages(h.ref, [old, { ...old, id: "new", text: "New" }]);
  await writing.promise;
  const stop = h.driver.cancelCurrentRun(h.ref);
  try {
    await stopping.promise;
    resume.release();
    await assert.rejects(pending, /stopped/);
    assert.equal(enqueue.mock.callCount(), 1);
  } finally {
    finish.release();
    await stop;
    busy.mock.restore();
  }
});

for (const action of ["edit", "remove", "replace"]) {
  await test(`a queue ${action} withdraws the old follow-up before slow persistence`, async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      undefined,
      (s) => (storage = s),
    );
    const session = h.currentSession();
    const busy = t.mock.getter(session, "isCompacting", () => true);
    const now = new Date().toISOString();
    const old = {
      id: "first",
      mode: "followUp" as const,
      text: "Old",
      createdAt: now,
      updatedAt: now,
    };
    await h.driver.replaceQueuedMessages(h.ref, [old]);
    assert.deepEqual(session.getFollowUpMessages(), ["Old"]);
    const writing = gate(),
      resume = gate();
    const pause = async () => {
      writing.release();
      await resume.promise;
    };
    if (action === "replace") {
      const commit = storage.sessions.setArchivedAtForFile;
      t.mock.method(
        storage.sessions,
        "setArchivedAtForFile",
        async (...args: Parameters<typeof commit>) => {
          await pause();
          return commit(...args);
        },
        { times: 1 },
      );
    } else {
      const save = storage.sessions.updateSessionKeepingArchive;
      t.mock.method(
        storage.sessions,
        "updateSessionKeepingArchive",
        async (...args: Parameters<typeof save>) => {
          await pause();
          return save(...args);
        },
        { times: 1 },
      );
    }
    const next =
      action === "remove" ? [] : [{ ...old, id: action === "edit" ? old.id : "new", text: "New" }];
    const pending = h.driver.replaceQueuedMessages(h.ref, next);
    try {
      await writing.promise;
      assert.deepEqual(session.getFollowUpMessages(), action === "edit" ? ["New"] : []);
    } finally {
      resume.release();
      await pending;
      await h.driver.replaceQueuedMessages(h.ref, []);
      busy.mock.restore();
    }
  });
}

for (const retry of ["rename", "idle archive"]) {
  await test(`index-only snapshot retries a transient failure via ${retry}`, async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      undefined,
      (s) => (storage = s),
    );
    await h.driver.closeSession(h.ref);
    const entry = await storage.sessions.getSession(h.ref);
    assert.ok(entry?.sessionFilePath);
    const { sessionFilePath, ...legacy } = entry;
    await storage.sessions.upsertSession(legacy);
    const writer = h.restartedDriver(storage);
    await writer.openSession(h.ref);
    t.mock.method(
      storage.sessions,
      "updateSessionKeepingArchive",
      async () => {
        if (retry === "rename") throw new Error("transient failure");
        return false;
      },
      { times: 1 },
    );
    try {
      await assert.rejects(writer.renameSession(h.ref, "First"), /transient|catalog/);
      assert.equal((await storage.sessions.getSession(h.ref))?.sessionFilePath, undefined);
      if (retry === "rename") await writer.renameSession(h.ref, "Retry");
      else await writer.archiveSessionIfIdle(h.ref);
      const current = await storage.sessions.getSession(h.ref);
      assert.equal(current?.sessionFilePath, sessionFilePath);
      if (retry === "rename") assert.equal(current.title, "Retry");
      else assert.ok(current.archivedAt);
    } finally {
      await storage.sessions.upsertSession(entry);
    }
  });
}

await test("external restore makes the retired selection available without starting tools", async (t) => {
  let starts = 0;
  const h = await fixture(
    t,
    (m) => response(m, "unused"),
    (pi) => {
      pi.on("session_start", () => {
        starts++;
      });
      pi.registerCommand("restored", { description: "Resume", handler: async () => {} });
    },
  );
  await retire(h);
  const other = h.restartedDriver();
  await other.unarchiveSession(h.ref);
  assert.equal((await h.driver.listSessions()).sessions[0]?.archivedAt, undefined);
  assert.equal(h.driver.needsReopenAfterRestore(h.ref), true);
  assert.deepEqual(await h.driver.getSessionCommands(h.ref), []);
  assert.equal(starts, 1);
  await other.archiveSession(h.ref);
  assert.ok((await h.driver.listSessions()).sessions[0]?.archivedAt);
  assert.equal(h.driver.needsReopenAfterRestore(h.ref), false);
  await other.unarchiveSession(h.ref);
  await h.driver.listSessions();
  assert.equal(h.driver.needsReopenAfterRestore(h.ref), true);
  assert.equal((await h.driver.openSession(h.ref)).archivedAt, undefined);
  assert.ok((await h.driver.getSessionCommands(h.ref)).some((c) => c.name === "restored"));
  assert.equal(starts, 2);
});

await test("a delayed external restore listing cannot undo a new archive", async (t) => {
  let storage!: JsonCatalogStore;
  const h = await fixture(
    t,
    (m) => response(m, "unused"),
    undefined,
    (s) => (storage = s),
  );
  await retire(h);
  const other = h.restartedDriver();
  await other.unarchiveSession(h.ref);
  const list = storage.sessions.listSessions;
  const read = gate(),
    resume = gate();
  t.mock.method(
    storage.sessions,
    "listSessions",
    async () => {
      const stale = await list();
      read.release();
      await resume.promise;
      return stale;
    },
    { times: 1 },
  );
  const pending = h.driver.listSessions();
  try {
    await read.promise;
    await other.archiveSession(h.ref);
    assert.ok((await h.driver.listSessions()).sessions[0]?.archivedAt);
  } finally {
    resume.release();
    await pending;
  }
  assert.equal(h.driver.needsReopenAfterRestore(h.ref), false);
});

await test("a live restore clears another supervisor's committed archive only", async (t) => {
  let storage!: JsonCatalogStore;
  const h = await fixture(
    t,
    (m) => response(m, "unused"),
    undefined,
    (s) => (storage = s),
  );
  await retire(h);
  await h.driver.unarchiveSession(h.ref);
  const writer = h.restartedDriver();
  assert.equal((await writer.openSession(h.ref)).archivedAt, undefined);
  await h.driver.archiveSession(h.ref);
  const entry = await storage.sessions.getSession(h.ref, { fresh: true });
  assert.ok(entry?.archivedAt);
  const newer = { ...entry, title: "Changed in the catalog" };
  await storage.sessions.upsertSession(newer);
  await writer.unarchiveSession(h.ref);
  delete newer.archivedAt;
  assert.deepEqual(await storage.sessions.getSession(h.ref, { fresh: true }), newer);
  await writer.renameSession(h.ref, "Next title");
  assert.equal((await storage.sessions.getSession(h.ref, { fresh: true }))?.archivedAt, undefined);
});

for (const redirected of [false, true]) {
  await test(`a live restore promotes an index-only binding (redirected: ${redirected})`, async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      undefined,
      (catalog) => (storage = catalog),
    );
    await h.driver.closeSession(h.ref);
    const entry = await storage.sessions.getSession(h.ref);
    assert.ok(entry?.sessionFilePath);
    const { sessionFilePath, ...legacy } = entry;
    await storage.sessions.upsertSession(legacy);
    const writer = h.restartedDriver(storage);
    await writer.openSession(h.ref);
    try {
      await h.restartedDriver(storage).archiveSession(h.ref);
      const archived = await storage.sessions.getSession(h.ref);
      assert.ok(archived?.archivedAt);
      assert.equal(archived.sessionFilePath, undefined);
      const newer = { ...archived, title: "Newer title" };
      await storage.sessions.upsertSession(newer);
      if (redirected) {
        const other = join(h.root, "other.jsonl");
        await storage.setSessionFile(h.ref, other);
        await assert.rejects(writer.unarchiveSession(h.ref), /catalog|changed/);
        assert.deepEqual(await storage.sessions.getSession(h.ref), newer);
        assert.equal(await storage.getSessionFile(h.ref), other);
        await storage.setSessionFile(h.ref, sessionFilePath);
      }
      await writer.unarchiveSession(h.ref);
      assert.deepEqual(await storage.sessions.getSession(h.ref, { fresh: true }), {
        ...entry,
        title: newer.title,
      });
      // After promotion, losing the explicit file is a replacement, not a new index fallback.
      await storage.sessions.upsertSession(newer);
      await assert.rejects(writer.unarchiveSession(h.ref), /catalog|changed/);
      assert.deepEqual(await storage.sessions.getSession(h.ref), newer);
    } finally {
      await storage.sessions.upsertSession(entry);
      await storage.setSessionFile(h.ref, sessionFilePath);
    }
  });
}

await test("a delayed snapshot cannot restore the archive after a live restore", async (t) => {
  let storage!: JsonCatalogStore;
  const h = await fixture(
    t,
    (m) => response(m, "unused"),
    undefined,
    (s) => (storage = s),
  );
  await retire(h);
  await h.driver.unarchiveSession(h.ref);
  const writer = h.restartedDriver(storage);
  await writer.openSession(h.ref);
  await h.driver.archiveSession(h.ref);
  const pause = pauseCatalogRead(t, storage);
  const rename = writer.renameSession(h.ref, "Current name");
  try {
    await pause.read.promise;
    await writer.unarchiveSession(h.ref);
  } finally {
    pause.resume.release();
    await rename;
  }
  assert.equal((await writer.openSession(h.ref)).archivedAt, undefined);
  assert.equal((await storage.sessions.getSession(h.ref))?.archivedAt, undefined);
});

for (const change of ["restore", "archive", "restore with legacy writer"]) {
  await test(
    `another writer's rename and close preserve a retired ${change}`,
    { timeout: 15000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (m) => response(m, "unused"),
        undefined,
        (s) => (storage = s),
      );
      await retire(h);
      if (change === "archive") await h.driver.unarchiveSession(h.ref);
      if (change === "restore with legacy writer")
        Object.defineProperty(storage.sessions, "updateSessionKeepingArchive", {
          value: undefined,
        });
      const writer = h.restartedDriver(storage);
      await writer.openSession(h.ref);
      if (change === "archive") await h.driver.archiveSession(h.ref);
      else await h.driver.unarchiveSession(h.ref);
      const committed = (await storage.sessions.getSession(h.ref))?.archivedAt;
      assert.equal(Boolean(committed), change === "archive");
      await writer.renameSession(h.ref, "Current title");
      const renamed = await storage.sessions.getSession(h.ref);
      assert.equal(renamed?.title, "Current title");
      assert.equal(renamed.archivedAt, committed);
      assert.equal((await writer.openSession(h.ref)).archivedAt, committed);
      await writer.closeSession(h.ref);
      assert.equal((await storage.sessions.getSession(h.ref))?.archivedAt, committed);
    },
  );
}

await test(
  "a delayed legacy rename cannot reverse a newer restore",
  { timeout: 15000 },
  async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      undefined,
      (s) => (storage = s),
    );
    await retire(h);
    await h.driver.openSession(h.ref);
    Object.defineProperty(storage.sessions, "updateSessionKeepingArchive", { value: undefined });
    const pause = pauseCatalogRead(t, storage);
    const rename = h.driver.renameSession(h.ref, "Current name");
    try {
      await pause.read.promise;
      await h.driver.unarchiveSession(h.ref);
    } finally {
      pause.resume.release();
      await rename;
    }
    const entry = await storage.sessions.getSession(h.ref);
    assert.equal(entry?.title, "Current name");
    assert.equal(entry.archivedAt, undefined);
  },
);

await test(
  "legacy storage restores a retired thread only while its file is unclaimed",
  { timeout: 15000 },
  async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (m) => response(m, "unused"),
      undefined,
      (s) => {
        Object.defineProperty(s.sessions, "setArchivedAtForFile", { value: undefined });
        Object.defineProperty(s.sessions, "updateSessionKeepingArchive", { value: undefined });
        return (storage = s);
      },
    );
    const writer = await openOtherWriter(h);
    await writer.renameSession(h.ref, "Latest");
    await assert.rejects(h.driver.unarchiveSession(h.ref), { code: "SESSION_LEASED" });
    await writer.closeSession(h.ref);
    const archived = await storage.sessions.getSession(h.ref);
    assert.ok(archived?.archivedAt && archived.sessionFilePath);
    await h.driver.unarchiveSession(h.ref);
    delete archived.archivedAt;
    assert.deepEqual(await storage.sessions.getSession(h.ref), archived);
    assert.equal(archived.title, "Latest");
    await assert.rejects(files.access(archived.sessionFilePath + ".lease"), { code: "ENOENT" });
    const original = await readFile(archived.sessionFilePath, "utf8");
    await writeFile(archived.sessionFilePath, original.replace(h.ref.sessionId, "other"));
    await assert.rejects(h.driver.archiveSession(h.ref), /changed on disk/);
    await assert.rejects(files.access(archived.sessionFilePath + ".lease"), { code: "ENOENT" });
    assert.deepEqual(await storage.sessions.getSession(h.ref), archived);
  },
);

for (const change of ["rename", "message", "reopening"]) {
  await test(
    `retired restore preserves another writer's ${change}`,
    { timeout: 15000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (model) => response(model, "Updated preview"),
        undefined,
        (catalog) => (storage = catalog),
      );
      const writer = await openOtherWriter(h);
      // An open racing the writer reads the old entry before it can acquire the lease.
      const pause = change === "reopening" ? pauseCatalogRead(t, storage) : undefined;
      const opening = pause && h.driver.openSession(h.ref);
      await pause?.read.promise;
      try {
        if (change === "message") {
          const finished = gate();
          const unsubscribe = writer.subscribe(h.ref, (event) => {
            if (event.type === "runCompleted") finished.release();
          });
          await writer.sendUserMessage(h.ref, { text: "Fresh question" });
          await finished.promise;
          unsubscribe();
        }
        await writer.renameSession(h.ref, "Current title");
        await writer.closeSession(h.ref);
        const latest = await storage.sessions.getSession(h.ref);
        assert.equal(latest?.title, "Current title");
        if (change === "message") assert.equal(latest.previewSnippet, "Updated preview");
        const expected = { ...latest };
        delete expected.archivedAt;
        await h.driver.unarchiveSession(h.ref);
        assert.deepEqual(await storage.sessions.getSession(h.ref), expected);
        const update = h.events.filter((event) => event.type === "sessionUpdated").at(-1);
        assert.ok(update?.type === "sessionUpdated");
        assert.equal(update.snapshot.title, latest.title);
        assert.equal(update.snapshot.preview, latest.previewSnippet);
        pause?.resume.release();
        const opened = await (opening ?? h.driver.openSession(h.ref));
        assert.equal(opened.title, latest.title);
        assert.equal(opened.preview, latest.previewSnippet);
        assert.equal(opened.archivedAt, undefined);
      } finally {
        pause?.resume.release();
        await opening;
      }
    },
  );
}

for (const change of ["deleted", "replaced", "failed delete", "close"]) {
  await test(`retired restore respects ${change} catalog state`, { timeout: 15000 }, async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      undefined,
      (catalog) => (storage = catalog),
    );
    await h.driver.archiveSession(h.ref);
    const entry = await storage.sessions.getSession(h.ref);
    assert.ok(entry?.archivedAt);
    if (change === "deleted") await storage.sessions.deleteSession(h.ref);
    else
      await storage.sessions.upsertSession({
        ...entry,
        title: "Newer",
        ...(change === "replaced" ? { sessionFilePath: join(h.root, "another.jsonl") } : {}),
      });
    const expected = await storage.sessions.getSession(h.ref);
    if (change === "close") {
      await h.driver.closeSession(h.ref);
    } else if (change === "failed delete") {
      const { read, resume } = pauseCatalogRead(t, storage);
      t.mock.method(storage.workspaces, "deleteWorkspace", async () => {
        throw new Error("cannot delete");
      });
      const restore = h.driver.unarchiveSession(h.ref);
      try {
        await read.promise;
        await assert.rejects(h.driver.removeWorkspace(h.ref.workspaceId), /cannot delete/);
      } finally {
        resume.release();
        await restore;
      }
      const updated = await storage.sessions.getSession(h.ref);
      assert.equal(updated?.archivedAt, undefined);
      assert.equal(updated?.title, "Newer");
      return;
    } else {
      await assert.rejects(h.driver.unarchiveSession(h.ref), /catalog|changed/);
      await assert.rejects(h.driver.openSession(h.ref), /catalog|changed/);
    }
    assert.deepEqual(await storage.sessions.getSession(h.ref), expected);
  });
}

for (const change of ["rename", "delete", "replace", "supersede", "unsupported"]) {
  await test(`retired restore paused across ${change}`, { timeout: 15000 }, async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      undefined,
      (catalog) => (storage = catalog),
    );
    const writer = change === "rename" ? await openOtherWriter(h) : undefined;
    if (!writer) await h.driver.archiveSession(h.ref);
    const initial = await storage.sessions.getSession(h.ref);
    assert.ok(initial?.archivedAt);
    if (change === "unsupported")
      Object.defineProperty(storage.sessions, "setArchivedAtForFile", { value: undefined });
    const { read, resume } = pauseCatalogRead(t, storage);
    const restore = h.driver.unarchiveSession(h.ref);
    await read.promise;
    try {
      if (writer) {
        await writer.renameSession(h.ref, "Newer writer");
        await writer.closeSession(h.ref);
      } else if (change === "delete") await storage.sessions.deleteSession(h.ref);
      else if (change === "replace")
        await storage.sessions.upsertSession({
          ...initial,
          sessionFilePath: join(h.root, "different.jsonl"),
        });
      else if (change === "supersede") await h.driver.archiveSession(h.ref);
      const expected = await storage.sessions.getSession(h.ref);
      resume.release();
      if (writer) {
        assert.equal(expected?.title, "Newer writer");
        delete expected.archivedAt;
        await restore;
        const update = h.events.filter((e) => e.type === "sessionUpdated").at(-1);
        assert.ok(update?.type === "sessionUpdated");
        assert.equal(update.snapshot.title, expected.title);
      } else if (change === "supersede") await restore;
      else await assert.rejects(restore, /catalog|changed/);
      assert.deepEqual(await storage.sessions.getSession(h.ref), expected);
    } finally {
      resume.release();
      await Promise.allSettled([restore]);
    }
  });
}

await test(
  "retired reopen refreshes the catalog under its lease",
  { timeout: 15000 },
  async (t) => {
    let storage!: JsonCatalogStore;
    const h = await fixture(
      t,
      (model) => response(model, "unused"),
      undefined,
      (catalog) => (storage = catalog),
    );
    await h.driver.archiveSession(h.ref);
    const entry = await storage.sessions.getSession(h.ref);
    assert.ok(entry?.archivedAt);
    // A second path to the same fixture models another process with an independent cache.
    const alias = join(h.root, "alias");
    await symlink(h.root, alias, "dir");
    const other = new JsonCatalogStore({ catalogFilePath: join(alias, "catalogs.json") });
    const touch = storage.workspaces.upsertWorkspace;
    t.mock.method(
      storage.workspaces,
      "upsertWorkspace",
      async (workspace: Parameters<typeof touch>[0]) => {
        await touch(workspace);
        await other.sessions.upsertSession({ ...entry, title: "Fresh disk title" });
      },
      { times: 1 },
    );
    const opened = await h.driver.openSession(h.ref);
    assert.equal(opened.title, "Fresh disk title");
  },
);

function pauseCatalogIndexRead(t: TestContext, storage: JsonCatalogStore) {
  const read = gate();
  const resume = gate();
  const get = storage.getSessionFile.bind(storage);
  t.mock.method(
    storage,
    "getSessionFile",
    async (target: Parameters<typeof get>[0]) => {
      const current = await get(target);
      read.release();
      await resume.promise;
      return current;
    },
    { times: 1 },
  );
  return { read, resume };
}

for (const restore of [false, true]) {
  for (const change of ["redirected", "deleted", "created", "unchanged"]) {
    await test(
      `cold ${restore ? "restore" : "archive"} with index ${change}`,
      { timeout: 15000 },
      async (t) => {
        let storage!: JsonCatalogStore;
        const h = await fixture(
          t,
          (m) => response(m, "unused"),
          undefined,
          (catalog) => (storage = catalog),
        );
        const writer = new JsonCatalogStore({ catalogFilePath: join(h.root, "catalogs.json") });
        const ref = { ...h.ref, sessionId: "index-only" };
        const before = join(h.root, "one.jsonl");
        const after = join(h.root, "two.jsonl");
        const entry = {
          sessionRef: ref,
          workspaceId: ref.workspaceId,
          title: "Original",
          status: "idle" as const,
          updatedAt: "2026-01-01T00:00:00.000Z",
          ...(restore ? { archivedAt: "2026-01-02T00:00:00.000Z" } : {}),
        };
        await writer.sessions.upsertSession(entry);
        if (change !== "created") await writer.setSessionFile(ref, before);
        // Let one half of the initial lookup settle while we withhold the
        // other. The mutation must still compare the original index.
        const { read, resume } = restore
          ? pauseCatalogIndexRead(t, storage)
          : pauseCatalogRead(t, storage);
        const pending = restore ? h.driver.unarchiveSession(ref) : h.driver.archiveSession(ref);
        try {
          await read.promise;
          await writer.sessions.setStoppedReplyId(ref, "stopped");
          await writer.sessions.upsertSession({ ...entry, title: "Newer" });
          if (change === "deleted") await writer.deleteSessionFile(ref);
          if (change === "created" || change === "redirected")
            await writer.setSessionFile(ref, after);
          const latest = await writer.sessions.getSession(ref);
          const index = await writer.getSessionFile(ref);
          resume.release();
          if (change === "unchanged") {
            await pending;
            const current = await writer.sessions.getSession(ref);
            assert.equal(Boolean(current?.archivedAt), !restore);
            assert.deepEqual(
              { ...current, archivedAt: undefined },
              { ...latest, archivedAt: undefined },
            );
          } else {
            await assert.rejects(pending, /catalog/);
            assert.deepEqual(await writer.sessions.getSession(ref), latest);
          }
          assert.equal(await writer.getSessionFile(ref), index);
        } finally {
          resume.release();
          await Promise.allSettled([pending]);
        }
      },
    );
  }
}

for (const legacy of [false, true]) {
  await test(
    `cold archive supports catalog-only entries with ${legacy ? "legacy" : "current"} storage`,
    { timeout: 15_000 },
    async (t) => {
      let storage!: JsonCatalogStore;
      const h = await fixture(
        t,
        (m) => response(m, "unused"),
        undefined,
        (catalog) => (storage = catalog),
      );
      const sessionRef = { workspaceId: h.ref.workspaceId, sessionId: "no-file" };
      const entry = {
        sessionRef,
        workspaceId: sessionRef.workspaceId,
        title: "Cold",
        status: "idle" as const,
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      await storage.sessions.upsertSession(entry);
      if (legacy)
        Object.defineProperty(storage.sessions, "setArchivedAtForFile", { value: undefined });
      await h.driver.archiveSession(sessionRef);
      assert.ok((await storage.sessions.getSession(sessionRef))?.archivedAt);
      await h.driver.unarchiveSession(sessionRef);
      assert.deepEqual(await storage.sessions.getSession(sessionRef), entry);
    },
  );
}
