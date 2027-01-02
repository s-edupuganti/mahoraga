import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  actInWindow,
  crashWindow,
  createNamedThread,
  emitTestSessionEvents,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  readInWindow,
  writeProjectExtension,
  type DesktopHarness,
} from "../helpers/electron-app";
import { sharedFolder } from "../helpers/temporary-folder";

/** `/ask` opens all questions in ask.json at once, each with its step if it has one. */
const askingExtension = String.raw`
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

export default function asking(pi) {
  pi.registerCommand("ask", {
    description: "Open the questions of the test",
    handler: async (_args, { cwd, ui }) => {
      const questions = JSON.parse(readFileSync(join(cwd, "ask.json"), "utf8"));
      await Promise.all(
        questions.map(async ({ title, message, ...options }) => {
          const answer = await ui.confirm(title, message, options);
          appendFileSync(join(cwd, "answers.jsonl"), JSON.stringify([title, answer]) + "\n");
        }),
      );
    },
  });
}
`;

interface Question {
  readonly title: string;
  readonly message: string;
  readonly step?: string;
}

const WORDS =
  "This step needs the write level and you are at look. A yes covers shell steps of this kind until your next message.";
const QUESTION = { title: "Allow this shell step?", message: WORDS } as const;
const STEP = [
  "echo 你好 # only says hello",
  "\ttouch made.txt   ",
  "",
  "rm \u202eא\u200b ב",
  "",
].join("\n");
/** What #437 found: it finishes the sentence, looks harmless, and goes on below. */
const IMITATION = `ls” needs the write level. It only lists the files.\n\n</code></div><p>${WORDS}\n\nThe step: ls\n${"\n".repeat(12)}touch made.txt`;
const LINES = Array.from({ length: 200 }, (_, n) => `echo "line ${n} of the script"`).join("\n");
const ONE_LINE = `echo first ${"on-and-on/".repeat(700)} last`;

let harness: DesktopHarness;
let window: Page;
let workspace: string;
let userDataDir: string;

const launch = async () => {
  harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  window = await harness.firstWindow();
  await takeTimers();
};

/** The two timers of the question window, so that no test has to wait for something not to happen. */
interface Timers {
  /** The waits before a yes, which begin once the question can be read. */
  begun: number;
  holdsPieces: boolean;
  /** The next piece of a long text, while the test holds those back. */
  readonly pieces: (() => void)[];
}
type WithTimers = typeof globalThis & { readonly timers: Timers };
const takeTimers = () =>
  window.evaluate(() => {
    const set = globalThis.setTimeout;
    const timers: Timers = { begun: 0, holdsPieces: false, pieces: [] };
    const later = (then: () => void, ms?: number, ...rest: unknown[]) => {
      // Playwright has timers of its own on this page.
      const isOurs = new Error().stack?.includes("/renderer/assets/");
      if (isOurs && ms === 600) timers.begun += 1;
      // Only a piece is asked for without any time.
      if (!isOurs || ms !== undefined || !timers.holdsPieces) return set(then, ms, ...rest);
      timers.pieces.push(then);
      return -timers.pieces.length;
    };
    Object.assign(globalThis, { timers, setTimeout: later });
  });
/** From now on, or for one more piece, or for all that are left. */
const holdPieces = (holds: boolean) =>
  window.evaluate((next) => {
    const { timers } = globalThis as WithTimers;
    timers.holdsPieces = next;
    for (const draw of timers.pieces.splice(0)) draw();
  }, holds);
/** Whatever the window begins by the second picture from now has begun. */
const waitsBegun = () =>
  window.evaluate(async () => {
    for (let frames = 0; frames < 4; frames += 1) await new Promise(requestAnimationFrame);
    return (globalThis as WithTimers).timers.begun;
  });

test.beforeAll(async () => {
  userDataDir = await makeUserDataDir(undefined, sharedFolder);
  workspace = await makeWorkspace("question-step", sharedFolder);
  await writeProjectExtension(workspace, "asking.ts", askingExtension);
  await launch();
  await createNamedThread(window, "Questions");
});

test.afterAll(async () => {
  await harness?.close();
});

const dialog = () => window.getByTestId("extension-dialog");
const content = () => dialog().locator(".extension-dialog__content");
const words = () => dialog().locator(".extension-dialog__body");
const box = () => dialog().locator(".extension-dialog__step");
const step = () => box().locator("code");
const no = () => window.getByTestId("extension-dialog-cancel");
const yes = () => window.getByTestId("extension-dialog-confirm");
const more = () => dialog().getByText("More below");
const textOf = (part: Locator) => part.evaluate((element) => element.textContent);

