import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { desktopIpc } from "../../contracts/ipc";
import { freefallToolName } from "../../contracts/screen-tools";
import {
  createNamedThread,
  type DesktopHarness,
  installIpcInvokeControl,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  readIpcInvokeControl,
  seedAgentDir,
  selectSession,
  waitForTimelineLayout,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const ORIGINAL = "Stopped thread";
const OTHER = "Other thread";
const REOPEN = "Reopen Freefall to continue";
const OPEN = "Freefall is open again. Tell the agent to go on.";
const ACT = freefallToolName("act");
const FIRST = 'point 20 11 "First"';
const SECOND = 'point 50 20 "Second"';

// Reopen synchronously starts its forced mode read before its first await.
// There is no UI for holding just that socket's deadline. Freeze only the
// single timer created on this call stack, leaving the handler, its reply,
// the MCP server and all other clocks alone.
async function holdReopenDeadline(app: DesktopHarness) {
  const channel = desktopIpc.reopenStoppedScreen;
  await installIpcInvokeControl(app, channel, { mode: "passthrough", sentinel: "armed" });
  await app.electronApp.evaluate((_, channel) => {
    type Control = { original: (...args: unknown[]) => unknown; sentinel: string };
    const hooks = globalThis as typeof globalThis & {
      __PI_TEST_IPC_INVOKE_CONTROL__?: Record<string, Control>;
    };
    const control = hooks.__PI_TEST_IPC_INVOKE_CONTROL__?.[channel];
    if (!control) throw new Error("Reopen control missing");
    const { createHook } = process.getBuiltinModule("async_hooks");
    const { original } = control;
    control.original = async (...args) => {
      control.original = original;
      const timers: NodeJS.Timeout[] = [];
      const hook = createHook({
        init(_id, type, _parent, resource) {
          if (type === "Timeout") timers.push(resource as NodeJS.Timeout);
        },
      });
      let result: unknown;
      hook.enable();
      try {
        result = original(...args);
      } finally {
        hook.disable();
      }
      const [deadline] = timers;
      if (timers.length !== 1 || !deadline?.hasRef()) {
        control.sentinel = "unexpected Reopen timers";
        return result;
      }
      clearTimeout(deadline);
      control.sentinel = "pending";
      const reopened = await result;
      control.sentinel = reopened === false ? "superseded" : "unexpected Reopen result";
      return reopened;
    };
  }, channel);
  return () => readIpcInvokeControl(app, channel);
}

// The companion writes one JSON line per connection. Only allow its two
// read-only operations and never rely on write boundaries surviving the socket.
function readRequest(socket: Socket, accept: (op: "tasks" | "observe") => void) {
  const line = Buffer.alloc(1024);
  let length = 0;
  const read = (chunk: Buffer) => {
    const newline = chunk.indexOf(10);
    const part = newline < 0 ? chunk : chunk.subarray(0, newline);
    if (length + part.length > line.length) return void socket.destroy();
    length += part.copy(line, length);
    if (newline < 0) return;
    socket.off("data", read);
    let request: unknown;
    try {
      request = JSON.parse(line.toString("utf8", 0, length));
    } catch {
      return void socket.destroy();
    }
    if (!request || typeof request !== "object" || !("op" in request)) return void socket.destroy();
    const { op } = request;
    if (op === "observe" || op === "tasks") accept(op);
    else socket.destroy();
  };
  socket.on("data", read);
  socket.on("error", () => socket.destroy());
}

test("a late Reopen answer leaves only the newer stopped step actionable across threads", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const home = await mkdtemp(join(tmpdir(), "fl-"));
  // Keep the stand-in outside discovery. Only the socket below is visible to Mahoraga.
  const freefall = await makeFreefall(home, {
    port: 8776,
    mcp: ["picked=drive", "record-tools"],
  });
  await freefall.allow();
  // Only the delayed socket can return Drive. Neither a cached mode from
  // startup nor a fresh observe triggered by reading Setup can supply it.
  freefall.setMode("drive");
  const answer = await freefall.ask("observe", undefined);
  freefall.setMode("guide");
  await freefall.stop();
  let holdMode = false;
  let delayed: Socket | undefined;
  const control = createServer((socket) => {
    readRequest(socket, (op) => {
      if (holdMode && op === "observe") {
        holdMode = false;
        delayed = socket;
        return;
      }
      void freefall.ask(op, undefined).then(
        (reply) => socket.end(JSON.stringify(reply) + "\n"),
        () => socket.destroy(),
      );
    });
  });
  await new Promise<void>((ready) =>
    control.listen(join(home, ".freefall/control-8765.sock"), ready),
  );
  const server = await startScriptedOpenAiServer(({ messages, toolNames }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    const last = messages.at(-1);
    if (last?.role === "tool") return { text: "Received the refusal." };
    if (last?.content === "First" && toolNames.includes(ACT))
      return { tool: ACT, args: { lines: [FIRST] } };
    if (last?.content === "Second" && toolNames.includes(ACT))
      return { tool: ACT, args: { lines: [SECOND] } };
    return { text: "Other conversation." };
  });
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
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
  const app = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [await makeWorkspace("reopen-step")],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: home,
      MAHORAGA_FREEFALL_APP: freefall.appPath,
      MAHORAGA_LEVEL: "drive",
      MAHORAGA_SETUP: "1",
    },
  });
  try {
    const page = await app.firstWindow();
    const row = page.getByTestId("transcript").locator(".timeline-tool").filter({ hasText: FIRST });
    const notice = row.getByTestId("stopped-screen");
    const send = async (words: string) => {
      const composer = page.getByTestId("composer");
      await composer.fill(words);
      await composer.press("Enter");
    };
    const calls = () => readFile(join(freefall.markerDir, "tools.txt"), "utf8");
    await createNamedThread(page, OTHER);
    await send("Elsewhere");
    await expect(page.getByTestId("transcript")).toContainText("Other conversation.");
    await createNamedThread(page, ORIGINAL);
    await expect.poll(() => existsSync(join(freefall.markerDir, "initialized.txt"))).toBe(true);
    await send("First");
    await expect(page.getByTestId("transcript")).toContainText("Received the refusal.");
    await expect(notice.getByRole("status")).toContainText("Freefall is not taking steps.");
    await waitForTimelineLayout(page);
    expect(existsSync(freefall.opened)).toBe(false);
    // The second step reaches the mock MCP server but cannot finish until
    // the test releases it during the first step's forced mode check.
    const hold = join(freefall.markerDir, "hold");
    await writeFile(hold, "");
    await send("Second");
    await expect.poll(calls).toBe("freefall_act\nfreefall_act\n");
    // While the second step is held, the activity bar covers the chat and makes it inert.
    const bar = page.getByTestId("screen-bar");
    await bar.getByTitle("Show Mahoraga").click();
    await expect(bar).toHaveCount(0);
    await waitForTimelineLayout(page);
    await expect(notice.getByRole("button", { name: REOPEN })).toBeVisible();
    const second = page
      .getByTestId("transcript")
      .locator(".timeline-tool")
      .filter({ hasText: SECOND });
    const newest = second.getByRole("button", { name: REOPEN });
    const reopen = await holdReopenDeadline(app);
    holdMode = true;
    await notice.getByRole("button", { name: REOPEN }).click();
    await expect(notice.getByRole("status")).toHaveText("Reopening Freefall…");
    await expect.poll(() => Boolean(delayed)).toBe(true);
    expect(await reopen()).toMatchObject({ invokeCount: 1, sentinel: "pending" });
    await rm(hold);

    await expect(newest).toBeVisible();
    await expect(newest).toBeEnabled();
    if (!delayed || delayed.destroyed)
      throw new Error("Reopen did not wait for the second refusal");
    delayed.end(JSON.stringify(answer) + "\n");
    await expect.poll(reopen).toMatchObject({ invokeCount: 1, sentinel: "superseded" });
    // The completed handler already awaited its forced mode read.
    expect(await page.evaluate(() => globalThis.window.piApp?.getScreenSetup())).toMatchObject({
      status: "ready",
      mode: "drive",
    });
    await expect(newest).toBeVisible();
    await expect(newest).toBeEnabled();
    await expect(page.getByTestId("stopped-screen")).toHaveCount(1);
    const previous = await row.elementHandle();
    await selectSession(page, OTHER);
    await expect(page.getByTestId("transcript")).toContainText("Other conversation.");
    expect(await previous.evaluate((node) => node.isConnected)).toBe(false);
    await expect(page.getByTestId("stopped-screen")).toHaveCount(0);
    await expect(page.getByText(OPEN)).toHaveCount(0);
    await selectSession(page, ORIGINAL);
    await expect(row.locator(".timeline-tool__label")).toHaveText("Not done: " + FIRST);
    await expect(second.locator(".timeline-tool__label")).toHaveText("Not done: " + SECOND);
    await expect(newest).toBeVisible();
    await expect(newest).toBeEnabled();
    await expect(second.getByRole("status")).toContainText("Freefall is not taking steps.");
    await expect(page.getByTestId("stopped-screen")).toHaveCount(1);
    await expect(page.getByText(OPEN)).toHaveCount(0);
    expect(existsSync(freefall.opened)).toBe(false);
    expect(await calls()).toBe("freefall_act\nfreefall_act\n");
    expect((await reopen()).invokeCount).toBe(1);
  } finally {
    delayed?.destroy();
    await app.close();
    await server.close();
    await new Promise<void>((closed) => control.close(() => closed()));
    await freefall.quit();
  }
});
