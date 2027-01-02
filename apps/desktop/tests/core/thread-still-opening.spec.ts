import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  type DesktopHarness,
  createNamedThread,
  getDesktopState,
  pasteTinyPng,
  selectSession,
  triggerWindowActivation,
  writeProjectExtension,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import { appendMessagesToSessionFile, sessionFilePathFromCatalog } from "../helpers/session-file";

const SLOW = "Opens slowly";
const OTHER = "Another thread";

/** Opening the thread with "First" goes on while there is `hold.txt`: as it loads, or right after. */
const slow = (moment: "loading" | "starting") => `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const cwd = process.env.TEST_FOLDER;
const wait = async () => {
  if (!existsSync(join(cwd, "hold.txt"))) return;
  writeFileSync(join(cwd, "opening.txt"), "");
  while (existsSync(join(cwd, "hold.txt"))) await new Promise((done) => setTimeout(done, 20));
  writeFileSync(join(cwd, "opened.txt"), "");
};
export default async function slow(pi) {
  ${moment === "loading" ? "await wait();" : 'pi.on("session_start", (_event, { sessionManager }) => JSON.stringify(sessionManager.getEntries()).includes("First") ? wait() : undefined);'}
}
`;

/**
 * The app after a restart, with a thread in view that is still opening. It was in view before the
 * restart too, and has a picture in its box. Or it is clicked now.
 */
async function opening(moment: "loading" | "starting", how: "shown" | "clicked") {
  const asked = () => server.requests.filter(({ toolNames }) => toolNames.includes("bash")).length;
  const { launch, server, workspace, userDataDir } = await scriptedApp(
    "still-opening",
    ({ toolNames }) =>
      toolNames.includes("bash") ? { text: `Answer ${asked()}.` } : { text: "Title" },
  );
  const file = (name: string) => join(workspace, name);
  const start = () => launch(undefined, { TEST_FOLDER: workspace });
  await writeProjectExtension(workspace, "slow.ts", slow(moment));
  let app = await start();
  let window = await app.firstWindow();
  const box = () => window.getByTestId("composer");
  const send = async (text: string) => {
    await box().fill(text);
    await box().press("Enter");
  };
  const transcript = () => window.getByTestId("transcript");
  await createNamedThread(window, OTHER);
  await createNamedThread(window, SLOW);
  await send("First");
  await expect(transcript()).toContainText("Answer 1.");
  await expect(window.getByTestId("stop")).toHaveCount(0);
  if (how === "clicked") await selectSession(window, OTHER);
  else await pasteTinyPng(window, "sent.png", "composer");
  const pictures = how === "clicked" ? 0 : 1;
  await expect(window.locator(".composer-attachment")).toHaveCount(pictures);
  await app.close();
  if (how === "shown") await writeFile(file("hold.txt"), "");
  app = await start();
  window = await app.firstWindow();
  await expect(box()).toBeVisible();
  await writeFile(file("hold.txt"), "");
  await selectSession(window, SLOW);
  await expect.poll(() => existsSync(file("opening.txt"))).toBe(true);
  await expect(transcript()).toContainText("Answer 1.");
  await expect(window.locator(".composer-attachment")).toHaveCount(pictures);
  return {
    app: () => app,
    userDataDir,
    pictures,
    asked,
    send,
    box,
    transcript,
    window: () => window,
    isOpening: () => !existsSync(file("opened.txt")),
    finish: async () => {
      await rm(file("hold.txt"));
      await expect.poll(() => existsSync(file("opened.txt"))).toBe(true);
    },
    restart: async () => {
      await app.close();
      app = await start();
      window = await app.firstWindow();
      await selectSession(window, SLOW);
    },
    /** All that was said, each once, and no line about the opening between it. */
    shows: async (...said: readonly string[]) => {
      await expect(
        transcript().locator(".timeline-item--user, .timeline-item--assistant"),
      ).toHaveText(said.map((text) => new RegExp(text)));
      await expect(transcript()).not.toContainText("Resumed session");
      await expect(transcript()).not.toContainText("Completed");
    },
    close: async () => {
      await rm(file("hold.txt"), { force: true });
      await app.close();
      await server.close();
    },
  };
}

const ALL = ["First", "Answer 1", "Second", "Answer 2"];