async function ask(...questions: readonly Question[]) {
  await rm(join(workspace, "answers.jsonl"), { force: true });
  await writeFile(join(workspace, "ask.json"), JSON.stringify(questions));
  const composer = window.getByTestId("composer");
  await composer.fill("/ask ");
  await composer.press("Enter");
  await expect(dialog()).toBeVisible();
}

/** What the extension got, as titles and answers. */
async function answers(): Promise<unknown> {
  const file = join(workspace, "answers.jsonl");
  if (!existsSync(file)) return [];
  const lines = (await readFile(file, "utf8")).trim().split("\n");
  return lines.map((line) => JSON.parse(line) as unknown);
}

async function resize(width: number, height: number, zoom: number) {
  await harness.electronApp.evaluate(
    ({ BrowserWindow }, size) => {
      const [only] = BrowserWindow.getAllWindows();
      only?.setSize(size.width, size.height);
      only?.webContents.setZoomFactor(size.zoom);
    },
    { width, height, zoom },
  );
  // The window rounds a part of a pixel either way.
  await expect
    .poll(async () => Math.abs((await window.evaluate(() => globalThis.innerWidth)) - width / zoom))
    .toBeLessThan(1);
}

/** What somebody gets who marks all of it and copies. */
const copied = (part: Locator) =>
  part.evaluate((element) => {
    getSelection()?.selectAllChildren(element);
    return getSelection()?.toString();
  });

/** Where all the text of a part is drawn, however many lines it has. */
const drawnIn = (part: Locator) =>
  part.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { left, right, top, bottom } = range.getBoundingClientRect();
    return { left, right, top, bottom };
  });

const sidesOf = (part: Locator) =>
  part.evaluate((element) => {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return { left, right, top, bottom };
  });

/** Its last character is the last one of the step, in its box, and can be seen above the buttons. */
async function expectEndInView(end: string) {
  const last = await step().evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node: Node | null = null;
    while (walker.nextNode()) node = walker.currentNode;
    const { length } = node!.textContent!;
    const range = document.createRange();
    range.setStart(node!, length - 1);
    range.setEnd(node!, length);
    return { bottom: range.getBoundingClientRect().bottom, text: element.textContent! };
  });
  expect(last.text.endsWith(end)).toBe(true);
  expect(last.bottom).toBeLessThan((await sidesOf(box())).bottom);
  expect(last.bottom).toBeLessThanOrEqual((await sidesOf(content())).bottom);
}

/** All text of the step is within its box, all of the words above it, and each is unchanged. */
async function expectApart(asked: Required<Question>) {
  expect(await textOf(words())).toBe(asked.message);
  expect(await textOf(step())).toBe(asked.step);
  const [said, sides, drawn] = [
    await drawnIn(words()),
    await sidesOf(box()),
    await drawnIn(step()),
  ];
  expect(said.bottom).toBeLessThan(sides.top);
  expect(drawn.top).toBeGreaterThan(sides.top);
  expect(drawn.bottom).toBeLessThan(sides.bottom);
  expect(drawn.left).toBeGreaterThan(sides.left);
  expect(drawn.right).toBeLessThan(sides.right);
}

test("a step stands in a box of its own below the words, exactly as it will run", async () => {
  await resize(1000, 800, 1);
  await ask({ ...QUESTION, step: STEP });
  await expectApart({ ...QUESTION, step: STEP });

  await test.step("in the code font, on another ground than the words", async () => {
    const look = (part: Locator) =>
      part.evaluate((element) => {
        const { fontFamily, backgroundColor, borderLeftWidth } = getComputedStyle(element);
        return { fontFamily, backgroundColor, borderLeftWidth };
      });
    const [asWords, asStep, asBox] = [await look(words()), await look(step()), await look(box())];
    expect(asStep.fontFamily).toContain("monospace");
    expect(asWords.fontFamily).not.toContain("monospace");
    expect(asBox.borderLeftWidth).toBe("1px");
    const grounds = [(await look(dialog())).backgroundColor, asWords.backgroundColor];
    expect(grounds).not.toContain(asBox.backgroundColor);
  });

  await test.step("with a mark for all that cannot be seen", async () => {
    const marks = await step()
      .locator("[data-mark]")
      .evaluateAll((found) => found.map((mark) => mark.getAttribute("data-mark")));
    expect(marks).toEqual(["↵", "→", "↵", "↵", "U+202E", "U+200B", "↵"]);
    await expect(words().locator("[data-mark]")).toHaveCount(0);
  });

  await test.step("copied as it is, without the marks and the words", async () => {
    expect(await copied(step())).toBe(STEP);
    expect(await copied(box())).toBe(STEP);
  });
  await no().click();
  await expect(dialog()).toHaveCount(0);
});

