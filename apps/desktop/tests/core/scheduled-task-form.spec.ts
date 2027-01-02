import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import type { ScheduledTaskRecord } from "../../contracts/scheduled-tasks";
import {
  createNamedThread,
  fireDueScheduledTasks,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  type DesktopHarness,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const WHEN_THEY_RUN =
  "Tasks run only while Mahoraga is open, not after you quit it. If a task was due meanwhile, it runs once, as soon as you open Mahoraga again.";
const KEPT = "You wrote this last time. It is not saved yet.";
const NOT_STORED =
  "What you write here could not be stored. Save the task before you close this window of Mahoraga, or it is lost.";
const KEPT_CHANGES = "You changed this last time. The changes are not saved yet.";

let harness: DesktopHarness;
let window: Page;
let userDataDir: string;
let workspace: string;

const open = async () => {
  harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  window = await harness.firstWindow();
};

test.beforeEach(async () => {
  userDataDir = await makeUserDataDir();
  workspace = await makeWorkspace("scheduled-form");
});

test.afterEach(async () => {
  await harness?.close();
});

const form = () => window.getByTestId("scheduled-task-editor");
const field = (name: string) => window.getByTestId(`scheduled-task-${name}`);
const day = (name: string) => form().getByRole("button", { name, exact: true });
const save = () => field("save");
const row = (title: string) => window.getByTestId("scheduled-task-row").filter({ hasText: title });
const tasks = async () => (await getDesktopState(window)).scheduledTasks;

async function openNew() {
  await window.getByTestId("sidebar-scheduled").click();
  await field("create").click();
  await field("setup-manually").click();
  await expect(form()).toBeVisible();
}

/** The form for the task of the thread that is shown, which is a new one at first. */
async function openFromThread() {
  await window.getByTestId("thread-header-menu").click();
  await window.locator('[data-thread-action="scheduled-task"]').click();
  await expect(form()).toBeVisible();
}

async function openTask(title: string) {
  await window.getByTestId("sidebar-scheduled").click();
  await row(title).getByRole("button", { name: title }).first().click();
  await expect(form()).toBeVisible();
}

async function leave(close: () => Promise<void> = () => window.keyboard.press("Escape")) {
  await close();
  await expect(form()).toHaveCount(0);
}

async function makeTask(title: string) {
  await openNew();
  await field("title").fill(title);
  await field("instruction").fill(`Do ${title}`);
  await save().click();
  await expect(form()).toHaveCount(0);
}

for (const [way, close] of [
  ["Escape", () => window.keyboard.press("Escape")],
  ["a click beside it", () => window.mouse.click(30, 400)],
  ["Cancel", () => form().getByRole("button", { name: "Cancel" }).click()],
  ["the cross", () => form().getByRole("button", { name: "Close" }).click()],
] as const)
  test(`what was written for a new task is there again after ${way}`, async () => {
    await open();
    await openNew();
    await expect(form()).not.toContainText("last time");
    await field("title").fill("Monday summary");
    await field("instruction").fill("Read my notes.\nWrite one page.");
    await field("frequency").selectOption("weekly");
    await field("time").fill("18:45");
    await day("Thu").click();
    await leave(close);
    expect(await tasks()).toEqual([]);

    await openNew();
    await expect(form()).toContainText(KEPT);
    await expect(field("title")).toHaveValue("Monday summary");
    await expect(field("instruction")).toHaveValue("Read my notes.\nWrite one page.");
    await expect(field("frequency")).toHaveValue("weekly");
    await expect(field("time")).toHaveValue("18:45");
    await expect(day("Mon")).toHaveAttribute("aria-pressed", "true");
    await expect(day("Thu")).toHaveAttribute("aria-pressed", "true");
    await expect(day("Fri")).toHaveAttribute("aria-pressed", "false");
  });

test("what was written outlasts another page and a restart, until it is saved", async () => {
  await open();
  await createNamedThread(window, "Another page");
  await openNew();
  await field("title").fill("Monday summary");
  await field("instruction").fill("Read my notes.");
  await leave();
  await window.getByTestId("sidebar-scheduled").click();
  await window.getByRole("button", { name: /^Another page/ }).click();
  await expect(window.getByTestId("composer")).toBeVisible();
  await openNew();
  await expect(field("instruction")).toHaveValue("Read my notes.");
  // Written just before the app is quit, with the form still open.
  await field("instruction").fill("Read my notes, all of them.");
  await harness.close();

  await open();
  await openNew();
  await expect(field("title")).toHaveValue("Monday summary");
  await expect(field("instruction")).toHaveValue("Read my notes, all of them.");
  await save().click();
  await expect(form()).toHaveCount(0);
  await expect(row("Monday summary")).toBeVisible();

  await openNew();
  await expect(field("title")).toHaveValue("");
  await expect(field("instruction")).toHaveValue("");
  await expect(form()).not.toContainText("last time");
});

test("a new form is empty again once what was written is emptied on purpose", async () => {
  await open();
  await openNew();
  await field("title").fill("Not this");
  await field("instruction").fill("Nor this");
  await leave();
  await openNew();
  await field("title").fill("");
  await field("instruction").fill("");
  await expect(form()).not.toContainText("last time");
  await leave();
  await openNew();
  await expect(form()).not.toContainText("last time");

  await field("title").fill("Not this");
  await field("frequency").selectOption("interval");
  await leave();
  await openNew();
  await form().getByRole("button", { name: "Start over" }).click();
  await expect(field("title")).toHaveValue("");
  await expect(field("title")).toBeFocused();
  await expect(field("frequency")).toHaveValue("daily");
  await expect(form()).not.toContainText("last time");
  await leave();
  await openNew();
  await expect(field("title")).toHaveValue("");
});

test("each task keeps its own changes, and says that they are not saved", async () => {
  await open();
  await makeTask("First");
  await makeTask("Second");
  await openTask("First");
  await field("title").fill("First, changed");
  await leave();
  await openTask("Second");
  await expect(field("title")).toHaveValue("Second");
  await expect(form()).not.toContainText("last time");
  await leave();
  await openNew();
  await expect(field("title")).toHaveValue("");
  await leave();

  await openTask("First");
  await expect(field("title")).toHaveValue("First, changed");
  await expect(field("instruction")).toHaveValue("Do First");
  await expect(form()).toContainText(KEPT_CHANGES);
  await form().getByRole("button", { name: "Undo the changes" }).click();
  await expect(field("title")).toHaveValue("First");
  await leave();
  await openTask("First");
  await expect(form()).not.toContainText("last time");

  // Saved changes are no longer kept, also when the task is changed elsewhere since.
  await field("title").fill("First, saved");
  await save().click();
  await expect(form()).toHaveCount(0);
  const saved = (await tasks()).find(({ title }) => title === "First, saved");
  await window.evaluate(
    (id) => globalThis.window.piApp?.updateScheduledTask(id, { title: "First, by the agent" }),
    saved!.id,
  );
  await openTask("First, by the agent");
  await expect(field("title")).toHaveValue("First, by the agent");
  await expect(form()).not.toContainText("last time");

  // Nor are changes that the task has got in another way, or that the form never heard were saved.
  const byTitle = async (title: string) => {
    await window.evaluate(
      ([id, title]) => globalThis.window.piApp?.updateScheduledTask(id!, { title }),
      [saved!.id, title],
    );
    await openTask(title);
    await expect(field("title")).toHaveValue(title);
    await expect(form()).not.toContainText("last time");
  };
  await field("title").fill(" First, the same ");
  await leave();
  await byTitle("First, the same");
  await leave();
  await byTitle("First, later");

  // A task that is deleted leaves nothing behind.
  const kept = () =>
    window.evaluate(() => Object.keys(localStorage).filter((key) => key.includes("task-form")));
  await field("title").fill("Not any more");
  await leave();
  expect(await kept()).toHaveLength(1);
  await row("First")
    .getByRole("button", { name: /^Actions for/ })
    .click();
  await window.getByRole("button", { name: "Delete" }).click();
  await expect(row("First")).toHaveCount(0);
  await expect.poll(kept).toEqual([]);
});

test("a schedule that was chosen for a task is there again as it was shown", async () => {
  await open();
  await makeTask("Every day");
  await openTask("Every day");
  await field("frequency").selectOption("once");
  const shown = await field("once-at").inputValue();
  await leave();
  await window.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 24 * 60 * 60 * 1000;
  });
  await openTask("Every day");
  await expect(form()).toContainText(KEPT_CHANGES);
  await expect(field("frequency")).toHaveValue("once");
  await expect(field("once-at")).toHaveValue(shown);
  // It is over by now, and can be corrected.
  await save().click();
  await expect(window.locator("#scheduled-task-problem-onceAt")).toHaveText(
    "This time has passed. Choose a later one.",
  );
  await expect(field("once-at")).toBeFocused();
});

