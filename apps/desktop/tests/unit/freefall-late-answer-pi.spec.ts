import { existsSync, readFileSync, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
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
/** Asks whoever has the socket at each call, as Freefall's own does. The other one never connects. */
const RELAY = "relay";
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

/**
 * One launch of Freefall, with its own socket and secret in the usual place, as the last one there.
 * `got` notes what reached it, besides the checks.
 */
async function launch(name: string, folder: string, line: () => Line, got: string[]) {
  const secret = name.repeat(32);
  const task = { task_id: name.charCodeAt(0) * 100, state: "active", notes: [], outcome: null };
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", (data: Buffer) => {
      const { op, token, id } = JSON.parse(data.toString()) as Record<string, unknown>;
      if (op === "tasks") {
        const says = line();
        return void (says !== "silent" && socket.end(LINES[says]));
      }
      const answer = (reply: object) => void socket.end(`${JSON.stringify(reply)}\n`);
      if (token !== secret) return answer({ error: "unauthorized" });
      got.push(`${name} ${String(op)}`);
      if (op === "stop") return answer({ value: { stopped: true } });
      if (op === "run_task" || id === task.task_id) return answer({ value: task });
      return answer({ error: "unknown task: not started in this app session" });
    });
  });
  const own = join(folder, `${name}.sock`);
  await new Promise<void>((done) => server.listen(own, done));
  await writeFile(`${own}.token`, `${secret}\n`);
  await rename(`${own}.token`, join(folder, "control-8765.token"));
  await rename(own, join(folder, "control-8765.sock"));
  return server;
}