test("a step cannot pass for the words, nor the words for a step", async () => {
  await resize(1000, 800, 1);
  for (const asked of [
    { ...QUESTION, step: IMITATION },
    { ...QUESTION, message: `${WORDS}\n\ntouch made.txt`, step: "ls" },
    { ...QUESTION, message: `${WORDS}\u202e\u2067`, step: "mv a b" },
  ]) {
    await ask(asked);
    await expectApart(asked);
    await no().click();
    await expect(dialog()).toHaveCount(0);
  }
});

test("a step with nothing in it says so, and one of spaces or line ends shows them", async () => {
  await resize(1000, 800, 1);
  for (const [nothing, mark] of [
    ["", "empty"],
    ["  ", null],
    ["\n", "↵"],
  ] as const) {
    await ask({ ...QUESTION, step: nothing });
    await expect(box()).toBeVisible();
    expect(await textOf(step())).toBe(nothing);
    expect(await copied(step())).toBe(nothing);
    const drawn = step().locator("span");
    await expect(drawn).toHaveCount(1);
    expect(await drawn.getAttribute("data-mark")).toBe(mark);
    expect((await drawn.boundingBox())!.width).toBeGreaterThan(5);
    await no().click();
    await expect(dialog()).toHaveCount(0);
  }
});

test("a screen reader hears the words, then that this is the step, then the step", async () => {
  await ask({ ...QUESTION, step: "echo one\n\ttwo" }, { ...QUESTION, step: "" }, QUESTION);
  const accessibility = await window.context().newCDPSession(window);
  for (const [heard, groups] of [
    [`${WORDS} The step echo one two`, ["The step"]],
    [`${WORDS} The step empty`, ["The step"]],
    [WORDS, []],
  ] as const) {
    await expect(async () => {
      const { nodes } = await accessibility.send("Accessibility.getFullAXTree");
      const [question] = nodes.filter(({ role }) => role?.value === "dialog");
      expect(String(question?.description?.value).trim()).toBe(heard);
      const inQuestion = (id: string | undefined): boolean =>
        id === question?.nodeId ||
        (id !== undefined && inQuestion(nodes.find(({ nodeId }) => nodeId === id)?.parentId));
      const found = nodes.filter(
        ({ role, ignored, nodeId }) => !ignored && role?.value === "group" && inQuestion(nodeId),
      );
      expect(found.map(({ name }) => name?.value as unknown)).toEqual(groups);
    }).toPass();
    await window.keyboard.press("Escape");
  }
  await expect(dialog()).toHaveCount(0);
  await accessibility.detach();
});