test("what was written is kept beside a task that says the same or nearly the same", async () => {
  await open();
  for (const everyMs of [90_000, 120_000]) {
    await window.evaluate(async (everyMs) => {
      const app = globalThis.window.piApp!;
      const { selectedWorkspaceId } = await app.getState();
      await app.createScheduledTask({
        title: "Summary",
        instruction: "Read my notes",
        schedule: { kind: "interval", everyMs },
        target: { kind: "new-thread", workspaceId: selectedWorkspaceId },
      });
    }, everyMs);
    await openNew();
    await field("title").fill("Summary");
    await field("instruction").fill("Read my notes");
    await field("frequency").selectOption("interval");
    await field("interval").fill("2");
    await leave();
    await openNew();
    await expect(form()).toContainText(KEPT);
    await expect(field("title")).toHaveValue("Summary");
    await expect(field("interval")).toHaveValue("2");
    await leave();
  }
  // Only its own save takes it away.
  await openNew();
  await save().click();
  await expect(form()).toHaveCount(0);
  expect(await tasks()).toHaveLength(3);
  await openNew();
  await expect(field("title")).toHaveValue("");
});

test("what was written on an earlier day is gone once it is saved as it is", async () => {
  await open();
  await openNew();
  await field("title").fill("From yesterday");
  await field("instruction").fill("Say hello");
  await leave();
  await window.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 24 * 60 * 60 * 1000;
  });
  await openNew();
  await expect(form()).toContainText(KEPT);
  await save().click();
  await expect(row("From yesterday")).toBeVisible();
  await openNew();
  await expect(field("title")).toHaveValue("");
});

