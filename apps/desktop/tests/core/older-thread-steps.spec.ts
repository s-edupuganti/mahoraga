import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  waitForSelectedSessionReady,
  waitForWorkspaceByPath,
  writeProjectExtension,
} from "../helpers/electron-app";
import { sessionFilePathFromCatalog } from "../helpers/session-file";

const SCRIPTED = { api: "older-steps-test", provider: "older-steps-test", model: "scripted" };
const usage = {
  ...{ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

// A model that answers everything, also the request for a summary, with "MODEL RAN".
const extensionSource = `
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

export default function scripted(pi) {
  pi.registerProvider("${SCRIPTED.provider}", {
    baseUrl: "http://127.0.0.1:9/never-contact",
    apiKey: "LOCAL_TEST_CANARY",
    api: "${SCRIPTED.api}",
    models: [{
      id: "${SCRIPTED.model}", name: "Scripted", reasoning: false, input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000, maxTokens: 4096,
    }],
    streamSimple() {
      const message = {
        role: "assistant", content: [{ type: "text", text: "MODEL RAN" }],
        ...${JSON.stringify({ ...SCRIPTED, usage, stopReason: "stop" })}, timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: "stop", message });
      });
      return stream;
    },
  });
}
`;

/** A picture that is known by its width. */
function picture(width: number) {
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  gif.writeUInt16LE(width, 6);
  gif.writeUInt16LE(20, 8);
  return { type: "image", mimeType: "image/gif", data: gif.toString("base64") };
}

/** As an older version saved it: the model used the step's ID again in its second reply. */
async function addStepsWithOneId(file: string) {
  let parentId = (
    JSON.parse((await readFile(file, "utf8")).trim().split("\n").at(-1)!) as { id: string }
  ).id;
  const messages = [
    ["first.gif", 30],
    ["second.gif", 60],
  ].flatMap(([path, width]) => [
    { role: "user", content: `Show ${path}` },
    {
      ...{ role: "assistant", ...SCRIPTED, usage, stopReason: "toolUse" },
      content: [{ type: "toolCall", id: "functions.read:0", name: "read", arguments: { path } }],
    },
    {
      ...{ role: "toolResult", toolCallId: "functions.read:0", toolName: "read", isError: false },
      content: [{ type: "text", text: `Read ${path}` }, picture(width as number)],
    },
  ]);
  const lines = messages.map((message, at) => {
    const timestamp = Date.now() + at;
    const entry = {
      ...{ type: "message", id: `older-${at}`, parentId },
      ...{ timestamp: new Date(timestamp).toISOString(), message: { ...message, timestamp } },
    };
    parentId = entry.id;
    return JSON.stringify(entry);
  });
  await appendFile(file, `${lines.join("\n")}\n`);
}

test("in an older thread, each of two steps with one ID unfolds alone and keeps its picture", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("older-thread-steps");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: SCRIPTED.provider,
      defaultModel: SCRIPTED.model,
      enabledModels: [`${SCRIPTED.provider}/${SCRIPTED.model}`],
      packages: [],
      cacheWarming: "off",
      // Pi counts 1,200 for a picture, so a summary leaves the second step and takes the first.
      compaction: { enabled: false, keepRecentTokens: 1_300 },
    }),
  );
  await writeProjectExtension(workspacePath, "scripted.ts", extensionSource);
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspacePath],
      scrubProviderEnv: true,
      testMode: "background",
    });

  const firstRun = await launch();
  let file: string;
  try {
    const window = await firstRun.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Older thread");
    const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
      await getDesktopState(window);
    await waitForSelectedSessionReady(window, { workspaceId, sessionId });
    file = await sessionFilePathFromCatalog(userDataDir, { workspaceId, sessionId });
  } finally {
    await firstRun.close();
  }
  await addStepsWithOneId(file);

  const run = await launch();
  try {
    const window = await run.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await selectSession(window, "Older thread");
    const steps = window.getByTestId("transcript").locator(".timeline-tool");
    const unfolded = () =>
      steps
        .locator(".timeline-tool__header")
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("aria-expanded")));
    const pictures = () =>
      steps
        .locator(".timeline-tool__image img")
        .evaluateAll((images) => images.map((image) => (image as HTMLImageElement).naturalWidth));
    await expect.poll(pictures).toEqual([30, 60]);

    await steps.nth(1).locator(".timeline-tool__header").click();
    await expect.poll(unfolded).toEqual(["false", "true"]);

    const composer = window.getByTestId("composer");
    await composer.fill("/compact");
    await composer.press("Enter");
    await expect(steps).toHaveCount(1);
    await expect(steps).toContainText("second.gif");
    await expect.poll(pictures).toEqual([60]);
    await expect.poll(unfolded).toEqual(["true"]);
  } finally {
    await run.close();
  }
});
