import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  writeProjectExtension,
  type DesktopHarness,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

/** `/ask` and its tool open all questions in ask.json at once, as any extension can. */
const askingExtension = String.raw`
import { readFileSync } from "node:fs";
import { join } from "node:path";

async function ask(_args, { cwd, ui }) {
  const questions = JSON.parse(readFileSync(join(cwd, "ask.json"), "utf8"));
  const answers = questions.map(({ kind, title, value }) => ui[kind](title, value));
  for (const answer of answers) ui.notify("Answer: " + JSON.stringify(await answer), "info");
}

export default function asking(pi) {
  pi.registerCommand("ask", { description: "Open the questions of the test", handler: ask });
  pi.registerTool({
    name: "ask_person",
    label: "Ask the person",
    description: "Opens the questions of the test",
    parameters: { type: "object", properties: {} },
    execute: async (_id, _input, _signal, _onUpdate, ctx) => {
      await ask(undefined, ctx);
      return { content: [{ type: "text", text: "asked" }], details: {} };
    },
  });
}
`;

const ZERO_WIDTH = "\u200b";
const RIGHT_TO_LEFT = "\u202e";
const PRINTED = `a\tb  c${RIGHT_TO_LEFT}def${ZERO_WIDTH}ghi`;
const COMMAND = [
  "echo hello # only says hello",
  "touch made.txt   ",
  `printf '%s' '${PRINTED}' > printed.txt`,
].join("\n");
const LONG = Array.from({ length: 120 }, (_, n) => `echo "line ${n} of the script"`).join("\n");

let harness: DesktopHarness;
let window: Page;
let workspace: string;
let closeServer: () => Promise<void>;

test.beforeAll(async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  workspace = await makeWorkspace("question-window");
  await writeProjectExtension(workspace, "asking.ts", askingExtension);
  const server = await startScriptedOpenAiServer(({ messages, toolNames }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    if (messages.at(-1)?.role === "tool") return { text: "Finished." };
    return messages.at(-1)?.content.includes("Ask me.")
      ? { tool: "ask_person", args: {} }
      : { tool: "bash", args: { command: COMMAND } };
  });
  closeServer = server.close;
  const model = { defaultProvider: "scripted-test", defaultModel: "scripted" };
  const enabledModels = ["scripted-test/scripted"];
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false, enabledModels });
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ ...model, enabledModels }));
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "scripted-test": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: userDataDir,
      MAHORAGA_FREEFALL_APP: join(userDataDir, "Freefall.app"),
      MAHORAGA_LEVEL: "look",
    },
  });
  window = await harness.firstWindow();
  await createNamedThread(window, "Questions");
});

test.afterAll(async () => {
  await harness?.close();
  await closeServer?.();
});

const dialog = () => window.getByTestId("extension-dialog");
const body = () => dialog().locator(".extension-dialog__body");
const no = () => window.getByTestId("extension-dialog-cancel");
const yes = () => window.getByTestId("extension-dialog-confirm");
const more = () => dialog().getByText("More below");

/** In view as a whole, and not under anything, such as the window's own buttons. */
async function expectReachable(...parts: readonly Locator[]) {
  for (const part of parts) {
    await expect(part).toBeInViewport({ ratio: 1 });
    const covered = await part.evaluate((element) => {
      const { left, top, width, height } = element.getBoundingClientRect();
      const steps = Array.from({ length: 19 }, (_, n) => (n + 1) / 20);
      // Not at the very corners, which are round.
      return steps.filter((x) =>
        [0.3, 0.7].some(
          (y) => !element.contains(document.elementFromPoint(left + x * width, top + y * height)),
        ),
      );
    });
    expect(covered).toEqual([]);
  }
}

async function send(text: string) {
  const composer = window.getByTestId("composer");
  await composer.fill(text);
  await composer.press("Enter");
}

interface Question {
  readonly kind: "confirm" | "select" | "input" | "editor";
  readonly title: string;
  readonly value: unknown;
}

