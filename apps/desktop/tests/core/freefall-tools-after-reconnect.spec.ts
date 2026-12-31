import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
} from "../helpers/electron-app";
import { readOptionalLog } from "../helpers/notification-events";
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/freefall-tools-after-reconnect");
const ACT = "mcp__freefall__freefall_act";

test("the first message after Reopen has the screen tools, and one stopped while it waits is kept", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(240_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("freefall-tools-after-reconnect");
  const home = await mkdtemp(join(tmpdir(), "ft-"));
  const freefall = await makeFreefall(home, { mcp: ["picked=drive"] });
  await freefall.allow();
  freefall.setMode("drive");
  await freefall.stop();
  // Its tools start only while `held` is not there, and end at once while `broken` is.
  const held = join(home, "held");
  const broken = join(home, "broken");
  const python = join(
    freefall.appPath,
    "Contents",
    "Resources",
    "brain",
    "python",
    "bin",
    "python3",
  );
  const script = await readFile(python, "utf8");
  await writeFile(
    python,
    script.replace(
      "\nexec",
      `\nwhile [ -e "${held}" ]; do sleep 0.05; done\n[ ! -e "${broken}" ] || exit 1\nexec`,
    ),
  );
  const server = await startScriptedOpenAiServer(({ toolNames, messages }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    const last = messages.at(-1);
    const asked = messages.filter(({ role }) => role === "user").at(-1)?.content ?? "";
    if (last?.role === "tool") return { text: `Finished: ${asked}` };
    if (!toolNames.includes(ACT)) return { text: `No screen for: ${asked}` };
    return { tool: ACT, args: { lines: ["click 20 11"] } };
  });
  /** The first request for a message: whether it had the tools, and whether the guide said so. */
  const requestFor = (words: string) => {
    const request = server.requests.find(
      ({ toolNames, messages }) =>
        toolNames.includes("bash") &&
        messages.at(-1)?.role === "user" &&
        messages.at(-1)?.content === words,
    );
    const guide = request?.messages.filter(({ role }) => role !== "user" && role !== "tool");
    const told = guide?.map(({ content }) => content).join("\n") ?? "";
    return (
      request && {
        tools: request.toolNames.includes(ACT),
        guide:
          told.lastIndexOf("Screen tools use mcp__freefall__") >
          told.lastIndexOf("This Mac's screen is not connected"),
        asked: request.messages.filter(({ role }) => role === "user").map(({ content }) => content),
      }
    );
  };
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
  const notificationLogPath = join(userDataDir, "notifications.jsonl");
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      notificationLogPath,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: {
        HOME: home,
        MAHORAGA_FREEFALL_APP: freefall.appPath,
        MAHORAGA_LEVEL: "drive",
        MAHORAGA_SETUP: "1",
      },
    });
  const harness = await launch();

  try {
    const window = await harness.firstWindow();
    const composer = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    const button = window.getByTestId("send");
    const send = async (words: string) => {
      await composer.fill(words);
      await composer.press("Enter");
    };
    const starts = async () => (await freefall.toolPorts()).length;
    /** Freefall goes away and comes back, up to the start of its tools. */
    const reconnect = async () => {
      const before = await starts();
      await freefall.quit();
      await expect
        .poll(() => window.evaluate(() => globalThis.window.piApp?.getScreenSetup()), {
          timeout: 20_000,
        })
        .not.toMatchObject({ status: "ready" });
      await freefall.start();
      await expect.poll(starts, { timeout: 20_000 }).toBeGreaterThan(before);
    };

    await test.step("the message waits for the tools, and then uses them", async () => {
      await createNamedThread(window, "Screen thread");
      await send("Click it");
      await expect(transcript).toContainText("Finished: Click it");
      await writeFile(held, "");
      await window.getByRole("button", { name: "Reopen Freefall to continue" }).click();
      await expect(
        window.getByText("Freefall is open again. Tell the agent to go on."),
      ).toBeVisible({
        timeout: 30_000,
      });
      await send("Go on");
      await expect(button).toHaveAttribute("aria-label", "Stop run");
      expect(requestFor("Go on")).toBeUndefined();
      await rm(held);
      await expect(transcript).toContainText("Finished: Go on");
      expect(requestFor("Go on")).toMatchObject({ tools: true, guide: true });
      const rows = transcript.locator(".timeline-tool__label");
      await expect(rows).toHaveCount(2);
      await expect(rows.last()).toHaveText(/click 20 11$/);
    });

    await test.step("Stop frees the chat at once, and the stopped message stays in the thread", async () => {
      await writeFile(held, "");
      await reconnect();
      await send("Delete it");
      await expect(button).toHaveAttribute("aria-label", "Stop run");
      await button.click();
      await expect(button).toHaveAttribute("aria-label", "Send message");
      await rm(held);
      await send("Keep it");
      await expect(transcript).toContainText(/(Finished|No screen for): Keep it/);
      expect(requestFor("Delete it")).toBeUndefined();
      const { tools, guide, asked } = requestFor("Keep it")!;
      expect(guide).toBe(tools);
      expect(asked).toEqual(["Click it", "Go on", "Delete it", "Keep it"]);
      await expect(transcript).toContainText("Delete it");
      await window.screenshot({ path: join(ARTIFACTS, "stopped.png") });
    });

    await test.step("tools that never start are told in the thread, once", async () => {
      await writeFile(broken, "");
      await reconnect();
      const notices = window.getByTestId("extension-notice");
      await expect(notices).toHaveText([/screen tools did not start/], { timeout: 20_000 });
      await window.screenshot({ path: join(ARTIFACTS, "not-started.png") });
      const log = await readOptionalLog(notificationLogPath);
      expect(log).toContain("screen tools did not start");
      expect(log).not.toContain("/mcp");
      await send("Anything");
      await expect(transcript).toContainText("No screen for: Anything");
      expect(requestFor("Anything")).toMatchObject({ tools: false, guide: false });
    });

    await harness.close();
    await test.step("the stopped message is still there after a restart", async () => {
      const again = await launch();
      try {
        const reopened = await again.firstWindow();
        await selectSession(reopened, "Screen thread");
        const thread = reopened.getByTestId("transcript");
        await expect(thread).toContainText("No screen for: Anything");
        await expect(thread).toContainText("Delete it");
      } finally {
        await again.close();
      }
    });
  } finally {
    await harness.close();
    await server.close();
    await freefall.quit();
  }
});

