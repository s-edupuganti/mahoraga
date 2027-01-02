import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, test } from "@playwright/test";
import { NOTHING_KNOWN, type BuiltInPermissions } from "../../contracts/built-in-permissions";
import { BUILT_IN_SCREEN_TOOLS, builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { screenRowWords } from "../../contracts/screen-words";
import { undoMarkOf } from "../../contracts/undo-mark";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";
import { screenGuide } from "../../electron/mahoraga/screen-guide";
import { FRONT_FIRST } from "../../electron/screen-driver/extension";
import { openScreenThread, type ScreenThread } from "../helpers/screen-thread";
import {
  driversStarted,
  endAll,
  REFUSED_BECAUSE,
  standInHelper,
  stepsDone,
  stillRunning,
} from "../helpers/stand-in-screen-driver";
import {
  CALCULATOR,
  CALCULATOR_ADDED,
  CALCULATOR_CLEARED,
  CALCULATOR_READ,
  CHROME_WINDOWS,
  INTERRUPTED,
  NOT_KEY,
  SINCE_READ,
} from "./screen-driver-results";

test.skip(process.platform === "win32", "the screen driver is a macOS program");

let folder: string;
let thread: ScreenThread;

/** The app's own business, not the model's. */
const HIDDEN = [
  "set_config",
  "get_config",
  "check_for_update",
  "start_recording",
  "stop_recording",
  "get_recording_state",
  "agent_display",
  "list_sessions",
  "get_session",
  "screen_lock",
  "health_report",
  "check_permissions",
  "end_session",
  "set_agent_cursor",
  "get_agent_cursor_state",
  "parse_visual_regions",
];
const MAY_HAVE_ACTED = "it may have acted";
const file = (name: string) => writeFileSync(join(folder, name), "");
const noneRuns = () => expect.poll(() => stillRunning(folder), { timeout: 20_000 }).toEqual([]);
const inAStep = () => expect.poll(() => stepsDone(folder), { timeout: 20_000 }).toBeGreaterThan(0);

test.beforeEach(async () => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "screen-thread-")));
  thread = await openScreenThread(folder, standInHelper(folder));
});

test.afterEach(async () => {
  await thread.close();
  endAll(folder);
  rmSync(folder, { recursive: true, force: true });
});

test("no helper runs until the thread uses the screen, and then one until the thread is closed", async () => {
  await thread.use();
  expect(thread.offered).toEqual([["start_session"]]);
  expect(driversStarted(folder)).toEqual([]);

  await thread.use("start_session", "list_windows");
  expect(thread.results()).toEqual([
    "The screen tools are there from your next reply on. Look first.",
    "list_windows is done",
  ]);
  expect([...(thread.offered.at(-1) ?? []), ...HIDDEN].sort()).toEqual(
    [...BUILT_IN_SCREEN_TOOLS].sort(),
  );
  await thread.use("click", "start_session");
  expect(thread.results().slice(2)).toEqual(["click is done", "start_session is done"]);
  expect(driversStarted(folder)).toHaveLength(1);
  expect(stillRunning(folder)).toHaveLength(2);

  await thread.close();
  await noneRuns();
});

test("Stop ends a batch in the middle, the thread says what that means, and the next step works", async () => {
  await thread.use("start_session");
  const batch = thread.use("run_steps");
  await inAStep();
  await thread.session.abort();
  await batch;
  await noneRuns();
  expect(thread.results().at(-1)).toContain("MCP request aborted");
  expect(thread.results().at(-1)).toContain(MAY_HAVE_ACTED);

  expect(driversStarted(folder)).toHaveLength(1);
  await thread.use("list_windows");
  expect(thread.results().at(-1)).toBe("list_windows is done");
  expect(driversStarted(folder)).toHaveLength(2);
});

test("a look that is stopped has not acted, and nothing says so", async () => {
  await thread.use("start_session");
  const look = thread.use("get_window_state");
  await inAStep();
  await thread.session.abort();
  await look;
  await noneRuns();
  expect(thread.results().at(-1)).toBe("MCP request aborted");
});