async function ask(...questions: readonly Question[]) {
  await writeFile(join(workspace, "ask.json"), JSON.stringify(questions));
  await send("/ask ");
  await expect(dialog()).toBeVisible();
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

/** Where each of these words is drawn, in the order given. */
const drawn = (words: readonly string[], where = body()) =>
  where.evaluate((element, wanted) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const places: { node: Text; from: number }[] = [];
    let length = 0;
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      places.push({ node, from: length });
      length += node.data.length;
    }
    return wanted.map((word) => {
      const at = (element.textContent ?? "").indexOf(word);
      const place = places.filter(({ from }) => from <= at).at(-1);
      if (at < 0 || !place) throw new Error(`Not shown: ${word}`);
      const range = document.createRange();
      range.setStart(place.node, at - place.from);
      range.setEnd(place.node, at - place.from + 1);
      const { left, top } = range.getBoundingClientRect();
      return { left: Math.round(left), top: Math.round(top) };
    });
  }, words);

test("a question shows the step exactly as it will run", async () => {
  await send("Go on.");
  await expect(window.getByRole("dialog", { name: "Allow this shell step?" })).toBeVisible();
  const message = `“${COMMAND}” needs the write level and you are at look. A yes covers shell steps of this kind until your next message.`;
  expect(await body().evaluate((element) => element.textContent)).toBe(message);

  await test.step("a second line is not part of the comment above it", async () => {
    const [comment, second] = await drawn(["# only says", "touch made"]);
    expect(second!.top).toBeGreaterThan(comment!.top);
  });

  await test.step("nothing hides, and nothing changes the order of what follows", async () => {
    const marks = await body()
      .locator("[data-mark]")
      .evaluateAll((found) =>
        found.map((mark) => [mark.getAttribute("data-mark"), mark.textContent]),
      );
    expect(marks).toEqual([
      ["↵", "\n"],
      ["↵", "\n"],
      ["→", "\t"],
      ["U+202E", RIGHT_TO_LEFT],
      ["U+200B", ZERO_WIDTH],
    ]);
    const [d, e, g] = await drawn(["def", "ef", "ghi"]);
    expect(e!.left).toBeGreaterThan(d!.left);
    expect(g!.left).toBeGreaterThan(e!.left);
  });

  await test.step("news from elsewhere in the app leaves the reader where they are", async () => {
    await resize(560, 600, 2);
    await expect(more()).toBeVisible();
    await window.keyboard.press("End");
    await expect(more()).toBeHidden();
    await window.evaluate(() => globalThis.window.piApp?.setThemeMode("dark"));
    await expect(window.locator("html")).toHaveCSS("color-scheme", "dark");
    await expect(more()).toBeHidden();
  });

  await test.step("copied and run as it is, without the marks", async () => {
    const copied = await body().evaluate((element) => {
      const selection = getSelection();
      selection?.selectAllChildren(element);
      return selection?.toString();
    });
    expect(copied).toBe(message);
    await yes().click();
    await expect(window.getByTestId("transcript")).toContainText("Finished.");
    expect(await readFile(join(workspace, "printed.txt"), "utf8")).toBe(PRINTED);
  });
});

/** Every word, number and sign of the shown text, from left to right as drawn, line by line. None of these lines is long enough to wrap. */
const inDrawnOrder = () =>
  body().evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const places: { node: Text; from: number }[] = [];
    let text = "";
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      places.push({ node, from: text.length });
      text += node.data;
    }
    const at = (index: number) => {
      const place = places.filter(({ from }) => from <= index).at(-1)!;
      return [place.node, index - place.from] as const;
    };
    const drawn: { word: string; line: number; left: number }[] = [];
    for (const { 0: word, index } of text.matchAll(/[A-Za-z0-9]+|\p{Nd}+|[\p{L}\p{M}]+|[^\s]/gu)) {
      const range = document.createRange();
      range.setStart(...at(index));
      const [node, last] = at(index + word.length - 1);
      range.setEnd(node, last + 1);
      const { left } = range.getBoundingClientRect();
      drawn.push({ word, line: text.slice(0, index).split("\n").length, left });
    }
    return drawn
      .map((one, order) => ({ ...one, order }))
      .sort((a, b) => a.line - b.line || a.left - b.left || a.order - b.order)
      .map(({ word }) => word)
      .join(" ");
  });