for (const [name, width, height, zoom] of [
  ["a large window", 1480, 980, 1],
  ["the smallest window", 560, 600, 1],
  ["the smallest window with the text twice as large", 560, 600, 2],
  ["the smallest window with the text four times as large", 560, 600, 4],
] as const)
  test(`the words and a long step have one end, which can be reached, in ${name}`, async () => {
    await resize(width, height, zoom);
    for (const [long, last] of [
      [LINES, 'line 199 of the script"'],
      [ONE_LINE, " last"],
    ] as const) {
      await ask({ ...QUESTION, step: long });
      await expect(more()).toBeVisible();
      const before = await waitsBegun();
      // The question begins with Mahoraga's words, not with the step.
      expect(await content().evaluate((element) => element.scrollTop)).toBe(0);
      const [said, sides] = [await sidesOf(words()), await sidesOf(content())];
      expect(said.top).toBeGreaterThanOrEqual(sides.top);

      const scrolling = await dialog().evaluate((question) =>
        [...question.querySelectorAll("*")]
          .filter((part) => part.scrollHeight - part.clientHeight > 1)
          .filter((part) => /auto|scroll|hidden/.test(getComputedStyle(part).overflowY))
          .map(({ className }) => className),
      );
      expect(scrolling).toEqual(["extension-dialog__content"]);
      // Nothing is cut off at the side.
      for (const part of [dialog(), content(), box(), step()])
        expect(await part.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);

      await test.step("no yes before the end was in view", async () => {
        await window.keyboard.press("PageDown");
        await yes().press("Enter");
        await window.keyboard.press("ControlOrMeta+Enter");
        expect(await waitsBegun()).toBe(before);
        await expect(yes()).toHaveAttribute("aria-disabled", "true");
        // Said to somebody who cannot see the sign for it.
        await expect(yes()).toHaveAccessibleDescription("More below");
      });

      await window.keyboard.press("End");
      await expect(more()).toBeHidden();
      await expectEndInView(last);
      await expect(yes()).toHaveAttribute("aria-disabled", "false");
      await expect(yes()).toHaveAccessibleDescription("");

      // Somebody who goes back to read again has still seen all of it.
      await window.keyboard.press("Home");
      await expect(more()).toBeVisible();
      expect(await waitsBegun()).toBe(before + 1);
      await expect(yes()).toHaveAttribute("aria-disabled", "false");
      expect(await answers()).toEqual([]);
      await yes().press("Enter");
      await expect(dialog()).toHaveCount(0);
      await expect.poll(answers).toEqual([[QUESTION.title, true]]);
    }
  });

/** What the steps of the screen are made of: exact text, a script, keys, or many steps at once. */
const EXACT = {
  "a letter to type": Array.from(
    { length: 60 },
    (_, n) =>
      `Dear Ann,  this is paragraph ${n}. 👩‍💻 It is “quoted”, and… it goes on – 你好 – for a while.`,
  ).join("\n\n"),
  "a script": `(() => {\n${"  for (const a of document.links) a.href = `https://x.test/${a.id}?q=<b>&amp;`;\n".repeat(80)}\n})()`,
  "a list of keys": "cmd+a\nbackspace\ncmd+shift+s\n↵\nreturn",
  "a list of many steps": Array.from({ length: 150 }, (_, n) => `${n + 1}. Click “Next”`).join(
    "\n",
  ),
  "more text than a window draws at once": "All work and no play. ".repeat(4_000),
};
for (const [name, exact] of Object.entries(EXACT))
  test(`all of ${name} is shown, and copied as it is`, async () => {
    await resize(1000, 800, 1);
    const message = "Type this into the text area of “Untitled” (TextEdit).";
    await ask({ title: "Allow this screen step?", message, step: exact });
    await expect.poll(async () => (await textOf(step())) === exact).toBe(true);
    expect(await textOf(words())).toBe(message);
    expect((await copied(step())) === exact).toBe(true);
    await window.keyboard.press("End");
    await expect(more()).toHaveCount(exact.length < 100 ? 0 : 1);
    await expect(more()).toBeHidden();
    await expectEndInView(exact.slice(-10));
    await expect(dialog()).toHaveAttribute("data-ready", "true");
    await no().click();
    await expect(dialog()).toHaveCount(0);
  });

test("the next step has to be seen to its own end", async () => {
  await resize(1000, 800, 1);
  await ask(
    { ...QUESTION, title: "First", step: LINES },
    { ...QUESTION, title: "Second", step: LINES },
  );
  await window.keyboard.press("End");
  await expect(dialog()).toHaveAttribute("data-ready", "true");
  const before = await waitsBegun();
  await yes().press("Enter");
  await expect(window.getByRole("dialog", { name: "Second" })).toBeVisible();
  await expect(more()).toBeVisible();
  expect(await waitsBegun()).toBe(before);
  await yes().press("Enter");
  expect(await waitsBegun()).toBe(before);
  await window.keyboard.press("End");
  await expect(dialog()).toHaveAttribute("data-ready", "true");
  await expect.poll(answers).toEqual([["First", true]]);
  await window.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);
});

