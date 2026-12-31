import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  runOrchestrationRuntimeTool,
  seedAgentDir,
  selectSession,
  waitForTimelineLayout,
} from "../helpers/electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/screen-fast-tools");
const screen = (tool: string) => `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_${tool}`;

const OPEN = ['open "Calculator"'];
const SUM = ["click 10 20", "click 30 40", "click 50 60"];
const OLD_WAY = [
  { tool: screen("observe"), args: {} },
  { tool: screen("act"), args: { lines: OPEN } },
  { tool: screen("observe"), args: {} },
  { tool: screen("act"), args: { lines: SUM } },
  { tool: screen("observe"), args: {} },
];
const NEW_WAY = [
  { tool: "screen_do", args: { lines: OPEN } },
  { tool: "screen_do", args: { lines: SUM } },
];

function newestTurn({ messages }: ScriptedChatRequest) {
  const asked = messages
    .map(({ role, content }) => role === "user" && !content.startsWith("Attached image(s)"))
    .lastIndexOf(true);
  return {
    prompt: messages[asked]?.content ?? "",
    results: messages.slice(asked).filter(({ role }) => role === "tool"),
  };
}

async function setUp(
  options: readonly string[],
  steps: (prompt: string) => readonly (ScriptedReply | Promise<ScriptedReply>)[],
) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("screen-fast-tools");
  const home = await mkdtemp(join(tmpdir(), "sf-"));
  const markers = join(home, "markers");
  const server = await startScriptedOpenAiServer((request) => {
    if (!request.toolNames.includes("bash")) return { text: "Thread title" };
    const { prompt, results } = newestTurn(request);
    return steps(prompt)[results.length] ?? { text: `Finished: ${prompt}` };
  });
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: ["scripted-test/scripted"],
  });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: "scripted",
      enabledModels: ["scripted-test/scripted"],
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "scripted-test": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "scripted", input: ["text", "image"] }],
        },
      },
    }),
  );
  await writeFile(
    join(agentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        [SCREEN_MCP_SERVER_NAME]: {
          command: process.execPath,
          args: [MCP_FIXTURE, markers, ...options],
          exposure: "direct",
        },
      },
    }),
  );
  return {
    server,
    markers,
    launch: (level: string) =>
      launchDesktop(userDataDir, {
        agentDir,
        initialWorkspaces: [workspace],
        scrubProviderEnv: true,
        testMode: "background",
        envOverrides: {
          HOME: home,
          MAHORAGA_FREEFALL_APP: join(home, "Freefall.app"),
          MAHORAGA_LEVEL: level,
        },
      }),
    requestsFor: (prompt: string) =>
      server.requests.filter(
        (request) => request.toolNames.includes("bash") && newestTurn(request).prompt === prompt,
      ),
    log: async () => {
      const logs = join(userDataDir, "logs");
      const names = (await readdir(logs)).sort();
      return (await Promise.all(names.map((name) => readFile(join(logs, name), "utf8")))).join("");
    },
  };
}

async function send(window: Page, prompt: string) {
  const composer = window.getByTestId("composer");
  await composer.fill(prompt);
  await composer.press("Enter");
}

const labels = (window: Page) =>
  window.getByTestId("transcript").locator('.timeline-tool[data-surface="screen"]');

async function expectRows(window: Page, rows: readonly (readonly [string, string])[]) {
  await expect(labels(window).locator(".timeline-tool__label")).toHaveText(
    rows.map(([words]) => words),
  );
  for (const [index, [, end]] of rows.entries()) {
    await expect(labels(window).nth(index).locator(".timeline-tool__meta-inline")).toHaveText(
      new RegExp(`${end}$`),
    );
  }
}

const roundTrips = (log: string) =>
  [...log.matchAll(/ run\.finished thread=\S+ roundTrips=(\d+) ms=(\d+)/g)].map(
    ([, trips, ms]) => [Number(trips), Number(ms)] as const,
  );