const inWrittenOrder = (text: string) =>
  [...text.matchAll(/[A-Za-z0-9]+|\p{Nd}+|[\p{L}\p{M}]+|[^\s]/gu)].map(([word]) => word).join(" ");

test("a title and choices are shown as carefully as the text", async () => {
  await resize(1000, 800, 1);
  // Pi's own example of a question before a dangerous command has it in the title.
  const title = `Dangerous command:\n\n  echo hi  # only says hi\n  rm ${RIGHT_TO_LEFT}א ב/\n\nAllow?`;
  const choices = [`Yes${ZERO_WIDTH}, a  b`, `No${RIGHT_TO_LEFT} way`];
  await ask({ kind: "select", title, value: choices });
  const heading = dialog().locator(".extension-dialog__title");
  const options = dialog().locator(".extension-dialog__option");
  const marksIn = (where: Locator) =>
    where
      .locator("[data-mark]")
      .evaluateAll((found) => found.map((mark) => mark.getAttribute("data-mark")));

  expect(await heading.evaluate((element) => element.textContent)).toBe(title);
  expect(await marksIn(heading)).toEqual(["↵", "↵", "↵", "U+202E", "↵", "↵"]);
  const [comment, command, from, to] = await drawn(["# only", "rm", "א", "ב/"], heading);
  expect(command!.top).toBeGreaterThan(comment!.top);
  expect(from!.left).toBeLessThan(to!.left);

  expect(await options.evaluateAll((all) => all.map((one) => one.textContent))).toEqual(choices);
  expect(await marksIn(options)).toEqual(["U+200B", "U+202E"]);
  await options.nth(1).click();
  await expect(window.getByTestId("extension-notices")).toContainText(
    `Answer: ${JSON.stringify(choices[1])}`,
  );
});

test("a long gap is a number, not an empty page", async () => {
  await resize(560, 600, 1);
  const step = `ls\n${" ".repeat(12_000)}touch x;${"\u3000".repeat(3_000)}touch y\n${" ".repeat(40)}z`;
  await ask({ kind: "confirm", title: "Allow this?", value: step });
  const marks = body().locator(".extension-dialog__code-mark");
  await expect(marks.first()).toHaveAttribute("data-mark", "12000 spaces");
  await expect(marks).toHaveCount(2);
  await expect(more()).toHaveCount(0);
  for (const { top } of await drawn(["touch x", "touch y", "z"]))
    expect(top).toBeLessThan((await no().boundingBox())!.y);
  const copied = await body().evaluate((element) => {
    getSelection()?.selectAllChildren(element);
    return [element.textContent, getSelection()?.toString()];
  });
  expect(copied).toEqual([step, step]);
  await no().click();
});