test("a driver that crashes in the middle of a step is said, with what that means", async () => {
  await thread.use("start_session");
  const batch = thread.use("run_steps");
  await inAStep();
  // Only the driver. The helper has to notice, and to go with it.
  const [driver] = driversStarted(folder)[0]!;
  process.kill(driver!, "SIGKILL");
  await batch;
  await noneRuns();
  expect(thread.results().at(-1)).toMatch(
    /^The screen driver stopped in the middle of this step, and it may have acted\. .+\nMCP connection closed/,
  );
  expect(thread.notices).toEqual([]);

  rmSync(join(folder, "steps"));
  const look = thread.use("get_window_state");
  await inAStep();
  process.kill(driversStarted(folder)[1]![0]!, "SIGKILL");
  await look;
  await noneRuns();
  const said = thread.results().at(-1);
  expect(said).toContain("The screen driver stopped in the middle of this step. It only looked");
  expect(said).not.toContain(MAY_HAVE_ACTED);

  await thread.use("click");
  expect(thread.results().at(-1)).toBe("click is done");
});

test("a step that broke off says to look again, after the driver's own words", async () => {
  await thread.use("start_session");
  writeFileSync(join(folder, "error"), INTERRUPTED);
  await thread.use("click", "get_window_state");
  expect(thread.results().slice(1)).toEqual([
    `${INTERRUPTED}\nThis step ended with an error but may have acted, so read the window again before you repeat it.`,
    INTERRUPTED,
  ]);
  writeFileSync(join(folder, "error"), "the window is gone");
  await thread.use("click");
  expect(thread.results().at(-1)).toBe("the window is gone");
});

test("a refusal that advises the foreground to a step that asked for it says to bring the window forward", async () => {
  await thread.use("start_session");
  writeFileSync(join(folder, "error"), NOT_KEY);
  await thread.use("invoke_menu", ["invoke_menu", { delivery_mode: "foreground" }]);
  expect(thread.results().slice(1)).toEqual([NOT_KEY, `${NOT_KEY}\n${FRONT_FIRST}`]);
});

/** Sleep holds every program still. Some do not come back from it. */
const signalAll = (signal: NodeJS.Signals) => {
  for (const pid of stillRunning(folder)) process.kill(pid, signal);
};

test("after the Mac slept the next step works, with the same driver or, if it is gone, with a new one", async () => {
  await thread.use("start_session", "click");
  signalAll("SIGSTOP");
  const step = thread.use("click");
  signalAll("SIGCONT");
  await step;
  expect(thread.results().at(-1)).toBe("click is done");
  expect(driversStarted(folder)).toHaveLength(1);

  signalAll("SIGKILL");
  await noneRuns();
  await thread.use("click");
  expect(thread.results().at(-1)).toBe("click is done");
  expect(driversStarted(folder)).toHaveLength(2);
});

test("a driver that does not answer any more after the Mac slept is said, and the next step has a new one", async () => {
  await thread.use("start_session");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const batch = thread.use("run_steps");
    while (stepsDone(folder) === 0) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(120_000);
    await batch;
  } finally {
    mock.timers.reset();
  }
  expect(thread.results().at(-1)).toMatch(
    /^The screen driver did not answer, so this step was ended, and it may have acted\. .+\nMCP request timed out/,
  );
  await noneRuns();
  await thread.use("click");
  expect(thread.results().at(-1)).toBe("click is done");
});

test("when it cannot work the thread says what is wrong and what to do, and starts nothing", async () => {
  const allowed = thread.now.permissions;
  const cases: readonly (readonly [BuiltInPermissions, string])[] = [
    [
      { ...NOTHING_KNOWN, refused: REFUSED_BECAUSE },
      "The screen driver did not start: it cannot confirm that Mahoraga is unchanged. Quit and reopen Mahoraga. If that does not help, install it again. ",
    ],
    [
      { appControl: "none", screenRecording: "off" },
      "Mahoraga cannot use the screen: macOS has not allowed “Screen Recording” and “App control”. Allow it in setup: Settings, General, “Open setup”. ",
    ],
    [
      { appControl: "all_apps", screenRecording: "off" },
      "Mahoraga cannot use the screen: macOS has not allowed “Screen Recording”. Allow it in setup: ",
    ],
  ];
  for (const [permissions, words] of cases) {
    thread.now.permissions = permissions;
    await thread.use("start_session");
    const said = thread.results().at(-1) ?? "";
    expect(said.slice(0, words.length)).toBe(words);
    expect(said).toContain("Nothing was done on the screen.");
    expect(said).not.toContain(REFUSED_BECAUSE);
    expect(thread.offered.at(-1)).toEqual(["start_session"]);
  }
  expect(driversStarted(folder)).toEqual([]);
  expect(thread.notices).toEqual([]);

  // macOS lets it use some apps. That is enough to start, and so is no answer.
  for (const permissions of [{ ...allowed, appControl: "per_app" }, NOTHING_KNOWN] as const) {
    thread.now.permissions = permissions;
    await thread.use("start_session", "click");
    expect(thread.results().at(-1)).toBe("click is done");
  }
  expect(driversStarted(folder)).toHaveLength(1);
});