test("acting and checking in one call asks the model fewer times", async () => {
  test.setTimeout(120_000);
  const app = await setUp(["picked=background"], (prompt) =>
    prompt === "Old way" ? OLD_WAY : NEW_WAY,
  );
  const rows = [
    ["Looked at the screen", "done"],
    ['Acted: open "Calculator"', "done"],
    ["Looked at the screen", "done"],
    ["Clicked: click 10 20; click 30 40; click 50 60", "done"],
    ["Looked at the screen", "done"],
    ['Did on screen: open "Calculator"', "done"],
    ['Acted: open "Calculator"', "done"],
    ["Looked at the screen", "done"],
    ["Did on screen: click 10 20; click 30 40; click 50 60", "done"],
    ["Clicked: click 10 20; click 30 40; click 50 60", "done"],
    ["Looked at the screen", "done"],
  ] as const;
  try {
    const firstRun = await app.launch("drive");
    try {
      const window = await firstRun.firstWindow();
      await createNamedThread(window, "Calculator thread");
      for (const prompt of ["Old way", "New way"]) {
        await send(window, prompt);
        await expect(window.getByTestId("transcript")).toContainText(`Finished: ${prompt}`);
      }
      await expectRows(window, rows);
      await expect(window.getByTestId("thread-surface-counts")).toHaveText("screen 7");
      await expect(window.getByTestId("timeline-tool-images")).toHaveCount(5);
      await window.screenshot({ path: join(ARTIFACTS, "rows.png") });

      const [oldWay, newWay] = [app.requestsFor("Old way"), app.requestsFor("New way")];
      console.log(`model requests: old way ${oldWay.length}, new way ${newWay.length}`);
      expect(oldWay).toHaveLength(6);
      expect(newWay).toHaveLength(3);
      const last = newWay.at(-1);
      const reply = last && newestTurn(last).results.at(-1)?.content;
      expect(reply).toContain("click 50 60 (ok)");
      expect(reply).toContain('"mode":"background"');
      // Three from the old way left as one batch when the new way brought its second.
      expect(newWay.map(({ messages }) => messages.flatMap(({ images }) => images).length)).toEqual(
        [3, 4, 2],
      );

      await expect.poll(async () => roundTrips(await app.log())).toHaveLength(2);
      const log = await app.log();
      expect(
        [...log.matchAll(/ run\.finished .*screenSteps=(\d+)/g)].map((match) => Number(match[1])),
      ).toEqual([5, 2]);
      expect(roundTrips(log).map(([trips]) => trips)).toEqual([6, 3]);
      for (const [, ms] of roundTrips(log)) expect(ms).toBeGreaterThan(0);
      expect(log).toMatch(/ step\.finished .*tool=screen_do .*mode=background outcome=ran /);
      expect(log.match(/ step\.finished .*freefall_act .*outcome=ran replies=ok/g)).toHaveLength(4);
      expect(log.match(/ step\.started .*freefall_observe/g)).toHaveLength(5);
      expect(log).not.toContain("Calculator");
    } finally {
      await firstRun.close();
    }

    const secondRun = await app.launch("drive");
    try {
      const window = await secondRun.firstWindow();
      await selectSession(window, "Calculator thread");
      await expectRows(window, rows);
      await expect(window.getByTestId("timeline-tool-images")).toHaveCount(5);
      const counts = window.getByTestId("thread-surface-counts");
      await expect(counts).toHaveText("screen 7");

      // The earlier response includes the two batches, but excludes a later pair.
      await send(window, "More batches");
      const transcript = window.getByTestId("transcript");
      await expect(transcript).toContainText("Finished: More batches");
      await expect(counts).toHaveText("screen 9");
      const original = (await getDesktopState(window)).selectedSessionId;
      const answer = transcript.locator(".timeline-item--assistant", {
        hasText: "Finished: New way",
      });
      await waitForTimelineLayout(window);
      await answer.hover();
      await answer.getByTestId("fork-from-message").click();
      await expect(window.getByTestId("fork-modal-preview")).toContainText("Finished: New way");
      await window.getByTestId("fork-modal-confirm").click();
      await expect(window.getByTestId("fork-modal")).toHaveCount(0);
      await expect(counts).toHaveText("screen 7");
      expect((await getDesktopState(window)).selectedSessionId).not.toBe(original);
      await expect(transcript).not.toContainText("Finished: More batches");
      await expectRows(window, rows);
      await expect(window.getByTestId("timeline-tool-images")).toHaveCount(5);
    } finally {
      await secondRun.close();
    }
  } finally {
    await app.server.close();
  }
});

