import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as nextEventLoopTurn, setTimeout as sleep } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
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
        tools: [],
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

await test("A1 the place in the history the person went back to", opts, async (t) => {
  const h = await fixture(t, (m) => response(m, "reply"));
  await turn(h, "one"); await turn(h, "two");
  const tree = JSON.stringify(await h.driver.getSessionTree(h.ref));
  void tree;
  const entries = h.live().session.sessionManager.getBranch();
  const second = entries.filter((e) => e.type === "message" && e.message.role === "user").at(-1)!;
  await h.driver.navigateSessionTree(h.ref, second.id);
  const shown = async () => ({ agentSees: h.live().session.messages.length, shown: texts(await h.driver.getTranscript(h.ref)) });
  const before = await shown();
  await h.driver.archiveSession(h.ref); await back(h);
  const after = await shown();
  out("A1", { before, after });
});
await test("A2 model and thinking level of an untouched thread", opts, async (t) => {
  const h = await fixture(t, (m) => response(m, "reply"));
  await h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "thinker" });
  await h.driver.setSessionThinkingLevel(h.ref, "high");
  const before = (await h.driver.openSession(h.ref)).config;
  await h.driver.archiveSession(h.ref);
  out("A2", { before, after: (await back(h)).config, live: h.live().session.model?.id });
});
await test("A2b the first model of a thread nobody wrote in", opts, async (t) => {
  const h = await fixture(t, (m) => response(m, "reply"));
  const before = await h.driver.openSession(h.ref);
  await h.driver.archiveSession(h.ref); const after = await back(h);
  out("A2b", { before: [before.config, before.title], after: [after.config, after.title], same: before.ref.sessionId === after.ref.sessionId });
});
await test("A3 what an extension wrote into an empty thread", opts, async (t) => {
  const h = await fixture(t, (m) => response(m, "reply"), (pi) => { pi.registerCommand("note", { description: "n", handler: async () => { pi.sendMessage({ customType: "x", content: "A note", display: true }, { triggerTurn: false } as never); } }); });
  await h.driver.sendUserMessage(h.ref, { text: "/note" }); await sleep(50);
  const before = texts(await h.driver.getTranscript(h.ref));
  await h.driver.archiveSession(h.ref); await back(h);
  out("A3", { before, after: texts(await h.driver.getTranscript(h.ref)) });
});
await test("A4 a thread whose last reply failed", opts, async (t) => {
  const k = counting();
  const h = await fixture(t, (m) => response(m, "", "Provider said no"), k.ext);
  await turn(h, "one");
  const status = (await h.driver.openSession(h.ref)).status;
  await h.driver.archiveSession(h.ref); await sleep(100);
  out("A4", { status, ...k.c });
  const idle = await within(500, h.driver.archiveSessionIfIdle(h.ref)); out("A4 ifIdle", { idle, ...k.c });
});
await test("A4b a thread whose last run was stopped", opts, async (t) => {
  const k = counting(); const entered = gate();
  const h = await fixture(t, async (m, _c, o) => { entered.release(); await new Promise((r) => o?.signal?.addEventListener("abort", r)); return response(m, "", "aborted"); }, k.ext);
  const s = h.driver.sendUserMessage(h.ref, { text: "one" }).catch(() => undefined); await entered.promise;
  await h.driver.cancelCurrentRun(h.ref); await s; await sleep(100);
  const status = (await h.driver.openSession(h.ref)).status;
  await h.driver.archiveSession(h.ref); await sleep(100);
  out("A4b", { status, ...k.c });
});
for (const what of ["unarchive", "archive"] as const)
  await test(`A5 ${what} while the thread opens`, opts, async (t) => {
    let slow: ReturnType<typeof gate> | undefined; const entered = gate(); const k = counting();
    const h = await fixture(t, (m) => response(m, "reply"), async (pi) => { k.ext(pi); if (slow) { entered.release(); await slow.promise; } });
    await turn(h, "one");
    await h.driver.archiveSession(h.ref);
    if (what === "archive") await h.driver.unarchiveSession(h.ref);
    await h.driver.closeSession(h.ref); // On the base an archived thread stays open, so close it to compare.
    slow = gate();
    const opening = h.driver.openSession(h.ref); await entered.promise;
    await h.driver[what === "archive" ? "archiveSession" : "unarchiveSession"](h.ref);
    slow.release(); const snapshot = await opening; await sleep(50);
    const listed = async () => Boolean((await h.driver.listSessions()).sessions[0]?.archivedAt);
    const first = await listed();
    await h.driver.renameSession(h.ref, "Later"); // Any later save.
    out(`A5 ${what} while opening`, { snapshotArchived: Boolean(snapshot.archivedAt), catalogArchived: first, afterNextSave: await listed(), open: k.c.starts - k.c.stops });
  });