test("Stop does not wait for a helper that is asked what is wrong and does not answer", async () => {
  await thread.use("start_session", "list_windows");
  thread.now.permissions = { appControl: "all_apps", screenRecording: "off" };
  await thread.driver.check();
  let answer: (() => void) | undefined;
  thread.now.answersAfter = new Promise<void>((resolve) => (answer = resolve));
  const asked = thread.results().length;
  const step = thread.use("click").then(() => "over");
  // By then the step waits for the helper.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const stopped = thread.session.abort();
  const late = new Promise((resolve) => setTimeout(() => resolve("still waits"), 3_000));
  const first = await Promise.race([step, late]);
  answer?.();
  await Promise.all([stopped, step]);
  expect(first).toBe("over");
  // Pi's words for a step that was stopped before it ran.
  expect(thread.results().slice(asked)).toEqual(["Operation aborted"]);
});

test("a thread without the helper says that it is missing", async () => {
  await thread.close();
  thread = await openScreenThread(folder, join(folder, "no helper"));
  await thread.use("start_session");
  expect(thread.results().at(-1)).toMatch(
    /^The screen driver is missing from this copy of Mahoraga\. Install Mahoraga again\. /,
  );
});

test("a helper that refuses only later says so at the next step, in the same words", async () => {
  await thread.use("start_session", "click");
  const allowed = thread.now.permissions;
  signalAll("SIGKILL");
  await noneRuns();
  file("refuse");
  thread.now.permissions = { ...NOTHING_KNOWN, refused: REFUSED_BECAUSE };
  await thread.use("click");
  const said = thread.results().at(-1);
  expect(said).toContain("it cannot confirm that Mahoraga is unchanged");
  expect(said).toContain("Nothing was done on the screen.");
  expect(said).not.toContain(REFUSED_BECAUSE);
  expect(said).not.toContain("MCP");
  await thread.use("click");
  expect(thread.results().at(-1)).toContain("it cannot confirm that Mahoraga is unchanged");

  rmSync(join(folder, "refuse"));
  thread.now.permissions = allowed;
  await thread.use("click");
  expect(thread.results().at(-1)).toBe("click is done");
});

test("after a permission changed, an open thread has a new driver, and only then", async () => {
  await thread.close();
  thread = await openScreenThread(folder, join(folder, "helper"), (pi) =>
    pi.registerTool({
      name: "allow_all_apps",
      label: "Allow all apps",
      description: "What the person does in System Settings, and Setup then reads",
      parameters: { type: "object", properties: {} },
      async execute() {
        thread.now.permissions = allowed;
        await thread.driver.check();
        return { content: [{ type: "text", text: "Allowed." }], details: {} };
      },
    }),
  );
  const allowed = thread.now.permissions;
  const running = async (start: number) => {
    await expect.poll(() => driversStarted(folder).length, { timeout: 20_000 }).toBe(start);
    await expect
      .poll(() => stillRunning(folder), { timeout: 20_000 })
      .toEqual(driversStarted(folder)[start - 1]);
  };
  thread.now.permissions = { ...allowed, appControl: "per_app" };
  await thread.use("start_session");
  await running(1);
  // Setup reads each time the person comes back, and macOS does not always answer.
  for (const permissions of [thread.now.permissions, NOTHING_KNOWN, thread.now.permissions]) {
    thread.now.permissions = permissions;
    await thread.driver.check();
  }
  await thread.use("click");
  expect(driversStarted(folder)).toHaveLength(1);

  // Also in the middle of an answer: the next step is there, and waits for the new one.
  await thread.use("allow_all_apps", "click");
  expect(thread.results().at(-1)).toBe("click is done");
  await running(2);

  thread.now.permissions = { ...allowed, screenRecording: "off" };
  await thread.driver.check();
  await thread.use("click");
  expect(thread.results().at(-1)).toMatch(/macOS has not allowed “Screen Recording”\./);
  expect(driversStarted(folder)).toHaveLength(2);
  thread.now.permissions = allowed;
  await thread.driver.check();
  await running(3);
  await thread.use("click");
  expect(thread.results().at(-1)).toBe("click is done");
});