test("a wait, an overlay and a refused click agree with the log and have no undo mark", async () => {
  const app = await setUp(["picked=drive"], () => [
    { tool: screen("observe"), args: {} },
    { tool: screen("act"), args: { lines: ["wait 100"] } },
    { tool: screen("act"), args: { lines: ["point 10 20", "click 90 90"] } },
    { tool: "screen_do", args: { lines: ["wait 100"] } },
  ]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Wait thread");
    await send(window, "Check steps");
    await expect(window.getByTestId("transcript")).toContainText("Finished: Check steps");
    const rows = labels(window);
    await expect(rows.locator("[data-undo-mark]")).toHaveCount(0);
    await expect(rows.nth(1)).toContainText("Waited: wait 100");
    await expect(rows.nth(2)).toContainText("Partly pointed");
    await expect(rows.nth(2)).toContainText("stopped");
    await expect(rows.nth(3)).toContainText("Waited: wait 100");
    const log = await app.log();
    expect(log).toMatch(/freefall_act .*outcome=partly replies=ok,denied/);
    expect(log).toMatch(/freefall_act .*outcome=ran replies=ok/);
    expect(log).toMatch(/tool=screen_do .*outcome=ran/);
  } finally {
    await harness.close();
    await app.server.close();
  }
});

test("a screen task is one call, however often Freefall is checked", async () => {
  test.setTimeout(120_000);
  const app = await setUp(["picked=background", "task=4:completed"], () => [
    { tool: screen("observe"), args: {} },
    { tool: screen("set_mode"), args: { mode: "drive" } },
    { tool: screen("observe"), args: {} },
    { tool: "screen_task", args: { text: "Add 7 and 5" } },
  ]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Task thread");
    await send(window, "Add them");
    await expect(window.getByTestId("transcript")).toContainText("Finished: Add them");
    await expectRows(window, [
      ["Looked at the screen", "done"],
      ["Not done: switch the screen to drive mode", "failed"],
      ["Looked at the screen", "done"],
      ["Ran a screen task: Add 7 and 5", "done"],
      ["Started a screen task: Add 7 and 5", "done"],
      ["Looked at the screen", "done"],
    ]);
    await expect(window.getByTestId("thread-surface-counts")).toHaveText("screen 4");
    await window.screenshot({ path: join(ARTIFACTS, "task.png") });
    const requests = app.requestsFor("Add them");
    expect(requests).toHaveLength(5);
    const results = requests.at(-1)?.messages.filter(({ role }) => role === "tool");
    expect(results?.at(-1)?.content).toContain('"outcome":"completed"');
    await expect.poll(async () => roundTrips(await app.log())).toHaveLength(1);
    const log = await app.log();
    expect(roundTrips(log)[0]?.[0]).toBe(5);
    expect(log.match(/ step\.finished .*freefall_task_status/g)).toHaveLength(4);
    expect(existsSync(join(app.markers, "stopped.txt"))).toBe(false);
  } finally {
    await harness.close();
    await app.server.close();
  }
});

test("a fractional deadline stops the screen task once and reports it unfinished", async () => {
  const app = await setUp(["picked=background", "task=9999:completed"], () => [
    { tool: "screen_task", args: { text: "Check the draft", seconds: 1.001 } },
  ]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Deadline thread");
    await send(window, "Check it");
    await expect(window.getByTestId("transcript")).toContainText("Finished: Check it");
    const task = labels(window).first();
    await expect(task).toContainText("Screen task not finished: Check the draft");
    await expect(task.locator(".timeline-tool__meta-inline")).toHaveText(/stopped$/);
    expect(await readFile(join(app.markers, "stopped.txt"), "utf8")).toBe("stopped\n");
    const last = app.requestsFor("Check it").at(-1);
    expect(last && newestTurn(last).results.at(-1)?.content).toContain(
      "The task did not finish within 1.001 s. Freefall was told to stop it.",
    );
    const log = await app.log();
    expect(log.match(/ step\.finished .*freefall_run_task /g)).toHaveLength(1);
    expect(log).toMatch(/ step\.finished .*freefall_task_status /);
    expect(log.match(/ step\.finished .*freefall_observe /g)).toHaveLength(1);
  } finally {
    await harness.close();
    await app.server.close();
  }
});