/** With `own` the person has a server of the same name in mcp.json, which wins over Mahoraga's. */
async function start(mcp = "", halfWay = () => {}, own = false) {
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
  const control = join(root, ".freefall");
  const relays = mcp === RELAY;
  const tools = relays
    ? `"${resolve(__dirname, "../helpers/freefall-relay.mjs")}" "${control}" "${markers}"`
    : `"${MCP_FIXTURE}" "${markers}" picked=background record-tools ${mcp}`;
  await writeFile(join(bin, "python3"), `#!/bin/sh\nexec "${process.execPath}" ${tools}\n`);
  await chmod(join(bin, "python3"), 0o755);
  process.env[AGENT_DIR] = agentDir;
  halfWay();
  if (own) {
    const freefall = { command: join(bin, "python3"), args: ["own"], exposure: "direct" };
    await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { freefall } }));
  }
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
  const newToken = (letter: string) =>
    writeFile(join(control, "control-8765.token"), `${letter.repeat(32)}\n`);
  const got: string[] = [];
  const launched: Server[] = [];
  const launchAs = async (name: string) => {
    launched.push(await launch(name, control, () => mac.line, got));
  };
  await launchAs("a");
  const refuse = () => Promise.reject(new Error("Nothing here opens or closes Freefall"));
  const companion = new FreefallCompanion({
    ...createFreefallHost({ home: root, appPath }),
    readReadiness: () => ({ screenRecording: true, accessibility: true, microphone: false }),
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
  /** Every call that began, also the ones that a tool made. */
  const begun: string[] = [];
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
        if (event.type === "tool_execution_start") begun.push(event.toolName);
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
    for (const server of launched) server.close();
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
    /** What reached which Freefall, in order. */
    got,
    begun: (tool: string) => begun.filter((name) => name === freefall(tool)).length,
    /** Another Freefall takes the place of the one before, which is gone. */
    replaceWith: async (name: string) => {
      await launchAs(name);
      launched.shift()?.close();
    },
    /** Freefall's app is gone, and nothing listens in its place. Killed, it leaves its socket there. */
    quit: ({ killed = false } = {}) => {
      mac.running = false;
      launched.shift()?.close();
      if (!killed) rmSync(join(control, "control-8765.sock"));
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
  await all.check("good");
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
  // The next look at it waits for Freefall's next answer.
  const looks = all.begun("task_status");
  const checks = all.reached().length;
  await until(() => all.begun("task_status") > looks, "another look at the task");
  expect(all.reached()).toHaveLength(checks);
  await all.check("good");
  await run;
  expect(all.results.at(-1)?.text).toContain('"outcome":"completed"');
  expect(all.reached().filter((name) => name === "run_task")).toHaveLength(1);
  expect(all.stops()).toBe(0);
});

test("the person's Stop ends a step while an answer is missing", async () => {
  const all = await start();
  await all.holdSteps(true);
  const run = all.say(CLICK);
  await until(() => all.reached().includes("act"), "the step to run");
  await all.check("closes");
  await all.driver.cancelCurrentRun(all.ref);
  await run;
  expect(all.companion.state()).toEqual(LET_PASS);
  expect(all.results.at(-1)?.text).not.toContain("(ok)");
  expect(all.reached()).toEqual(["act"]);
});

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

// Stop names no task, so another Freefall would end whatever it is doing itself. And `freefall mcp`
// says "stopped" by itself when nobody is there to ask.
const STOP = { name: freefall("stop"), arguments: {} };
const MAY_RUN = "may still be running";
type Pi = Awaited<ReturnType<typeof start>>;

/** A whole task that runs on the first Freefall. */
async function following(seconds = 30) {
  const all = await start(RELAY);
  const run = all.say({ ...JOB, arguments: { ...JOB.arguments, seconds } });
  await until(() => all.got.includes("a task_status"), "the task to be followed");
  let pressed: Promise<unknown> = Promise.resolve();
  return {
    ...all,
    miss: async () => expect(await all.check("closes")).toEqual(LET_PASS),
    pressStop: () => {
      pressed = all.driver.cancelCurrentRun(all.ref);
    },
    ended: async () => {
      await Promise.all([run, pressed]);
      return all.results.at(-1)?.text;
    },
  };
}
/** All but pictures, and the looks at the task on the Freefall that has it. */
const asked = ({ got }: Pi) =>
  got.filter((what) => what !== "a task_status" && !what.endsWith("observe"));

const GOES = [
  ["another one took its place", (all: Pi) => all.replaceWith("b")],
  ["it was closed", (all: Pi) => Promise.resolve(all.quit())],
  ["it was killed", (all: Pi) => Promise.resolve(all.quit({ killed: true }))],
] as const;

for (const [name, goes] of GOES) {
  for (const stops of [false, true]) {
    const asks = stops ? "the person presses Stop" : "the task is looked at";
    test(`${name} after a missed answer and ${asks} before the next: nobody is told to stop`, async () => {
      const all = await following();
      await all.miss();
      await goes(all);
      const looks = all.begun("task_status");
      if (stops) all.pressStop();
      await until(
        () => (stops ? all.begun("stop") > 0 : all.begun("task_status") > looks),
        "the question about the task",
      );
      expect((await all.check("good")).status).not.toBe("ready");
      const text = await all.ended();
      expect(asked(all)).toEqual(["a run_task"]);
      expect(text).toContain(MAY_RUN);
      expect(text).not.toContain("Freefall was told to stop it");
      expect(text).toContain('"outcome":null');
    });
  }

  test(`${name} and nobody noticed: the person's Stop is not said to have arrived`, async () => {
    const all = await following(300);
    await goes(all);
    all.pressStop();
    const text = await all.ended();
    expect(asked(all)).toEqual(["a run_task"]);
    expect(text).toContain(MAY_RUN);
    expect(text).not.toContain("Freefall was told to stop it");
  });
}

for (const stops of [false, true]) {
  test(`a task is not ${stops ? "stopped" : "looked at"} on the Freefall that is ready in place of its own`, async () => {
    const all = await following(stops ? 300 : 30);
    await all.miss();
    await all.replaceWith("b");
    expect(await all.check("good")).toEqual({ status: "starting" });
    expect(await all.check("good")).toMatchObject({ status: "ready" });
    await until(() => all.processes().length === 2 && all.hasScreen(), "the tools of the new one");
    if (stops) all.pressStop();
    const text = await all.ended();
    expect(asked(all)).toEqual(["a run_task"]);
    expect(text).not.toContain("Freefall was told to stop it");
  });
}

test("Stop waits for the missing answer, and then reaches the Freefall that has the task", async () => {
  const all = await following();
  await all.miss();
  all.pressStop();
  await until(() => all.begun("stop") > 0, "Stop");
  expect(asked(all)).toEqual(["a run_task"]);
  expect(await all.check("good")).toMatchObject({ status: "ready" });
  expect(await all.ended()).toContain("Freefall was told to stop it.");
  expect(asked(all)).toEqual(["a run_task", "a stop"]);
});

test("Stop is given up when Freefall stays silent, and the task is said to be open", async () => {
  const all = await following();
  await all.miss();
  all.pressStop();
  await until(() => all.begun("stop") > 0, "Stop");
  expect(await all.check("closes")).toEqual({ status: "starting" });
  expect(await all.ended()).toContain(MAY_RUN);
  await all.check("good");
  expect(asked(all)).toEqual(["a run_task"]);
});

for (const back of [true, false]) {
  test(`the agent's own Stop after a missed answer ${back ? "waits for it" : "does not reach another Freefall"}`, async () => {
    const all = await start(RELAY);
    const run = all.say({
      ...STOP,
      meanwhile: async () => {
        await all.check("closes");
        if (!back) await all.replaceWith("b");
      },
    });
    await until(() => all.begun("stop") > 0, "Stop");
    expect(all.got).toEqual([]);
    await all.check("good");
    await run;
    expect(all.got).toEqual(back ? ["a stop"] : []);
    expect(all.results).toEqual([
      { text: expect.stringContaining(back ? '"stopped":true' : MAY_RUN), isError: !back },
    ]);
  });
}

test("a Stop that waited for the question about another call does not reach another Freefall", async () => {
  const all = await start(RELAY);
  all.person.answers = async () => {
    await all.check("closes");
    await all.replaceWith("b");
    return false;
  };
  const remove = { name: "bash", arguments: { command: "rm no-such-file.txt" } };
  await all.say({ ...STOP, beside: remove });
  expect(all.person.asked).toHaveLength(1);
  expect(all.got).toEqual([]);
});

test("a person's own server of that name keeps its tools, steps and Stop through a missed answer", async () => {
  const all = await start("task=1000:completed", undefined, true);
  const works = async () => {
    const before = all.results.length;
    const state = all.companion.state();
    await all.say(LOOK, CLICK, DO_LOOK, STOP);
    expect(all.results.slice(before).filter(({ isError }) => isError)).toEqual([]);
    expect(all.results.at(-1)?.text).toContain('"stopped":true');
    for (const name of [LOOK.name, CLICK.name, freefall("run_task"), "screen_task"])
      expect(all.offered.at(-1)).toContain(name);
    // Mahoraga's Freefall was not asked whether it got that Stop.
    expect(all.companion.state()).toBe(state);
  };
  await works();
  await all.holdSteps(true);
  const step = all.say(CLICK);
  const acts = () => all.reached().filter((name) => name === "act").length;
  await until(() => acts() === 2, "the step to run");
  expect(await all.check("closes")).toEqual(LET_PASS);
  await all.holdSteps(false);
  await step;
  expect(all.results.at(-1)).toEqual({ text: expect.stringContaining("(ok)"), isError: false });
  await works();

  // A whole task there is followed without a wait, and gets the person's Stop.
  const job = all.say(JOB);
  const looks = () => all.reached().filter((name) => name === "task_status").length;
  await until(() => looks() > 1, "the task to be followed");
  await all.driver.cancelCurrentRun(all.ref);
  await job;
  expect(all.results.at(-1)?.text).toContain("Freefall was told to stop it.");
  expect(all.companion.state()).toEqual(LET_PASS);

  expect(await all.check("closes")).toEqual({ status: "starting" });
  await works();
  expect(await all.check("good")).toMatchObject({ status: "ready" });
  await works();
  expect(all.stops()).toBe(5);
  expect(all.processes()).toHaveLength(1);
});