test("what was written for another folder is gone once it is saved for a thread", async () => {
  const other = await makeWorkspace("other-folder");
  harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspace, other],
    testMode: "background",
  });
  window = await harness.firstWindow();
  await createNamedThread(window, "The thread");
  const { selectedSessionId, selectedWorkspaceId, workspaces } = await getDesktopState(window);
  const folder = workspaces.find(({ id }) => id !== selectedWorkspaceId)!.id;
  await openNew();
  await field("title").fill("For the other folder");
  await field("instruction").fill("Say hello");
  await field("workspace").selectOption(folder);
  await leave();
  await window.getByRole("button", { name: /^The thread/ }).click();
  await openFromThread();
  // Only a look at it does not change the folder that was chosen.
  await leave();
  await openNew();
  await expect(field("workspace")).toHaveValue(folder);
  await leave();
  await window.getByRole("button", { name: /^The thread/ }).click();
  await openFromThread();
  await expect(field("workspace")).toHaveValue(selectedWorkspaceId);
  await save().click();
  await expect(form()).toHaveCount(0);
  expect((await tasks()).map(({ target }) => target)).toEqual([
    { kind: "existing-thread", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId },
  ]);
  await openNew();
  await expect(field("title")).toHaveValue("");
});

test("saving an open task changes only the fields edited here", async () => {
  await open();
  await createNamedThread(window, "Destination");
  const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
    await getDesktopState(window);
  await makeTask("Report");
  const { id } = (await tasks())[0]!;
  await openTask("Report");
  await field("title").fill("Renamed");

  // Stand in for the agent editing the same task while the form stays open.
  const elsewhere = {
    instruction: "Read the new notes",
    target: { kind: "existing-thread", workspaceId, sessionId },
    schedule: { kind: "interval", everyMs: 90_000 },
    status: "paused",
  } as const;
  await window.evaluate(
    ({ id, elsewhere }) => globalThis.window.piApp!.updateScheduledTask(id, elsewhere),
    { id, elsewhere },
  );
  expect((await tasks())[0]).toMatchObject(elsewhere);
  await save().click();
  await expect(form()).toHaveCount(0);
  expect((await tasks())[0]).toMatchObject({ ...elsewhere, title: "Renamed" });

  // A successful rename must not come back as an unsaved edit over a later title.
  await window.evaluate(
    (id) => globalThis.window.piApp!.updateScheduledTask(id, { title: "Later" }),
    id,
  );
  await openTask("Later");
  await expect(field("title")).toHaveValue("Later");
  await field("instruction").fill("Read both sets of notes");
  await field("interval").fill("15");
  await form().getByRole("radio", { name: "New thread for this task" }).check();
  await save().click();
  await expect(form()).toHaveCount(0);
  expect((await tasks())[0]).toMatchObject({
    title: "Later",
    instruction: "Read both sets of notes",
    target: { kind: "new-thread", workspaceId },
    schedule: { kind: "interval", everyMs: 900_000 },
    status: "paused",
  });
});

