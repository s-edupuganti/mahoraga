import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  chooseReviewScope,
  commitAllInGitRepo,
  createNamedThread,
  desktopShortcut,
  initGitRepo,
  makeGitWorkspace,
  reviewScopeButton,
  selectSidePanel,
  type ReviewScopeLabel,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import type { ScriptedChatRequest, ScriptedReply } from "../helpers/scripted-openai-server";

const ONLY_WITH_GIT =
  "Changes can be compared only in a folder with Git. This folder is without Git.";
/** What git writes itself, in any of its moods. */
const WORDS_OF_GIT = /fatal|not a git repository|error:|index\.lock/i;

/** What the agent does for each message, one step at a time, and then it says "Done". */
function agent(steps: Readonly<Record<string, readonly ScriptedReply[]>>) {
  return ({ messages, toolNames }: ScriptedChatRequest): ScriptedReply => {
    if (!toolNames.includes("write")) return { text: "A title" };
    const at = messages.map(({ role }) => role).lastIndexOf("user");
    const ask = messages[at]?.content ?? "";
    const taken = messages.slice(at).filter(({ role }) => role === "tool").length;
    const plan = Object.entries(steps).find(([words]) => ask.includes(words))?.[1] ?? [];
    return plan[taken] ?? { text: `Done: ${ask}` };
  };
}

const write = (path: string, content = "one\n"): ScriptedReply => ({
  tool: "write",
  args: { path, content },
});

async function ask(window: Page, words: string): Promise<void> {
  await window.getByTestId("composer").fill(words);
  await window.getByTestId("composer").press("Enter");
  await expect(window.getByTestId("transcript")).toContainText(`Done: ${words}`);
  await expect(window.getByTestId("send")).not.toHaveAttribute("aria-label", "Stop run");
}

const tools = (window: Page) => window.getByRole("tablist", { name: "Workspace tools" });
const review = (window: Page) => window.getByRole("region", { name: "Review", exact: true });

