import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { RuntimeSupervisor } from "../dist/runtime-supervisor.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";

const MCP_SERVER_FIXTURE = fileURLToPath(
  new URL("./fixtures/mcp-stdio-server.mjs", import.meta.url),
);

async function setup(t: test.TestContext, settings: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-addons-"));
  const agentDir = join(root, "agent");
  const workspacePath = join(root, "workspace");
  await mkdir(agentDir, { recursive: true });
  await mkdir(workspacePath, { recursive: true });
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [], ...settings }));
  // pi's MCP extension reads mcp.json from pi's agent directory, not from driver options.
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  return { root, agentDir, workspace: { workspaceId: "addons-workspace", path: workspacePath } };
}

async function readSettings(agentDir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as Record<
    string,
    unknown
  >;
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

await test("Settings lists pi's add-ons by their builtin: path and switches them in pi's setting", async (t) => {
  const { agentDir, workspace } = await setup(t);
  const supervisor = new RuntimeSupervisor({ agentDir });
  const addons = async (refresh: boolean) => {
    const snapshot = refresh
      ? await supervisor.refreshRuntime(workspace)
      : await supervisor.getRuntimeSnapshot(workspace);
    return snapshot.extensions
      .filter((record) => record.path.startsWith("builtin:"))
      .map((record) => ({
        path: record.path,
        name: record.displayName,
        enabled: record.enabled,
        source: record.sourceInfo.source,
        scope: record.sourceInfo.scope,
      }));
  };

  assert.deepEqual(await addons(false), [
    {
      path: "builtin:codemode",
      name: "Code mode",
      enabled: true,
      source: "builtin",
      scope: "user",
    },
    { path: "builtin:mcp", name: "MCP servers", enabled: true, source: "builtin", scope: "user" },
    {
      path: "builtin:tool-search",
      name: "Tool search",
      enabled: true,
      source: "builtin",
      scope: "user",
    },
  ]);
  const mcp = (await supervisor.getRuntimeSnapshot(workspace)).extensions.find(
    (record) => record.path === "builtin:mcp",
  );
  assert.deepEqual(mcp?.commands, ["mcp"]);

  const off = await supervisor.setExtensionEnabled(workspace, "builtin:mcp", false);
  assert.equal(off.extensions.find((record) => record.path === "builtin:mcp")?.enabled, false);
  assert.deepEqual((await readSettings(agentDir)).extensions, ["-builtin:mcp"]);

  const on = await supervisor.setExtensionEnabled(workspace, "builtin:mcp", true);
  assert.equal(on.extensions.find((record) => record.path === "builtin:mcp")?.enabled, true);
  assert.deepEqual((await readSettings(agentDir)).extensions, ["+builtin:mcp"]);
  assert.equal(
    (await addons(true)).every((addon) => addon.enabled),
    true,
  );
});

await test("code mode Always on adds and removes +codemode, keeping other defaultTools", async (t) => {
  const { agentDir, workspace } = await setup(t, { defaultTools: ["-bash"] });
  const supervisor = new RuntimeSupervisor({ agentDir });
  assert.equal(await supervisor.getCodemodeAlwaysOn(workspace), false);

  await supervisor.setCodemodeAlwaysOn(workspace, true);
  assert.deepEqual((await readSettings(agentDir)).defaultTools, ["-bash", "+codemode"]);
  assert.equal(await supervisor.getCodemodeAlwaysOn(workspace), true);

  await supervisor.setCodemodeAlwaysOn(workspace, false);
  assert.deepEqual((await readSettings(agentDir)).defaultTools, ["-bash"]);
  assert.equal(await supervisor.getCodemodeAlwaysOn(workspace), false);
});

await test("code mode Always on reports only its own settings error", async (t) => {
  const { agentDir, workspace } = await setup(t);
  const settingsPath = join(agentDir, "settings.json");
  const supervisor = new RuntimeSupervisor({ agentDir });
  await supervisor.getCodemodeAlwaysOn(workspace);

  const broken = '{ "defaultTools": [';
  await writeFile(settingsPath, broken);
  await assert.rejects(() => supervisor.setCodemodeAlwaysOn(workspace, true));
  assert.equal(await readFile(settingsPath, "utf8"), broken, "a broken file is never rewritten");

  // Reading the broken file again leaves an error behind. Once the file is fixed by hand, that
  // error is stale and must not fail the next change.
  await supervisor.getCodemodeAlwaysOn(workspace);
  await writeFile(settingsPath, JSON.stringify({ packages: [] }));
  await supervisor.setCodemodeAlwaysOn(workspace, true);
  assert.deepEqual((await readSettings(agentDir)).defaultTools, ["+codemode"]);
});

await test(
  "a new session loads pi's add-ons and starts mcp.json servers, unless -builtin:mcp",
  { timeout: 30_000 },
  async (t) => {
    const { root, agentDir, workspace } = await setup(t);
    const markerDir = join(root, "markers");
    await writeFile(
      join(agentDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          fixture: { command: process.execPath, args: [MCP_SERVER_FIXTURE, markerDir] },
        },
      }),
    );
    const driver = new PiSdkDriver({ agentDir, catalogFilePath: join(agentDir, "catalogs.json") });
    const { ref } = await driver.createSession(workspace);
    t.after(() => driver.closeSession(ref));

    const commands = await driver.getSessionCommands(ref);
    const mcpCommand = commands.find((command) => command.name === "mcp");
    assert.equal(mcpCommand?.sourceInfo.path, "builtin:mcp");
    await waitFor(
      () => existsSync(join(markerDir, "initialized.txt")),
      "the session to start the mcp.json server",
    );

    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: [], extensions: ["-builtin:mcp"] }),
    );
    const second = await driver.createSession(workspace);
    t.after(() => driver.closeSession(second.ref));
    const secondCommands = await driver.getSessionCommands(second.ref);
    assert.equal(
      secondCommands.some((command) => command.name === "mcp"),
      false,
      "-builtin:mcp leaves MCP out of a new session",
    );
  },
);