test("a very long step appears at once, and is drawn to its end without a pause", async () => {
  test.setTimeout(120_000);
  await resize(1000, 800, 1);
  const lines = Array.from({ length: 30_000 }, (_, n) => `echo ${n}\t# ${n}`);
  const step = [`a${ZERO_WIDTH}`.repeat(5_000), ...lines, "the end"].join("\n");
  await writeFile(
    join(workspace, "ask.json"),
    JSON.stringify([{ kind: "confirm", title: "A very long one", value: step }]),
  );
  // Asked by the agent, because news waits while a command of an extension asks.
  await send("Ask me.");
  await yes().click();
  await expect(dialog()).toContainText("A very long one");
  const length = () => body().evaluate((element) => element.textContent?.length ?? 0);
  expect(await length()).toBeLessThan(step.length);
  // There is more, also at the end of what is there already.
  const drawing = window.evaluate(async (whole) => {
    const find = (part: string) => document.querySelector(`.extension-dialog__${part}`);
    let signGone = false;
    let before = performance.now();
    let longest = 0;
    const start = before;
    while ((find("body")?.textContent?.length ?? 0) < whole) {
      signGone ||= find("more")?.getAttribute("data-shown") !== "true";
      await new Promise((done) => setTimeout(done));
      longest = Math.max(longest, performance.now() - before);
      before = performance.now();
    }
    return { all: before - start, longest, signGone };
  }, step.length);
  await window.keyboard.press("End");
  const { all, longest, signGone } = await drawing;
  expect(signGone).toBe(false);
  expect(await length()).toBe(step.length);
  // Below two seconds on a Mac, and above a minute when each piece draws those before it again.
  expect(all).toBeLessThan(20_000);
  expect(longest).toBeLessThan(all / 3);

  await window.keyboard.press("End");
  await expect(more()).toBeHidden();
  const [last] = await drawn(["the end"]);
  expect(last!.top).toBeLessThan((await no().boundingBox())!.y);
  const copied = await body().evaluate((element) => {
    getSelection()?.selectAllChildren(element);
    return [element.textContent, getSelection()?.toString()];
  });
  expect(copied.map((text) => text === step)).toEqual([true, true]);
  await no().click();
  await expect(dialog()).toHaveCount(0);

  await test.step("a title just as long says all the while that it goes on", async () => {
    await ask({ kind: "select", title: step, value: ["Yes", "No"] });
    const title = dialog().locator(".extension-dialog__title");
    const goesOn = dialog().getByText("The title goes on");
    await expect(goesOn).toBeVisible();
    await window.keyboard.press("Shift+Tab");
    await window.keyboard.press("End");
    await expect(goesOn).toBeVisible();
    await expect.poll(() => title.evaluate((e) => e.textContent?.length)).toBe(step.length);
    await window.keyboard.press("End");
    await expect(goesOn).toBeHidden();
    await window.keyboard.press("Escape");
    await expect(dialog()).toHaveCount(0);
  });
});

test("words written from right to left stay in the order they have in the step", async () => {
  await resize(1480, 980, 1);
  const lines = [
    "mv א ב",
    "mv  א  ב",
    "mv من إلى",
    "click ١٠ ٢٠",
    "cp א/ב/ג.txt ד-ה=ו",
    'echo "א1b.txt" 12 > ב | ג; rm ד # ה',
    'type "שלום עולם, מה שלומך? 3 או 4"',
  ];
  // The same few pieces in many orders, always the same ones.
  let seed = 7;
  const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
  const pieces = [..."א ב١٢ש/.=>|;#\"'-,:()&12a", "שלום", "من", "a1", " ", "  ", "\t"];
  pieces.push(RIGHT_TO_LEFT, "\u2067", "\u2069", "\u200f", "\u061c");
  for (let line = 0; line < 80; line += 1)
    lines.push(Array.from({ length: 14 }, () => pieces[next(pieces.length)]).join(""));
  const step = lines.join("\n");
  await ask({ kind: "confirm", title: "Allow this?", value: step });

  expect(await inDrawnOrder()).toBe(inWrittenOrder(step));
  const [from, to] = await drawn(["א ב", "ב\n"]);
  expect(from!.left).toBeLessThan(to!.left);
  const spaces = body().locator(".extension-dialog__spaces");
  expect((await spaces.allTextContents()).slice(0, 2)).toEqual(["  ", "  "]);
  expect(await body().evaluate((element) => element.textContent)).toBe(step);
  await no().click();
});

test("a question is announced once, with its title, and without the drawn line ends", async () => {
  await ask({ kind: "confirm", title: "Allow this?", value: `one\n\ttwo${ZERO_WIDTH}three` });
  const accessibility = await window.context().newCDPSession(window);
  const { nodes } = await accessibility.send("Accessibility.getFullAXTree");
  const found = nodes.filter(({ role }) => role?.value === "dialog");
  expect(found.map((one) => [one.name?.value, one.description?.value] as unknown[])).toEqual([
    ["Allow this?", `one two U+200B ${ZERO_WIDTH}three`],
  ]);
  const read = nodes.filter(({ ignored, role }) => !ignored && role?.value === "StaticText");
  expect(read.filter(({ name }) => /[↵→]/.test(String(name?.value)))).toEqual([]);
  await accessibility.detach();
  await no().click();
});

