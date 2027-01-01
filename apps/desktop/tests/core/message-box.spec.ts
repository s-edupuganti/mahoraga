import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  openNewThread,
  pasteTinyPng,
  seedAgentDir,
  selectSession,
  waitForTimelineLayout,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const LONG = Array.from({ length: 80 }, (_, line) => `Line ${line} of a long answer.`).join("\n\n");
const STOP = desktopShortcut(".");
const UNDO = desktopShortcut("z");
const REDO = desktopShortcut("Shift+z");

/**
 * "Run x." runs a command until the file `x` is there, and is then answered with a long text, as is
 * everything else. "Ask." asks before it makes a folder, at Look.
 */
async function start(level = "drive", moreFolders: readonly string[] = []) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("message-box");
  await writeFile(join(workspace, "notes"), "");
  await writeFile(join(workspace, "other"), "");
  const server = await startScriptedOpenAiServer(({ messages, toolNames }) => {
    if (!toolNames.includes("bash")) return { text: "Title" };
    const asked = messages.map(({ role }) => role).lastIndexOf("user");
    const text = messages[asked]?.content ?? "";
    if (messages.slice(asked).some(({ role }) => role === "tool")) return { text: LONG };
    if (text === "Ask.") return { tool: "bash", args: { command: "mkdir asked" } };
    const name = /^Run (\w+)\.$/.exec(text)?.[1];
    if (!name) return { text: LONG };
    const until = `for i in $(seq 1200); do [ -e ${name} ] && break; sleep 0.05; done`;
    return { tool: "bash", args: { command: until } };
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
          models: [{ id: "scripted", input: ["text", "image"] }],
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace, ...moreFolders],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { MAHORAGA_LEVEL: level },
  });
  const page = await harness.firstWindow();
  await createNamedThread(page, "Thread", { workspaceName: basename(workspace) });
  const box = page.getByTestId("composer");
  const say = async (message: string) => {
    await box.fill(message);
    await box.press("Enter");
  };
  return {
    page,
    box,
    folder: basename(workspace),
    fresh: page.getByTestId("new-thread-composer"),
    stop: page.getByRole("button", { name: "Stop run", exact: true }),
    send: page.getByRole("button", { name: "Send message", exact: true }),
    waiting: page.getByTestId("queued-composer-message"),
    say,
    /** The run is in the middle of its command, until `finish`. */
    run: async (name: string) => {
      await say(`Run ${name}.`);
      await expect(page.locator(".timeline-tool--running")).toBeVisible();
    },
    finish: (name: string) => writeFile(join(workspace, name), ""),
    status: async () =>
      (await getDesktopState(page)).workspaces
        .flatMap(({ sessions }) => sessions)
        .find(({ title }) => title === "Thread")?.status,
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

const placeOf = async (button: Locator) => {
  const { x, y, width, height } = (await button.boundingBox())!;
  return { x: x + width / 2, y: y + height / 2 };
};

test("Stop stays beside Send while something is typed, and no button takes its place", async () => {
  const app = await start();
  try {
    const attach = app.page.getByRole("button", { name: "Attach files", exact: true });
    const before = [await placeOf(app.send), await placeOf(attach)];
    await app.run("first");
    await expect(app.send).toBeDisabled();
    const stop = await placeOf(app.stop);

    await app.box.fill("Wait, I meant");
    await expect(app.send).toBeEnabled();
    expect(await placeOf(app.stop)).toEqual(stop);
    expect([await placeOf(app.send), await placeOf(attach)]).toEqual(before);

    await app.page.mouse.click(stop.x, stop.y);
    await app.page.keyboard.type(" the other one");
    await expect.poll(app.status).toBe("idle");
    await expect(app.stop).toHaveCount(0);
    await expect(app.box).toHaveValue("Wait, I meant the other one");
    expect([await placeOf(app.send), await placeOf(attach)]).toEqual(before);
    // A second press comes too late for Stop, and is none of another button.
    await app.page.mouse.click(stop.x, stop.y);
    await expect(app.box).toHaveValue("Wait, I meant the other one");
    await expect(app.waiting).toHaveCount(0);
    expect(await app.status()).toBe("idle");
  } finally {
    await app.close();
  }
});

test("Stop has a key of its own in the message box, which Esc is not, and it is shown", async () => {
  const app = await start();
  try {
    await app.run("first");
    await app.stop.hover();
    await expect(app.page.getByRole("tooltip").filter({ hasText: "Stop" })).toContainText(
      process.platform === "darwin" ? "⌘." : "Ctrl+.",
    );

    // Esc closes the menu, takes nothing back, and stops nothing.
    await app.box.fill("Look at @not");
    await expect(app.page.getByTestId("mention-menu")).toBeVisible();
    await app.box.press("Escape");
    await expect(app.page.getByTestId("mention-menu")).toHaveCount(0);
    await app.say("And then this");
    await app.waiting.getByRole("button", { name: "Edit" }).click();
    await expect(app.box).toHaveValue("And then this");
    await app.box.press("Escape");
    await app.page.keyboard.type(", please");
    await expect(app.stop).toBeVisible();
    expect(await app.status()).toBe("running");

    await app.page.keyboard.press(STOP);
    await expect.poll(app.status).toBe("idle");
    await expect(app.box).toHaveValue("And then this, please");
    await expect(app.box).toBeFocused();
    // With nothing to stop it does nothing.
    await app.page.keyboard.press(STOP);
    await expect(app.box).toHaveValue("And then this, please");

    await app.page.keyboard.press(desktopShortcut(","));
    await app.page.getByRole("button", { name: "Keyboard shortcuts" }).click();
    await expect(
      app.page.locator(".settings-row").filter({ hasText: "Stop the running agent" }),
    ).toContainText(process.platform === "darwin" ? "⌘." : "Ctrl.");
  } finally {
    await app.close();
  }
});

test("the key of Stop does nothing under a question", async () => {
  const app = await start("look");
  try {
    await app.say("Ask.");
    const question = app.page.getByTestId("extension-dialog");
    await expect(question).toBeVisible();
    await app.page.keyboard.press(STOP);
    await expect(question).toBeVisible();
    await app.page.keyboard.press("Escape");
    await expect(app.page.getByTestId("transcript")).toContainText("Line 79 of a long answer.");
  } finally {
    await app.close();
  }
});

test("the key of Stop does nothing in the terminal", async () => {
  const app = await start();
  try {
    await app.run("first");
    await app.page.keyboard.press(desktopShortcut("J"));
    await app.page.getByTestId("integrated-terminal").locator(".xterm").click();
    await app.page.keyboard.press(STOP);
    await app.finish("first");
    await expect(app.page.getByTestId("transcript")).toContainText("Line 79 of a long answer.");
  } finally {
    await app.close();
  }
});

test("Enter in the empty box stops nothing", async () => {
  const app = await start();
  try {
    await app.run("first");
    await app.box.press("Enter");
    await app.finish("first");
    await expect(app.page.getByTestId("transcript")).toContainText("Line 79 of a long answer.");
  } finally {
    await app.close();
  }
});

/** What the person sees of the thread, by the row at its top. */
const shown = (page: Page) =>
  page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>('[data-testid="timeline-pane"]')!;
    const { top } = pane.getBoundingClientRect();
    const row = [...pane.querySelectorAll<HTMLElement>("[data-message-id]")].find(
      (candidate) => candidate.getBoundingClientRect().bottom > top,
    )!;
    return { id: row.dataset.messageId, y: row.getBoundingClientRect().top - top };
  });