await test("switching code mode Always on reaches an open thread when it reloads", async (t) => {
  const { agentDir, workspace } = await setup(t);
  let runtime!: AgentSessionRuntime;
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(agentDir, "catalogs.json"),
    createAgentSessionRuntimeImpl: async (options) => {
      runtime = await createAgentSessionRuntimeWithNpmFallback(options);
      return runtime;
    },
  });
  const { ref } = await driver.createSession(workspace);
  t.after(() => driver.closeSession(ref));
  assert.equal(runtime.session.getActiveToolNames().includes("codemode"), false);

  await new RuntimeSupervisor({ agentDir }).setCodemodeAlwaysOn(workspace, true);
  assert.equal(await driver.reloadSessionWhenIdle(ref), "reloaded");
  assert.equal(
    runtime.session.getActiveToolNames().includes("codemode"),
    true,
    "pi's reload turns on a tool newly added to defaultTools",
  );
});

// Only query the disposable fixture's own PIDs. Signal 0 checks existence without
// sending a signal. Reconnection on reload is allowed to start another process.
async function toolSessions(t: test.TestContext, onStart?: () => Promise<void>) {
  const { root, agentDir, workspace } = await setup(t);
  const marker = join(root, "initialized.txt");
  await writeFile(
    join(agentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: { fixture: { command: process.execPath, args: [MCP_SERVER_FIXTURE, root] } },
    }),
  );
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(agentDir, "catalogs.json"),
    createAgentSessionRuntimeImpl: async (options) => {
      const runtime = await createAgentSessionRuntimeWithNpmFallback({
        ...options,
        tools: [],
        resourceLoaderOptions: {
          ...options?.resourceLoaderOptions,
          extensionFactories: [
            ...(options?.resourceLoaderOptions?.extensionFactories ?? []),
            (pi) => {
              pi.on("session_start", async () => {
                await onStart?.();
              });
            },
          ],
        },
      });
      t.after(() => runtime.dispose());
      return runtime;
    },
  });
  const live = () =>
    existsSync(marker)
      ? readFileSync(marker, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .filter((line) => {
            const pid = Number(line);
            assert.ok(Number.isSafeInteger(pid) && pid > 0);
            try {
              return process.kill(pid, 0);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
              throw error;
            }
          }).length
      : 0;
  const count = (expected: number) =>
    waitFor(() => live() === expected, `${expected} live fixture servers`);
  return { driver, workspace, count };
}

await test(
  "both idle archives release a thread's tool server and reopen without losing history",
  { timeout: 30_000 },
  async (t) => {
    const { driver, workspace, count } = await toolSessions(t);
    const { ref } = await driver.createSession(workspace);
    await count(1);
    await driver.renameSession(ref, "Keep this title");
    const transcript = await driver.getTranscript(ref);
    const events: string[] = [];
    const unsubscribe = driver.subscribe(ref, (event) => {
      events.push(event.type);
    });
    t.after(unsubscribe);
    for (const guarded of [false, true]) {
      if (guarded) await driver.archiveSessionIfIdle(ref);
      else await driver.archiveSession(ref);
      // A trailing desktop refresh must not spawn another server.
      assert.deepEqual(await driver.getSessionCommands(ref), []);
      assert.equal(await driver.reloadSessionWhenIdle(ref), "deferred");
      await count(0);
      assert.deepEqual(await driver.getTranscript(ref), transcript);
      assert.ok(!events.includes("sessionClosed"));
      await driver.unarchiveSession(ref);
      const reopened = await driver.openSession(ref);
      assert.equal(reopened.title, "Keep this title");
      assert.equal(reopened.archivedAt, undefined);
      assert.deepEqual(await driver.getTranscript(ref), transcript);
      assert.equal(events.at(-1), "sessionOpened");
      await count(1);
    }
  },
);

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