for (const [name, width, height, zoom] of [
  ["the smallest window", 560, 600, 1],
  ["the smallest window with the text twice as large", 560, 600, 2],
  ["a large window", 1480, 980, 1],
] as const) {
  test(`a long question can be read to its end and answered in ${name}`, async () => {
    await resize(width, height, zoom);
    await ask({ kind: "confirm", title: "Allow this shell step?", value: LONG });
    const inView = async () => {
      await expectReachable(dialog().getByText("Allow this shell step?"), no(), yes());
      await expect(no()).toBeFocused();
    };
    const endShown = async () => {
      const [end] = await drawn(["line 119 of"]);
      return end!.top < (await no().boundingBox())!.y;
    };
    await inView();
    await expect(more()).toBeVisible();
    expect(await endShown()).toBe(false);

    await window.keyboard.press("End");
    await expect(more()).toBeHidden();
    await inView();
    expect(await endShown()).toBe(true);

    await window.keyboard.press("Home");
    await expect(more()).toBeVisible();
    for (const key of ["ArrowDown", "PageDown", "ArrowUp", "PageUp"]) {
      const before = (await drawn(["line 0 of"]))[0]!.top;
      await window.keyboard.press(key);
      const moved = async () => Math.sign((await drawn(["line 0 of"]))[0]!.top - before);
      await expect.poll(moved, { message: key }).toBe(key.endsWith("Down") ? -1 : 1);
    }

    await body().hover();
    await window.mouse.wheel(0, 100_000);
    await expect(more()).toBeHidden();
    await no().click();
    await expect(dialog()).toHaveCount(0);
  });
}

test("the next question is read from its own beginning, and the keys answer as before", async () => {
  await resize(560, 600, 1);
  const long = { kind: "confirm", title: "Allow this?", value: LONG } as const;
  await ask({ ...long, title: "The first" }, { ...long, title: "The second" }, long);
  await window.keyboard.press("End");
  await expect(more()).toBeHidden();
  await window.keyboard.press("ControlOrMeta+Enter");
  await expect(window.getByRole("dialog", { name: "The second" })).toBeVisible();
  await expect(window.getByTestId("extension-notices")).toContainText("Answer: true");
  await expect(more()).toBeVisible();
  await expect(no()).toBeFocused();

  await test.step("also after a click in the text", async () => {
    await body().click({ position: { x: 20, y: 20 } });
    await window.keyboard.press("Shift+Tab");
    await expect(yes()).toBeFocused();
    await window.keyboard.press("Tab");
    await expect(no()).toBeFocused();
    await body().click({ position: { x: 20, y: 20 } });
    await window.keyboard.press("Escape");
    await expect(window.getByRole("dialog", { name: "Allow this?" })).toBeVisible();
  });
  await no().press("Enter");
  await expect(dialog()).toHaveCount(0);
  await expect(window.getByTestId("extension-notices")).toContainText("Answer: false");
});

test("a title that is too long can be read to its end from the keyboard", async () => {
  await resize(560, 600, 1);
  const name = `The first line. ${"It goes on and on. ".repeat(60)}The last line.`;
  const title = () => dialog().locator(".extension-dialog__title");
  const left = () => title().evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop);
  for (const [question, first] of [
    [{ kind: "confirm", title: name, value: LONG }, no()],
    [{ kind: "input", title: name, value: "Name" }, dialog().getByPlaceholder("Name")],
    [{ kind: "select", title: name, value: ["Alpha", "Beta"] }, dialog().getByText("Alpha")],
  ] as const) {
    await ask(question, question);
    await expect(first).toBeFocused();
    expect(await left()).toBeGreaterThan(100);
    const goesOn = dialog().getByText("The title goes on");
    await expect(goesOn).toBeVisible();
    const content = dialog().locator(".extension-dialog__content");
    const before = await content.evaluate((element) => element.scrollTop);
    await window.keyboard.press("Shift+Tab");
    await expect(title()).toBeFocused();
    await window.keyboard.press("PageDown");
    await window.keyboard.press("End");
    await expect.poll(left).toBeLessThanOrEqual(1);
    await expect(goesOn).toBeHidden();
    expect(await content.evaluate((element) => element.scrollTop)).toBe(before);
    await window.keyboard.press("Tab");
    await expect(first).toBeFocused();

    // The next question takes its place, and is read from its own first line.
    await window.keyboard.press("Escape");
    await expect.poll(() => title().evaluate((element) => element.scrollTop)).toBe(0);
    await expect(first).toBeFocused();
    await window.keyboard.press("Escape");
    await expect(dialog()).toHaveCount(0);
  }
});