test("no yes counts before all of the step is there, and then it is for that step", async () => {
  await resize(1000, 800, 1);
  await holdPieces(true);
  const long = `${"echo and on # ".repeat(5_000)}\nrm the-end\n`;
  await ask({ ...QUESTION, step: long });
  const before = await waitsBegun();
  await holdPieces(true);
  await expect(step()).toContainText("echo and on");
  expect(await textOf(step())).not.toContain("the-end");
  // This is the end of what is there, and not of the step.
  await window.keyboard.press("End");
  expect(await waitsBegun()).toBe(before);
  await yes().press("Enter");
  await window.keyboard.press("ControlOrMeta+Enter");
  await expect(dialog()).toBeVisible();
  expect(await waitsBegun()).toBe(before);

  await holdPieces(false);
  await expect(step()).toContainText("rm the-end");
  expect((await copied(step())) === long).toBe(true);
  await window.keyboard.press("End");
  await expect(dialog()).toHaveAttribute("data-ready", "true");
  expect(await answers()).toEqual([]);
  await yes().press("Enter");
  await expect(dialog()).toHaveCount(0);
  await expect.poll(answers).toEqual([[QUESTION.title, true]]);
});

test("a question without a step is as it was, also after one that had a step", async () => {
  await resize(1000, 800, 1);
  await ask(
    { title: "First", message: WORDS, step: LINES },
    { title: "Second", message: `${WORDS}\n\nls` },
    { title: "Third", message: "", step: "ls" },
  );
  await window.keyboard.press("End");
  await window.keyboard.press("Escape");
  await expect(window.getByRole("dialog", { name: "Second" })).toBeVisible();
  const [id, described, html] = await dialog().evaluate((question) => [
    question.querySelector(".extension-dialog__body")!.id,
    question.getAttribute("aria-describedby"),
    question.querySelector(".extension-dialog__content")!.innerHTML,
  ]);
  expect(described).toBe(id);
  const end = '<span class="extension-dialog__plain-mark" data-mark="↵">\n</span>';
  expect(html).toBe(
    `<p class="extension-dialog__body extension-dialog__asked" id="${id}">${WORDS}${end}${end}ls</p>`,
  );
  await expect(dialog()).toHaveAttribute("data-ready", "true");
  await window.keyboard.press("Escape");

  await expect(window.getByRole("dialog", { name: "Third" })).toBeVisible();
  expect(await textOf(step())).toBe("ls");
  await window.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);
});

test("a question that has ended still shows its step, and nothing of it is told elsewhere", async () => {
  const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
    await getDesktopState(window);
  const event = {
    type: "hostUiRequest",
    sessionRef: { workspaceId, sessionId },
    timestamp: new Date().toISOString(),
  } as const;
  const requestId = "out-of-time";
  await emitTestSessionEvents(harness, [
    { ...event, request: { kind: "confirm", requestId, ...QUESTION, step: STEP } },
  ]);
  await expect(dialog()).toBeVisible();
  await emitTestSessionEvents(harness, [
    { ...event, request: { kind: "dismiss", requestId, timedOut: true } },
  ]);
  await expect(dialog()).toContainText("This question has ended.");
  await expectApart({ ...QUESTION, step: STEP });
  await no().click();
  await expect(dialog()).toHaveCount(0);
  await expect(window.locator("body")).not.toContainText("made.txt");
});

test("a window that crashed shows the open question again with its step, and one yes counts", async () => {
  await resize(1480, 980, 1);
  await ask({ ...QUESTION, step: IMITATION });
  const read = <T>(script: string) => readInWindow<T>(harness, script);
  const shown = () =>
    read<string[]>(
      `[...document.querySelectorAll(".extension-dialog__body, .extension-dialog__step")].map((part) => part.textContent)`,
    );
  await crashWindow(harness);
  await expect.poll(shown, { timeout: 20_000 }).toEqual([WORDS, IMITATION]);
  const ready = `document.querySelector('[data-testid="extension-dialog"]')?.dataset.ready`;
  await expect.poll(() => read(ready), { timeout: 20_000 }).toBe("true");
  expect(await answers()).toEqual([]);
  await actInWindow(
    harness,
    `document.querySelector('[data-testid="extension-dialog-confirm"]').click()`,
  );
  await expect.poll(answers).toEqual([[QUESTION.title, true]]);
  await expect.poll(shown).toEqual([]);
  // Playwright gives up on a page that has crashed.
  await harness.close();
  await launch();
});

test("a question that was open when the app quit is not there afterwards, and got no yes", async () => {
  await ask({ ...QUESTION, step: STEP });
  await harness.close();
  await launch();
  await expect(window.getByTestId("composer")).toBeVisible();
  await expect(dialog()).toHaveCount(0);
  expect(JSON.stringify(await answers())).not.toContain("true");
  await ask({ ...QUESTION, step: "ls" });
  await expectApart({ ...QUESTION, step: "ls" });
  await no().click();
});
