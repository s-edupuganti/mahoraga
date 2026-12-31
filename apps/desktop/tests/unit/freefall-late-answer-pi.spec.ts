import { existsSync, readFileSync, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import { FreefallCompanion } from "../../electron/freefall/companion";
import { createFreefallExtension } from "../../electron/freefall/extension";
import { createFreefallHost } from "../../electron/freefall/host";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

// The installed Pi, the desktop's driver, the real companion, host and extensions, and the stand-in
// for `freefall mcp`. Freefall's status answers come over a real socket. The model is scripted.

const PACKAGES = resolve(__dirname, "../../../../packages/pi-sdk-driver");
const MCP_FIXTURE = join(PACKAGES, "test/fixtures/mcp-stdio-server.mjs");
const freefall = (tool: string) => `mcp__freefall__freefall_${tool}`;
const CLICK = { name: freefall("act"), arguments: { lines: ["click 10 10"] } };
const LOOK = { name: freefall("observe"), arguments: {} };
const JOB = { name: "screen_task", arguments: { text: "Export the report.", seconds: 30 } };

interface ToolCall {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** How the stand-in's status line answers; every one but the first is a missed answer. */
type Line = "good" | "silent" | "closes" | "half" | "unreadable";
const LINES: Readonly<Record<Exclude<Line, "silent">, string>> = {
  good: '{"value":[]}\n',
  closes: "",
  half: '{"value": [',
  unreadable: "busy\n",
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

let ends: (() => Promise<unknown>)[] = [];
test.afterEach(async () => {
  await Promise.all(ends.map((end) => end()));
  ends = [];
});

async function start(mcp = "") {
  const { PiSdkDriver } = await import("@pi-gui/pi-sdk-driver");
  const { createAgentSessionRuntimeWithNpmFallback: createRuntime } = (await import(
    join(PACKAGES, "dist/npm-package-fallback.js")
  )) as {
    createAgentSessionRuntimeWithNpmFallback: (options: object) => Promise<AgentSessionRuntime>;
  };
  const root = await mkdtemp(join(tmpdir(), "la-"));
  const agentDir = join(root, "agent");
  const markers = join(root, "markers");
  const appPath = join(root, "Freefall.app");
  const bin = join(appPath, "Contents/Resources/brain/python/bin");
  const folders = [agentDir, markers, bin, join(root, "project"), join(root, ".freefall")];
  await Promise.all(folders.map((path) => mkdir(path, { recursive: true })));
  await writeFile(
    join(bin, "python3"),
    `#!/bin/sh\nexec "${process.execPath}" "${MCP_FIXTURE}" "${markers}" picked=background record-tools ${mcp}\n`,
  );
  await chmod(join(bin, "python3"), 0o755);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ packages: [], compaction: { enabled: false }, cacheWarming: "off" }),
  );
  const model = { id: "scripted", input: ["text"], contextWindow: 128_000, maxTokens: 4_096 };
  const provider = {
    baseUrl: "http://127.0.0.1:9/never-contacted",
    apiKey: "unused",
    api: "openai-completions",
    models: [model],
  };
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({ providers: { "late-test": provider } }),
  );

  const mac = { line: "good" as Line, running: true };
  const token = join(root, ".freefall/control-8765.token");
  const newToken = (letter: string) => writeFile(token, `${letter.repeat(32)}\n`);
  await newToken("a");
  const brain = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => void (mac.line !== "silent" && socket.end(LINES[mac.line])));
  });
  await new Promise<void>((done) => brain.listen(join(root, ".freefall/control-8765.sock"), done));
  const refuse = () => Promise.reject(new Error("Nothing here opens or closes Freefall"));
  const companion = new FreefallCompanion({
    ...createFreefallHost({ home: root, appPath }),
    isRunning: () => Promise.resolve(mac.running),
    launch: refuse,
    quit: refuse,
    choices: {
      made: () => Promise.resolve(true),
      save: refuse,
      runsTasks: () => Promise.resolve(true),
    },
  });
  await companion.check();
  expect(companion.state().status).toBe("ready");

  const script: ToolCall[] = [];
  /** The tools each request offered. */
  const offered: string[][] = [];
  const results: { readonly text: string; readonly isError: boolean }[] = [];
  let runtime!: AgentSessionRuntime;
  let calls = 0;
  const streamFunction = (used: { api: string; provider: string; id: string }) => {
    offered.push(runtime.session.getActiveToolNames());
    const call = script.shift();
    calls += 1;
    const message = {
      role: "assistant",
      content: call
        ? [{ type: "toolCall", id: `call-${calls}`, ...call }]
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
      stopReason: call ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    return {
      result: () => Promise.resolve(message),
      [Symbol.asyncIterator]: async function* () {
        yield { type: "done", reason: message.stopReason, message };
      },
    };
  };
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    builtinExtensions: [
      {
        name: "mahoraga-levels",
        displayName: "Permission levels",
        factory: createMahoragaExtension({
          stopped: { found: () => undefined, working: () => undefined },
          settings: () => ({ defaultLevel: "drive", shellFirst: true }),
          ownFolders: { app: join(root, "own"), agent: agentDir },
          screen: companion,
        }),
      },
      {
        name: "mahoraga-screen",
        displayName: "Screen control",
        factory: createFreefallExtension(companion, () => "drive"),
      },
    ],
    createAgentSessionRuntimeImpl: async (options: object) => {
      runtime = await createRuntime(options);
      runtime.session.agent.streamFunction = streamFunction as never;
      runtime.session.subscribe((event) => {
        if (event.type !== "tool_execution_end") return;
        const { content } = event.result as { content: readonly { text?: string }[] };
        results.push({
          text: content.map(({ text }) => text ?? "").join("\n"),
          isError: event.isError,
        });
      });
      return runtime;
    },
  } as never);
  const open = async () => {
    const { ref } = await driver.createSession(
      { workspaceId: "project", path: join(root, "project") },
      { initialModel: { provider: "late-test", modelId: "scripted" } },
    );
    return ref;
  };
  const lines = (file: string) =>
    existsSync(join(markers, file))
      ? readFileSync(join(markers, file), "utf8").trim().split("\n")
      : [];
  /** Each process the stand-in for `freefall mcp` ran in. */
  const processes = () => lines("initialized.txt").map(Number);
  const hasScreen = () => runtime.session.getActiveToolNames().includes(CLICK.name);
  const ref = await open();
  await until(hasScreen, "the screen tools");
  ends.push(async () => {
    companion.stop();
    await driver.closeSession(ref).catch(() => undefined);
    for (const pid of processes()) if (alive(pid)) process.kill(pid, "SIGKILL");
    brain.close();
  });
  return {
    companion,
    driver,
    ref,
    mac,
    results,
    offered,
    open,
    processes,
    hasScreen,
    newToken,
    /** What reached Freefall, in order. */
    reached: () => lines("tools.txt").map((name) => name.replace("freefall_", "")),
    stops: () => lines("stopped.txt").length,
    /** While on, a step that reached Freefall does not end. */
    holdSteps: async (on: boolean) =>
      on ? writeFile(join(markers, "hold"), "") : rmSync(join(markers, "hold")),
    /** One regular check, and how Freefall answers it. */
    check: async (line: Line) => {
      mac.line = line;
      await companion.check();
      mac.line = "good";
      return companion.state();
    },
    say: async (...next: ToolCall[]) => {
      script.push(...next);
      await driver.sendUserMessage(ref, { text: "Go on." });
      await runtime.session.waitForIdle();
    },
  };
}