test("the next question gets the keyboard, wherever it was in the one before", async () => {
  await resize(560, 600, 1);
  const name = `The first line. ${"It goes on and on. ".repeat(60)}The last line.`;
  const title = dialog().locator(".extension-dialog__title");
  const field = dialog().locator("input, textarea");
  const text = body();
  const submit = window.getByTestId("extension-dialog-submit");
  const option = (text: string) => dialog().getByRole("button", { name: text });
  // The same kind of question again keeps its parts on the page, and with them the keyboard.
  for (const [kind, value, first, others] of [
    ["confirm", LONG, no(), [title, text, yes()]],
    ["input", "Name", field, [title, submit, no()]],
    ["editor", "Text", field, [title, submit, no()]],
    ["select", ["Alpha", "Beta"], option("Alpha"), [title, option("Beta"), no()]],
  ] as const) {
    const places = [first, ...others, undefined];
    await ask(...[...places, first].map((_, n) => ({ kind, title: `${n} ${name}`, value })));
    for (const [n, place] of places.entries()) {
      await expect(dialog().getByText(`${n} The first line.`)).toBeVisible();
      await expect(first).toBeFocused();
      if (kind === "input" || kind === "editor") {
        await expect(field).toHaveValue(kind === "editor" ? "Text" : "");
        await field.pressSequentially("mine");
      }
      if (place === title) await window.keyboard.press("Shift+Tab");
      else if (place === text) await text.click({ position: { x: 20, y: 20 } });
      else if (place) await place.focus();
      // Not on anything, as after a click beside the question.
      else await first.blur();
      if (place && place !== text) await expect(place).toBeFocused();
      if (place && n % 2) await window.keyboard.press("Escape");
      else await no().evaluate((button: HTMLElement) => button.click());
    }
    await expect(dialog().getByText(`${places.length} The first line.`)).toBeVisible();
    await expect(first).toBeFocused();
    await window.keyboard.press("Escape");
    await expect(dialog()).toHaveCount(0);
  }

  await test.step("and also after a question of another kind", async () => {
    const values = { confirm: LONG, input: "Name", editor: "Text", select: ["Alpha"] };
    const kinds = ["confirm", "input", "confirm", "editor", "input", "select", "editor"] as const;
    const first = { confirm: no(), input: field, editor: field, select: option("Alpha") };
    await ask(...kinds.map((kind, n) => ({ kind, title: `${n} ${name}`, value: values[kind] })));
    for (const [n, kind] of kinds.entries()) {
      await expect(dialog().getByText(`${n} The first line.`)).toBeVisible();
      await expect(first[kind]).toBeFocused();
      await window.keyboard.press("Shift+Tab");
      await expect(title).toBeFocused();
      await window.keyboard.press("Escape");
    }
    await expect(dialog()).toHaveCount(0);
  });
});