test("stopping the run stops the screen task it was waiting for", async () => {
  test.setTimeout(120_000);
  const app = await setUp(["picked=background", "task=9999:completed"], () => [
    { tool: "screen_task", args: { text: "Never ends", seconds: 300 } },
  ]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Stopped thread");
    await send(window, "Wait");
    await expect.poll(app.log).toMatch(/ step\.finished .*freefall_task_status/);
    await window.getByTestId("screen-bar").getByRole("button", { name: "Stop" }).click();
    await expect.poll(() => existsSync(join(app.markers, "stopped.txt"))).toBe(true);
    await expect(window.getByTestId("screen-bar")).toHaveCount(0);
    await expect(labels(window).first().locator(".timeline-tool__meta-inline")).toHaveText(
      /stopped$/,
    );
    await expect(labels(window).first()).toContainText(/^Screen task/);
    await expect(window.getByTestId("thread-surface-counts")).toHaveText("screen 1");
  } finally {
    await harness.close();
    await app.server.close();
  }
});

test("at the look level a refused inner step reads as not done, and is not looked at again", async () => {
  test.setTimeout(120_000);
  const app = await setUp(["picked=background"], () => [
    { tool: screen("observe"), args: {} },
    { tool: "screen_do", args: { lines: SUM } },
  ]);
  const harness = await app.launch("look");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Refused thread");
    await send(window, "Click it");
    await expect(window.getByRole("dialog", { name: "Allow this screen step?" })).toBeVisible();
    await window.getByTestId("extension-dialog-cancel").click();
    await expect(window.getByTestId("transcript")).toContainText("Finished: Click it");
    await expect(window.getByTestId("extension-dialog")).toHaveCount(0);
    await expectRows(window, [
      ["Looked at the screen", "done"],
      ["Not done: click 10 20; click 30 40; click 50 60", "stopped"],
      ["Screen step: click 10 20; click 30 40; click 50 60", "failed"],
    ]);
    await expect(window.getByTestId("thread-surface-counts")).toHaveText("screen 1");
    await window.screenshot({ path: join(ARTIFACTS, "refused.png") });
    expect(await app.log()).toMatch(/ step\.finished .*freefall_act .*decision=refused ok=false/);
  } finally {
    await harness.close();
    await app.server.close();
  }
});

test("at the point level pointing asks nothing in drive mode, and the click after it asks", async () => {
  test.setTimeout(120_000);
  const show = ['point 10 20 "Apple menu"', "circle 10 20 30"];
  const app = await setUp(["picked=drive"], () => [
    { tool: screen("observe"), args: {} },
    { tool: screen("act"), args: { lines: show } },
    { tool: "screen_do", args: { lines: show } },
    { tool: screen("act"), args: { lines: ["click 10 20"] } },
  ]);
  const harness = await app.launch("point");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Pointing thread");
    await send(window, "Show me");
    const dialog = window.getByTestId("extension-dialog");
    await expect(window.getByRole("dialog", { name: "Allow this screen step?" })).toBeVisible();
    await expect(dialog).toContainText("“click 10 20” needs the drive level and you are at point.");
    const pointed = `Pointed: ${show.join("; ")}`;
    await expect(labels(window).locator(".timeline-tool__label")).toHaveText([
      "Looked at the screen",
      pointed,
      pointed,
      pointed,
      "Looked at the screen",
      "Screen step: click 10 20",
    ]);
    await window.getByTestId("extension-dialog-cancel").click();
    await expect(window.getByTestId("transcript")).toContainText("Finished: Show me");
    await expect(dialog).toHaveCount(0);
    await expectRows(window, [
      ["Looked at the screen", "done"],
      [pointed, "done"],
      [pointed, "done"],
      [pointed, "done"],
      ["Looked at the screen", "done"],
      ["Screen step: click 10 20", "failed"],
    ]);
    await expect(labels(window).locator("[data-undo-mark]")).toHaveCount(0);
    await expect(window.getByTestId("thread-surface-counts")).toHaveText("screen 3");
    await window.screenshot({ path: join(ARTIFACTS, "pointing.png") });
    expect((await app.log()).match(/ permission\.asked /g)).toHaveLength(1);
  } finally {
    await harness.close();
    await app.server.close();
  }
});