const LET_PASS = { status: "starting", missedOn: 8765 };

for (const line of ["silent", "closes", "half", "unreadable"] as const) {
  test(`a step that is running keeps its answer when one status answer is missed: ${line}`, async () => {
    const all = await start();
    await all.holdSteps(true);
    const run = all.say(CLICK);
    await until(() => all.reached().length === 1, "the step to reach Freefall");
    expect(await all.check(line)).toEqual(LET_PASS);
    expect(await all.check("good")).toMatchObject({ status: "ready" });
    await all.holdSteps(false);
    await run;
    expect(all.results).toEqual([
      { text: expect.stringContaining("click 10 10 (ok)"), isError: false },
    ]);
    // Sent once, over the one connection, and the next request has the screen tools still.
    expect(all.reached()).toEqual(["act"]);
    expect(all.processes()).toHaveLength(1);
    expect(all.offered[1]).toContain(CLICK.name);
  });
}

test("a second missed answer in a row ends the step, which is not sent again", async () => {
  const all = await start();
  await all.holdSteps(true);
  const run = all.say(CLICK);
  await until(() => all.reached().length === 1, "the step to reach Freefall");
  await all.check("closes");
  expect(all.hasScreen()).toBe(true);
  expect(await all.check("closes")).toEqual({ status: "starting" });
  await run;
  expect(all.results).toEqual([{ text: "MCP connection closed", isError: true }]);
  expect(all.offered[1]).not.toContain(CLICK.name);
  await until(() => !all.processes().some(alive), "the tools to end");
  await all.check("good");
  await until(all.hasScreen, "the tools of the Freefall that answers again");
  expect(all.reached()).toEqual(["act"]);
  expect(all.processes()).toHaveLength(2);
});