for (const screenControl of ["on", "off"] as const) {
  test(`with Screen control ${screenControl}, the person still hears that their own server failed`, async () => {
    test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
    const userDataDir = await makeUserDataDir();
    const agentDir = join(userDataDir, "agent");
    const home = await mkdtemp(join(tmpdir(), "ft-"));
    const freefall = await makeFreefall(home);
    await freefall.allow();
    await seedAgentDir(agentDir);
    const held = join(home, "held");
    await writeFile(held, "");
    const args = ["-c", `while [ -e "${held}" ]; do sleep 0.05; done; exit 1`];
    await writeFile(
      join(agentDir, "mcp.json"),
      JSON.stringify({ mcpServers: { freefall: { command: "/bin/sh", args } } }),
    );
    if (screenControl === "off") {
      await writeFile(
        join(userDataDir, "ui-state.json"),
        JSON.stringify({ version: 19, disabledBuiltinExtensions: ["mahoraga-screen"] }),
      );
    }
    const notificationLogPath = join(userDataDir, "notifications.jsonl");
    const harness = await launchDesktop(userDataDir, {
      agentDir,
      notificationLogPath,
      initialWorkspaces: [await makeWorkspace("own-freefall-server")],
      testMode: "background",
      envOverrides: {
        HOME: home,
        MAHORAGA_FREEFALL_APP: freefall.appPath,
        MAHORAGA_SETUP: "1",
      },
    });
    try {
      const window = await harness.firstWindow();
      await expect
        .poll(() => window.evaluate(() => globalThis.window.piApp?.getScreenSetup()))
        .toMatchObject({ status: "ready" });
      await createNamedThread(window, "Own server");
      await rm(held);
      await expect(window.getByTestId("extension-notice")).toHaveText([/freefall: failed/]);
      await expect.poll(() => readOptionalLog(notificationLogPath)).toContain("freefall: failed");
      expect(await freefall.toolPorts()).toEqual([]);
    } finally {
      await harness.close();
      await freefall.quit();
    }
  });
}