test("a rename can recover when the new destination thread was archived", async () => {
  await open();
  await createNamedThread(window, "Destination");
  const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
    await getDesktopState(window);
  await makeTask("Report");
  const { id } = (await tasks())[0]!;
  await openTask("Report");
  await field("title").fill("Renamed");

  // The editor stays open while another window changes the destination and archives it.
  await window.evaluate(
    async ({ id, workspaceId, sessionId }) => {
      const app = globalThis.window.piApp!;
      await app.updateScheduledTask(id, {
        target: { kind: "existing-thread", workspaceId, sessionId },
        instruction: "Read today's notes",
      });
      await app.archiveSession({ workspaceId, sessionId });
    },
    { id, workspaceId, sessionId },
  );
  await save().click();
  await expect(window.locator("#scheduled-task-problem-sessionId")).toHaveText("Choose a thread.");
  await expect(field("session")).toBeFocused();
  await expect(field("title")).toHaveValue("Renamed");
  await expect(field("instruction")).toHaveValue("Read today's notes");
  await form().getByRole("radio", { name: "New thread for this task" }).check();
  await save().click();
  await expect(form()).toHaveCount(0);
  expect((await tasks())[0]).toMatchObject({
    title: "Renamed",
    instruction: "Read today's notes",
    target: { kind: "new-thread", workspaceId },
  });
});

test("a rename can recover when the new destination workspace was removed", async () => {
  const other = await makeWorkspace("other-folder");
  harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspace, other],
    testMode: "background",
  });
  window = await harness.firstWindow();
  await makeTask("Report");
  const { id, target } = (await tasks())[0]!;
  const { workspaces } = await getDesktopState(window);
  const removed = workspaces.find(({ id }) => id !== target.workspaceId)!.id;
  await openTask("Report");
  await field("title").fill("Renamed");

  // Simulate a second window moving the task and removing its project from the sidebar.
  await window.evaluate(
    async ({ id, removed }) => {
      const app = globalThis.window.piApp!;
      await app.updateScheduledTask(id, { target: { kind: "new-thread", workspaceId: removed } });
      await app.removeWorkspace(removed);
    },
    { id, removed },
  );
  await save().click();
  await expect(window.locator("#scheduled-task-problem-workspaceId")).toHaveText(
    "Choose a workspace.",
  );
  await expect(field("workspace")).toBeFocused();
  await expect(field("workspace")).toHaveValue("");
  await expect(field("title")).toHaveValue("Renamed");
  await field("workspace").selectOption(target.workspaceId);
  await save().click();
  await expect(form()).toHaveCount(0);
  expect((await tasks())[0]).toMatchObject({ title: "Renamed", target });
});

test("a rename can save after the completed task's old time was replaced", async () => {
  await open();
  await makeTask("Report");
  const { id } = (await tasks())[0]!;
  const completedAt = (at: string) =>
    window.evaluate(
      ({ id, at }) =>
        globalThis.window.piApp!.updateScheduledTask(id, {
          status: "completed",
          schedule: { kind: "once", at },
        }),
      { id, at },
    );
  await completedAt("2020-01-01T12:00:00.000Z");
  await openTask("Report");
  await field("title").fill("Renamed");
  const later = "2020-01-02T12:00:00.000Z";
  await completedAt(later);
  await save().click();
  await expect(form()).toHaveCount(0);
  expect((await tasks())[0]).toMatchObject({
    title: "Renamed",
    schedule: { kind: "once", at: later },
    status: "completed",
  });
});

