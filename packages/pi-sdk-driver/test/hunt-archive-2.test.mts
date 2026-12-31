import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as nextEventLoopTurn, setTimeout as sleep } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type {
  AgentSessionEvent,
  AgentSessionRuntime,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import type { SessionFileCatalogStorage } from "@pi-gui/catalogs";
import { JsonCatalogStore } from "@pi-gui/catalogs/node";
const DIST = process.env.DIST ?? "dist";
const { PiSdkDriver } = (await import(`../${DIST}/pi-sdk-driver.js`)) as typeof import("../dist/pi-sdk-driver.js");
const { createAgentSessionRuntimeWithNpmFallback } = (await import(`../${DIST}/npm-package-fallback.js`)) as typeof import("../dist/npm-package-fallback.js");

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
          models: [{ id: "scripted", input: ["text"], contextWindow: 128000, maxTokens: 4096 }, { id: "thinker", reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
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
        ...(process.env.ALL_TOOLS ? {} : { tools: [] }),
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
    await Promise.race([driver.closeSession(ref).catch(() => undefined), sleep(1_000)]);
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
    catalog,
    workspace,
    live: () => runtime,
    ref,
    root,
    workspacePath: cwd,
    runtime,
    /** A second driver on the same catalog and agent dir, as after an app restart. */
    restartedDriver: () => {
      const restarted = new PiSdkDriver({
        agentDir,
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


const alive = setInterval(() => {}, 200); process.on("beforeExit", () => clearInterval(alive));
const out = (name: string, value: unknown) => console.log(`${DIST} ${name} ${JSON.stringify(value)}`);
const within = <T,>(ms: number, call: Promise<T>) => Promise.race([call.then((v) => v ?? "done", (e: Error) => `rejects: ${e.message.slice(0, 90)}`), sleep(ms).then(() => "still waiting")]);
const counting = () => { const c = { starts: 0, stops: 0 }; return { c, ext: (pi: Parameters<ExtensionFactory>[0]) => { pi.on("session_start", () => { c.starts++; }); pi.on("session_shutdown", () => { c.stops++; }); } }; };
const texts = (items: Awaited<ReturnType<InstanceType<typeof PiSdkDriver>["getTranscript"]>>) => items.map((i) => ("text" in i ? i.text : i.kind));
async function turn(h: Awaited<ReturnType<typeof fixture>>, text: string) { const n = h.completions().length + h.failures().length; await h.driver.sendUserMessage(h.ref, { text }); await h.until(() => h.completions().length + h.failures().length > n); await nextEventLoopTurn(); }
const back = async (h: Awaited<ReturnType<typeof fixture>>) => { await h.driver.unarchiveSession(h.ref); return h.driver.openSession(h.ref); };
const opts = { timeout: 20_000 };


for (const what of ["unarchive", "archive"] as const)
  await test(`B5 ${what} while the thread opens, nothing closed by hand`, opts, async (t) => {
    let slow: ReturnType<typeof gate> | undefined; const entered = gate(); const k = counting();
    const h = await fixture(t, (m) => response(m, "reply"), async (pi) => { k.ext(pi); if (slow) { entered.release(); await slow.promise; } });
    await turn(h, "one");
    await h.driver.archiveSession(h.ref);
    if (what === "archive") await h.driver.unarchiveSession(h.ref);
    slow = gate();
    // As the app does after a restore: it asks for the thread's commands, which opens it. For an archived one, a rename or a fork does.
    const opening = what === "archive" ? h.driver.getSessionCommands(h.ref) : h.driver.renameSession(h.ref, "Named");
    await Promise.race([entered.promise, sleep(300)]);
    await h.driver[what === "archive" ? "archiveSession" : "unarchiveSession"](h.ref);
    slow.release(); await opening; await sleep(50);
    const listed = async () => Boolean((await h.driver.listSessions()).sessions[0]?.archivedAt);
    const first = await listed();
    if (what === "archive") await h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "scripted" });
    out(`B5 ${what} while opening`, { wanted: what === "archive" ? "archived" : "restored", now: first ? "archived" : "restored", afterNextSave: (await listed()) ? "archived" : "restored", open: k.c.starts - k.c.stops });
  });
await test("B2 the model and level with a message in the thread", opts, async (t) => {
  const h = await fixture(t, (m) => response(m, "reply"));
  await h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "thinker" });
  await h.driver.setSessionThinkingLevel(h.ref, "high"); await turn(h, "one");
  await h.driver.archiveSession(h.ref);
  out("B2", { after: (await back(h)).config });
});
await test("B2c after a restart of the app instead", opts, async (t) => {
  const h = await fixture(t, (m) => response(m, "reply"));
  await h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "thinker" });
  await h.driver.setSessionThinkingLevel(h.ref, "high"); await h.driver.closeSession(h.ref);
  out("B2c", { afterRestart: (await h.restartedDriver().openSession(h.ref)).config });
});
await test("B8 a model whose sign-in takes a moment, chosen just before the archive", opts, async (t) => {
  const slow = gate(); const entered = gate(); let armed = true;
  const h = await fixture(t, (m) => response(m, "reply"));
  await turn(h, "one");
  const real = ModelRegistry.prototype.getApiKeyAndHeaders;
  t.mock.method(ModelRegistry.prototype, "getApiKeyAndHeaders", async function (this: InstanceType<typeof ModelRegistry>, ...a: Parameters<typeof real>) { if (armed) { armed = false; entered.release(); await slow.promise; } return real.apply(this, a); });
  const choosing = h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "thinker" }).then(() => "ok", (e: Error) => e.message.slice(0, 160));
  await entered.promise;
  await h.driver.archiveSession(h.ref); const opened = await back(h);
  slow.release(); const said = await choosing;
  const now = (await h.driver.openSession(h.ref)).config;
  await turn(h, "two");
  out("B8", { said, opened: opened.config?.modelId, shownNow: now?.modelId, answersWith: h.live().session.model?.id, transcript: texts(await h.driver.getTranscript(h.ref)) });
});
await test("B9 a slow end holds the archive back", opts, async (t) => {
  const h = await fixture(t, (m) => response(m, "reply"), (pi) => { pi.on("session_shutdown", () => sleep(3_000)); });
  await turn(h, "one"); const from = Date.now(); await h.driver.archiveSession(h.ref);
  out("B9", { archiveTookMs: Math.round((Date.now() - from) / 100) * 100 });
});
await test("B14 a folder removed while a thread waits for a yes, and another opens slowly", opts, async (t) => {
  let slow: ReturnType<typeof gate> | undefined; const entered = gate(); let asked: unknown[] = []; let requests = 0;
  const h = await fixture(t, (m) => { requests++; return response(m, "reply"); }, (pi) => {
    pi.on("session_start", async () => { if (slow) { entered.release(); await slow.promise; } });
    pi.on("before_agent_start", async (_e, ctx) => { asked.push(await ctx.ui.confirm("Go on?", "")); asked.push(await ctx.ui.confirm("Really?", "")); });
  });
  const sending = h.driver.sendUserMessage(h.ref, { text: "one" }).then(() => "sent", (e: Error) => e.message.slice(0, 80));
  await h.until(() => h.events.some((e) => e.type === "hostUiRequest" && e.request.kind === "confirm"));
  slow = gate(); const opening = h.driver.createSession(h.workspace).then(() => "created", (e: Error) => e.message.slice(0, 60)); await entered.promise;
  const removal = h.driver.removeWorkspace(h.workspace.workspaceId); await sleep(200);
  const during = { asked: [...asked], requests };
  slow.release(); const end = await within(3_000, removal); await sleep(100);
  out("B14", { during, end, asked, requests, sending: await within(500, sending), opening: await within(500, opening), left: (await h.driver.listSessions()).sessions.length });
});
await test("B15 removal fails after its questions were answered", opts, async (t) => {
  let fail = true;
  const h = await fixture(t, (m) => response(m, "reply"), (pi) => { pi.registerCommand("ask", { description: "a", handler: async (_a, ctx) => { answers.push(await ctx.ui.confirm("Sure?", "")); } }); }, (catalog) => {
    const real = catalog.workspaces.deleteWorkspace; t.mock.method(catalog.workspaces, "deleteWorkspace", (id: string) => { if (fail) throw new Error("disk full"); return real(id); }); return catalog; });
  const answers: unknown[] = [];
  const work = h.driver.sendUserMessage(h.ref, { text: "/ask" });
  await h.until(() => h.events.some((e) => e.type === "hostUiRequest" && e.request.kind === "confirm"));
  const removal = await within(1_000, h.driver.removeWorkspace(h.workspace.workspaceId)); await sleep(50); fail = false;
  void within(10, work);
  out("B15", { removal, answers, stillUsable: await within(1_000, h.driver.renameSession(h.ref, "Still here")) });
});
await test("B16 the folder added again right after its removal, and used", opts, async (t) => {
  const h = await fixture(t, (m) => response(m, "reply")); await turn(h, "one");
  const removal = h.driver.removeWorkspace(h.workspace.workspaceId);
  const added = await h.driver.syncWorkspace(h.workspacePath, "Boundary"); await removal;
  const ref = added.sessions[0]?.sessionRef;
  out("B16", { folders: (await h.driver.listWorkspaces()).workspaces.length, threads: added.sessions.length, history: ref ? texts(await h.driver.getTranscript(ref)) : "none", opens: ref ? typeof (await within(2_000, h.driver.openSession(ref))) : "none" });
});
await test("B11 tools turned off", opts, async (t) => {
  process.env.ALL_TOOLS = "1";
  const h = await fixture(t, (m) => response(m, "reply"), (pi) => { pi.registerCommand("off", { description: "o", handler: async () => { pi.setActiveTools(["read"]); } }); });
  delete process.env.ALL_TOOLS;
  await turn(h, "one"); const first = h.live().session.getActiveToolNames().length; await h.driver.sendUserMessage(h.ref, { text: "/off" }); await sleep(30);
  const before = h.live().session.getActiveToolNames();
  process.env.ALL_TOOLS = "1"; await h.driver.archiveSession(h.ref); await back(h); delete process.env.ALL_TOOLS;
  out("B11", { first, before, after: h.live().session.getActiveToolNames().length });
});
setTimeout(() => process.exit(0), 300);