async function scrollUp(page: Page) {
  const pane = page.getByTestId("timeline-pane");
  await pane.hover();
  await page.mouse.wheel(0, -900);
  await expect
    .poll(() => pane.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight))
    .toBeGreaterThan(300);
  await waitForTimelineLayout(page);
}

test("one's own message is in view once it is sent, and who scrolls up again is left alone", async () => {
  const app = await start();
  try {
    const transcript = app.page.getByTestId("transcript");
    await app.say("Tell me much.");
    await expect(transcript).toContainText("Line 79 of a long answer.");
    await expect.poll(app.status).toBe("idle");
    await scrollUp(app.page);

    await app.run("first");
    const own = transcript.getByText("Run first.", { exact: true });
    await expect(own).toBeInViewport();
    await expect(app.page.getByTestId("timeline-jump")).toHaveCount(0);

    await scrollUp(app.page);
    const before = await shown(app.page);
    await app.finish("first");
    await expect.poll(app.status).toBe("idle");
    await expect(app.page.getByTestId("timeline-jump")).toBeVisible();
    expect(await shown(app.page)).toEqual(before);
  } finally {
    await app.close();
  }
});

/** The value after each step: a key to press, or text to type when it starts with a quote. */
async function press(box: Locator, steps: readonly string[]) {
  const values: string[] = [];
  await box.focus();
  for (const step of steps) {
    if (step.startsWith('"')) await box.page().keyboard.type(step.slice(1));
    else await box.page().keyboard.press(step);
    values.push(await box.inputValue());
  }
  return values;
}