test("changes that are saved as they are on a changed task do not come back", async () => {
  await open();
  await makeTask("First");
  await openTask("First");
  await field("title").fill("First, by me");
  await leave();
  const [{ id } = { id: "" }] = await tasks();
  const byAgent = (patch: { title?: string; instruction?: string }) =>
    window.evaluate(([id, patch]) => globalThis.window.piApp?.updateScheduledTask(id, patch), [
      id,
      patch,
    ] as const);
  await byAgent({ instruction: "By the agent" });
  await openTask("First");
  await expect(form()).toContainText(KEPT_CHANGES);
  await save().click();
  await expect(form()).toHaveCount(0);
  await byAgent({ title: "First, by the agent" });
  await openTask("First, by the agent");
  await expect(field("title")).toHaveValue("First, by the agent");
  await expect(form()).not.toContainText("last time");
});

test("a form that cannot be stored says so, is there again, and can be saved", async () => {
  await open();
  await openNew();
  await field("title").fill("Stored");
  await window.evaluate(() => {
    for (const name of ["setItem", "removeItem"] as const)
      Storage.prototype[name] = () => {
        throw new DOMException("It is full", "QuotaExceededError");
      };
  });
  await expect(form()).not.toContainText(NOT_STORED);
  await field("title").fill("Not stored");
  await field("instruction").fill("Say hello");
  await expect(form()).toContainText(NOT_STORED);
  await leave();
  await openNew();
  await expect(field("title")).toHaveValue("Not stored");
  await expect(form()).toContainText(NOT_STORED);
  await save().click();
  await expect(form()).toHaveCount(0);
  await expect(row("Not stored")).toBeVisible();
  await openNew();
  await expect(field("title")).toHaveValue("");
  await expect(form()).not.toContainText(NOT_STORED);

  await field("title").fill("Not this");
  await leave();
  await openNew();
  await form().getByRole("button", { name: "Start over" }).click();
  await expect(field("title")).toHaveValue("");
});

test("a task of a thread starts with what was written, and with that thread", async () => {
  await open();
  await createNamedThread(window, "The thread");
  await openNew();
  await field("title").fill("For a new thread");
  await leave();
  await window.getByRole("button", { name: /^The thread/ }).click();
  await openFromThread();
  await expect(field("title")).toHaveValue("For a new thread");
  const { selectedSessionId } = await getDesktopState(window);
  await expect(field("session")).toHaveValue(selectedSessionId);
});

test("a form that is opened over the first one has its own fields", async () => {
  await open();
  await createNamedThread(window, "First thread");
  const first = (await getDesktopState(window)).selectedSessionId;
  await createNamedThread(window, "Second thread");
  await openFromThread();
  await field("title").fill("Of the second");
  await field("instruction").fill("Say hello");
  await save().click();
  await expect(form()).toHaveCount(0);
  await openFromThread();
  await expect(field("title")).toHaveValue("Of the second");

  const command = async (words: string) => {
    await window.keyboard.press("ControlOrMeta+K");
    await window.getByTestId("command-palette-input").fill(words);
    await window.keyboard.press("Enter");
  };
  await command("First thread");
  await expect.poll(async () => (await getDesktopState(window)).selectedSessionId).toBe(first);
  await command("Add scheduled task");
  await expect(form()).toContainText("Set up scheduled task");
  await expect(field("title")).toHaveValue("");
  await expect(field("session")).toHaveValue(first);
});

