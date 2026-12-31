import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import type { SessionRef } from "@pi-gui/session-driver";
import { FreefallCompanion } from "../../electron/freefall/companion";
import { createFreefallExtension } from "../../electron/freefall/extension";
import type { BrainReply, FreefallHost } from "../../electron/freefall/host";
import { ScreenStarts } from "../../electron/freefall/screen-starts";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";
import { StoppedScreen } from "../../electron/mahoraga/stopped-screen";

// The installed Pi, the app's own driver and companion, and both extensions in the app's order.
// The model's words, Freefall's answers and `freefall mcp` are stand-ins.

const DRIVER = resolve(__dirname, "../../../../packages/pi-sdk-driver");
const ACT = "mcp__freefall__freefall_act";
const READY: BrainReply = { kind: "value", port: 8765 };
/** The tools start only once the test says so. */
const HELD = `while [ -e "$MARKERS/hold" ]; do sleep 0.02; done`;

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let open: Awaited<ReturnType<typeof start>> | undefined;
test.afterEach(async () => {
  await open?.end();
  open = undefined;
});

const STILL_STARTING =
  "Freefall's screen tools are still starting, so the agent cannot use your screen yet.";
/** A server that fails to start once the test lets go. */
const BROKEN = "broken";

/** `script` runs before the tools start. `own` are the person's own servers in mcp.json. */
async function start({
  script = "",
  held = false,
  own = {} as Readonly<Record<string, object | typeof BROKEN>>,
  switchedOff = false,
} = {}) {
  const { getCurrentSystemMessage } = await import("@earendil-works/pi-ai");
  const { PiSdkDriver } = await import("@pi-gui/pi-sdk-driver");
  const { createAgentSessionRuntimeWithNpmFallback } = (await import(
    join(DRIVER, "dist/npm-package-fallback.js")
  )) as {
    createAgentSessionRuntimeWithNpmFallback: (options: object) => Promise<AgentSessionRuntime>;
  };
  const root = await mkdtemp(join(tmpdir(), "ts-"));
  const agentDir = join(root, "agent");
  const markers = join(root, "markers");
  const appPath = join(root, "Freefall.app");
  const bin = join(appPath, "Contents", "Resources", "brain", "python", "bin");
  for (const path of [agentDir, markers, bin]) await mkdir(path, { recursive: true });
  const server = join(DRIVER, "test/fixtures/mcp-stdio-server.mjs");
  await writeFile(
    join(bin, "python3"),
    `#!/bin/sh
MARKERS="${markers}"
echo $$ >> "$MARKERS/starts"
${script}
exec "${process.execPath}" "${server}" "$MARKERS" picked=background record-tools
`,
  );
  await chmod(join(bin, "python3"), 0o755);
  if (held) await writeFile(join(markers, "hold"), "");
  const agentDirBefore = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const broken = {
    command: "/bin/sh",
    args: ["-c", `while [ -e "${markers}/hold" ]; do sleep 0.02; done; exit 1`],
  };
  const servers = Object.entries(own).map(([name, server]): [string, object] => [
    name,
    server === BROKEN ? broken : server,
  ]);
  const files = {
    "auth.json": {},
    "settings.json": { packages: [], compaction: { enabled: false }, cacheWarming: "off" },
    "models.json": {
      providers: {
        scripted: {
          baseUrl: "http://127.0.0.1:9/never-contact",
          apiKey: "unused",
          api: "openai-completions",
          models: [{ id: "scripted", input: ["text"], contextWindow: 128_000, maxTokens: 4_096 }],
        },
      },
    },
    ...(servers.length ? { "mcp.json": { mcpServers: Object.fromEntries(servers) } } : {}),
  };
  for (const [name, value] of Object.entries(files)) {
    await writeFile(join(agentDir, name), JSON.stringify(value));
  }

  const mac = { answer: READY };
  const host: FreefallHost = {
    findApp: () => appPath,
    version: () => "0.3.2",
    readReadiness: () => ({ screenRecording: true, accessibility: true, microphone: false }),
    isRunning: async () => true,
    launch: async () => {},
    quit: async () => {},
    choices: { made: async () => true, save: async () => {}, runsTasks: async () => true },
    ask: async (request) => (request === "tasks" ? mac.answer : { ...READY, mode: "background" }),
    now: () => Date.now(),
  };
  const companion = new FreefallCompanion(host);
  await companion.check();

  const screenStarts = new ScreenStarts();
  let hidden = 0;
  const notices: string[] = [];
  let waiting = false;
  const failed: string[] = [];
  /** What the model was asked, and whether that request had the screen tools. */
  const requests: string[] = [];
  const mismatches: string[] = [];
  const steps: string[][] = [];
  let calls = 0;
  const model = (
    { api, provider, id }: { api: string; provider: string; id: string },
    { messages }: { messages: Message[] },
    options?: { signal?: AbortSignal },
  ) => {
    const stopped = options?.signal?.aborted === true;
    const lines = stopped ? undefined : steps.shift();
    if (!stopped) {
      const system = getCurrentSystemMessage(messages);
      const words = messages.flatMap(({ role, content }) =>
        role === "user" ? [typeof content === "string" ? content : JSON.stringify(content)] : [],
      );
      const screen = system?.toolsAdded?.some(({ name }) => name === ACT) === true;
      const guide = system?.sections?.screen ?? "";
      if (screen !== guide.includes("Screen tools use mcp__freefall__")) {
        mismatches.push(
          `${words.at(-1)}: ${screen ? "has" : "lacks"} the tools, told: ${guide.slice(0, 80)}`,
        );
      }
      requests.push(`${/"text":"(.*?)"/.exec(words.at(-1) ?? "")?.[1]}: ${screen}`);
    }
    const message = {
      role: "assistant",
      content: lines
        ? [{ type: "toolCall", id: `call-${(calls += 1)}`, name: ACT, arguments: { lines } }]
        : [{ type: "text", text: stopped ? "" : "Done." }],
      ...{ api, provider, model: id },
      usage: {
        ...{ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: stopped ? "aborted" : lines ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    return {
      result: () => Promise.resolve(message),
      [Symbol.asyncIterator]: async function* () {
        yield stopped
          ? { type: "error", reason: "aborted", error: message }
          : { type: "done", reason: message.stopReason, message };
      },
    };
  };
  let runtime!: AgentSessionRuntime;
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    builtinExtensions: [
      {
        name: "mahoraga",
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
        factory: createFreefallExtension(companion, () => "drive", screenStarts),
      },
    ],
    beforePrompt: ({ sessionId }: SessionRef, stopped: AbortSignal) => {
      const wait = screenStarts.wait(sessionId, stopped);
      waiting = wait !== undefined;
      return wait?.finally(() => (waiting = false));
    },
    isBuiltinExtensionEnabled: (name: string) => !(switchedOff && name === "mahoraga-screen"),
    createAgentSessionRuntimeImpl: async (options: object) => {
      runtime = await createAgentSessionRuntimeWithNpmFallback(options);
      runtime.session.agent.streamFunction = model as never;
      return runtime;
    },
  } as never);
  const path = join(root, "workspace");
  await mkdir(path);
  const { ref } = await driver.createSession(
    { workspaceId: "workspace", path },
    { initialModel: { provider: "scripted", modelId: "scripted" } },
  );
  driver.subscribe(ref, (event) => {
    if (event.type === "runFailed") failed.push(event.error.message);
    if (event.type !== "hostUiRequest" || event.request.kind !== "notify") return;
    // As the app does.
    if (screenStarts.takes(ref.sessionId, event.request.message)) hidden += 1;
    else notices.push(event.request.message);
  });
  const pids = async () =>
    existsSync(join(markers, "starts"))
      ? (await readFile(join(markers, "starts"), "utf8")).trim().split("\n").map(Number)
      : [];
  return {
    companion,
    driver,
    ref,
    requests,
    notices,
    isWaiting: () => waiting,
    /** The person's messages, as they are when the thread is opened again. */
    saved: async () =>
      (await driver.getTranscript(ref)).flatMap((item) =>
        item.kind === "message" && item.role === "user" ? [item.text] : [],
      ),
    hidden: () => hidden,
    starts: async () => (await pids()).length,
    running: async () => (await pids()).filter(alive).length,
    stepsTaken: async () =>
      existsSync(join(markers, "tools.txt"))
        ? (await readFile(join(markers, "tools.txt"), "utf8")).trim().split("\n")
        : [],
    hold: () => writeFile(join(markers, "hold"), ""),
    failOnce: () => writeFile(join(markers, "fail"), ""),
    letGo: () => rm(join(markers, "hold"), { force: true }),
    hasScreen: () => runtime.session.getActiveToolNames().includes(ACT),
    isIdle: () => runtime.session.isIdle,
    /** Sends it and waits for the answer. `lines` is a screen step the model takes first. */
    say: async (text: string, lines?: string[]) => {
      if (lines) steps.push(lines);
      await driver.sendUserMessage(ref, { text });
      await runtime.session.waitForIdle();
    },
    answerWith: async (answer: BrainReply) => {
      mac.answer = answer;
      await companion.check();
    },
    end: async () => {
      await driver.closeSession(ref);
      if (agentDirBefore === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = agentDirBefore;
      await until(async () => (await pids()).every((pid) => !alive(pid)), "the tools to end");
      expect(mismatches).toEqual([]);
      expect(failed).toEqual([]);
    },
  };
}

const lost: BrainReply = { kind: "offline" };

/** A chat that had the screen tools, and gets them back only after `letGo`. */
async function reconnecting() {
  const all = (open = await start({ script: HELD }));
  await all.say("Hello");
  await all.answerWith(lost);
  await until(async () => (await all.running()) === 0, "the tools to end");
  await all.hold();
  await all.answerWith(READY);
  return all;
}

test("the first message after Reopen has the screen tools", async () => {
  const all = (open = await start({ script: "sleep 1" }));
  await all.say("Click it", ["click 10 10"]);
  const stopped = new StoppedScreen(all.companion, () => undefined);
  stopped.found("call-1");
  all.companion.start();
  // From here on the app offers to go on.
  expect(await stopped.reopen()).toBe(true);
  all.companion.stop();
  expect(all.hasScreen()).toBe(false);
  await all.say("Go on", ["click 20 20"]);
  expect(all.requests).toEqual(["Click it: true", "Click it: true", "Go on: true", "Go on: true"]);
  expect(await all.stepsTaken()).toEqual(["freefall_act", "freefall_act"]);
  expect(await all.running()).toBe(1);
  expect(all.notices).toEqual([]);
});

/** The first start fails, and every later one works. */
const FAILS_ONCE = `[ $(wc -l < "$MARKERS/starts") -gt 1 ] || exit 1`;

test("screen tools that fail to start once are there for the next message", async () => {
  const all = (open = await start({ script: FAILS_ONCE }));
  await all.say("Look");
  await all.say("Now look");
  expect(all.requests).toEqual(["Look: false", "Now look: true"]);
  expect(await all.starts()).toBe(2);
  expect(await all.running()).toBe(1);
  expect(all.notices).toEqual([STILL_STARTING]);
});

test("screen tools that fail to start once after a reconnect are there for the first message", async () => {
  const script = `[ ! -e "$MARKERS/fail" ] || { rm "$MARKERS/fail"; exit 1; }`;
  const all = (open = await start({ script }));
  await all.say("Hello");
  await all.answerWith(lost);
  await until(async () => (await all.running()) === 0, "the tools to end");
  await all.failOnce();
  await all.answerWith(READY);
  await all.say("Look");
  expect(all.requests).toEqual(["Hello: true", "Look: true"]);
  expect(await all.starts()).toBe(3);
  expect(await all.running()).toBe(1);
  expect(all.notices).toEqual([]);
});

test("screen tools that never start are told once, and no later message waits for them", async () => {
  const all = (open = await start({ script: "exit 1" }));
  await all.say("Look");
  const told = () => all.notices.filter((notice) => notice.includes("did not start")).length;
  await until(() => told() > 0, "the notice");
  await all.say("And now?");
  expect(all.requests).toEqual(["Look: false", "And now?: false"]);
  expect(told()).toBe(1);
  expect(all.notices.join("\n")).not.toContain("/mcp");
  expect(all.hidden()).toBe(3);
  expect(await all.starts()).toBe(3);
});

test("a stopped message stays in the thread, and only the next one is a new request", async () => {
  const all = await reconnecting();
  const sent = all.say("The long task");
  await until(all.isWaiting, "the message to wait");
  await all.driver.cancelCurrentRun(all.ref);
  await sent;
  expect(all.requests).toEqual(["Hello: true"]);
  const next = all.say("Go on without it");
  await until(all.isWaiting, "the next one to wait");
  await all.letGo();
  await next;
  expect(all.requests).toEqual(["Hello: true", "Go on without it: true"]);
  expect(await all.saved()).toEqual(["Hello", "The long task", "Go on without it"]);
  expect(all.notices).toEqual([]);
});

test("a message sent or queued while another one waits comes after it", async () => {
  const all = await reconnecting();
  const first = all.say("First");
  await until(all.isWaiting, "the message to wait");
  const at = new Date().toISOString();
  await all.driver.replaceQueuedMessages(all.ref, [
    { id: "next", mode: "followUp", text: "Queued", createdAt: at, updatedAt: at },
  ]);
  const second = all.say("Second");
  await all.letGo();
  await Promise.all([first, second]);
  expect(all.requests).toEqual(["Hello: true", "First: true", "Queued: true", "Second: true"]);
  expect(await all.saved()).toEqual(["Hello", "First", "Queued", "Second"]);
});

test("a message that waits goes on at once when Freefall is lost again", async () => {
  const all = await reconnecting();
  const sent = all.say("Look");
  await until(all.isWaiting, "the message to wait");
  await all.answerWith(lost);
  await sent;
  expect(all.requests).toEqual(["Hello: true", "Look: false"]);
  expect(all.notices).toEqual([]);
  await until(async () => (await all.running()) === 0, "the tools to end");
});

test("a chat that closes while a message waits sends nothing and leaves nothing running", async () => {
  const all = await reconnecting();
  const sent = all.say("Look");
  await until(all.isWaiting, "the message to wait");
  await all.driver.closeSession(all.ref);
  await sent;
  expect(all.requests).toEqual(["Hello: true"]);
  expect(await all.running()).toBe(0);
});

test("a server of the person's own with this name is left alone", async () => {
  const all = (open = await start({ own: { freefall: { command: "false", enabled: false } } }));
  await all.say("Look");
  expect(all.requests).toEqual(["Look: false"]);
  expect(all.notices).toEqual([]);
  expect(await all.starts()).toBe(0);
});

const PI_SAYS = "MCP servers need attention:";

test("Pi's report about the person's own server of this name stays", async () => {
  for (const switchedOff of [false, true]) {
    const all = (open = await start({ held: true, own: { freefall: BROKEN }, switchedOff }));
    await all.letGo();
    await until(() => all.notices.length > 0, "Pi's report");
    expect(all.notices).toEqual([
      `${PI_SAYS}\n  freefall: failed: MCP connection closed\nRun /mcp to fix.`,
    ]);
    expect(await all.starts()).toBe(0);
    await all.end();
  }
});

test("Pi's report stays when it names a second server", async () => {
  const all = (open = await start({ held: true, own: { freefall: BROKEN, docs: BROKEN } }));
  await all.letGo();
  await until(() => all.notices.length > 0, "Pi's report");
  expect(all.notices).toHaveLength(1);
  expect(all.notices[0]).toMatch(/ {2}freefall: failed: .*\n {2}docs: failed: /);
});

test("another server that fails is still reported while the screen tools are tried again", async () => {
  const script = `${HELD}\nexit 1`;
  const all = (open = await start({ held: true, script, own: { docs: BROKEN } }));
  await all.letGo();
  await until(() => all.notices.length > 1, "both notices");
  expect(all.notices).toEqual([
    `${PI_SAYS}\n  docs: failed: MCP connection closed\nRun /mcp to fix.`,
    expect.stringContaining("screen tools did not start"),
  ]);
  expect(all.hidden()).toBe(3);
});

test("a slow server of the person's own that fails later is reported without the screen tools", async () => {
  const all = (open = await start({ held: true, script: "exit 1", own: { docs: BROKEN } }));
  await until(() => all.notices.length > 0, "the notice about the screen tools");
  await all.letGo();
  await until(() => all.notices.length > 1, "Pi's report");
  expect(all.notices).toEqual([
    expect.stringContaining("screen tools did not start"),
    `${PI_SAYS}\n  docs: failed: MCP connection closed\nRun /mcp to fix.`,
  ]);
});