await test("A7 a message in the very moment of the archive", opts, async (t) => {
  const seen: Record<string, string> = {};
  for (const how of ["archiveSession", "archiveSessionIfIdle"] as const)
    for (const call of ["send", "rename", "level", "queue"] as const)
      for (let ticks = 0; ticks < 12; ticks++) {
        const h = await fixture(t, (m) => response(m, "reply"));
        let result: Promise<string> | undefined;
        h.driver.subscribe(h.ref, (event) => {
          if (event.type !== "sessionUpdated" || !event.snapshot.archivedAt || result) return;
          let p = Promise.resolve(); for (let i = 0; i < ticks; i++) p = p.then(() => undefined);
          result = p.then(() => call === "send" ? h.driver.sendUserMessage(h.ref, { text: "hi" }) : call === "rename" ? h.driver.renameSession(h.ref, "New name") : call === "level" ? h.driver.setSessionThinkingLevel(h.ref, "off") : h.driver.replaceQueuedMessages(h.ref, [])).then(() => "ok", (e: Error) => e.message.replace(h.ref.sessionId, "…").replace(h.ref.workspaceId, "…"));
        });
        await h.driver[how](h.ref);
        const said = String(await within(3_000, result ?? Promise.resolve("not asked")));
        if (said !== "ok") seen[`${how} ${call} +${ticks}`] = said;
      }
  out("A7", seen);
});
await test("A8 a model chosen just before the archive", opts, async (t) => {
  const slow = gate(); const entered = gate(); let armed = true;
  const h = await fixture(t, (m) => response(m, "reply"), (pi) => { pi.on("model_select", async () => { if (!armed) return; armed = false; entered.release(); await slow.promise; }); });
  await turn(h, "one");
  const choosing = h.driver.setSessionModel(h.ref, { provider: "boundary-test", modelId: "thinker" }).then(() => "ok", (e: Error) => e.message.slice(0, 120));
  await entered.promise;
  await h.driver.archiveSession(h.ref);
  slow.release(); const said = await choosing;
  out("A8", { said, after: (await back(h)).config });
});
await test("A9a an extension that never finishes ending", opts, async (t) => {
  let hang = true;
  const h = await fixture(t, (m) => response(m, "reply"), (pi) => { pi.on("session_shutdown", async () => { if (hang) await new Promise(() => {}); }); });
  await turn(h, "one");
  const archive = await within(1_500, h.driver.archiveSession(h.ref));
  await h.driver.unarchiveSession(h.ref);
  hang = false;
  const open = await within(1_500, h.driver.openSession(h.ref));
  const send = await within(1_500, h.driver.sendUserMessage(h.ref, { text: "two" }));
  const remove = await within(1_500, h.driver.removeWorkspace(h.workspace.workspaceId));
  const again = await within(1_500, h.driver.createSession(h.workspace));
  out("A9a", { archive, open: typeof open === "string" ? open : "opened", send, remove, newThread: typeof again === "string" ? again : "created" });
  process.exitCode = 0;
});
await test("A9b an extension that never finishes starting", opts, async (t) => {
  let hang = false; const entered = gate();
  const h = await fixture(t, (m) => response(m, "reply"), (pi) => { pi.on("session_start", async () => { if (hang) { entered.release(); await new Promise(() => {}); } }); });
  hang = true; void h.driver.createSession(h.workspace).catch(() => undefined); await entered.promise; hang = false;
  const remove = await within(1_500, h.driver.removeWorkspace(h.workspace.workspaceId));
  const listed = (await h.driver.listWorkspaces()).workspaces.length;
  const old = await within(1_500, h.driver.openSession(h.ref));
  const again = await within(1_500, h.driver.removeWorkspace(h.workspace.workspaceId));
  out("A9b", { remove, listed, oldThread: typeof old === "string" ? old : "opened", again });
});
await test("A10 the folder added again while its removal waits", opts, async (t) => {
  let slow: ReturnType<typeof gate> | undefined; const entered = gate();
  const h = await fixture(t, (m) => response(m, "reply"), (pi) => { pi.on("session_start", async () => { if (slow) { entered.release(); await slow.promise; } }); });
  await turn(h, "one");
  slow = gate(); const opening = h.driver.createSession(h.workspace).catch(() => undefined); await entered.promise;
  const removal = h.driver.removeWorkspace(h.workspace.workspaceId); await nextEventLoopTurn();
  const added = h.driver.syncWorkspace(h.workspacePath, "Boundary");
  await sleep(200); slow.release(); slow = undefined;
  const result = await added; await removal; await opening; await sleep(50);
  out("A10", { addReturned: result.sessions.length + " threads", foldersAfter: (await h.driver.listWorkspaces()).workspaces.length, threadsAfter: (await h.driver.listSessions()).sessions.length });
});
await test("A11 the tools an extension or the person turned off", opts, async (t) => {
  const h = await fixture(t, (m) => response(m, "reply"), (pi) => { pi.registerTool({ name: "alpha", label: "a", description: "a", parameters: { type: "object", properties: {} } as never, execute: async () => ({ content: [], details: {} }) }); pi.registerCommand("off", { description: "o", handler: async () => { pi.setActiveTools([]); } }); });
  await turn(h, "one"); await h.driver.sendUserMessage(h.ref, { text: "/off" }); await sleep(30);
  const before = h.live().session.getActiveToolNames();
  await h.driver.archiveSession(h.ref); await back(h);
  out("A11", { before, after: h.live().session.getActiveToolNames() });
});
await test("A18 archive while a reload or a yes is under way, then done", opts, async (t) => {
  for (const what of ["reload", "question", "turn"] as const) {
    const k = counting(); let slow: ReturnType<typeof gate> | undefined; const entered = gate();
    const h = await fixture(t, async (m) => { if (what === "turn" && slow) { entered.release(); await slow.promise; } return response(m, "reply"); }, (pi) => { k.ext(pi); pi.on("session_start", async () => { if (what === "reload" && slow) { entered.release(); await slow.promise; } }); pi.registerCommand("ask", { description: "a", handler: async (_a, ctx) => { await ctx.ui.confirm("Sure?", ""); } }); });
    await turn(h, "one"); slow = gate();
    const work = what === "reload" ? h.driver.reloadSession(h.ref) : h.driver.sendUserMessage(h.ref, { text: what === "question" ? "/ask" : "two" });
    if (what === "question") await h.until(() => h.events.some((e) => e.type === "hostUiRequest" && e.request.kind === "confirm")); else await entered.promise;
    await h.driver.archiveSession(h.ref);
    if (what === "question") { const e = h.events.find((e) => e.type === "hostUiRequest" && e.request.kind === "confirm")!; await h.driver.respondToHostUiRequest(h.ref, { requestId: (e as never as { request: { requestId: string } }).request.requestId, confirmed: true }); }
    slow.release(); await work; await sleep(300);
    out(`A18 ${what}`, { open: k.c.starts - k.c.stops });
  }
});
await test("A21 a message sent while the archive shuts down", opts, async (t) => {
  const slow = gate(); const entered = gate(); let first = true;
  const h = await fixture(t, (m) => response(m, "reply"), (pi) => { pi.on("session_shutdown", async () => { if (first) { first = false; entered.release(); await slow.promise; } }); });
  await turn(h, "one");
  const archive = h.driver.archiveSession(h.ref); await (DIST === "dist-base" ? archive : entered.promise);
  const send = h.driver.sendUserMessage(h.ref, { text: "two" }); await sleep(50); slow.release();
  await send; await archive; await h.until(() => h.completions().length === 2);
  out("A21", { transcript: texts(await h.driver.getTranscript(h.ref)), archived: Boolean((await h.driver.openSession(h.ref)).archivedAt) });
});
await test("A25 what is done to an archived thread without restoring it", opts, async (t) => {
  for (const what of ["rename", "tree", "fork"] as const) {
    const k = counting(); const h = await fixture(t, (m) => response(m, "reply"), k.ext);
    await turn(h, "one"); await h.driver.archiveSession(h.ref); const released = k.c.starts - k.c.stops;
    if (what === "rename") await h.driver.renameSession(h.ref, "Other");
    if (what === "tree") await h.driver.getSessionTree(h.ref);
    if (what === "fork") { const { snapshot } = await h.driver.forkSession(h.ref, { targetWorkspace: h.workspace, sourceMessageIndex: 0 } as never); await h.driver.closeSession(snapshot.ref); }
    await sleep(100);
    out(`A25 ${what}`, { openAfterArchive: released, openAfter: k.c.starts - k.c.stops, archived: Boolean((await h.driver.listSessions()).sessions.find((s) => s.sessionRef.sessionId === h.ref.sessionId)?.archivedAt) });
  }
});
await test("A12 two threads of one folder", opts, async (t) => {
  const k = counting(); const h = await fixture(t, (m) => response(m, "reply"), k.ext);
  const other = await h.driver.createSession(h.workspace, { initialModel: { provider: "boundary-test", modelId: "scripted" } });
  await h.driver.archiveSession(h.ref); await sleep(50); const one = k.c.starts - k.c.stops;
  await h.driver.sendUserMessage(other.ref, { text: "still here" }); await sleep(200);
  const said = texts(await h.driver.getTranscript(other.ref));
  await h.driver.removeWorkspace(h.workspace.workspaceId);
  out("A12", { afterArchive: one, said, afterRemoval: k.c.starts - k.c.stops });
});
setTimeout(() => process.exit(0), 300);