test("every refusal stands beside the field it is about", async () => {
  await open();
  await openNew();
  const problem = (name: string) => window.locator(`#scheduled-task-problem-${name}`);
  /** Presses Create, which changes nothing, and then the words are at the field, which has the keyboard. */
  const refuses = async (name: string, at: ReturnType<typeof field>, words: string) => {
    await expect(save()).toBeEnabled();
    await save().click();
    await expect(problem(name)).toHaveText(words);
    await expect(problem(name)).toBeInViewport();
    await expect(at).toBeFocused();
    await expect(form().locator(`[aria-describedby="scheduled-task-problem-${name}"]`)).toHaveCount(
      1,
    );
    expect(await tasks()).toEqual([]);
  };

  await refuses("title", field("title"), "Give the task a title.");
  await expect(problem("instruction")).toHaveText("Write what Mahoraga should do.");
  await field("title").fill("Monday summary");
  await expect(problem("title")).toHaveCount(0);
  await field("instruction").fill("  ");
  await refuses("instruction", field("instruction"), "Write what Mahoraga should do.");
  await field("instruction").fill("Read my notes.");

  await field("time").fill("");
  await refuses("clock", field("time"), "Enter a full time, hours and minutes.");

  await field("frequency").selectOption("interval");
  const minutes = "Enter a whole number of minutes, from 1 to 10080 (one week).";
  for (const wrong of ["0", "", "1.5", "-5", "10081"]) {
    await field("interval").fill(wrong);
    await expect(problem("minutes")).toHaveCount(0);
    await refuses("minutes", field("interval"), minutes);
    await expect(field("interval")).toHaveValue(wrong);
  }

  await field("frequency").selectOption("once");
  await field("once-at").fill("");
  await refuses("onceAt", field("once-at"), "Enter a full date and time.");
  await field("once-at").fill("2020-01-01T09:00");
  await refuses("onceAt", field("once-at"), "This time has passed. Choose a later one.");

  await field("frequency").selectOption("weekly");
  await field("time").fill("09:00");
  await day("Mon").click();
  await refuses("days", day("Sun"), "Choose at least one day.");

  await form().getByRole("radio", { name: "Existing thread" }).check();
  await refuses("sessionId", field("session"), "Choose a thread.");

  // With all of that right, it is saved as it was written.
  await form().getByRole("radio", { name: "New thread for this task" }).check();
  await day("Tue").click();
  await save().click();
  await expect(form()).toHaveCount(0);
  expect((await tasks()).map(({ schedule }) => schedule)).toEqual([
    expect.objectContaining({ kind: "weekly", days: [2], hour: 9, minute: 0 }),
  ]);
});

test("a thread that has a task already is refused beside the thread", async () => {
  await open();
  await createNamedThread(window, "The thread");
  await openFromThread();
  await field("title").fill("The first");
  await field("instruction").fill("Say hello");
  await save().click();
  await expect(form()).toHaveCount(0);

  const { selectedSessionId } = await getDesktopState(window);
  await openNew();
  await field("title").fill("The second");
  await field("instruction").fill("Say hello");
  await form().getByRole("radio", { name: "Existing thread" }).check();
  await field("session").selectOption(selectedSessionId);
  await save().click();
  await expect(window.locator("#scheduled-task-problem-sessionId")).toHaveText(
    "This thread already has a scheduled task. Choose another one.",
  );
  await expect(field("session")).toBeFocused();
  expect(await tasks()).toHaveLength(1);
});

test("an error from elsewhere in the app is not shown as one of the form", async () => {
  await open();
  await openNew();
  await window.evaluate(async () => {
    const app = globalThis.window.piApp!;
    const { selectedWorkspaceId } = await app.getState();
    await app.createScheduledTask({
      title: "Elsewhere",
      instruction: "Elsewhere",
      schedule: { kind: "once", at: "2020-01-01T00:00:00.000Z" },
      target: { kind: "new-thread", workspaceId: selectedWorkspaceId },
    });
  });
  await expect(window.locator(".error-banner")).toContainText("must be scheduled in the future");
  await expect(form()).not.toContainText("must be scheduled in the future");
});

async function makeOneTimeTask() {
  await openNew();
  await field("title").fill("Only once");
  await field("instruction").fill("Do it once");
  await field("frequency").selectOption("once");
  await save().click();
  await expect(form()).toHaveCount(0);
}

async function fire(at: string) {
  return (await fireDueScheduledTasks(harness, at)).scheduledTasks[0]!;
}