test("an oversized screen_do shows one stopped row and returns the reason without sending input", async () => {
  const lines = [
    'type "a"',
    "press tab",
    'type "b"',
    "press tab",
    'type "c"',
    "press tab",
    'type "d"',
  ];
  const app = await setUp(["picked=drive"], () => [{ tool: "screen_do", args: { lines } }]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Batch limit");
    await send(window, "Check batch size");
    await expect(window.getByTestId("transcript")).toContainText("Finished: Check batch size");
    await expect(labels(window)).toHaveCount(1);
    await expect(window.getByTestId("thread-surface-counts")).toHaveCount(0);
    await expect(labels(window).locator(".timeline-tool__label")).toContainText("Not done");
    await expect(labels(window).locator(".timeline-tool__meta-inline")).toContainText("stopped");
    const last = app.requestsFor("Check batch size").at(-1);
    expect(last && newestTurn(last).results.at(-1)?.content).toContain("none ran");
    expect(await app.log()).not.toMatch(/ step\.finished .*freefall_(act|observe) /);
  } finally {
    await harness.close();
    await app.server.close();
  }
});

test("a Drive click burst checks twice in one step and sends only the later picture", async () => {
  const lines = Array.from({ length: 7 }, (_, index) => `click ${20 + index} 30`);
  const app = await setUp(["picked=drive"], () => [
    { tool: "screen_do", args: { lines: [] } },
    { tool: "screen_do", args: { lines } },
  ]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Click burst");
    await send(window, "Add numbers");
    await expect(window.getByTestId("transcript")).toContainText("Finished: Add numbers");
    const requests = app.requestsFor("Add numbers");
    expect(requests).toHaveLength(3);
    const last = requests.at(-1);
    const result = last && newestTurn(last).results.at(-1)?.content;
    expect(result).toContain('"seq":3');
    expect(result).not.toContain('"seq":2');
    const pictures = last?.messages.flatMap(({ images }) => images);
    expect(pictures).toHaveLength(2);
    expect(Buffer.from(pictures?.at(-1)?.split(",")[1] ?? "", "base64").toString("latin1")).toMatch(
      /look 3$/,
    );
    await expect(window.getByTestId("thread-surface-counts")).toHaveText("screen 2");
    const log = await app.log();
    expect(log.match(/ step\.started .*freefall_act/g)).toHaveLength(1);
    expect(log.match(/ step\.started .*freefall_observe/g)).toHaveLength(3);
    expect(log).toMatch(/run\.finished .*screenSteps=2 /);
  } finally {
    await harness.close();
    await app.server.close();
  }
});

test("Drive holds a combined edit and returns an observation between separate steps", async () => {
  const text = "unsent-edit-225";
  const unsafe = ['open "TextEdit"', "press cmd+shift+t", `type "${text}"`, "press cmd+s"];
  const separate = ['open "TextEdit"', "press cmd+n", 'type "example"', "press cmd+s"];
  const app = await setUp(["picked=drive"], (prompt) =>
    prompt === "Separate steps"
      ? separate.map((line) => ({ tool: "screen_do", args: { lines: [line] } }))
      : [{ tool: prompt === "Direct" ? screen("act") : "screen_do", args: { lines: unsafe } }],
  );
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Check keyboard focus");
    for (const prompt of ["Combined", "Direct"]) {
      await send(window, prompt);
      await expect(window.getByTestId("transcript")).toContainText(`Finished: ${prompt}`);
      const last = app.requestsFor(prompt).at(-1);
      const reason = last && newestTurn(last).results.at(-1)?.content;
      expect(reason).toMatch(/no input.*focus.*type separately/i);
      expect(reason).not.toContain(text);
      await expect(window.getByTestId("thread-surface-counts")).toHaveCount(0);
    }
    const log = await app.log();
    expect(log.match(/ step\.finished .*freefall_act .*decision=blocked ok=false/g)).toHaveLength(
      2,
    );
    expect(log).not.toMatch(/ step\.started .*freefall_observe/);
    expect(log).not.toContain(text);

    await send(window, "Separate steps");
    await expect(window.getByTestId("transcript")).toContainText("Finished: Separate steps");
    const requests = app.requestsFor("Separate steps");
    expect(requests).toHaveLength(separate.length + 1);
    for (const [i, request] of requests.slice(1).entries()) {
      const reply = newestTurn(request).results.at(-1)?.content;
      expect(reply).toContain(`${separate[i]} (ok)`);
      // New Document has one extra read-only check. Only the later frame reaches the model.
      expect(reply).toContain(`"seq":${[1, 3, 4, 5][i]},"mode":"drive"`);
    }
    await expect(window.getByTestId("thread-surface-counts")).toHaveText("screen 4");
  } finally {
    await harness.close();
    await app.server.close();
  }
});

