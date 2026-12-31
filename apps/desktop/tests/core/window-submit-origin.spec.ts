import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { BrowserWindow } from "electron";
import {
  createNamedThread,
  getDesktopState,
  getSelectedTranscript,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  waitForSelectedSessionReady,
  waitForWorkspaceByPath,
  writeProjectExtension,
} from "../helpers/electron-app";

const request = "Create a plain text document containing Hello World!";
const provider = "window-origin";

// Record what Pi actually sends and what the owning session finishes. Neither
// the order in which windows open nor the identical prompt identifies a turn.
function extension(journal: string) {
  return String.raw`
import { appendFileSync, existsSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const journal = ${JSON.stringify(journal)};
function record(phase, id, messages) {
  const requests = messages.filter(m => m.role === "user").map(m =>
    typeof m.content === "string" ? m.content : m.content.map(c => c.text).join(""));
  appendFileSync(journal, JSON.stringify({ phase, id, requests }) + "\n");
}

export default function windowOrigin(pi) {
  pi.on("agent_end", (event, ctx) => record("finish", ctx.sessionManager.getSessionId(), event.messages));
  pi.registerProvider("${provider}", {
    baseUrl: "http://127.0.0.1:9/never-contact",
    apiKey: "LOCAL_TEST_CANARY",
    api: "${provider}",
    models: [{
      id: "local", name: "Local reply", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000, maxTokens: 4096,
    }],
    streamSimple(model, context, options) {
      const id = options.sessionId;
      const gate = journal + "." + id;
      const stream = createAssistantMessageEventStream();
      const text = "Fixture reply for " + id;
      const message = {
        role: "assistant", content: [{ type: "text", text }], api: model.api,
        provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: "stop",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      stream.push({ type: "start", partial: { ...message, content: [] } });
      // Check the marker itself, even if it appeared before the first poll.
      let released = false;
      function release() {
        if (released || !existsSync(gate)) return;
        released = true;
        clearInterval(poll);
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        stream.push({ type: "done", reason: "stop", message });
      }
      const poll = setInterval(release, 50).unref();
      record("dispatch", id, context.messages);
      release();
      return stream;
    },
  });
}
`;
}

test("identical plain requests finish in their sending threads after a window switches", async () => {
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("window-submit-origin");
  const agentDir = join(userDataDir, "agent");
  const journal = join(userDataDir, "turns.ndjson");
  await writeFile(journal, "");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: provider,
      defaultModel: "local",
      enabledModels: [provider + "/local"],
      packages: [],
      cacheWarming: "off",
      compaction: { enabled: false },
    }),
  );
  await writeProjectExtension(workspacePath, "window-origin.ts", extension(journal));
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
    testMode: "background",
  });
  try {
    const first = await harness.firstWindow();
    const workspace = await waitForWorkspaceByPath(first, workspacePath);
    async function thread(title: string) {
      await createNamedThread(first, title, { workspaceName: workspace.name });
      return {
        workspaceId: workspace.id,
        sessionId: (await getDesktopState(first)).selectedSessionId,
      };
    }
    const spare = await thread("Unsent");
    const b = await thread("Bravo");
    const a = await thread("Alpha");
    expect(new Set([a.sessionId, b.sessionId, spare.sessionId]).size).toBe(3);

    // Target the background app's own New Window shortcut, without OS focus.
    const opened = harness.electronApp.waitForEvent("window");
    const sender = await harness.electronApp.browserWindow(first);
    await sender.evaluate((win: BrowserWindow) => {
      win.webContents.sendInputEvent({
        type: "keyDown",
        keyCode: "n",
        modifiers: [process.platform === "darwin" ? "meta" : "control", "shift"],
      });
    });
    const second = await opened;
    await selectSession(second, "Bravo");
    await waitForSelectedSessionReady(first, a);
    await waitForSelectedSessionReady(second, b);

    const events = async () =>
      (await readFile(journal, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((row): unknown => JSON.parse(row));
    const order: { phase: string; id: string; requests: string[] }[] = [];
    async function observed(phase: "dispatch" | "finish", id: string) {
      order.push({ phase, id, requests: [request] });
      await expect.poll(events).toEqual(order);
    }
    async function submit(page: Page, id: string) {
      await page.getByTestId("composer").fill(request);
      await page.getByTestId("send").click();
      await observed("dispatch", id);
      await expect(page.getByTestId("composer")).toHaveValue("");
    }
    // agent_end records the reply, but the desktop keeps running until
    // agent_settled. Check both windows while each unreleased turn is held.
    async function status(alpha: "running" | "idle", bravo: "running" | "idle") {
      await expect
        .poll(async () =>
          Promise.all(
            [first, second].map(async (page) => {
              const { workspaces } = await getDesktopState(page);
              const sessions = workspaces.find((item) => item.id === workspace.id)?.sessions;
              return [a, b, spare].map(
                (target) => sessions?.find((item) => item.id === target.sessionId)?.status,
              );
            }),
          ),
        )
        .toEqual([
          [alpha, bravo, "idle"],
          [alpha, bravo, "idle"],
        ]);
    }
    await submit(first, a.sessionId);
    await submit(second, b.sessionId);
    await second.getByTestId("composer").fill("Keep Bravo's draft");
    await expect
      .poll(async () => (await getDesktopState(second)).composerDraft)
      .toBe("Keep Bravo's draft");
    await selectSession(first, "Unsent");
    await waitForSelectedSessionReady(first, spare);
    await expect(second.getByTestId("composer")).toHaveValue("Keep Bravo's draft");
    await first.getByTestId("composer").fill("Keep this unsent");
    await expect
      .poll(async () => (await getDesktopState(first)).composerDraft)
      .toBe("Keep this unsent");
    await status("running", "running");
    await writeFile(journal + "." + b.sessionId, "release", { flag: "wx" });
    await observed("finish", b.sessionId);
    await status("running", "idle");
    await checkThread(second, b, true);
    await writeFile(journal + "." + a.sessionId, "release", { flag: "wx" });
    await observed("finish", a.sessionId);
    await status("idle", "idle");

    async function checkThread(page: Page, target: typeof a, answered: boolean) {
      await waitForSelectedSessionReady(page, target);
      const expected = answered ? [request, "Fixture reply for " + target.sessionId] : [];
      await expect(
        page.locator(
          ".timeline-item--user .message__content, .timeline-item--assistant .message__content",
        ),
      ).toHaveText(expected);
      const transcript = await getSelectedTranscript(page);
      expect(transcript?.sessionId).toBe(target.sessionId);
      expect(
        transcript?.transcript.flatMap((row) => (row.kind === "message" ? [row.text] : [])),
      ).toEqual(expected);
    }
    await expect(first.getByTestId("composer")).toHaveValue("Keep this unsent");
    await expect(second.getByTestId("composer")).toHaveValue("Keep Bravo's draft");
    await checkThread(first, spare, false);
    await selectSession(first, "Alpha");
    await checkThread(first, a, true);
    await selectSession(second, "Unsent");
    await checkThread(second, spare, false);
    await selectSession(second, "Bravo");
    await checkThread(second, b, true);
    await expect(second.getByTestId("composer")).toHaveValue("Keep Bravo's draft");
    await checkThread(first, a, true);
    expect(await events()).toEqual(order);
  } finally {
    await harness.close();
  }
});