test("a completed one-time task runs once more when given a new time", async () => {
  const { launch, server } = await scriptedApp("reschedule-once", () => ({ text: "Done." }));
  try {
    harness = await launch();
    window = await harness.firstWindow();
    await makeOneTimeTask();

    const date = `${new Date().getFullYear() + 1}-01-15`;
    const menu = row("Only once").getByRole("button", { name: "Actions for Only once" });
    await menu.click();
    await window.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(row("Only once")).toContainText("· Paused");
    await openTask("Only once");
    await field("once-at").fill(`${date}T09:00`);
    await save().click();
    await expect(form()).toHaveCount(0);
    await expect(row("Only once")).toContainText("· Paused");
    await menu.click();
    await window.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(row("Only once")).not.toContainText("· Paused");

    const first = await fire(new Date(`${date}T09:00`).toISOString());
    expect(first.status).toBe("completed");
    expect(first.runs.map((run) => run.outcome)).toEqual(["started"]);

    await openTask("Only once");
    await field("title").fill("Renamed");
    await save().click();
    await expect(form()).toHaveCount(0);
    expect((await tasks())[0]?.status).toBe("completed");

    await openTask("Renamed");
    const later = `${date}T10:00`;
    const due = new Date(later).toISOString();
    await field("once-at").fill(later);
    await save().click();
    await expect(form()).toHaveCount(0);
    expect((await tasks())[0]).toMatchObject({ id: first.id, status: "active", nextRunAt: due });
    await field("filter-active").click();
    await expect(row("Renamed")).toBeVisible();

    expect((await fire(new Date(Date.parse(due) - 1).toISOString())).runs).toEqual(first.runs);
    const second = await fire(due);
    expect(second.status).toBe("completed");
    expect(second.nextRunAt).toBeUndefined();
    expect(second.runs).toEqual([...first.runs, expect.objectContaining({ outcome: "started" })]);
    expect((await fire(due)).runs).toEqual(second.runs);
  } finally {
    await harness?.close();
    await server.close();
  }
});

for (const frequency of ["daily", "weekly", "interval"] as const) {
  test(`a completed one-time task can become a repeating task (${frequency})`, async () => {
    const { launch, server } = await scriptedApp(`reschedule-${frequency}`, () => ({
      text: "Done.",
    }));
    try {
      harness = await launch();
      window = await harness.firstWindow();
      await makeOneTimeTask();
      const first = await fire((await tasks())[0]!.nextRunAt!);
      expect(first.status).toBe("completed");

      await openTask("Only once");
      await field("frequency").selectOption(frequency);
      await save().click();
      await expect(form()).toHaveCount(0);
      const changed = (await tasks())[0]!;
      expect(changed).toMatchObject({
        id: first.id,
        status: "active",
        schedule: { kind: frequency },
        runs: first.runs,
      });
      expect(changed.completedAt).toBeUndefined();
      await field("filter-active").click();
      await expect(row("Only once")).toBeVisible();

      const next = await fire(changed.nextRunAt!);
      expect(next.runs).toEqual([...first.runs, expect.objectContaining({ outcome: "started" })]);
      expect(next.status).toBe("active");
      expect(Date.parse(next.nextRunAt!)).toBeGreaterThan(Date.parse(changed.nextRunAt!));
    } finally {
      await harness?.close();
      await server.close();
    }
  });
}