test("Drive asks once for a possible replay and never posts a declined click", async () => {
  const lines = ["click 20 30", "click 70 80", "click 120 30"];
  const app = await setUp(["picked=drive"], () => [
    { tool: "screen_do", args: { lines: [] } },
    { tool: "screen_do", args: { lines } },
    { tool: screen("act"), args: { lines: ["click 120 30"] } },
  ]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Check a possible repeat");
    await send(window, "Use the controls");
    const dialog = window.getByTestId("extension-dialog");
    const finished = window.getByText("Finished: Use the controls", { exact: true });
    await expect(dialog.or(finished)).toBeVisible();
    expect(await dialog.isVisible()).toBe(true);
    await expect(dialog).toContainText("repeat");
    await expect(dialog).toContainText("click 120 30");
    await window.getByTestId("extension-dialog-cancel").click();
    await expect(finished).toBeVisible();
    const last = app.requestsFor("Use the controls").at(-1);
    expect(last && newestTurn(last).results.at(-1)?.content).toContain("user said no");
    const log = await app.log();
    expect(log.match(/ step\.finished .*freefall_act .*outcome=ran /g)).toHaveLength(1);
    expect(log).not.toContain("click 120 30");
  } finally {
    await harness.close();
    await app.server.close();
  }
});

test("Drive keeps the exact typing refusal and one check without replaying the input", async () => {
  const line = 'type "Hello World!"';
  const app = await setUp(["picked=drive", "unknown-focus"], () => [
    { tool: "screen_do", args: { lines: [] } },
    { tool: "screen_do", args: { lines: [line] } },
  ]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Unknown focus");
    await send(window, "Try the edit");
    await expect(window.getByTestId("transcript")).toContainText("Finished: Try the edit");
    const requests = app.requestsFor("Try the edit");
    expect(requests).toHaveLength(3);
    const reply = newestTurn(requests[2]!).results.at(-1)?.content;
    expect(reply).toContain(`${line} (denied: the focused element is unknown (not confirmed))`);
    expect(reply).toContain('"seq":2');
    await expect(window.getByTestId("thread-surface-counts")).toHaveText("screen 2");
    await expect(labels(window).locator("[data-undo-mark]")).toHaveCount(0);
    await expect(labels(window).getByText(`Not done: ${line}`, { exact: true })).toHaveCount(2);
    const log = await app.log();
    expect(log.match(/ step\.finished .*freefall_act /g)).toHaveLength(1);
    expect(log.match(/ step\.started .*freefall_observe/g)).toHaveLength(2);
    expect(log).toMatch(/freefall_act .*mode=drive outcome=stopped replies=denied/);
    expect(log).toMatch(/tool=screen_do .*mode=drive outcome=stopped/);
    expect(log).not.toContain("Hello World!");
    const finished = log.match(/^(\S+) step\.finished .*freefall_act /m);
    const checked = [...log.matchAll(/^(\S+) step\.started .*freefall_observe/gm)].at(-1);
    // Log the delay between the refusal and the next request. The unit clock tests its bound.
    console.log(
      "Drive refusal to check (ms)",
      Date.parse(checked![1]!) - Date.parse(finished![1]!),
    );
  } finally {
    await harness.close();
    await app.server.close();
  }
});

