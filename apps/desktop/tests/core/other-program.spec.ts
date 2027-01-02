import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  selectSession,
  stubNextOpenDialog,
  triggerApplicationMenuItem,
  triggerWindowActivation,
  type DesktopHarness,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import { appendMessagesToSessionFile, sessionFilePathFromCatalog } from "../helpers/session-file";
import type { ScriptedChatRequest } from "../helpers/scripted-openai-server";

/**
 * Another program goes on with a thread that is open here. The next message goes on from there and
 * its model knows all of it, or the person is told before anything is sent.
 */

const said = (number: number) => [`Question ${number}`, `Answer to ${number}`];

let app: Awaited<ReturnType<typeof scriptedApp>>;
let harness: DesktopHarness;
let window: Page;
/** What the model was told of the conversation, each time it was asked. */
const told: string[][] = [];
/** While it is there, the model waits with its answer. */
let hold: Promise<void> | undefined;

async function reply({ messages, toolNames }: ScriptedChatRequest) {
  // The app also asks for a title.
  if (toolNames.length === 0) return { text: "Garden" };
  const conversation = messages.filter(({ role }) => role === "user" || role === "assistant");
  told.push(conversation.map(({ content }) => content));
  await hold;
  return { text: `Answer to ${/\d+/.exec(conversation.at(-1)?.content ?? "")?.[0]}` };
}

test.beforeEach(async () => {
  test.setTimeout(120_000);
  told.length = 0;
  hold = undefined;
  app = await scriptedApp("other-program", reply);
  harness = await app.launch();
  window = await harness.firstWindow();
  await createNamedThread(window, "Garden");
  await say(1);
});

test.afterEach(async () => {
  await harness.close();
  await app.server.close();
});

const composer = (page = window) => page.getByTestId("composer");
const banner = () => window.getByTestId("composer-error-banner");

/** All that a person and the model said, as a window shows it. */
const shows = (texts: readonly string[], page = window) =>
  expect(
    page
      .getByTestId("transcript")
      .locator(":is(.timeline-item--user, .timeline-item--assistant) .message__content"),
  ).toHaveText([...texts]);

async function say(number: number) {
  await composer().fill(`Question ${number}`);
  await composer().press("Enter");
  await expect(window.getByTestId("transcript")).toContainText(`Answer to ${number}`);
  await expect(window.getByTestId("send")).toHaveAccessibleName("Send message");
}

async function file() {
  const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
    await getDesktopState(window);
  return sessionFilePathFromCatalog(app.userDataDir, { workspaceId, sessionId });
}

async function another(texts: readonly string[]) {
  await appendMessagesToSessionFile(
    await file(),
    texts.map((text, at) => ({ role: at % 2 === 0 ? "user" : "assistant", text })),
  );
}

test("the next message goes on from what another program added, in every window and after a restart", async () => {
  const opened = harness.electronApp.waitForEvent("window");
  await triggerApplicationMenuItem(harness, "file.new-window");
  const second = await opened;
  await selectSession(second, "Garden");
  await shows(said(1), second);

  // Nobody has looked since, so no window shows it yet.
  await another(said(2));
  await say(3);
  const now = [1, 2, 3].flatMap(said);
  expect(told.at(-1)).toEqual([...said(1), ...said(2), "Question 3"]);
  await shows(now);
  await shows(now, second);

  await harness.close();
  harness = await app.launch();
  window = await harness.firstWindow();
  await selectSession(window, "Garden");
  await shows(now);
  await say(4);
  expect(told.at(-1)).toEqual([...now, "Question 4"]);
});

test("without an answer there, the person is told first and keeps what is in the box", async () => {
  const note = join(app.workspace, "note.png");
  await writeFile(
    note,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
  await stubNextOpenDialog(harness, [note]);
  await window.getByRole("button", { name: "Attach files" }).click();
  await expect(window.locator(".composer-attachment--image")).toHaveCount(1);
  await another(["Question 2"]);

  await composer().fill("Question 3");
  await composer().press("Enter");
  await expect(banner()).toContainText("has no answer yet, so nothing was sent");
  await expect(composer()).toHaveValue("Question 3");
  await expect(window.locator(".composer-attachment--image")).toHaveCount(1);
  await shows([...said(1), "Question 2"]);
  expect(told).toHaveLength(1);

  // The person decides to go on anyway.
  await composer().press("Enter");
  await shows([...said(1), "Question 2", ...said(3)]);
  // This model cannot see, and is told that there was a picture.
  const asked = [...said(1), "Question 2", expect.stringMatching(/^Question 3.*image/)];
  expect(told.at(-1)).toEqual(asked);
  await expect(composer()).toHaveValue("");
  await expect(window.locator(".composer-attachment--image")).toHaveCount(0);
  await expect(banner()).toHaveCount(0);
});

for (const isSeen of [false, true])
  test(`another branch is ${isSeen ? "gone on with once it was shown" : "shown and told before anything is sent"}`, async () => {
    await say(2);
    const path = await file();
    const first = (await readFile(path, "utf8"))
      .split("\n")
      .find((line) => line.includes('"role":"assistant"') && line.includes("Answer to 1"));
    const { id: parentId } = JSON.parse(first!) as { readonly id: string };
    const timestamp = new Date().toISOString();
    const place = { type: "custom", id: "another", parentId, timestamp, customType: "another" };
    await appendFile(path, `${JSON.stringify(place)}\n`);
    await another(["Question there", "Answer there"]);
    const there = [...said(1), "Question there", "Answer there"];

    if (isSeen) {
      await triggerWindowActivation(harness);
      await shows(there);
    } else {
      await composer().fill("Question 3");
      await composer().press("Enter");
      await expect(banner()).toContainText("from an earlier place, so nothing was sent");
      await expect(composer()).toHaveValue("Question 3");
      await shows(there);
    }
    expect(told).toHaveLength(2);
    await say(3);
    expect(told.at(-1)).toEqual([...there, "Question 3"]);
    await shows([...there, ...said(3)]);
  });

test("while another program writes a line, the person is told and nothing is sent", async () => {
  await appendFile(await file(), '{"type":"message","id":"half","par');
  await composer().fill("Question 2");
  await composer().press("Enter");
  await expect(banner()).toContainText("is just writing to this chat");
  await expect(composer()).toHaveValue("Question 2");
  await shows(said(1));
  expect(told).toHaveLength(1);
});

test("what was added while a reply ran here is told, and what waited is sent once", async () => {
  let release = () => undefined as void;
  hold = new Promise((resolve) => (release = resolve));
  await composer().fill("Question 2");
  await composer().press("Enter");
  await expect.poll(() => told.length).toBe(2);
  await another(["Question there", "Answer there"]);
  await composer().fill("Question 3");
  await composer().press("Enter");
  await expect(composer()).toHaveValue("");
  release();
  await shows([1, 2, 3].flatMap(said));
  await expect(window.getByTestId("send")).toHaveAccessibleName("Send message");
  expect(told.at(-1)).toEqual([...said(1), ...said(2), "Question 3"]);

  await say(4);
  await expect(window.getByText("on a branch of its own")).toBeVisible();
  await shows([1, 2, 3, 4].flatMap(said));
  expect(told.at(-1)).toEqual([...[1, 2, 3].flatMap(said), "Question 4"]);
});