test("what may still be held down is said when macOS no longer lets the helper let go of it", async () => {
  const held = [expect.stringMatching(/^A mouse button or a key may still be held down, because /)];
  await thread.use("start_session");
  thread.now.permissions = { ...thread.now.permissions, appControl: "none" };
  const batch = thread.use("run_steps");
  await inAStep();
  await thread.session.abort();
  await batch;
  expect(thread.results().at(-1)).toContain(MAY_HAVE_ACTED);
  await expect.poll(() => thread.notices, { timeout: 20_000 }).toEqual(held);
  // The next step says which permission it is.
  await thread.use("click");
  expect(thread.results().at(-1)).toContain("macOS has not allowed “App control”");
});

test("Stop while the driver starts ends it, and the next try starts another", async () => {
  file("slow");
  const first = thread.use("start_session");
  await expect.poll(() => driversStarted(folder).length, { timeout: 20_000 }).toBe(1);
  await thread.session.abort();
  await first;
  expect(thread.results()).toEqual([
    "Stopped before the screen tools were there. Nothing was done on the screen.",
  ]);
  rmSync(join(folder, "slow"));
  await thread.use("start_session", "list_windows");
  expect(thread.results().at(-1)).toBe("list_windows is done");
  await expect.poll(() => stillRunning(folder).length, { timeout: 20_000 }).toBe(2);
});

test("a step that Stop kept from being sent has not acted, and the next one that is stopped may have", async () => {
  await thread.use("start_session");
  const stopInAStep = async () => {
    const [started, done] = [driversStarted(folder).length, stepsDone(folder)];
    const batch = thread.use("run_steps");
    await expect.poll(() => stepsDone(folder), { timeout: 20_000 }).toBeGreaterThan(done);
    await thread.session.abort();
    await batch;
    await noneRuns();
    expect(thread.results().at(-1)).toContain(MAY_HAVE_ACTED);
    return started;
  };
  // The second one starts the driver itself, and is stopped once it has been sent.
  await stopInAStep();
  await stopInAStep();

  for (const [tool, answer] of [
    ["click", /^Stopped .+ this step was never sent\. Nothing was done on the screen\.$/],
    ["list_windows", /^MCP request aborted/],
  ] as const) {
    const started = driversStarted(folder).length;
    file("slow");
    const waiting = thread.use(tool);
    await expect.poll(() => driversStarted(folder).length, { timeout: 20_000 }).toBe(started + 1);
    const stopped = thread.session.abort();
    rmSync(join(folder, "slow"));
    await Promise.all([stopped, waiting]);
    expect(thread.results().at(-1)).toMatch(answer);
    // The driver that started meanwhile is used by the next step, and that one is sent.
    expect(await stopInAStep()).toBe(started + 1);
  }
});

