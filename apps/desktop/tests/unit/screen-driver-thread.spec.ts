import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, test } from "@playwright/test";
import { BUILT_IN_SCREEN_TOOLS, builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { openScreenThread, type ScreenThread } from "../helpers/screen-thread";
import {
  driversStarted,
  endAll,
  standInHelper,
  stepsDone,
  stillRunning,
} from "../helpers/stand-in-screen-driver";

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

test("a driver that ends by itself in the middle of a step leaves the same words", async () => {
  await thread.use("start_session");
  const batch = thread.use("run_steps");
  await inAStep();
  // Only the driver. The helper has to notice, and to go with it.
  const [driver] = driversStarted(folder)[0]!;
  process.kill(driver!, "SIGKILL");
  await batch;
  await noneRuns();
  expect(thread.results().at(-1)).toContain("MCP connection closed");
  expect(thread.results().at(-1)).toContain(MAY_HAVE_ACTED);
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

  for (const tool of ["click", "list_windows"]) {
    const started = driversStarted(folder).length;
    file("slow");
    const waiting = thread.use(tool);
    await expect.poll(() => driversStarted(folder).length, { timeout: 20_000 }).toBe(started + 1);
    const stopped = thread.session.abort();
    rmSync(join(folder, "slow"));
    await Promise.all([stopped, waiting]);
    expect(thread.results().at(-1)).toContain("MCP request aborted");
    expect(thread.results().at(-1)).not.toContain(MAY_HAVE_ACTED);
    if (tool === "click") expect(thread.results().at(-1)).toContain("this step was never sent");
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
  expect(thread.results().at(-1)).toContain("The screen driver did not start");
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
  thread = await openScreenThread(folder, join(folder, "no helper"));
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
