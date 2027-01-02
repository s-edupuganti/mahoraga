import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import { createNamedThread, selectSession } from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import type { ScriptedReply } from "../helpers/scripted-openai-server";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/stopped-question");
const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
const THREAD = "Stopped steps";
const COMMANDS: Readonly<Record<string, string>> = {
  "Publish it.": "git push",
  "Delete the draft and wait.": "rm draft.txt && sleep 60",
  "Delete the old notes.": "rm old-notes.txt",
  "Publish it at the end.": "git push --tags",
};
const [WAITING, RUNNING, REFUSED, QUITTING] = Object.keys(COMMANDS) as [
  string,
  string,
  string,
  string,
];

test("a step stopped at its question is shown and logged as not run, one stopped while it ran is not", async () => {
  test.skip(process.platform === "win32", "Uses POSIX commands");
  test.setTimeout(120_000);
  const app = await scriptedApp("stopped-question", ({ messages, toolNames }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    if (messages.at(-1)?.role === "tool") return { text: "All right." };
    const asked =
      messages
        .filter(({ role }) => role === "user")
        .at(-1)
        ?.content.trim() ?? "";
    return { tool: "bash", args: { command: COMMANDS[asked] ?? "true" } };
  });
  const [notes, draft] = ["old-notes.txt", "draft.txt"].map((name) =>
    join(app.workspace, name),
  ) as [string, string];
  await writeFile(notes, "old\n");
  await writeFile(draft, "draft\n");
  const rowsOf = (window: Page) => window.getByTestId("transcript").locator(".timeline-tool");
  const expectNotRun = async (window: Page, index: number) => {
    const row = rowsOf(window).nth(index);
    await expect(row.locator(".timeline-tool__meta-inline")).toHaveText("shellbash · Not run");
    await expect(row.locator(".timeline-tool__detail")).toHaveText(
      "The run ended before the question was answered.",
    );
    await expect(row.locator("[data-undo-mark]")).toHaveCount(0);
  };
  const expectRows = async (window: Page) => {
    await expectNotRun(window, 0);
    const [ran, refused] = [rowsOf(window).nth(1), rowsOf(window).nth(2)];
    await expect(ran.locator('[data-undo-mark="Deletes files"]')).toBeVisible();
    await expect(ran.locator(".timeline-tool__meta-inline")).toHaveText(/failed$/);
    await expect(refused.locator(".timeline-tool__meta-inline")).toHaveText(
      "shellbash · You said no",
    );
  };
  const decisions = async () => {
    const logs = join(app.userDataDir, "logs");
    const files = await Promise.all(
      (await readdir(logs)).sort().map((name) => readFile(join(logs, name), "utf8")),
    );
    return [...files.join("").matchAll(/ step\.finished .*decision=(\S+) ok=false/g)].map(
      ([, decision]) => decision,
    );
  };

  let harness = await app.launch("write");
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, THREAD);
    const dialog = window.getByTestId("extension-dialog");
    const stop = window.getByRole("button", { name: "Stop run", exact: true });
    const send = async (text: string) => {
      await window.getByTestId("composer").fill(text);
      await window.getByTestId("composer").press("Enter");
    };

    await send(WAITING);
    await expect(dialog).toContainText("git push");
    // The question covers the Stop of this window. The small bar over other apps makes this call.
    await window.evaluate(async () => {
      const app = globalThis.window.piApp!;
      const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
        await app.getState();
      await app.cancelCurrentRun({ workspaceId, sessionId });
    });
    await expect(dialog).toHaveCount(0);
    await expect(stop).toHaveCount(0);

    await send(RUNNING);
    await dialog.getByTestId("extension-dialog-confirm").click();
    await expect.poll(() => existsSync(draft)).toBe(false);
    await stop.click();
    await expect(stop).toHaveCount(0);

    await send(REFUSED);
    await dialog.getByTestId("extension-dialog-cancel").click();
    await expect(window.getByTestId("transcript")).toContainText("All right.");
    expect(existsSync(notes)).toBe(true);

    await expectRows(window);
    await window.screenshot({ path: join(ARTIFACTS, "live.png") });
    await expect.poll(decisions).toEqual(["not-run", "allowed", "refused"]);

    await test.step("quitting under a question says the same", async () => {
      await send(QUITTING);
      await expect(dialog).toContainText("git push --tags");
      await harness.close();
      harness = await app.launch("write");
      window = await harness.firstWindow();
      await selectSession(window, THREAD);
      await expectRows(window);
      await expectNotRun(window, 3);
      await window.screenshot({ path: join(ARTIFACTS, "reopened.png") });
      expect(await decisions()).not.toContain("blocked");
      expect((await decisions()).filter((decision) => decision === "allowed")).toHaveLength(1);
    });
  } finally {
    await harness.close();
    await app.server.close();
  }
});