for (const how of ["clicked", "shown"] as const)
  test(`an answer shows while its thread is still opening${how === "shown" ? ", also after going to another thread and back" : ""}`, async () => {
    const thread = await opening("starting", how);
    try {
      if (how === "shown") {
        await selectSession(thread.window(), OTHER);
        await selectSession(thread.window(), SLOW);
      }
      await thread.send("Second");
      await thread.shows(...ALL);
      await expect(thread.window().getByTestId("stop")).toHaveCount(0);
      expect(thread.isOpening()).toBe(true);
      await expect(thread.window().locator(".composer-attachment")).toHaveCount(0);

      // What comes next is a message of its own, without the picture of the one before.
      await thread.box().fill("Draft");
      await thread.finish();
      await selectSession(thread.window(), OTHER);
      await selectSession(thread.window(), SLOW);
      await thread.shows(...ALL);
      await expect(thread.box()).toHaveValue("Draft");
      await expect(thread.window().getByTestId("stop")).toHaveCount(0);

      await thread.restart();
      await thread.shows(...ALL);
      const sent = thread.transcript().locator(".timeline-item--user").last();
      await expect(sent.locator(".timeline-item__attachment")).toHaveCount(thread.pictures);
      await expect(thread.window().locator(".composer-attachment")).toHaveCount(0);
      expect(thread.asked()).toBe(2);
    } finally {
      await thread.close();
    }
  });

test("a message stands in a thread whose extensions are still loading, and is answered once", async () => {
  const thread = await opening("loading", "clicked");
  try {
    await thread.send("Second");
    await thread.shows("First", "Answer 1", "Second");
    await expect(thread.box()).toHaveValue("");
    expect(thread.isOpening()).toBe(true);
    expect(thread.asked()).toBe(1);
    // It waits for the first one, and then for its turn.
    await thread.send("Third");
    await thread.finish();
    const all = [...ALL, "Third", "Answer 3"];
    await thread.shows(...all);
    await thread.restart();
    await thread.shows(...all);
    expect(thread.asked()).toBe(3);
  } finally {
    await thread.close();
  }
});

// Focus waits for the click to finish. Slow the save of the now empty box so that the
// refresh has time to finish before the message reaches the model.
function holdBoxSave({ electronApp }: DesktopHarness, userDataDir: string) {
  return electronApp.evaluateHandle(
    (_, directory) => {
      const { promises } = process.getBuiltinModule("node:fs");
      const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
      const { dirname } = process.getBuiltinModule("node:path");
      const { open } = promises;
      let release = () => {};
      const wait = new Promise<void>((resolve) => (release = resolve));
      const save = { reached: false, release };
      promises.open = async (path, ...how) => {
        if (dirname(String(path)) === directory) {
          promises.open = open;
          syncBuiltinESMExports();
          save.reached = true;
          await wait;
        }
        return open(path, ...how);
      };
      syncBuiltinESMExports();
      return save;
    },
    join(userDataDir, "attachments"),
  );
}

test("returning focus shows new rows from disk and keeps a message waiting for the thread to open", async () => {
  const thread = await opening("loading", "clicked");
  try {
    await thread.send("Second");
    await thread.shows("First", "Answer 1", "Second");
    const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(thread.window());
    const path = await sessionFilePathFromCatalog(thread.userDataDir, {
      workspaceId: selectedWorkspaceId,
      sessionId: selectedSessionId,
    });
    await appendMessagesToSessionFile(path, [
      { role: "user", text: "From outside" },
      { role: "assistant", text: "Outside reply" },
    ]);
    const waiting = ["First", "Answer 1", "From outside", "Outside reply", "Second"];
    const save = await holdBoxSave(thread.app(), thread.userDataDir);
    try {
      await triggerWindowActivation(thread.app());
      expect(thread.isOpening()).toBe(true);
      await thread.finish();
      await expect.poll(() => save.evaluate((held) => held.reached)).toBe(true);
      // The other writer's rows prove the refresh ran. Our message must still follow them.
      await thread.shows(...waiting);
      expect(thread.asked()).toBe(1);
    } finally {
      await save.evaluate((held) => held.release());
    }
    await thread.shows(...waiting, "Answer 2");
    await thread.restart();
    await thread.shows(...waiting, "Answer 2");
    expect(thread.asked()).toBe(2);
  } finally {
    await thread.close();
  }
});
