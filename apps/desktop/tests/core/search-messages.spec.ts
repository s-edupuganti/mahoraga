import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { desktopIpc, type ThreadSearchAnswer } from "../../contracts/ipc";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  installIpcInvokeControl,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  readIpcInvokeControl,
  seedAgentDir,
  selectSession,
  setIpcInvokeControl,
  waitForSessionByTitle,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import { appendMessagesToSessionFile, sessionFilePathFromCatalog } from "../helpers/session-file";

const palette = (window: Page) => window.getByTestId("command-palette");
const field = (window: Page) => window.getByTestId("command-palette-input");
const note = (window: Page) => window.getByTestId("command-palette-note");
const messages = (window: Page) =>
  palette(window).getByRole("group", { name: "Messages" }).getByRole("option");
const filter = (window: Page, name: string) => palette(window).getByRole("tab", { name });
const find = (window: Page) => window.getByTestId("thread-search-bar").getByRole("textbox");
const count = (window: Page) => window.locator(".thread-search-bar__count");
const active = (window: Page) => window.locator("mark.thread-find-active");

async function searchFor(window: Page, words: string) {
  if ((await palette(window).count()) === 0) await window.keyboard.press(desktopShortcut("K"));
  await field(window).fill(words);
}

/** What is marked as the place, which has to be in view. */
async function isAt(window: Page, words: string, place: string, message: string) {
  await expect(palette(window)).toHaveCount(0);
  await expect(find(window)).toHaveValue(words);
  await expect(find(window)).toBeFocused();
  await expect(count(window)).toHaveText(place);
  await expect
    .poll(async () => (await active(window).allTextContents()).join(""))
    .toMatch(new RegExp(words.replaceAll(" ", "\\s"), "i"));
  await expect(active(window).first()).toBeInViewport({ ratio: 1 });
  await expect(window.locator("[data-message-id]", { has: active(window) })).toContainText(message);
}

test("finds what people and agents said in every thread, and opens it there", async () => {
  test.setTimeout(150_000);
  const app = await scriptedApp("search-messages", ({ messages, toolNames }) => {
    // The app also asks for a title.
    if (toolNames.length === 0) return { text: "A talk" };
    const last = messages.at(-1);
    if (last?.role === "tool") return { text: "Done. Nothing was lost." };
    if (last?.content.includes("roses"))
      return { text: "Roses sleep.\n\nThe **yellow** roses need *water* in March. Not before." };
    if (last?.content.includes("look"))
      return { tool: "bash", args: { command: "echo crocodile" } };
    return { text: "I have no idea." };
  });
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    const title = window.locator(".chat-header__title");
    const say = async (text: string, answer: string) => {
      await window.getByTestId("composer").fill(text);
      await window.getByTestId("composer").press("Enter");
      await expect(window.getByTestId("transcript")).toContainText(answer);
      await expect(window.getByTestId("send")).toHaveAccessibleName("Send message");
    };
    await createNamedThread(window, "Garden");
    await say("When do my roses need a drink?", "Not before.");
    await createNamedThread(window, "Kitchen");
    await say("What do I cook on Sunday?", "I have no idea.");
    await say("Take a look for me", "Nothing was lost.");

    // Words of an answer, also where a bold one is among them. They are in no title.
    await searchFor(window, "yellow roses need");
    await expect(messages(window)).toHaveCount(1);
    await expect(palette(window).getByRole("option")).toHaveCount(1);
    await expect(messages(window)).toHaveAccessibleName(
      /^Garden\s*search-messages · now\s*The yellow roses need water in March\.$/,
    );
    await expect(messages(window).locator("mark")).toHaveText("yellow roses need");
    await expect(note(window)).toHaveText("1 thread has a message with these words.");
    await window.keyboard.press("Enter");
    await expect(title).toHaveText("Garden");
    await isAt(window, "yellow roses need", "1 / 1", "Not before.");

    // Another thread has nothing to do with these words.
    await selectSession(window, "Kitchen");
    await expect(find(window)).toHaveCount(0);

    // What the person said, in the thread that is open, with a title found as well.
    await searchFor(window, "cook on sun");
    await expect(messages(window)).toHaveText([/What do I cook on Sunday\?/]);
    await messages(window).click();
    await isAt(window, "cook on sun", "1 / 1", "What do I cook");

    // What a step printed is not searched.
    await searchFor(window, "crocodile");
    await expect(window.getByTestId("command-palette-empty")).toHaveText("No matches.");
    await expect(note(window)).toBeEmpty();

    // An archived thread says so, whether its title or its words are found. It stays archived.
    await window.keyboard.press("Escape");
    const workspaceId = (await getDesktopState(window)).selectedWorkspaceId!;
    const garden = await waitForSessionByTitle(window, workspaceId, "Garden");
    await window.evaluate((target) => globalThis.window.piApp!.archiveSession(target), {
      workspaceId,
      sessionId: garden.id,
    });
    await expect(window.locator(".session-row").filter({ hasText: "Garden" })).toHaveCount(0);
    await searchFor(window, "garden");
    await expect(
      palette(window).getByRole("group", { name: "Chats" }).getByRole("option"),
    ).toHaveText([/Garden.*Archived$/]);
    await searchFor(window, "in march");
    await expect(messages(window)).toHaveText([/Garden.*in March\..*Archived$/]);
    await window.keyboard.press("Enter");
    await isAt(window, "in march", "1 / 1", "Not before.");
    const workspaces = (await getDesktopState(window)).workspaces;
    expect(workspaces[0]?.sessions.find(({ id }) => id === garden.id)?.archivedAt).toBeTruthy();

    // No file of the app has the words of a search, only the threads have what was said.
    await searchFor(window, "zanzibar");
    await expect(window.getByTestId("command-palette-empty")).toBeVisible();
    await harness.close();
    const agentDir = join(app.userDataDir, "agent");
    for (const entry of await readdir(app.userDataDir, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (!entry.isFile() || path.startsWith(agentDir)) continue;
      expect((await readFile(path, "latin1")).toLowerCase(), path).not.toContain("zanzibar");
    }
  } finally {
    await harness.close();
    await app.server.close();
  }
});

