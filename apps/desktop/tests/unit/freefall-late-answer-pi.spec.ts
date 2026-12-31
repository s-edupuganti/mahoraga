import { existsSync, readFileSync, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import type { AgentSessionRuntime, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { FreefallCompanion } from "../../electron/freefall/companion";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { createFreefallExtension } from "../../electron/freefall/extension";
import { createFreefallHost } from "../../electron/freefall/host";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

// The installed Pi, the desktop's driver, the real companion, host and extensions, and the stand-in
// for `freefall mcp`. Freefall's status answers come over a real socket. The model is scripted.

const PACKAGES = resolve(__dirname, "../../../../packages/pi-sdk-driver");
const MCP_FIXTURE = join(PACKAGES, "test/fixtures/mcp-stdio-server.mjs");
const freefall = (tool: string) => `mcp__freefall__freefall_${tool}`;
const LOOK = { name: freefall("observe"), arguments: {} };
const DO_CLICK = { name: "screen_do", arguments: { lines: ["click 10 10"] } };
const DO_LOOK = { name: "screen_do", arguments: { lines: [] } };
const NO_PICTURE =
  "This screen step was not run, because Freefall did not answer its last check. No picture was taken. Look again in a moment.";
const JOB = { name: "screen_task", arguments: { text: "Export the report.", seconds: 30 } };

interface ToolCall {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** What happens after the model was asked and before it answers with this call. */
  readonly meanwhile?: Turn;
  /** Another call in the same reply. */
  readonly beside?: ToolCall;
}
type Turn = () => Promise<unknown>;
const act = (...lines: string[]): ToolCall => ({ name: freefall("act"), arguments: { lines } });

/** How the stand-in's status line answers; every one but the first is a missed answer. */
type Line = "good" | "silent" | "closes" | "half" | "unreadable";
const LINES: Readonly<Record<Exclude<Line, "silent">, string>> = {
  good: '{"value":[]}\n',
  closes: "",
  half: '{"value": [',
  unreadable: "busy\n",
};

const CLICK = act("click 10 10");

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

// Pi reads its folder from here. The next test in this worker must not find this one's model there,
// also when the setup below fails half way.
const AGENT_DIR = "PI_CODING_AGENT_DIR";
const agentDirBefore = process.env[AGENT_DIR];
let ends: (() => Promise<unknown>)[] = [];
test.afterEach(async () => {
  try {
    await Promise.all(ends.map((end) => end()));
  } finally {
    ends = [];
    if (agentDirBefore === undefined) delete process.env[AGENT_DIR];
    else process.env[AGENT_DIR] = agentDirBefore;
  }
});

async function start(mcp = "", halfWay = () => {}) {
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
  process.env[AGENT_DIR] = agentDir;
  halfWay();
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
  const person = {
    level: "drive" as PermissionLevel,
    /** Each question, in order, and what the person does with it. */
    asked: [] as string[],
    answers: (_question: string): boolean | Promise<boolean> => true,
  };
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
  /** What each thread did about Freefall's tools, in order. */
  const followed: string[] = [];
  /** The tools each request offered. */
  const offered: string[][] = [];
  const results: { readonly text: string; readonly isError: boolean }[] = [];
  let runtime!: AgentSessionRuntime;
  let calls = 0;
  const streamFunction = (used: { api: string; provider: string; id: string }) => {
    offered.push(runtime.session.getActiveToolNames());
    const { meanwhile, beside, ...call } = script.shift() ?? {};
    calls += 1;
    const message = {
      role: "assistant",
      content:
        "name" in call
          ? [call, ...(beside ? [beside] : [])].map((each, index) => ({
              type: "toolCall",
              id: `call-${calls}-${index}`,
              ...each,
            }))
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
      stopReason: "name" in call ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    const thought = Promise.resolve(meanwhile?.());
    return {
      result: () => thought.then(() => message),
      [Symbol.asyncIterator]: async function* () {
        await thought;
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
          settings: () => ({ defaultLevel: person.level, shellFirst: true }),
          ownFolders: { app: join(root, "own"), agent: agentDir },
          screen: companion,
        }),
      },
      {
        name: "mahoraga-screen",
        displayName: "Screen control",
        factory: (pi: ExtensionAPI) => {
          const counted = Object.create(pi, {
            registerMcpServer: {
              value: (...server: Parameters<ExtensionAPI["registerMcpServer"]>) => {
                followed.push("registered");
                pi.registerMcpServer(...server);
              },
            },
          }) as ExtensionAPI;
          const loaded = createFreefallExtension(companion, () => person.level)(counted);
          pi.on("session_start", () => void followed.push("session started"));
          return loaded;
        },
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
    driver.subscribe(ref, async (event) => {
      if (event.type !== "hostUiRequest" || event.request.kind !== "confirm") return;
      const { requestId, message } = event.request;
      person.asked.push(message);
      const confirmed = await person.answers(message);
      await driver.respondToHostUiRequest(ref, { requestId, confirmed });
    });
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
    person,
    followed,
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
    /** Freefall's app is gone, and nothing listens in its place. */
    quit: () => {
      mac.running = false;
      brain.close();
    },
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

test.describe.serial("Pi's folder", () => {
  test("is this test's own while it runs, also when its setup fails", async () => {
    const fail = () => {
      throw new Error("half way");
    };
    await expect(start("", fail)).rejects.toThrow("half way");
    expect(process.env[AGENT_DIR]).not.toBe(agentDirBefore);
  });

  test("is back as it was for the next one", () => {
    expect(process.env[AGENT_DIR]).toBe(agentDirBefore);
  });
});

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
  expect(await all.check("closes")).toEqual(LET_PASS);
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

test("while an answer is missing new input finds no tool, and a look is told why there is no picture", async () => {
  const all = await start();
  await all.check("closes");
  await all.say(CLICK, DO_CLICK, LOOK, DO_LOOK);
  expect(all.results.map(({ text }) => text.split("\n")[0])).toEqual([
    `Tool ${CLICK.name} not found`,
    // What `screen_do` sent, and then what came of it.
    `Tool ${CLICK.name} not found`,
    `Tool ${CLICK.name} not found`,
    NO_PICTURE,
    NO_PICTURE,
    NO_PICTURE,
  ]);
  expect(all.reached()).toEqual([]);
  expect(all.offered[0]).toContain(LOOK.name);
  expect(all.offered[0]).not.toContain(CLICK.name);
  expect(all.offered[0]).not.toContain("screen_task");
  await all.check("good");
  await all.say(CLICK);
  expect(all.results.at(-1)).toEqual({ text: expect.stringContaining("(ok)"), isError: false });
  expect(all.offered.at(-1)).toContain("screen_task");
});

for (const [name, when] of [
  ["asked for before", "on its way"],
  ["asked for after", "new"],
] as const) {
  test(`no picture is taken when Freefall disappears before the second check, ${name} the first`, async () => {
    const all = await start();
    const disappears = async () => {
      await all.check("closes");
      all.quit();
    };
    if (when === "new") await disappears();
    const look = when === "new" ? LOOK : { ...LOOK, meanwhile: disappears };
    await all.say(look, DO_LOOK);
    expect(all.companion.state()).toEqual(LET_PASS);
    expect(all.results.map(({ text }) => text.split("\n")[0])).toEqual([
      NO_PICTURE,
      NO_PICTURE,
      NO_PICTURE,
    ]);
    expect(all.reached()).toEqual([]);
    await all.companion.check();
    expect(all.companion.state()).toEqual({ status: "stopped" });
    await until(() => !all.processes().some(alive), "the tools to end");
    expect(all.reached()).toEqual([]);
  });
}

// The level check remembers the last batch of clicks, to ask before it goes out again, and a Return
// that is in doubt. Both have to be about steps that were really sent.
const FIRST = act("click 10 10", "click 20 20");
const OTHER = act("click 30 30", "click 40 40");
const DO_OTHER = { name: "screen_do", arguments: OTHER.arguments };
const RETURN = act("press return");
const SHELL = { name: "bash", arguments: { command: "true" } };
const during = (call: ToolCall, meanwhile: Turn): ToolCall => ({ ...call, meanwhile });

/** One request to the model at a time, all for one message of the person's. */
async function remembering(mcp = "") {
  const all = await start(mcp);
  all.person.answers = (question) => !question.includes("may repeat");
  return {
    ...all,
    miss: async () => expect(await all.check("closes")).toEqual(LET_PASS),
    comesBack: async () => {
      all.person.level = "drive";
      expect(await all.check("good")).toMatchObject({ status: "ready" });
    },
    acts: () => all.reached().filter((name) => name === "act").length,
  };
}
const ASKED_ABOUT_THE_REPEAT = [expect.stringContaining("may repeat an earlier click or batch")];

for (const [name, steps] of [
  ["asked for meanwhile", (miss) => [during(SHELL, miss), OTHER]],
  ["asked for meanwhile through screen_do", (miss) => [during(SHELL, miss), DO_OTHER]],
  ["on its way through screen_do", (miss) => [during(DO_OTHER, miss)]],
] as const satisfies readonly (readonly [string, (miss: Turn) => readonly ToolCall[]])[]) {
  test(`clicks that found no tool do not replace the ones that were sent: ${name}`, async () => {
    const all = await remembering();
    await all.say(FIRST, ...steps(all.miss), during(LOOK, all.comesBack), FIRST);
    expect(all.person.asked).toEqual(ASKED_ABOUT_THE_REPEAT);
    expect(all.acts()).toBe(1);
  });
}

// Pi checks every call of a reply before it runs the first, so one can wait here for the person's
// answer to another, long after it was let through.
for (const [name, waits] of [
  ["raw input", OTHER],
  ["input through screen_do", DO_OTHER],
  ["a raw look", LOOK],
  ["a look through screen_do", DO_LOOK],
] as const) {
  test(`${name} that waited for the question about another does not go out while an answer is missing`, async () => {
    const all = await remembering();
    all.person.answers = async () => {
      await all.miss();
      return false;
    };
    const remove = { name: "bash", arguments: { command: "rm no-such-file.txt" } };
    await all.say({ ...waits, beside: remove });
    expect(all.person.asked).toHaveLength(1);
    expect(all.companion.state()).toEqual(LET_PASS);
    expect(all.reached()).toEqual([]);
    // Afterwards the chat has its tools again.
    await all.comesBack();
    await until(all.hasScreen, "the screen tools");
    await all.say(LOOK);
    expect(all.reached()).toEqual(["observe"]);
  });
}

test("a look beside other calls that is done does not end the step that still runs", async () => {
  const all = await start("task=1000:completed");
  const run = all.say({ ...LOOK, beside: JOB });
  await until(() => all.reached().includes("task_status"), "the task to be followed");
  await until(() => all.results.length > 1, "the look to end");
  await all.check("closes");
  const checks = all.reached().length;
  await until(() => all.reached().length > checks, "another look at the task");
  expect(all.processes()).toHaveLength(1);
  await all.driver.cancelCurrentRun(all.ref);
  await run;
  expect(all.stops()).toBe(1);
});

test("a Return that really is in doubt stays so when an answer is missed and comes back", async () => {
  const all = await remembering("mismatched-return");
  await all.say(RETURN, during(CLICK, all.miss), during(LOOK, all.comesBack), CLICK);
  expect(all.results.at(-1)?.text).toContain("Return was not confirmed");
  expect(all.acts()).toBe(1);
});

// A raw call that was already on its way, or waited for the person, has been noted by the time anyone
// can say that Freefall went missing. It is not sent, but it is remembered as if it was. The same
// happens without this change when Freefall is lost. It takes a last check inside the level check, so
// `test.fail` marks the one line that fails until then: remove it once this is reported as passing.
const NO_LAST_CHECK = "the level check notes a step before it can hear that Freefall went missing";

for (const waits of [false, true]) {
  const when = waits ? "the person was asked about" : "already on the way";
  test(`clicks ${when} that were not sent do not replace the ones that were`, async () => {
    const all = await remembering();
    if (waits) {
      all.person.answers = async (question) => {
        if (question.includes("may repeat")) return false;
        await all.miss();
        return true;
      };
    }
    // At a lower level the second batch needs a yes, and the answer goes missing before that comes.
    const lower = () => Promise.resolve((all.person.level = "act"));
    await all.say(
      FIRST,
      during(OTHER, waits ? lower : all.miss),
      during(LOOK, all.comesBack),
      FIRST,
    );
    expect(all.results[1]?.text).toContain("No input was sent.");
    const asked = all.person.asked.slice(waits ? 1 : 0);
    test.fail(true, NO_LAST_CHECK);
    expect(asked).toEqual(ASKED_ABOUT_THE_REPEAT);
  });

  test(`a Return ${when} that was not sent leaves nothing in doubt`, async () => {
    const all = await remembering();
    if (waits) {
      all.person.level = "act";
      all.person.answers = async () => {
        await all.miss();
        return true;
      };
    }
    const first = waits ? RETURN : during(RETURN, all.miss);
    await all.say(first, during(LOOK, all.comesBack), CLICK);
    expect(all.results[0]?.text).toContain("No input was sent.");
    const last = all.results.at(-1)?.text;
    test.fail(true, NO_LAST_CHECK);
    expect(last).toContain("click 10 10 (ok)");
  });
}

test("a thread that starts while an answer is missing gets its tools with the next good one", async () => {
  const all = await start();
  await all.check("closes");
  const before = all.followed.length;
  await all.open();
  // Its extensions have started by now, so this is all it did about Freefall.
  expect(all.followed.slice(before)).toEqual(["session started"]);
  await all.check("good");
  await until(all.hasScreen, "the screen tools of the second thread");
  expect(all.followed.slice(before)).toEqual(["session started", "registered"]);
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