test("the form and the list say when tasks run, and that is what happens", async () => {
  test.setTimeout(120_000);
  const agentDir = join(userDataDir, "agent");
  const server = await startScriptedOpenAiServer(() => ({ text: "Done." }));
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const model = { defaultProvider: "scripted-test", defaultModel: "scripted" };
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ ...model, enabledModels: ["scripted-test/scripted"] }),
  );
  const provider = { baseUrl: server.baseUrl, api: "openai-completions", apiKey: "unused" };
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: { "scripted-test": { ...provider, models: [{ id: "scripted" }] } },
    }),
  );
  const openApp = async () => {
    harness = await launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
    });
    window = await harness.firstWindow();
  };

  try {
    await openApp();
    await window.getByTestId("sidebar-scheduled").click();
    const list = window.getByTestId("scheduled-tasks-view");
    await expect(list).toContainText(WHEN_THEY_RUN);
    await openNew();
    await expect(form()).toContainText(WHEN_THEY_RUN);
    await leave();
    await makeTask("Every day");
    await makeTask("Paused");
    await openNew();
    await field("title").fill("Only once");
    await field("instruction").fill("Do it once");
    await field("frequency").selectOption("once");
    await save().click();
    await expect(form()).toHaveCount(0);
    await row("Paused").getByRole("button", { name: "Actions for Paused" }).click();
    await window.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(row("Paused")).toContainText("· Paused");
    await expect(list).toContainText(WHEN_THEY_RUN);
    await harness.close();

    // The app stays closed for three days: what was to come then is in the past now.
    const path = join(userDataDir, "scheduled-tasks.json");
    const file = JSON.parse(await readFile(path, "utf8")) as { tasks: ScheduledTaskRecord[] };
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const missed = file.tasks.map((task) => ({
      ...task,
      ...(task.nextRunAt && { nextRunAt: threeDaysAgo }),
      ...(task.schedule.kind === "once" && { schedule: { kind: "once", at: threeDaysAgo } }),
    }));
    await writeFile(path, JSON.stringify({ ...file, tasks: missed }));

    await openApp();
    const runs = async () =>
      Object.fromEntries(
        (await tasks()).map(({ title, runs, status }) => [
          title,
          [status, ...runs.map(({ outcome }) => outcome)],
        ]),
      );
    await expect.poll(runs, { timeout: 30_000 }).toEqual({
      "Every day": ["active", "started"],
      "Only once": ["completed", "started"],
      Paused: ["paused"],
    });
    const next = (await tasks()).find(({ title }) => title === "Every day")?.nextRunAt;
    expect(Date.parse(next!)).toBeGreaterThan(Date.now());
  } finally {
    await harness.close();
    await server.close();
  }
});

for (const locale of ["en", "zh-CN"])
  for (const width of [1280, 560])
    test(`everything in the form is in place: ${locale}, ${width} wide`, async () => {
      await open();
      await window.evaluate(([key, value]) => localStorage.setItem(key!, value!), [
        LOCALE_STORAGE_KEY,
        locale,
      ] as const);
      await window.reload();
      await openNew();
      await harness.electronApp.evaluate(
        ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setContentSize(size, 600),
        width,
      );
      await expect.poll(() => window.evaluate(() => innerWidth)).toBe(width);
      await field("frequency").selectOption("weekly");
      await day(locale === "en" ? "Mon" : "周一").click();
      await form().getByRole("radio").nth(1).check();
      await save().click();
      await expect(form().locator(".scheduled-editor__problem")).toHaveCount(4);

      const faults = await form().evaluate((element) => {
        const found: string[] = [];
        const left = element.querySelector("input")!.getBoundingClientRect().left;
        const inner = element.getBoundingClientRect();
        for (const radio of element.querySelectorAll<HTMLElement>("input[type=radio]")) {
          const words = document.createRange();
          words.selectNodeContents(radio.parentElement!);
          const at = radio.getBoundingClientRect();
          const text = [...words.getClientRects()].at(-1)!;
          if (Math.abs(at.left - left) > 1) found.push(`round button at ${at.left}, not ${left}`);
          if (text.left - at.right > 12) found.push(`${text.left - at.right} to its words`);
        }
        for (const part of element.querySelectorAll<HTMLElement>("legend, label > span, p, h2")) {
          const at =
            part.getBoundingClientRect().left + parseFloat(getComputedStyle(part).paddingLeft);
          if (Math.abs(at - left) > 1) found.push(`${part.textContent} at ${at}, not ${left}`);
        }
        for (const part of element.querySelectorAll<HTMLElement>("*"))
          if (part.getBoundingClientRect().right > inner.right)
            found.push(`${part.tagName} ${part.textContent} is cut off`);
        return found;
      });
      expect(faults).toEqual([]);
      if (locale === "zh-CN") {
        const words = await form().evaluate((element) => {
          const own = element.cloneNode(true) as HTMLElement;
          // The names of the folder and the threads are the person's.
          own.querySelectorAll("select").forEach((select) => select.remove());
          return own.textContent;
        });
        expect(words!.replaceAll("Mahoraga", "")).not.toMatch(/[A-Za-z]{2}/);
      }
    });
