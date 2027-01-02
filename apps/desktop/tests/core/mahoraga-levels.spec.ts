import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME, type PermissionLevel } from "../../contracts/mahoraga";
import {
  createNamedThread,
  getSelectedTranscript,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

/** Stands in for Freefall: the real one would show and control this Mac's screen. */
const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/mahoraga-levels");
const ACT = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_act`;

const FIRST_ASK = "Create the first marker file.";
const SECOND_ASK = "Create the second marker file.";

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  const last = request.messages[request.messages.length - 1];
  if (last?.role === "tool") {
    return { text: last.content.includes("said no") ? "Left alone." : "Created." };
  }
  const ask =
    [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "";
  if (ask.includes(FIRST_ASK)) return { tool: "bash", args: { command: "touch first.txt" } };
  if (ask.includes(SECOND_ASK)) return { tool: "bash", args: { command: "touch second.txt" } };
  return { text: "ok" };
}

async function openApp(level: PermissionLevel, reply: typeof scriptAgent) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-levels");
  const server = await startScriptedOpenAiServer(reply);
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
          models: [{ id: "scripted" }],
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
          args: [MCP_FIXTURE, join(userDataDir, "markers"), "picked=drive"],
          exposure: "direct",
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: userDataDir,
      MAHORAGA_FREEFALL_APP: join(userDataDir, "Freefall.app"),
      MAHORAGA_LEVEL: level,
    },
  });
  return {
    harness,
    workspace,
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

test("at the look level a shell write asks first, and the yes ends with the next message", async () => {
  test.setTimeout(120_000);
  const { harness, workspace, close } = await openApp("look", scriptAgent);

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Levels thread");
    const composer = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    const dialog = window.getByTestId("extension-dialog");
    const surfaceCounts = window.getByTestId("thread-surface-counts");

    await test.step("a yes lets the command run", async () => {
      await expect(surfaceCounts).toHaveCount(0);
      await composer.fill(FIRST_ASK);
      await composer.press("Enter");
      await expect(window.getByRole("dialog", { name: "Allow this shell step?" })).toBeVisible();
      await expect(dialog).toContainText(
        "The command below needs the write level and you are at look. A yes covers shell steps of this kind until your next message.",
      );
      await expect(dialog.locator(".extension-dialog__step code")).toHaveText("touch first.txt");
      expect(existsSync(join(workspace, "first.txt"))).toBe(false);
      await dialog.getByTestId("extension-dialog-confirm").click();
      await expect(dialog).toHaveCount(0);
      await expect(transcript).toContainText("Created.");
      await expect(transcript.locator('.timeline-tool[data-surface="shell"]')).toContainText(
        "shell",
      );
      expect(existsSync(join(workspace, "first.txt"))).toBe(true);
      await expect(surfaceCounts).toHaveText("shell 1");
    });

    await test.step("the next message asks again, and a no leaves the file uncreated", async () => {
      await composer.fill(SECOND_ASK);
      await composer.press("Enter");
      await expect(window.getByRole("dialog", { name: "Allow this shell step?" })).toBeVisible();
      await expect(dialog).toContainText("touch second.txt");
      await dialog.getByTestId("extension-dialog-cancel").click();
      await expect(dialog).toHaveCount(0);
      await expect(transcript).toContainText("Left alone.");
      expect(existsSync(join(workspace, "second.txt"))).toBe(false);
    });
  } finally {
    await close();
  }
});

const LONG_TEXT = Array.from({ length: 3_000 }, (_, n) => `line ${n} of the list`).join("\n");
const WRAPPED_TEXT = [
  LONG_TEXT,
  ...Array.from({ length: 60 }, (_, n) => (n % 2 ? "salt" : "paper and ".repeat(14) + "ink")),
  "Last line",
].join("\n");
const FILE_ASKS = [
  {
    ask: "Write the list.",
    call: { tool: "write", args: { path: "list.txt", content: "milk\neggs\n" } },
    words: "Create “list.txt” with the text below. This needs the write level",
    box: "milk\neggs\n",
    picture: "file-create.png",
  },
  {
    ask: "Write a new list.",
    call: { tool: "write", args: { path: "list.txt", content: "bread\nbutter\n" } },
    words: "Replace all of “list.txt” with the text below. This needs the write level",
    box: "bread\nbutter\n",
    picture: "file-replace.png",
  },
  {
    ask: "Change the butter.",
    call: {
      tool: "edit",
      args: { path: "list.txt", edits: [{ oldText: "butter", newText: "olive oil\nsalt" }] },
    },
    words:
      "Edit part of “list.txt”. Below, - marks text that goes and + marks text that comes. This needs the write level",
    box: "- butter\n+ olive oil\n+ salt",
    picture: "file-edit.png",
  },
  {
    ask: "Write a very long list.",
    call: { tool: "write", args: { path: "list.txt", content: LONG_TEXT } },
    words: "Replace all of “list.txt” with the text below. This needs the write level",
    box: LONG_TEXT,
    picture: "file-long.png",
  },
  {
    ask: "Write the list with wrapped lines.",
    call: { tool: "write", args: { path: "wrapped.txt", content: WRAPPED_TEXT } },
    words: "Create “wrapped.txt” with the text below. This needs the write level",
    box: WRAPPED_TEXT,
    picture: "file-long-wrapped.png",
  },
] as const;

function scriptFiles({ messages, toolNames }: ScriptedChatRequest): ScriptedReply {
  if (!toolNames.includes("bash")) return { text: "Thread title" };
  const last = messages.at(-1);
  if (last?.role === "tool") {
    const step = messages.filter(({ role }) => role === "tool").length;
    return { text: `Done with step ${step}.` };
  }
  return FILE_ASKS.find(({ ask }) => last?.content.includes(ask))?.call ?? { text: "ok" };
}

test("a question about a file says what happens to it and shows the text", async () => {
  test.setTimeout(120_000);
  const { harness, workspace, close } = await openApp("look", scriptFiles);

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Files thread");
    const composer = window.getByTestId("composer");
    const dialog = window.getByTestId("extension-dialog");
    const box = dialog.locator(".extension-dialog__step code");
    const yes = dialog.getByTestId("extension-dialog-confirm");

    for (const [index, { ask, words, box: text, picture }] of FILE_ASKS.entries()) {
      await test.step(ask, async () => {
        if (text === WRAPPED_TEXT) {
          await harness.electronApp.evaluate(({ BrowserWindow }) => {
            BrowserWindow.getAllWindows()[0]!.setSize(560, 600);
          });
          await expect.poll(() => window.evaluate(() => globalThis.innerWidth)).toBe(560);
        }
        await composer.fill(ask);
        await composer.press("Enter");
        await expect(window.getByRole("dialog", { name: "Allow this shell step?" })).toBeVisible();
        await expect(dialog).toContainText(words);
        await expect.poll(() => box.textContent()).toBe(text);
        if (text === LONG_TEXT || text === WRAPPED_TEXT) {
          await expect(yes).toBeInViewport({ ratio: 1 });
          await expect(dialog.getByTestId("extension-dialog-cancel")).toBeInViewport({ ratio: 1 });
          await expect(dialog.getByText("More below")).toBeVisible();
          await expect(yes).toHaveAttribute("aria-disabled", "true");
          await window.screenshot({ path: join(ARTIFACTS, picture) });
          const content = dialog.locator(".extension-dialog__content");
          // One drag to the bottom must reveal the final line even after it is measured.
          await content.evaluate((area) => area.scrollTo({ top: area.scrollHeight }));
          await expect(content).toHaveAttribute("data-scrolls", "at-end");
          await expect(yes).toHaveAttribute("aria-disabled", "false");
          await expect
            .poll(() =>
              content.evaluate((area) => area.scrollHeight - area.clientHeight - area.scrollTop),
            )
            .toBeLessThanOrEqual(1);
        } else {
          await expect(yes).toHaveAttribute("aria-disabled", "false");
          await window.screenshot({ path: join(ARTIFACTS, picture) });
        }
        await yes.click();
        await expect(dialog).toHaveCount(0);
        // Older rows can leave the DOM. Check the whole sequence and the newest visible reply.
        await expect
          .poll(async () =>
            (await getSelectedTranscript(window))?.transcript.flatMap((row) =>
              row.kind === "message" && row.role === "assistant" ? [row.text] : [],
            ),
          )
          .toEqual(FILE_ASKS.slice(0, index + 1).map((_, n) => `Done with step ${n + 1}.`));
        await expect(
          window.getByTestId("transcript").locator(".timeline-item--assistant").last(),
        ).toContainText(`Done with step ${index + 1}.`);
      });
    }
    expect(await readFile(join(workspace, "list.txt"), "utf8")).toBe(LONG_TEXT);
    expect(await readFile(join(workspace, "wrapped.txt"), "utf8")).toBe(WRAPPED_TEXT);
  } finally {
    await close();
  }
});

const ORDINARY_ASK = "Make a file, then click the button.";
const DELETE_ASK = "Delete both old files.";
const SCRIPT_ASK = "Run the workspace script twice.";
const DRIVE_TASKS: Readonly<Record<string, readonly ScriptedReply[]>> = {
  [SCRIPT_ASK]: [
    { tool: "bash", args: { command: "bash cleanup.sh" } },
    { tool: "bash", args: { command: "bash cleanup.sh" } },
    { text: "Both attempts finished." },
  ],
  [ORDINARY_ASK]: [
    { tool: "bash", args: { command: "touch new.txt" } },
    { tool: ACT, args: { lines: ["click 10 20"] } },
    { text: "Made and clicked." },
  ],
  [DELETE_ASK]: [
    { tool: "bash", args: { command: "rm old-1.txt" } },
    { tool: "bash", args: { command: "rm old-2.txt" } },
    { text: "Finished deleting." },
  ],
};

function scriptDriver({ messages, toolNames }: ScriptedChatRequest): ScriptedReply {
  if (!toolNames.includes("bash")) return { text: "Thread title" };
  if (!toolNames.includes(ACT)) return { text: "No screen tools yet." };
  const asked = messages.map(({ role }) => role).lastIndexOf("user");
  const done = messages.slice(asked).filter(({ role }) => role === "tool").length;
  return DRIVE_TASKS[messages[asked]?.content ?? ""]?.[done] ?? { text: "Unscripted ask." };
}

test("at the drive level each delete asks, and an ordinary command and click do not", async () => {
  test.setTimeout(120_000);
  const { harness, workspace, close } = await openApp("drive", scriptDriver);
  const [firstOld, secondOld] = [join(workspace, "old-1.txt"), join(workspace, "old-2.txt")];
  await Promise.all([writeFile(firstOld, "old\n"), writeFile(secondOld, "old\n")]);

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Drive thread");
    const composer = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    const dialog = window.getByTestId("extension-dialog");
    const rows = transcript.locator(".timeline-tool");

    await test.step("a command and a click run without a question", async () => {
      await composer.fill(ORDINARY_ASK);
      await composer.press("Enter");
      await expect(transcript).toContainText("Made and clicked.");
      await expect(dialog).toHaveCount(0);
      expect(existsSync(join(workspace, "new.txt"))).toBe(true);
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(1)).toContainText("click 10 20");
      await expect(rows.nth(1)).toContainText("done");
    });

    await test.step("a yes to one delete does not cover the next", async () => {
      await composer.fill(DELETE_ASK);
      await composer.press("Enter");
      await expect(window.getByRole("dialog", { name: "Allow this shell step?" })).toBeVisible();
      await expect(dialog).toContainText(
        "This deletes files, and Mahoraga cannot undo it. You are asked every time, and a yes covers this one step.",
      );
      await expect(dialog.locator(".extension-dialog__step code")).toHaveText("rm old-1.txt");
      expect(existsSync(firstOld)).toBe(true);
      await window.screenshot({ path: join(ARTIFACTS, "delete-at-drive.png") });
      await dialog.getByTestId("extension-dialog-confirm").click();

      await expect(dialog.locator(".extension-dialog__step code")).toHaveText("rm old-2.txt");
      expect(existsSync(firstOld)).toBe(false);
      await dialog.getByTestId("extension-dialog-cancel").click();
      await expect(transcript).toContainText("Finished deleting.");
      expect(existsSync(secondOld)).toBe(true);
    });
  } finally {
    await close();
  }
});

test("Drive holds a shell script until approved and never runs a denied repeat", async () => {
  const { harness, workspace, close } = await openApp("drive", scriptDriver);
  try {
    const marker = join(workspace, "ran.txt");
    await writeFile(join(workspace, "cleanup.sh"), "echo ran >> ran.txt\n");
    const window = await harness.firstWindow();
    await createNamedThread(window, "Script approval");
    const composer = window.getByTestId("composer");
    await composer.fill(SCRIPT_ASK);
    await composer.press("Enter");
    const dialog = window.getByTestId("extension-dialog");
    await expect(dialog).toContainText("bash cleanup.sh");
    expect(existsSync(marker)).toBe(false);
    await dialog.getByTestId("extension-dialog-confirm").click();
    await expect.poll(() => existsSync(marker)).toBe(true);
    await expect(dialog).toContainText("bash cleanup.sh");
    await dialog.getByTestId("extension-dialog-cancel").click();
    await expect(window.getByTestId("transcript")).toContainText("Both attempts finished.");
    expect(await readFile(marker, "utf8")).toBe("ran\n");
  } finally {
    await close();
  }
});