/** The app with threads whose files were made before it started. */
async function seededApp(said: Readonly<Record<string, readonly string[]>>) {
  const userDataDir = await makeUserDataDir();
  const workspace = await makeWorkspace("search-seeded");
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir);
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      testMode: "background",
    });
  const first = await launch();
  const window = await first.firstWindow();
  const files: Record<string, string> = {};
  for (const title of Object.keys(said)) {
    await createNamedThread(window, title);
    const workspaceId = (await getDesktopState(window)).selectedWorkspaceId!;
    const { id } = await waitForSessionByTitle(window, workspaceId, title);
    files[title] = await sessionFilePathFromCatalog(userDataDir, { workspaceId, sessionId: id });
  }
  await first.close();
  for (const [title, texts] of Object.entries(said)) {
    await appendMessagesToSessionFile(
      files[title]!,
      texts.map((text, at) => ({ role: at % 2 ? "assistant" : "user", text }) as const),
    );
  }
  return { launch, files };
}

test("opens a long thread at the newest place, and the others are one key away", async () => {
  test.setTimeout(150_000);
  const long = Array.from({ length: 240 }, (_, at) =>
    at === 10 || at === 120
      ? `${"A line before it.\n\n".repeat(30)}Here the *pelican* ${at} lands.\n\n- and\n- rests`
      : `Message ${at}. ${"It says a little more. ".repeat(at % 9)}`,
  );
  const app = await seededApp({ Short: ["Hello", "Hi"], Long: long });
  const harness = await app.launch();
  try {
    const window = await harness.firstWindow();
    await selectSession(window, "Short");
    await searchFor(window, "pelican");
    await expect(messages(window)).toHaveText([/Long.*Here the pelican 120 lands\./]);
    await window.keyboard.press("Enter");
    await isAt(window, "pelican", "2 / 2", "pelican 120 lands");
    await window.keyboard.press("Enter");
    await isAt(window, "pelican", "1 / 2", "pelican 10 lands");
    await window.keyboard.press("Shift+Enter");
    await isAt(window, "pelican", "2 / 2", "pelican 120 lands");

    // Closing it leaves the text as it was, and the thread where it is.
    await window.keyboard.press("Escape");
    await expect(find(window)).toHaveCount(0);
    await expect(window.locator("mark")).toHaveCount(0);
    const place = window.getByText("Here the pelican 120 lands.", { exact: true });
    await expect(place).toBeInViewport();

    // What another program adds to a thread is found too.
    await appendMessagesToSessionFile(app.files.Short!, [
      { role: "user", text: "Is there a pelican?" },
    ]);
    await searchFor(window, "pelican");
    await expect(messages(window)).toHaveCount(2);
  } finally {
    await harness.close();
  }
});

