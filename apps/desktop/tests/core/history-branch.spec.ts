import { appendFile, readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  emitTestSessionEvent,
  getDesktopState,
  getSelectedTranscript,
  selectSession,
  triggerApplicationMenuItem,
  type DesktopHarness,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import { appendMessagesToSessionFile, sessionFilePathFromCatalog } from "../helpers/session-file";
import type { ScriptedChatRequest } from "../helpers/scripted-openai-server";

/**
 * The history window puts a thread back to an earlier place. From then on the window shows exactly
 * what the model knows, and the other branch can still be reached. The window opens where the thread
 * is now, and choosing nothing there changes nothing.
 */

const said = (number: number) => [`Question ${number}`, `Answer to ${number}`];
const upTo = (number: number) => Array.from({ length: number }, (_, at) => said(at + 1)).flat();

let app: Awaited<ReturnType<typeof scriptedApp>>;
let harness: DesktopHarness;
let window: Page;
/** What the model was told of the conversation, each time it was asked. */
const told: string[][] = [];

function reply({ messages, toolNames }: ScriptedChatRequest) {
  // The app also asks for a title.
  if (toolNames.length === 0) return { text: "Garden" };
  const conversation = messages.filter(({ role }) => role === "user" || role === "assistant");
  told.push(conversation.map(({ content }) => content));
  const number = /\d+/.exec(conversation.at(-1)?.content ?? "")?.[0];
  return { text: number === undefined ? "" : `Answer to ${number}` };
}

test.beforeEach(async () => {
  test.setTimeout(120_000);
  told.length = 0;
  app = await scriptedApp("history-branch", reply);
  harness = await app.launch();
  window = await harness.firstWindow();
  await createNamedThread(window, "Garden");
  for (const number of [1, 2, 3]) await say(number);
});

test.afterEach(async () => {
  await harness.close();
  await app.server.close();
});

const composer = () => window.getByTestId("composer");
const historyWindow = () => window.getByTestId("tree-modal");
const rows = () => historyWindow().locator(".tree-row__content");
const chosen = () => historyWindow().locator("[data-tree-selected='true']");
const button = (name: string) => historyWindow().getByRole("button", { name });
const transcript = (page = window) => page.getByTestId("transcript");

/** All that a person and the model said, as a window shows it. */
const shows = (texts: readonly string[], page = window) =>
  expect(
    transcript(page).locator(
      ":is(.timeline-item--user, .timeline-item--assistant) .message__content",
    ),
  ).toHaveText([...texts]);

async function say(number: number) {
  await composer().fill(`Question ${number}`);
  await composer().press("Enter");
  await expect(transcript()).toContainText(`Answer to ${number}`);
  await expect(window.getByTestId("send")).toHaveAccessibleName("Send message");
}

async function openHistory() {
  await composer().fill("/tree");
  await composer().press("Enter");
  await expect(window.getByTestId("tree-modal-list")).toBeVisible();
}

async function switchTo(text: string) {
  await openHistory();
  await rows().filter({ hasText: text }).click();
  await button("Continue").click();
  await button("Switch branch").click();
  await expect(historyWindow()).toHaveCount(0);
}

async function restart() {
  await harness.close();
  harness = await app.launch();
  window = await harness.firstWindow();
  await selectSession(window, "Garden");
}

test("after a switch, both windows show what the model knows: then, later and after a restart", async () => {
  const opened = harness.electronApp.waitForEvent("window");
  await triggerApplicationMenuItem(harness, "file.new-window");
  const second = await opened;
  await selectSession(second, "Garden");
  await shows(upTo(3), second);

  await switchTo("Answer to 1");
  await shows(upTo(1));
  await shows(upTo(1), second);
  await say(4);
  expect(told.at(-1)).toEqual([...upTo(1), "Question 4"]);
  const now = [...upTo(1), ...said(4)];
  await shows(now);
  await shows(now, second);

  await createNamedThread(window, "Another");
  await selectSession(window, "Garden");
  await shows(now);
  await restart();
  await shows(now);

  // The other branch is not lost, and where the thread was put counts without a word said there.
  await switchTo("Answer to 3");
  await shows(upTo(3));
  await restart();
  await shows(upTo(3));
  await say(5);
  expect(told.at(-1)).toEqual([...upTo(3), "Question 5"]);
  await shows([...upTo(3), ...said(5)]);
});

test("a fork right after a switch has what was said up to there", async () => {
  await switchTo("Answer to 2");
  await shows(upTo(2));
  await fork("Answer to 2");
  await shows(upTo(2));
  await say(6);
  expect(told.at(-1)).toEqual([...upTo(2), "Question 6"]);
});

test("a message on the new branch can be forked from", async () => {
  await switchTo("Answer to 1");
  await say(4);
  await fork("Answer to 4");
  await shows([...upTo(1), ...said(4)]);
  await say(6);
  expect(told.at(-1)).toEqual([...upTo(1), ...said(4), "Question 6"]);
});

const forkWindow = () => window.getByTestId("fork-modal");

async function pressFork(text: string) {
  const answer = transcript().locator(".timeline-item--assistant", { hasText: text });
  await answer.hover();
  await answer.getByTestId("fork-from-message").click();
}

async function fork(text: string) {
  await pressFork(text);
  await window.getByTestId("fork-modal-confirm").click();
  await expect(forkWindow()).toHaveCount(0);
}

async function selected() {
  const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
    await getDesktopState(window);
  return { workspaceId, sessionId };
}

const threads = async () =>
  (await getDesktopState(window)).workspaces.flatMap(({ sessions }) => sessions).length;

/** Another program goes back to an answer in the open thread, and goes on from there. */
async function anotherGoesOn(from: string, texts: readonly [string, string]) {
  const file = await sessionFilePathFromCatalog(app.userDataDir, await selected());
  const lines = (await readFile(file, "utf8")).split("\n");
  const line = lines.find((each) => each.includes(`"role":"assistant"`) && each.includes(from));
  const { id: parentId } = JSON.parse(line!) as { readonly id: string };
  const timestamp = new Date().toISOString();
  const place = { type: "custom", id: "another", parentId, timestamp, customType: "another" };
  await appendFile(file, `${JSON.stringify(place)}\n`);
  await appendMessagesToSessionFile(file, [
    { role: "user", text: texts[0] },
    { role: "assistant", text: texts[1] },
  ]);
}

test("a fork is of the answer that was chosen, not of what another program put in its place", async () => {
  const before = await selected();
  await pressFork("Answer to 2");
  const other = ["Question 2, otherwise", "Another answer to 2"] as const;
  await anotherGoesOn("Answer to 1", other);
  await window.getByTestId("fork-modal-confirm").click();
  await expect(forkWindow()).toHaveCount(0);
  await expect(window.getByText("Nothing was forked, because this chat has changed")).toBeVisible();
  // The chat as it is now, to choose from again. The very same place has the other answer.
  const now = [...upTo(1), ...other];
  await shows(now);
  expect(await selected()).toEqual(before);
  expect(await threads()).toBe(1);

  await fork("Another answer to 2");
  await expect.poll(threads).toBe(2);
  await shows(now);
});

test("an answer that both branches have is forked, whatever came after it", async () => {
  await pressFork("Answer to 1");
  await anotherGoesOn("Answer to 1", ["Question 2, otherwise", "Another answer to 2"]);
  await window.getByTestId("fork-modal-confirm").click();
  await expect.poll(threads).toBe(2);
  await shows(upTo(1));
});

test("an answer whose place in the saved chat is not known is not forked", async () => {
  const { workspaceId, sessionId } = await selected();
  await emitTestSessionEvent(harness, {
    type: "assistantDelta",
    sessionRef: { workspaceId, sessionId },
    timestamp: new Date().toISOString(),
    text: "Nobody saved this",
  });
  await expect
    .poll(async () => JSON.stringify(await getSelectedTranscript(window)))
    .toContain("Nobody saved this");
  await pressFork("Nobody saved this");
  await expect(window.getByTestId("extension-notice")).toContainText("Nothing was forked");
  await expect(forkWindow()).toHaveCount(0);
  expect(await threads()).toBe(1);
});

test("the fork window belongs to the thread it was opened in", async () => {
  const garden = await selected();
  await fork("Answer to 2");
  await expect.poll(threads).toBe(2);
  // Both threads have this answer, under the same ID.
  await pressFork("Answer to 1");
  await expect(forkWindow()).toBeVisible();
  await window.evaluate((target) => globalThis.window.piApp!.selectSession(target), garden);
  await shows(upTo(3));
  await expect(forkWindow()).toHaveCount(0);
});

test("the history window opens where the thread is, and choosing nothing changes nothing", async () => {
  const isAt = async (text: string) => {
    await openHistory();
    await expect(chosen()).toContainText(`${text}  ← current`);
    await expect(chosen()).toHaveCount(1);
    await expect(button("Already here")).toBeDisabled();
    await window.getByTestId("tree-modal-search").press("Enter");
    await expect(button("Already here")).toBeVisible();
  };
  await isAt("assistant: Answer to 3");

  // What is searched for is chosen, not the start of the thread, which leads there.
  const search = window.getByTestId("tree-modal-search");
  await search.fill("answer to 2");
  await expect(rows().first()).not.toContainText("Answer to 2");
  await expect(chosen()).toContainText("assistant: Answer to 2");
  await search.fill("");
  await expect(chosen()).toContainText("Answer to 3");
  await button("Cancel").click();
  await shows(upTo(3));

  await restart();
  await isAt("assistant: Answer to 3");
  await button("Cancel").click();
  await switchTo("Answer to 1");
  await isAt("assistant: Answer to 1");
  await expect(rows().filter({ hasText: "Answer to 3" })).toBeVisible();
  await button("Cancel").click();
  await say(4);
  expect(told.at(-1)).toEqual([...upTo(1), "Question 4"]);
  await isAt("assistant: Answer to 4");
});

test("a search chooses what matches, not the way there, unless a row is pressed after it", async () => {
  await switchTo("Answer to 1");
  await openHistory();
  const search = window.getByTestId("tree-modal-search");
  // The way there begins where the thread is now, and that stays in view.
  await search.fill("answer to 3");
  await expect(rows().filter({ hasText: "← current" })).toBeVisible();
  await expect(chosen()).toContainText("assistant: Answer to 3");
  await expect(button("Continue")).toBeEnabled();

  await rows().filter({ hasText: "Question 2" }).click();
  await expect(chosen()).toContainText("user: Question 2");
  await search.fill("answer to 2");
  await expect(rows().filter({ hasText: "Question 2" })).toBeVisible();
  await expect(chosen()).toContainText("assistant: Answer to 2");
  await search.press("Enter");
  await button("Switch branch").click();
  await expect(historyWindow()).toHaveCount(0);
  await shows(upTo(2));
});

test("an answer without a word is where the thread is, and its question can be asked anew", async () => {
  await composer().fill("No number");
  await composer().press("Enter");
  await expect.poll(() => told.at(-1)?.at(-1)).toBe("No number");
  await expect(window.getByTestId("send")).toHaveAccessibleName("Send message");
  await openHistory();
  await expect(chosen()).toContainText("assistant: (no content)  ← current");
  await rows().filter({ hasText: "No number" }).click();
  await button("Continue").click();
  await button("Switch branch").click();
  await expect(historyWindow()).toHaveCount(0);
  await shows(upTo(3));
  await expect(composer()).toHaveValue("No number");
});

test("back at the very start, the model knows nothing and the rest can still be reached", async () => {
  await switchTo("user: Question 1");
  await shows([]);
  await expect(composer()).toHaveValue("Question 1");
  await openHistory();
  await expect(chosen()).toContainText("[system]  ← current");
  await expect(button("Already here")).toBeDisabled();
  await expect(rows().filter({ hasText: "Answer to 3" })).toBeVisible();
  await button("Cancel").click();
  await say(7);
  expect(told.at(-1)).toEqual(["Question 7"]);
  await shows(said(7));
  await restart();
  await shows(said(7));
});