test("steering in the composer holds the old Save As reply before it reaches Freefall", async () => {
  const original = "Save as old.rtf";
  const corrected = "Use revised.rtf instead";
  let release!: (reply: ScriptedReply) => void;
  const pending = new Promise<ScriptedReply>((resolve) => (release = resolve));
  const app = await setUp(["picked=drive"], (prompt) => (prompt === original ? [pending] : []));
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Steering");
    await send(window, original);
    await expect.poll(() => app.requestsFor(original).length).toBe(1);
    const composer = window.getByTestId("composer");
    await composer.fill(corrected);
    await composer.press(desktopShortcut("Enter"));
    const transcript = window.getByTestId("transcript");
    await expect(transcript).toContainText(corrected);
    release({ tool: "screen_do", args: { lines: ['type "old.rtf"'] } });
    await expect(transcript).toContainText("Finished: " + corrected);
    expect(await app.log()).not.toMatch(/ step\.started .*freefall_act/);
    const replies = app.requestsFor(corrected);
    expect(replies).toHaveLength(1);
    expect(
      replies[0]?.messages.filter(({ role, content }) => role === "user" && content === corrected),
    ).toHaveLength(1);
    expect(replies[0]?.messages.find(({ role }) => role === "tool")?.content).toContain(
      "was not run",
    );
  } finally {
    release({ text: "Cancelled" });
    await harness.close();
    await app.server.close();
  }
});

test("Go to Folder gives one non-interactive hint about Freefall's own prompt", async () => {
  const hint =
    "Freefall may ask outside this chat. Check the folder and action before choosing Now or Cancel.";
  const lines = ["press cmd+shift+g"];
  let release!: (reply: ScriptedReply) => void;
  const second = new Promise<ScriptedReply>((resolve) => (release = resolve));
  const app = await setUp(["picked=drive"], () => [
    { tool: screen("observe"), args: {} },
    { tool: "screen_do", args: { lines } },
    second,
  ]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Folder selection");
    // A toast can expire before the second shortcut finishes. Count distinct
    // deliveries across state pushes even if they never appear together.
    const deliveries = await window.evaluateHandle(() => {
      const notices = new Map<string, string>();
      globalThis.window.piApp!.onStateChanged(({ sessionExtensionUiBySession }) => {
        for (const ui of Object.values(sessionExtensionUiBySession))
          for (const notice of ui.notices) notices.set(notice.id, notice.message);
      });
      return notices;
    });
    await send(window, "Choose a folder");
    await expect(window.getByTestId("extension-notice")).toHaveText([hint]);
    release({ tool: screen("act"), args: { lines } });
    await expect(window.getByTestId("transcript")).toContainText("Finished: Choose a folder");
    const replies = app.requestsFor("Choose a folder").slice(2);
    expect(replies).toHaveLength(2);
    for (const reply of replies)
      expect(newestTurn(reply).results.at(-1)?.content).toContain("press cmd+shift+g (ok)");
    expect(await deliveries.evaluate((seen) => [...seen.values()])).toEqual([hint]);
    await expect(window.getByTestId("extension-dialog")).toHaveCount(0);
  } finally {
    release({ text: "Cancelled" });
    await harness.close();
    await app.server.close();
  }
});