test("undo takes back as much in both message boxes as in any other text field", async () => {
  const app = await start();
  try {
    // In a page of its own, as anything that the app removes from its page ends a step there.
    await app.page.evaluate(() => {
      const other = document.createElement("iframe");
      other.dataset.testid = "other-page";
      document.body.append(other);
      const { body } = other.contentDocument!;
      body.append(other.contentDocument!.createElement("textarea"));
    });
    const other = app.page.getByTestId("other-page").contentFrame().locator("textarea");
    const steps = [
      '"Dear team, hello',
      "ArrowLeft",
      '"!!',
      "Backspace",
      "ArrowRight",
      '" and all',
      UNDO,
      UNDO,
      UNDO,
      UNDO,
      REDO,
      REDO,
      REDO,
      REDO,
      desktopShortcut("a"),
      "Backspace",
      UNDO,
      '" and on',
      UNDO,
    ];
    const usual = await press(other, steps);
    expect(usual).toContain("");
    // Here a menu comes and goes over the box, and a new line begins.
    const lines = ['"Look at @not', "Escape", "Shift+Enter", '"and @other', "Escape", UNDO, REDO];
    const whole = "Look at @not\nand @other";
    for (const box of [app.box, app.fresh]) {
      if (box === app.fresh) await openNewThread(app.page);
      await expect(box).toBeVisible();
      expect((await press(box, lines)).slice(-3)).toEqual([whole, "", whole]);
      await box.press(UNDO);
      expect(await press(box, steps)).toEqual(usual);
    }
  } finally {
    await app.close();
  }
});

test("undo takes back a file that was chosen for the message, and then what was typed before it", async () => {
  const app = await start();
  try {
    const choose = async (box: Locator) => {
      await press(box, ['"Look at @not']);
      await expect(app.page.getByTestId("mention-menu")).toContainText("notes");
      expect(await press(box, ["Enter", '"now', UNDO, UNDO, UNDO, REDO, REDO])).toEqual([
        "Look at @notes ",
        "Look at @notes now",
        "Look at @notes ",
        "Look at @not",
        "",
        "Look at @not",
        "Look at @notes ",
      ]);
    };
    await choose(app.box);
    await openNewThread(app.page);
    await choose(app.fresh);
  } finally {
    await app.close();
  }
});