test("another server that changes while the driver starts does not make the start look failed", async () => {
  await thread.close();
  let api: ExtensionAPI | undefined;
  const told: string[] = [];
  thread = await openScreenThread(folder, join(folder, "helper"), (pi) => {
    api = pi;
    // After the screen's own part has heard of the same change.
    pi.on("mcp_servers_change", ({ servers }) => {
      told.push(servers.map(({ name }) => name).join());
    });
  });
  const other = { command: join(folder, "not there") };
  api?.registerMcpServer("from_before", other);
  await expect.poll(() => told, { timeout: 20_000 }).toEqual(["from_before"]);
  file("slow");
  const first = thread.use("start_session", "click");
  await expect.poll(() => driversStarted(folder).length, { timeout: 20_000 }).toBe(1);
  api?.registerMcpServer("new", other);
  await expect.poll(() => told.length, { timeout: 20_000 }).toBe(2);
  api?.unregisterMcpServer("from_before");
  await expect.poll(() => told.length, { timeout: 20_000 }).toBe(3);
  expect(thread.results()).toEqual([]);
  rmSync(join(folder, "slow"));
  await first;
  expect(thread.results().at(-1)).toBe("click is done");
  expect(driversStarted(folder)).toHaveLength(1);
});

test("a helper that refuses is said once it is tried, and tried again later", async () => {
  file("refuse");
  await thread.use("start_session");
  expect(thread.results().at(-1)).toMatch(
    /^The screen driver did not start\. Try again, or quit Mahoraga and open it again\. /,
  );
  expect(thread.offered.at(-1)).toEqual(["start_session"]);
  rmSync(join(folder, "refuse"));
  await thread.use("start_session", "click");
  expect(thread.results().at(-1)).toBe("click is done");
});

test("a batch that takes its full minute and more is not reported as timed out", async () => {
  await thread.use("start_session");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const batch = thread.use("run_steps");
    while (stepsDone(folder) === 0) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(100_000);
    file("finish");
    await batch;
  } finally {
    mock.timers.reset();
  }
  expect(thread.results().at(-1)).toBe("run_steps is done");
});

test("when the driver is no longer offered, its processes end and its tools go", async () => {
  await thread.use("start_session");
  thread.driver.stop();
  await noneRuns();
  await thread.use();
  expect(thread.offered.at(-1)).toEqual([]);

  file("slow");
  thread.driver.start();
  await expect.poll(() => driversStarted(folder).length, { timeout: 20_000 }).toBe(2);
  thread.driver.stop();
  await noneRuns();
});

test("a start that is under way ends when the driver is no longer offered", async () => {
  file("slow");
  const first = thread.use("start_session");
  await expect.poll(() => driversStarted(folder).length, { timeout: 20_000 }).toBe(1);
  thread.driver.stop();
  await first;
  expect(thread.results().at(-1)).toContain("The screen driver did not start");
  await noneRuns();
});

test("a thread that is opened again starts nothing by itself, and is offered the screen again", async () => {
  const helper = join(folder, "helper");
  await thread.use("start_session", "click");
  await thread.close();
  await noneRuns();
  // Meanwhile it goes on without the driver, so Pi writes down that the tools are gone.
  thread = await openScreenThread(folder, helper);
  thread.driver.stop();
  await thread.use();
  expect(thread.offered).toEqual([[]]);
  await thread.close();

  thread = await openScreenThread(folder, helper);
  await thread.use();
  expect(thread.offered).toEqual([["start_session"]]);
  expect(driversStarted(folder)).toHaveLength(1);
  await thread.use("start_session", "click");
  expect(thread.results()).toHaveLength(4);
  expect(thread.results().at(-1)).toBe("click is done");
});

test("a driver that is started anew replaces the one of a thread that uses the screen, and no other", async () => {
  thread.driver.start();
  await thread.use();
  expect(driversStarted(folder)).toEqual([]);
  await thread.use("start_session");
  thread.driver.start();
  await expect.poll(() => driversStarted(folder).length, { timeout: 20_000 }).toBe(2);
  await expect
    .poll(() => stillRunning(folder), { timeout: 20_000 })
    .toEqual(driversStarted(folder)[1]);

  await thread.close();
  thread.driver.start();
  await noneRuns();
  expect(driversStarted(folder)).toHaveLength(2);
});

test("at Talk nothing of the driver is offered, before its first use and after it", async () => {
  thread.now.level = "talk";
  await thread.use();
  expect(thread.offered.at(-1)).toEqual([]);
  thread.now.level = "look";
  await thread.use("start_session", "list_windows");
  expect(thread.results().at(-1)).toBe("list_windows is done");
  const all = [...(thread.offered.at(-1) ?? [])].sort();
  expect(all.length).toBeGreaterThan(20);
  thread.now.level = "talk";
  await thread.use();
  expect(thread.offered.at(-1)).toEqual([]);
  thread.now.level = "drive";
  await thread.use("click");
  expect([...(thread.offered.at(-1) ?? [])].sort()).toEqual(all);
  expect(driversStarted(folder)).toHaveLength(1);
});