test("a mismatched Return is unclear in the model result and every timeline row", async () => {
  const app = await setUp(["picked=drive", "mismatched-return"], (prompt) => [
    { tool: screen("observe"), args: {} },
    { tool: prompt === "Raw" ? screen("act") : "screen_do", args: { lines: ["press return"] } },
  ]);
  const expectOutcomes = async (window: Page) => {
    const rows = labels(window).filter({ hasText: "press return" });
    await expect(rows.locator(".timeline-tool__label")).toHaveText(
      Array(3).fill("Screen step: press return"),
    );
    await expect(rows.locator(".timeline-tool__meta-inline")).toHaveText([
      /unclear$/,
      /unclear$/,
      /unclear$/,
    ]);
    const looked = labels(window).filter({ hasText: "Looked at the screen" }).first();
    await expect(looked.locator(".timeline-tool__meta-inline")).toHaveText(/done$/);
    await expect(looked.locator(".timeline-tool__status-pip")).toBeVisible();
    await expect(rows.locator(".timeline-tool__status-pip")).toHaveCount(0);
  };
  try {
    const harness = await app.launch("drive");
    try {
      const window = await harness.firstWindow();
      await createNamedThread(window, "Check Return");
      for (const prompt of ["Raw", "Fast"]) {
        await send(window, prompt);
        await expect(window.getByTestId("transcript")).toContainText(`Finished: ${prompt}`);
        const request = app.requestsFor(prompt).at(-1);
        const reply = request && newestTurn(request).results.at(-1)?.content;
        expect(reply?.split("press tab (ok)")).toHaveLength(2);
        expect.soft(reply?.split("Return was not confirmed")).toHaveLength(2);
      }
      await expectOutcomes(window);
    } finally {
      await harness.close();
    }
    const reopened = await app.launch("drive");
    try {
      const window = await reopened.firstWindow();
      await selectSession(window, "Check Return");
      await expectOutcomes(window);
    } finally {
      await reopened.close();
    }
  } finally {
    await app.server.close();
  }
});

test("Go to Folder holds combined input before raw and fast calls reach Freefall", async () => {
  const go = "press cmd+shift+g";
  const app = await setUp(["picked=drive", "record-tools"], () => [
    { tool: screen("observe"), args: {} },
    { tool: screen("act"), args: { lines: [go, 'type "Drafts"'] } },
    { tool: "screen_do", args: { lines: [go, "press return"] } },
  ]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Folder input");
    await send(window, "Select a folder");
    await expect(window.getByTestId("transcript")).toContainText("Finished: Select a folder");
    const calls = await readFile(join(app.markers, "tools.txt"), "utf8");
    expect(calls).toContain("freefall_observe");
    expect(calls).not.toContain("freefall_act");
    await expect(window.getByTestId("extension-notice")).toHaveCount(0);
  } finally {
    await harness.close();
    await app.server.close();
  }
});

for (const from of ["another thread", "nobody (control)"])
  test(`a Return that was not confirmed stays unpressed after a message from ${from}`, async () => {
    const news = "The other half is finished.";
    const app = await setUp(["picked=drive", "mismatched-return", "record-tools"], () => [
      { tool: screen("observe"), args: {} },
      { tool: screen("act"), args: { lines: ["press return"] } },
      ...(from.startsWith("nobody")
        ? [
            { tool: screen("observe"), args: {} },
            { tool: screen("act"), args: { lines: ["press return"] } },
          ]
        : []),
    ]);
    const harness = await app.launch("drive");
    try {
      const window = await harness.firstWindow();
      await createNamedThread(window, "Other half");
      await createNamedThread(window, "Sending");
      await send(window, "Send it once.");
      const transcript = window.getByTestId("transcript");
      await expect(transcript).toContainText("Finished: Send it once.");
      if (from === "another thread") {
        const { workspaces } = await getDesktopState(window);
        const [other, sending] = ["Other half", "Sending"].map((title) =>
          workspaces
            .flatMap(({ id, sessions }) =>
              sessions.map((session) => ({
                title: session.title,
                workspaceId: id,
                sessionId: session.id,
              })),
            )
            .find((session) => session.title === title)!,
        );
        await runOrchestrationRuntimeTool(harness, {
          toolName: "send_message_to_thread",
          sessionRef: { workspaceId: other!.workspaceId, sessionId: other!.sessionId },
          params: { thread_id: sending!.sessionId, message: news },
        });
        // Its next step may be asked about. It may not simply run.
        await expect(
          transcript.getByText(`Finished: ${news}`).or(window.getByTestId("extension-dialog")),
        ).toBeVisible();
      }
      const calls = await readFile(join(app.markers, "tools.txt"), "utf8");
      expect(calls.split("\n").filter((name) => name === "freefall_act")).toHaveLength(1);
    } finally {
      await harness.close();
      await app.server.close();
    }
  });