/** Saves why a step inside another one never ran, where Mahoraga's own extension is to do it. */
const SAYS_INSIDE = `export default (pi) => {
  const unstarted = new Map();
  pi.on("tool_execution_end", ({ toolCallId, toolName, durationMs }) => {
    const surface = toolName === "bash" ? "shell" : "screen";
    const because = "the run ended before the question was answered.";
    if (durationMs === undefined)
      unstarted.set(toolCallId, \`This \${surface} step was not run, because \${because}\`);
  });
  pi.on("message_end", ({ message }) => {
    const calls = message.nestedCalls?.calls.filter(
      ({ id, error }) => unstarted.has(id) && error === "Operation aborted",
    );
    if (!calls?.length) return undefined;
    const said = ({ id }) => ({ type: "text", text: unstarted.get(id) });
    const nestedOutputs = Object.fromEntries(
      calls.map((call) => [call.id.slice(message.toolCallId.length + 1), { content: [said(call)] }]),
    );
    const [first, ...rest] = message.content;
    const content = first?.text === "Operation aborted" ? [said(calls[0]), ...rest] : message.content;
    return { message: { ...message, content, details: { ...message.details, nestedOutputs } } };
  });
};
`;
const ACT = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_act`;
const inScript = (command: string) => ({
  tool: "codemode",
  args: { code: `await tools.bash(${JSON.stringify({ command })})` },
});
const STEPS: Readonly<Record<string, Extract<ScriptedReply, { tool: string }>>> = {
  "Publish it with a script.": inScript("git push"),
  "Click there.": { tool: "screen_do", args: { lines: ["click 10 20"] } },
  "Delete the draft in a script.": inScript("rm draft.txt && sleep 60"),
  "Delete the notes in a script.": inScript("rm old-notes.txt"),
};

test("a step inside another one that a Stop kept from running is shown and logged as not run at once", async () => {
  test.skip(process.platform === "win32", "Uses POSIX commands");
  test.setTimeout(120_000);
  const app = await scriptedApp("stopped-inner-question", ({ messages, toolNames }) => {
    if (!toolNames.includes("codemode")) return { text: "Thread title" };
    if (!toolNames.includes(ACT)) return { text: "No screen tools yet." };
    if (messages.at(-1)?.role === "tool") return { text: "All right." };
    const asked = messages.filter(({ role }) => role === "user").at(-1);
    return STEPS[asked?.content.trim() ?? ""] ?? { text: "What?" };
  });
  const agentDir = join(app.userDataDir, "agent");
  const settings = join(agentDir, "settings.json");
  const home = await mkdtemp(join(tmpdir(), "sq-"));
  await writeFile(join(app.workspace, "old-notes.txt"), "old\n");
  await writeFile(join(app.workspace, "draft.txt"), "draft\n");
  await writeFile(
    settings,
    JSON.stringify({
      ...(JSON.parse(await readFile(settings, "utf8")) as object),
      defaultTools: ["+codemode"],
    }),
  );
  await writeFile(
    join(agentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        [SCREEN_MCP_SERVER_NAME]: {
          command: process.execPath,
          args: [MCP_FIXTURE, join(home, "markers")],
          exposure: "direct",
        },
      },
    }),
  );
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await writeFile(join(agentDir, "extensions", "says-inside.js"), SAYS_INSIDE);
  const launch = () =>
    app.launch("write", { HOME: home, MAHORAGA_FREEFALL_APP: join(home, "Freefall.app") });

  const expectRows = async (window: Page) => {
    const rows = window.getByTestId("transcript").locator(".timeline-tool");
    await expect(rows).toHaveCount(8);
    // The row of `screen_do` is that of its one click.
    for (const [index, tool] of [
      [1, "shellbash · "],
      [2, "screen"],
      [3, "screen"],
    ] as const) {
      const row = rows.nth(index);
      await expect(row.locator(".timeline-tool__meta-inline")).toHaveText(`${tool}Not run`);
      await expect(row.locator(".timeline-tool__detail")).toHaveText(
        "The run ended before the question was answered.",
      );
      await expect(row.locator("[data-undo-mark]")).toHaveCount(0);
    }
    await expect(rows.nth(5).locator('[data-undo-mark="Deletes files"]')).toBeVisible();
    // Its script was over before it, so what is saved does not say how it ended.
    await expect(rows.nth(5).locator(".timeline-tool__meta-inline")).toHaveText(
      /(?:failed|unclear)$/,
    );
    await expect(rows.nth(7).locator(".timeline-tool__meta-inline")).toHaveText(
      "shellbash · You said no",
    );
  };

  let harness = await launch();
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, THREAD);
    const dialog = window.getByTestId("extension-dialog");
    const stop = window.getByRole("button", { name: "Stop run", exact: true });
    const send = async (text: string) => {
      await window.getByTestId("composer").fill(text);
      await window.getByTestId("composer").press("Enter");
    };
    const [script, click, running, refused] = Object.keys(STEPS) as [
      string,
      string,
      string,
      string,
    ];
    for (const [text, question] of [
      [script, "git push"],
      [click, "click 10 20"],
    ] as const) {
      await send(text);
      await expect(dialog).toContainText(question);
      await window.evaluate(async () => {
        const api = globalThis.window.piApp!;
        const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
          await api.getState();
        await api.cancelCurrentRun({ workspaceId, sessionId });
      });
      await expect(dialog).toHaveCount(0);
      await expect(stop).toHaveCount(0);
    }

    await send(running);
    await dialog.getByTestId("extension-dialog-confirm").click();
    await expect.poll(() => existsSync(join(app.workspace, "draft.txt"))).toBe(false);
    await stop.click();
    await expect(stop).toHaveCount(0);

    await send(refused);
    await dialog.getByTestId("extension-dialog-cancel").click();
    await expect(window.getByTestId("transcript")).toContainText("All right.");
    expect(existsSync(join(app.workspace, "old-notes.txt"))).toBe(true);

    await expectRows(window);
    await window.screenshot({ path: join(ARTIFACTS, "inside-live.png") });
    const logs = join(app.userDataDir, "logs");
    const decisions = async () => {
      const [name] = await readdir(logs);
      const log = await readFile(join(logs, name!), "utf8");
      return [
        ...log.matchAll(/ step\.finished .*tool=(bash|\S+freefall_act) .*decision=(\S+) ok=false/g),
      ].map(([, tool, decision]) => `${tool} ${decision}`);
    };
    await expect
      .poll(decisions)
      .toEqual(["bash not-run", `${ACT} not-run`, "bash allowed", "bash refused"]);

    await harness.close();
    harness = await launch();
    window = await harness.firstWindow();
    await selectSession(window, THREAD);
    await expectRows(window);
  } finally {
    await harness.close();
    await app.server.close();
  }
});