test("a tool that starts the driver itself, as screen_work does, has the others right after", async () => {
  await thread.close();
  const start = builtInScreenToolName("start_session");
  const has = (ctx: ExtensionToolContext, tool: string) =>
    ctx.tools.some(({ name }) => name === builtInScreenToolName(tool));
  thread = await openScreenThread(folder, join(folder, "helper"), (pi) => {
    pi.registerTool({
      name: "hand_over",
      label: "Hand over",
      description: "Starts the driver and uses it",
      parameters: { type: "object", properties: {} },
      async execute(_callId, _params, _signal, _onUpdate, ctx) {
        const before = has(ctx, "click");
        const { isError } = await ctx.executeTool(start, {});
        const text = JSON.stringify({
          before,
          isError: isError === true,
          after: has(ctx, "click"),
        });
        return { content: [{ type: "text", text }], details: {} };
      },
    });
  });
  await thread.use("hand_over");
  expect(JSON.parse(thread.results().at(-1) ?? "")).toEqual({
    before: false,
    isError: false,
    after: true,
  });
});

async function openGuidedThread() {
  const { getCurrentSystemMessage } = await import("@earendil-works/pi-ai");
  const guides: (string | undefined)[] = [];
  const opened = await openScreenThread(folder, join(folder, "helper"), async (pi) => {
    await createMahoragaExtension({
      stopped: { found: () => undefined, working: () => undefined },
      settings: () => ({ defaultLevel: "drive", shellFirst: true }),
      ownFolders: { app: join(folder, "app"), agent: join(folder, "agent") },
      screen: { subscribe: () => () => undefined },
    })(pi);
    pi.registerTool({
      name: "hand_over",
      label: "Hand over",
      description: "Starts the driver",
      parameters: { type: "object", properties: {} },
      async execute(_callId, _params, _signal, _onUpdate, ctx) {
        await ctx.executeTool(builtInScreenToolName("start_session"), {});
        return { content: [{ type: "text", text: "Started." }], details: {} };
      },
    });
    pi.registerTool({
      name: "script",
      label: "Script",
      description: "Runs steps",
      parameters: { type: "object", properties: {} },
      async execute(_callId, params, _signal, _onUpdate, ctx) {
        const { steps } = params as { steps: readonly (readonly [string, object])[] };
        for (const [tool, given] of steps) {
          await ctx.executeTool(builtInScreenToolName(tool), { ...CALCULATOR, ...given });
        }
        return { content: [{ type: "text", text: "Script completed" }], details: {} };
      },
    });
    pi.on("context_with_system", ({ messages }) => {
      guides.push(getCurrentSystemMessage(messages)?.sections?.screen ?? undefined);
    });
  });
  return { opened, guides };
}

const guideFor = (...tools: readonly string[]) =>
  `<screen>\n${screenGuide("drive", tools.map(builtInScreenToolName))}\n</screen>`;

for (const starter of ["start_session", "hand_over"]) {
  test(`the whole guide comes with the tools that ${starter} brings, and again after a reopened thread starts them`, async () => {
    const [short, whole] = [guideFor("start_session"), guideFor("start_session", "click")];
    expect(short).not.toBe(whole);
    await thread.close();
    let guides: readonly (string | undefined)[];
    ({ opened: thread, guides } = await openGuidedThread());
    await thread.use("list_windows", starter, "click");
    expect(thread.results().at(-1)).toBe("click is done");
    expect(guides).toEqual([short, short, whole, whole]);
    await thread.use();
    expect(guides.slice(4)).toEqual([whole]);

    await thread.close();
    ({ opened: thread, guides } = await openGuidedThread());
    await thread.use();
    expect(guides).toEqual([short]);
    await thread.use(starter, "click");
    expect(guides.slice(1)).toEqual([short, whole, whole]);
  });
}