test("the side panel opens with Files in a folder without Git, and Review says why", async () => {
  test.setTimeout(90_000);
  const { launch, server, workspace } = await scriptedApp("without-git", agent({}));
  const harness = await launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Holiday plans");
    await window.getByTestId("toggle-side-panel").click();
    await expect(tools(window).getByRole("tab")).toHaveText(["Files", "Review"]);
    await expect(tools(window).getByRole("tab", { name: "Files" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(window.getByTestId("file-workbench-tree")).toContainText("README.md");

    await tools(window).getByRole("tab", { name: "Review" }).click();
    await expect(review(window)).toContainText(ONLY_WITH_GIT);
    // Nothing to choose between, and nothing to try again.
    await expect(reviewScopeButton(window)).toHaveCount(0);
    await expect(review(window).getByRole("button")).toHaveCount(2);

    // Git comes while the app is open. The panel sees it when it looks again.
    await initGitRepo(workspace);
    await commitAllInGitRepo(workspace, "First");
    await writeFile(join(workspace, "README.md"), "# without-git\nmore\n");
    const refresh = review(window).getByRole("button", { name: "Refresh", exact: true });
    await refresh.click();
    await expect(review(window).getByTestId("review-line-totals")).toHaveText("+1-0");

    // And it can go again, whatever is compared then.
    const elsewhere = `${workspace}-git`;
    for (const scope of ["Last Turn", "Staged", "Branch"] satisfies ReviewScopeLabel[]) {
      await chooseReviewScope(window, scope);
      await rename(join(workspace, ".git"), elsewhere);
      await refresh.click();
      await expect(review(window)).toContainText(ONLY_WITH_GIT);
      await expect(window.getByTestId("workbench")).not.toContainText(WORDS_OF_GIT);
      await rename(elsewhere, join(workspace, ".git"));
      await refresh.click();
      await expect(reviewScopeButton(window)).toHaveText(scope);
    }
  } finally {
    await harness.close();
    await server.close();
  }
});

test("the side panel still opens with Review in a folder with Git", async () => {
  const { launch, server } = await scriptedApp("with-git", agent({}), makeGitWorkspace);
  const harness = await launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Code");
    await window.getByTestId("toggle-side-panel").click();
    await expect(tools(window).getByRole("tab")).toHaveText(["Review"]);
    await expect(review(window)).toContainText("No changes");
  } finally {
    await harness.close();
    await server.close();
  }
});

test("what the agent's own tools wrote stands under its turn without Git, and opens", async () => {
  test.setTimeout(120_000);
  const { launch, server, workspace } = await scriptedApp(
    "written-files",
    agent({
      "my list": [
        write("list.txt", "milk\n"),
        write("notes/plan.md", "Buy everything on Friday.\n"),
        write("list.txt", "milk\nbread\n"),
        { tool: "edit", args: { path: "missing.txt", edits: [{ oldText: "a", newText: "b" }] } },
      ],
      "and a command": [write("other.txt"), { tool: "bash", args: { command: "touch more.txt" } }],
      "only look": [{ tool: "read", args: { path: "list.txt" } }],
    }),
  );
  let harness = await launch("drive");
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, "Shopping");
    await ask(window, "Write my list");
    const cards = window.getByTestId("turn-changes");
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText("Edited 2 files");
    await expect(cards.locator("[data-file-path]")).toHaveText(["list.txt", "notes/plan.md"]);
    // How many lines are new is not known without a picture of before, so nothing is said of it.
    await expect(cards.locator(".turn-changes__stats")).toHaveCount(0);
    await expect(cards).not.toContainText("Other steps");
    await expect(cards.getByRole("button", { name: "Review" })).toHaveCount(0);
    await expect(window.getByTestId("timeline-tool-view-in-diff")).toHaveCount(0);

    await cards.locator('[data-file-path="notes/plan.md"]').click();
    await expect(tools(window).getByRole("tab", { name: "Files" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(window.getByTestId("file-workbench-preview")).toContainText("on Friday");

    await ask(window, "Another and a command");
    await expect(cards).toHaveCount(2);
    await expect(cards.last()).toContainText("Edited 1 file");
    await expect(cards.last()).toContainText("Other steps may have changed more files.");
    await ask(window, "Please only look");
    await expect(cards).toHaveCount(2);

    // A file that is gone says so, and no path of this Mac or message of the system shows.
    await rm(join(workspace, "other.txt"));
    await cards.last().locator('[data-file-path="other.txt"]').click();
    await expect(window.getByTestId("file-editor")).toContainText("This file is not there.");

    await harness.close();
    harness = await launch("drive");
    window = await harness.firstWindow();
    await expect(window.getByTestId("turn-changes")).toHaveCount(2);
    await expect(window.getByTestId("turn-changes").first()).toContainText("Edited 2 files");
  } finally {
    await harness.close();
    await server.close();
  }
});

test("what git says is in the log and not in the panel", async () => {
  test.setTimeout(90_000);
  const app = await scriptedApp("git-trouble", agent({}), makeGitWorkspace);
  const { launch, server, workspace, userDataDir } = app;
  await writeFile(join(workspace, "notes.txt"), "one\n");
  const harness = await launch("drive");
  const readLog = async () => {
    const names = await readdir(join(userDataDir, "logs"));
    return (
      await Promise.all(names.map((name) => readFile(join(userDataDir, "logs", name), "utf8")))
    ).join("");
  };
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Trouble");
    await window.keyboard.press(desktopShortcut("R"));
    await expect(review(window).locator('[data-file-path="notes.txt"]').first()).toBeVisible();

    // Another program holds the index, as an editor or a second git does.
    await writeFile(join(workspace, ".git", "index.lock"), "");
    await review(window).getByRole("button", { name: "Stage", exact: true }).click();
    const issue = review(window).getByTestId("review-issue");
    await expect(issue).toContainText("Git could not stage this file. The log says why.");
    await expect(window.getByTestId("workbench")).not.toContainText(WORDS_OF_GIT);
    await expect.poll(readLog).toMatch(/git\.problem .*index\.lock/);
    await rm(join(workspace, ".git", "index.lock"));

    // A folder whose Git is broken is not one without Git.
    await writeFile(join(workspace, ".git", "HEAD"), "");
    await review(window).getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(review(window).getByTestId("changed-files-unavailable")).toContainText(
      "Git could not show the changes in this folder. The log says why.",
    );
    await expect(window.getByTestId("workbench")).not.toContainText(WORDS_OF_GIT);
    await expect.poll(readLog).toMatch(/git\.problem .*not a git repository/);
  } finally {
    await harness.close();
    await server.close();
  }
});

test("a folder that is in no list yet, and one inside another with Git, are told apart", async () => {
  test.setTimeout(60_000);
  const { launch, server } = await scriptedApp("outer", agent({}), async (name) => {
    const inner = join(await makeGitWorkspace(name), "inner");
    await mkdir(inner);
    await writeFile(join(inner, "here.txt"), "one\n");
    return inner;
  });
  const harness = await launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Inner");
    await selectSidePanel(window, "Review");
    // As before: this folder has Git, only not at its own top.
    await expect(tools(window).getByRole("tab")).toHaveText(["Review"]);
    await expect(review(window)).toContainText("Open the repository root to review its changes.");
  } finally {
    await harness.close();
    await server.close();
  }
});