test("another Freefall in its place ends the step, though it answers well", async () => {
  const all = await start();
  await all.holdSteps(true);
  const run = all.say(CLICK);
  await until(() => all.reached().length === 1, "the step to reach Freefall");
  await all.check("closes");
  await all.newToken("b");
  expect(await all.check("good")).toEqual({ status: "starting" });
  await run;
  expect(all.results).toEqual([{ text: "MCP connection closed", isError: true }]);
  expect(await all.check("good")).toMatchObject({ status: "ready" });
  await until(all.hasScreen, "the tools of the new one");
  expect(all.reached()).toEqual(["act"]);
  expect(all.processes()).toHaveLength(2);
});

test("while an answer is missing a look goes through and new input does not", async () => {
  const all = await start();
  await all.check("closes");
  await all.say(CLICK, LOOK);
  expect(all.results).toEqual([
    { text: expect.stringMatching(/^This screen step was not run, because /), isError: true },
    { text: expect.stringContaining('"mode":"background"'), isError: false },
  ]);
  expect(all.reached()).toEqual(["observe"]);
  // It says so only as long as that lasts. A whole task is not offered meanwhile either.
  expect(all.offered[0]).not.toContain("screen_task");
  await all.check("good");
  await all.say(CLICK);
  expect(all.results.at(-1)).toEqual({ text: expect.stringContaining("(ok)"), isError: false });
  expect(all.offered.at(-1)).toContain("screen_task");
});

test("a thread that starts while an answer is missing gets its tools with the next good one", async () => {
  const all = await start();
  await all.check("closes");
  await all.open();
  await new Promise((done) => setTimeout(done, 500));
  expect(all.hasScreen()).toBe(false);
  expect(all.processes()).toHaveLength(1);
  await all.check("good");
  await until(all.hasScreen, "the screen tools of the second thread");
  expect(all.processes()).toHaveLength(2);
});

test("a whole task is followed to its end through one missed answer", async () => {
  const all = await start("task=6:completed");
  const run = all.say(JOB);
  await until(() => all.reached().includes("task_status"), "the task to be followed");
  await all.check("closes");
  // Still followed while nobody knows.
  const checks = all.reached().length;
  await until(() => all.reached().length > checks, "another look at the task");
  await all.check("good");
  await run;
  expect(all.results.at(-1)?.text).toContain('"outcome":"completed"');
  expect(all.reached().filter((name) => name === "run_task")).toHaveLength(1);
  expect(all.stops()).toBe(0);
});

for (const what of ["a whole task", "a step"] as const) {
  test(`Stop reaches ${what} while an answer is missing`, async () => {
    const all = await start("task=1000:completed");
    const started = what === "a step" ? "act" : "task_status";
    if (what === "a step") await all.holdSteps(true);
    const run = all.say(what === "a step" ? CLICK : JOB);
    await until(() => all.reached().includes(started), `${what} to run`);
    await all.check("closes");
    await all.driver.cancelCurrentRun(all.ref);
    await run;
    expect(all.companion.state()).toEqual(LET_PASS);
    expect(all.results.at(-1)?.text).not.toContain("(ok)");
    if (what === "a whole task") {
      expect(all.results.at(-1)?.text).toContain("Freefall was told to stop it.");
      expect(all.stops()).toBe(1);
    }
    expect(all.reached().filter((name) => name === "act" || name === "run_task")).toHaveLength(1);
  });
}

test("a whole task that loses Freefall for good is said to be neither done nor stopped", async () => {
  const all = await start("task=1000:completed");
  const run = all.say(JOB);
  await until(() => all.reached().includes("task_status"), "the task to be followed");
  await all.check("closes");
  await all.check("closes");
  await run;
  const text = all.results.at(-1)?.text;
  expect(text).toContain("The task could not be followed");
  expect(text).toContain("Freefall could not be told to stop it");
  expect(text).not.toContain("completed");
});