test("the rows of a thread name the buttons that the driver left without a name", async () => {
  const { opened } = await openGuidedThread();
  const batches = [CALCULATOR_CLEARED, CALCULATOR_ADDED].map(({ steps, reply }) => ({
    input: { ...CALCULATOR, steps, observe: {} },
    reply,
  }));
  writeFileSync(
    join(folder, "replies"),
    JSON.stringify([[CALCULATOR_READ], ...batches.map(({ reply }) => reply)]),
  );
  try {
    await opened.use(
      "start_session",
      ["get_window_state", CALCULATOR],
      ...batches.map(({ input }) => ["run_steps", input] as const),
    );
    const results = opened.session.messages.filter((message) => message.role === "toolResult");
    const rows = batches.map(({ input }, index) =>
      screenRowWords({
        toolName: builtInScreenToolName("run_steps"),
        input,
        status: "success",
        output: results.at(index - batches.length),
      }),
    );
    expect(rows).toEqual([
      "Clicked the button “All Clear”",
      "Clicked the button “1”; clicked the button “0”; clicked the button “Add”; clicked the button “2”; c…",
    ]);
  } finally {
    await opened.close();
  }
});

test("the steps of a script read the same after the thread is opened again", async () => {
  const { transcriptFromMessages } =
    await import("../../../../packages/pi-sdk-driver/dist/session-supervisor-utils.js");
  const batch = ({ steps }: typeof CALCULATOR_CLEARED) =>
    ["run_steps", { steps, observe: {} }] as const;
  const script = (...steps: readonly (readonly [string, object])[]) =>
    ["script", { steps }] as const;
  writeFileSync(
    join(folder, "replies"),
    JSON.stringify([
      [CALCULATOR_READ],
      [CALCULATOR_READ],
      [CHROME_WINDOWS],
      ["Found 1 app(s)."],
      [SINCE_READ],
      [
        'Sent, effect not verified: performed AXPress on element [15] AXButton "" in window 102987 of pid 64873, in the background.',
      ],
      CALCULATOR_CLEARED.reply,
      CALCULATOR_ADDED.reply,
    ]),
  );
  await thread.close();
  ({ opened: thread } = await openGuidedThread());
  const live: (readonly [string | undefined, string | undefined])[] = [];
  const inputs = new Map<string, unknown>();
  thread.session.subscribe((event) => {
    if (event.type === "tool_execution_start") inputs.set(event.toolCallId, event.args);
    if (event.type !== "tool_execution_end" || event.parentToolCallId === undefined) return;
    const row = {
      toolName: event.toolName,
      input: inputs.get(event.toolCallId),
      status: event.isError ? ("error" as const) : ("success" as const),
      output: event.result as unknown,
    };
    live.push([screenRowWords(row), undoMarkOf(row)]);
  });
  await thread.use(
    "start_session",
    ["get_window_state", CALCULATOR],
    script(
      ["get_window_state", {}],
      ["list_windows", { pid: 1663 }],
      ["list_apps", {}],
      ["get_window_state", { pid: 1663, window_id: 240, since: "s00000002" }],
      ["click", { element_token: "s00000001:15" }],
      batch(CALCULATOR_CLEARED),
      batch(CALCULATOR_ADDED),
    ),
  );
  writeFileSync(join(folder, "error"), "AXUIElementPerformAction(AXPress) returned -25202.");
  await thread.use(script(["click", { element_token: "s00000003:15" }], ["get_window_state", {}]));
  expect(live.map(([words]) => words)).toEqual([
    "Looked at “Calculator”",
    "Listed the windows of “Google Chrome”",
    "Listed the apps",
    "Looked at a window",
    "Clicked the button “1”",
    "Clicked the button “All Clear”",
    "Clicked the button “1”; clicked the button “0”; clicked the button “Add”; clicked the button “2”; c…",
    "Failed: click the button “1”",
    "Failed: look at a window",
  ]);

  await thread.close();
  ({ opened: thread } = await openGuidedThread());
  const reopened = transcriptFromMessages(thread.session.messages).flatMap((item) =>
    item.kind === "tool" && item.parentCallId !== undefined
      ? [[screenRowWords(item), undoMarkOf(item)]]
      : [],
  );
  expect(reopened).toEqual(live);
});