for (const operation of ["create", "reopen", "reload"]) {
  await test(
    `workspace removal drains a slow ${operation} before closing its tool servers`,
    { timeout: 30_000 },
    async (t) => {
      const entered = gate();
      const release = gate();
      let paused = false;
      const { driver, workspace, count } = await toolSessions(t, async () => {
        if (paused) {
          entered.open();
          await release.promise;
        }
      });
      const { ref } = await driver.createSession(workspace);
      await count(1);
      if (operation === "reopen") {
        await driver.closeSession(ref);
        await count(0);
      }
      paused = true;
      const loading =
        operation === "reload"
          ? driver.reloadSession(ref)
          : operation === "create"
            ? driver.createSession(workspace)
            : driver.openSession(ref);
      await entered.promise;
      await count(operation === "create" ? 2 : 1);
      let early = false;
      const removal = driver.removeWorkspace(workspace.workspaceId).then(() => {
        early = paused;
      });
      try {
        await assert.rejects(driver.openSession(ref), /being removed/);
        await assert.rejects(driver.createSession(workspace), /being removed/);
        await assert.rejects(driver.reloadSession(ref), /being removed/);
      } finally {
        paused = false;
        release.open();
      }
      await Promise.all([loading, removal]);
      assert.equal(early, false, "removal returned before extension start completed");
      await count(0);
      assert.deepEqual((await driver.listSessions(workspace.workspaceId)).sessions, []);
      await assert.rejects(driver.openSession(ref), /not in the catalog/);
    },
  );
}

await test(
  "a reload listener can remove a workspace with another reload queued",
  { timeout: 30_000 },
  async (t) => {
    let starts = 0;
    const release = gate();
    const { driver, workspace, count } = await toolSessions(t, async () => {
      if (++starts === 2) await release.promise;
    });
    const { ref } = await driver.createSession(workspace);
    await count(1);
    let removal: Promise<void> | undefined;
    const unsubscribe = driver.subscribe(ref, async (event) => {
      if (event.type === "sessionUpdated" && starts === 2 && !removal) {
        removal = driver.removeWorkspace(workspace.workspaceId);
        await removal;
      }
    });
    t.after(unsubscribe);
    const first = driver.reloadSession(ref);
    await waitFor(() => starts === 2, "first reload");
    const second = driver.reloadSession(ref);
    release.open();
    await Promise.all([first, second]);
    assert.ok(removal);
    await removal;
    assert.equal(starts, 3);
    await count(0);
  },
);

for (const restriction of ["narrowed", "disabled", "session disabled"]) {
  await test(`archived code mode setting with restriction ${restriction}`, async (t) => {
    const { agentDir, workspace } = await setup(
      t,
      restriction === "disabled" ? { defaultTools: ["+codemode"] } : {},
    );
    let runtime!: AgentSessionRuntime;
    const driver = new PiSdkDriver({
      agentDir,
      catalogFilePath: join(agentDir, "catalogs.json"),
      createAgentSessionRuntimeImpl: async (options) => {
        runtime = await createAgentSessionRuntimeWithNpmFallback(options);
        return runtime;
      },
    });
    const { ref } = await driver.createSession(workspace);
    t.after(() => driver.closeSession(ref));
    const session = runtime.session;
    const prior = session.getActiveToolNames();
    if (restriction === "session disabled") {
      // Active tools and settings after an explicit disable can be identical
      // to an untouched off-by-default thread. Never infer consent from that.
      const loadout = () => ({
        defaults: session.settingsManager.getDefaultTools(),
        active: session.getActiveToolNames(),
        callable: session.getCallableToolNames(),
        registered: session
          .getAllTools()
          .map((tool) => [tool.name, tool.exposure, tool.sourceInfo.path]),
      });
      const untouched = loadout();
      session.setActiveToolsByName([...prior, "codemode"]);
      assert.ok(session.getActiveToolNames().includes("codemode"));
      session.setActiveToolsByName(prior);
      assert.deepEqual(loadout(), untouched);
    }
    if (restriction === "narrowed") session.setActiveToolsByName(["read"]);
    if (restriction === "disabled") {
      assert.ok(prior.includes("codemode"));
      session.setActiveToolsByName(prior.filter((name) => name !== "codemode"));
    }
    const original = session.getActiveToolNames();
    assert.ok(!original.includes("codemode"));
    await driver.archiveSession(ref);
    await new RuntimeSupervisor({ agentDir }).setCodemodeAlwaysOn(workspace, true);
    assert.equal(await driver.reloadSessionWhenIdle(ref), "deferred");
    await driver.unarchiveSession(ref);
    await driver.openSession(ref);
    assert.notEqual(runtime.session, session);
    assert.deepEqual(runtime.session.getActiveToolNames().sort(), original.sort());
  });
}