test("titles answer at once, the messages follow, and Enter waits for them", async () => {
  test.setTimeout(120_000);
  const app = await seededApp({ Pelican: ["Hello", "Hi"], Boat: ["A pelican", "No"] });
  const harness = await app.launch();
  try {
    const window = await harness.firstWindow();
    await selectSession(window, "Pelican");
    const workspaceId = (await getDesktopState(window)).selectedWorkspaceId!;
    const boat = await waitForSessionByTitle(window, workspaceId, "Boat");
    const answer = (more: Partial<ThreadSearchAnswer>): ThreadSearchAnswer => ({
      hits: [],
      done: false,
      unreadable: 0,
      ...more,
    });
    await installIpcInvokeControl(harness, desktopIpc.searchThreads, {
      mode: "replace",
      replacement: answer({}),
    });
    await searchFor(window, "pelican");
    const titles = palette(window).getByRole("group", { name: "Chats" }).getByRole("option");
    await expect(titles).toHaveText([/Pelican/]);
    await expect(note(window)).toHaveText("Searching messages…");
    await expect(note(window)).toHaveAttribute("role", "status");

    // With nothing to open yet, Enter waits. Writing on takes it back.
    await searchFor(window, "xy pelican");
    await expect(palette(window).getByRole("option")).toHaveCount(0);
    await window.keyboard.press("Enter");
    await field(window).press("s");
    await expect(field(window)).toHaveValue("xy pelicans");
    const hits: ThreadSearchAnswer["hits"] = [
      {
        workspaceId,
        sessionId: boat.id,
        messageId: "gone",
        createdAt: new Date().toISOString(),
        excerpt: ["A ", "pelican", ""],
      },
    ];
    await setIpcInvokeControl(harness, desktopIpc.searchThreads, { replacement: answer({ hits }) });
    await expect(messages(window)).toHaveText([/Boat/]);
    await expect(note(window)).toHaveText("Searching messages…");
    await setIpcInvokeControl(harness, desktopIpc.searchThreads, { replacement: answer({}) });
    await searchFor(window, "xz pelican");
    await expect(palette(window).getByRole("option")).toHaveCount(0);
    await window.keyboard.press("Enter");
    await setIpcInvokeControl(harness, desktopIpc.searchThreads, { replacement: answer({ hits }) });
    await expect(window.locator(".chat-header__title")).toHaveText("Boat");

    // Once the search is closed nobody asks on.
    await expect(palette(window)).toHaveCount(0);
    const asked = async () =>
      (await readIpcInvokeControl(harness, desktopIpc.searchThreads)).invokeCount;
    await expect
      .poll(async () => {
        const before = await asked();
        await window.waitForTimeout(150);
        return (await asked()) - before;
      })
      .toBe(0);

    // What could not be searched is said, not left out.
    await setIpcInvokeControl(harness, desktopIpc.searchThreads, {
      replacement: answer({ done: true, unreadable: 2 }),
    });
    await searchFor(window, "xyz");
    await expect(note(window)).toHaveText(
      "2 threads could not be read, so their messages were not searched.",
    );
    await setIpcInvokeControl(harness, desktopIpc.searchThreads, { mode: "reject" });
    await searchFor(window, "xyzz");
    await expect(note(window)).toHaveText("The messages could not be searched.");
  } finally {
    await harness.close();
  }
});

test("more messages than fit are a filter of their own, for the keyboard too", async () => {
  test.setTimeout(150_000);
  const app = await seededApp(
    Object.fromEntries(
      Array.from({ length: 10 }, (_, at) => [`Thread ${at}`, ["Wo ist es?", `鹈鹕在第${at}天。`]]),
    ),
  );
  const harness = await app.launch();
  try {
    const window = await harness.firstWindow();
    // One Chinese sign can be a word. One Latin letter is everywhere.
    await searchFor(window, "鹕");
    await expect(messages(window)).toHaveCount(9);
    await expect(messages(window).first()).toContainText("鹈鹕在第9天。");
    await expect(messages(window).last()).toHaveText("Show all messages with these words");
    await window.keyboard.press("ArrowUp");
    await expect(messages(window).last()).toHaveAttribute("aria-selected", "true");
    await window.keyboard.press("Enter");
    await expect(filter(window, "Messages")).toHaveAttribute("aria-selected", "true");
    await expect(field(window)).toBeFocused();
    await expect(messages(window)).toHaveCount(10);
    await expect(palette(window).getByRole("option")).toHaveCount(10);
    await field(window).fill("");
    await expect(window.getByTestId("command-palette-empty")).toHaveText(
      "Type words that you or the agent wrote.",
    );
    await field(window).fill("i");
    await expect(window.getByTestId("command-palette-empty")).toHaveText("No matches.");
  } finally {
    await harness.close();
  }
});