/** Whether a part is drawn inside the dialog and the window from side to side. */
async function expectBetweenTheSides(part: Locator) {
  const box = (await part.boundingBox())!;
  const around = (await dialog().boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(around.x);
  expect(box.x + box.width).toBeLessThanOrEqual(around.x + around.width);
  expect(around.x).toBeGreaterThanOrEqual(0);
  expect(around.x + around.width).toBeLessThanOrEqual(
    await window.evaluate(() => globalThis.innerWidth),
  );
}

test("the buttons and the sign for more have room at every size of the text", async () => {
  const question = { kind: "confirm", title: "Allow this shell step?", value: LONG } as const;
  const parts = [dialog().getByText("Allow this shell step?"), more(), no(), yes()];
  for (const zoom of [1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3]) {
    await resize(560, 600, zoom);
    await ask(question);
    for (const part of parts) await expectBetweenTheSides(part);
    await expectReachable(...parts);
    await expect(no()).toBeFocused();
    await no().click();
    await expect(dialog()).toHaveCount(0);
  }

  await test.step("four times as large it no longer fits at once, but all of it can be reached", async () => {
    await resize(560, 600, 4);
    await ask(question);
    for (const part of parts) await expectBetweenTheSides(part);
    await expectReachable(no());
    await window.keyboard.press("Tab");
    await expectReachable(yes());
    for (const part of parts) {
      await part.scrollIntoViewIfNeeded();
      await expectReachable(part);
    }
    await no().click();
    await expect(dialog()).toHaveCount(0);
  });

  await test.step("larger text in a window that is not zoomed", async () => {
    await resize(560, 600, 1);
    for (const size of [20, 28, 42]) {
      const style = await window.addStyleTag({
        content: `.extension-dialog, .extension-dialog * { font-size: ${size}px !important; }`,
      });
      await ask(question);
      for (const part of parts) await expectBetweenTheSides(part);
      await expectReachable(...parts);
      await no().click();
      await expect(dialog()).toHaveCount(0);
      await style.evaluate((element: HTMLElement) => element.remove());
    }
  });
});

test("a title that fits is no stop for the keyboard", async () => {
  await ask({ kind: "confirm", title: "Allow this?", value: "Go on?" });
  await expect(no()).toBeFocused();
  await window.keyboard.press("Shift+Tab");
  await expect(yes()).toBeFocused();
  await window.keyboard.press("Tab");
  await expect(no()).toBeFocused();
  await window.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);
});

test("the other questions of an extension stay whole in a small window", async () => {
  await resize(560, 600, 2);
  await test.step("a choice of many", async () => {
    const options = Array.from({ length: 40 }, (_, n) => `Option ${n + 1}`);
    await ask({ kind: "select", title: "Pick one", value: options });
    await expect(dialog().getByRole("button", { name: "Option 1", exact: true })).toBeFocused();
    await expectReachable(dialog().getByText("Pick one"), no());
    await expect(more()).toBeVisible();
    await no().press("Shift+Tab");
    const last = dialog().getByRole("button", { name: "Option 40" });
    await expect(last).toBeFocused();
    await expectReachable(last);
    await last.press("Enter");
    await expect(window.getByTestId("extension-notices")).toContainText('Answer: "Option 40"');
  });
  await test.step("a text to edit", async () => {
    await ask({ kind: "editor", title: `A long title. ${"It goes on. ".repeat(40)}`, value: "b" });
    await expectReachable(no(), window.getByTestId("extension-dialog-submit"));
    const editor = dialog().locator("textarea");
    await editor.press("Home");
    await editor.pressSequentially("a");
    await editor.press("ControlOrMeta+Enter");
    await expect(window.getByTestId("extension-notices")).toContainText('Answer: "ab"');
  });
  await test.step("a text being typed while the app has other news", async () => {
    const question: Question = { kind: "input", title: "Your name", value: "Name" };
    await writeFile(join(workspace, "ask.json"), JSON.stringify([question]));
    await send("Ask me.");
    await yes().click();
    const name = dialog().getByPlaceholder("Name");
    await name.pressSequentially("Zoë");
    await window.keyboard.press("Shift+Tab");
    await expect(window.getByTestId("extension-dialog-submit")).toBeFocused();
    await window.evaluate(() => globalThis.window.piApp?.setThemeMode("light"));
    await expect(window.locator("html")).toHaveCSS("color-scheme", "light");
    await expect(window.getByTestId("extension-dialog-submit")).toBeFocused();
    await expect(name).toHaveValue("Zoë");
    await name.press("ControlOrMeta+Enter");
    await expect(window.getByTestId("extension-notices")).toContainText('Answer: "Zoë"');
  });
});