test("undo brings nothing into the box that the app took out or put in, least of all from another thread", async () => {
  const app = await start();
  try {
    const many = [UNDO, UNDO, UNDO, UNDO];
    const back = [REDO, REDO, REDO, REDO];
    /** Nothing of the other text, at any step. */
    const without = async (box: Locator, other: RegExp, steps: readonly string[]) => {
      for (const value of await press(box, steps)) expect(value).not.toMatch(other);
    };

    await press(app.box, ['"First secret', UNDO, REDO]);
    await createNamedThread(app.page, "Other");
    await expect(app.box).toHaveValue("");
    await without(app.box, /secret/, [...many, ...back, '"Second', ...many, ...back]);
    await expect(app.box).toHaveValue("Second");
    await selectSession(app.page, "Thread");
    await expect(app.box).toHaveValue("First secret");
    await without(app.box, /Second/, [...many, ...back]);
    await expect(app.box).toHaveValue("First secret");
    // From there on it goes step by step, in both directions.
    expect(await press(app.box, ['" one', "ArrowLeft", '"!', ...many, REDO, UNDO])).toEqual([
      "First secret one",
      "First secret one",
      "First secret on!e",
      "First secret one",
      ...["First secret", "First secret", "First secret"],
      "First secret one",
      "First secret",
    ]);

    // What was sent stays sent.
    await app.run("first");
    await expect(app.box).toBeFocused();
    await without(app.box, /secret|Run/, [...many, ...back, '"Later', ...many, ...back]);
    await expect(app.box).toHaveValue("Later");

    // A waiting message in the box is changed like any text, and only as far as it was changed.
    await app.box.press("Enter");
    await press(app.box, ['"Half a thought']);
    await app.waiting.getByRole("button", { name: "Edit" }).click();
    await expect(app.box).toHaveValue("Later");
    await press(app.box, ['" today', ...many]);
    await expect(app.box).toHaveValue("Later");
    await app.page.getByTestId("queued-composer-editing").getByRole("button").click();
    await expect(app.box).toHaveValue("Half a thought");
    await without(app.box, /Later|today/, [...many, ...back]);
    await expect(app.box).toHaveValue("Half a thought");

    // Also when what comes into the box reads the same as what was in it.
    const editing = app.page.getByTestId("queued-composer-editing");
    await press(app.box, [
      desktopShortcut("a"),
      '"Later private',
      ...Array.from(" private", () => "Backspace"),
    ]);
    await expect(app.box).toHaveValue("Later");
    await app.waiting.getByRole("button", { name: "Edit" }).click();
    await expect(editing).toBeVisible();
    await without(app.box, /private|Half/, [...many, ...back]);
    await expect(app.box).toHaveValue("Later");
    expect(await press(app.box, ['" today', UNDO])).toEqual(["Later today", "Later"]);
    await editing.getByRole("button").click();
    await expect(editing).toHaveCount(0);
    await without(app.box, /today|private|Half/, [...back, ...many, ...back]);
    await expect(app.box).toHaveValue("Later");

    // The same box on the page for a new thread goes from one message to the next.
    await openNewThread(app.page);
    await press(app.fresh, ['"Third secret', UNDO, REDO, "Enter"]);
    await expect(app.fresh).toHaveCount(0);
    await openNewThread(app.page);
    await expect(app.fresh).toHaveValue("");
    await without(app.fresh, /secret/, [...many, ...back]);
  } finally {
    await app.close();
  }
});

test("undo brings nothing that was deleted into the next message, also when the box was empty", async () => {
  const otherFolder = await makeWorkspace("message-box-other");
  const app = await start("drive", [otherFolder]);
  try {
    const typeAndDelete = ['"A secret', desktopShortcut("a"), "Backspace"];
    const all = [UNDO, UNDO, UNDO, REDO, REDO, REDO];
    const nothing = all.map(() => "");

    // A picture is sent without a word.
    await app.run("first");
    await press(app.box, typeAndDelete);
    await pasteTinyPng(app.page, "picture.png");
    await expect(app.page.locator(".composer-attachment--image")).toHaveCount(1);
    await app.box.press("Enter");
    await expect(app.waiting).toHaveCount(1);
    expect(await press(app.box, all)).toEqual(nothing);

    // New thread is pressed again, for the same folder and for another one.
    await openNewThread(app.page);
    const other = basename(otherFolder);
    const folder = app.page.locator(".new-thread__workspace option:checked");
    // At once, before the rest of the app can have answered.
    await press(app.fresh, typeAndDelete);
    const atOnce = await app.fresh.evaluate(async (box: HTMLTextAreaElement) => {
      const buttons = document.querySelectorAll<HTMLElement>(".sidebar button");
      [...buttons].find(({ textContent }) => textContent?.trim() === "New thread")!.click();
      await Promise.resolve();
      box.focus();
      document.execCommand("undo");
      return box.value;
    });
    expect(atOnce).toBe("");
    for (const [button, name] of [
      ["New thread", app.folder],
      [`New thread in ${other}`, other],
      ["New thread", app.folder],
    ] as const) {
      await press(app.fresh, typeAndDelete);
      await app.page.locator(".sidebar").getByRole("button", { name: button, exact: true }).click();
      await expect(folder).toHaveText(name);
      expect(await press(app.fresh, all)).toEqual(nothing);
    }

    // What only changes its folder is still the same message.
    await press(app.fresh, ['"Half a thought']);
    await app.page.locator(".new-thread__workspace").selectOption({ label: other });
    await expect(folder).toHaveText(other);
    expect(await press(app.fresh, [UNDO, REDO])).toEqual(["", "Half a thought"]);
  } finally {
    await app.close();
  }
});
