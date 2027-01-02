import { existsSync } from "node:fs";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  createNamedThread,
  emitTestSessionEvent,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  writeProjectExtension,
  type DesktopHarness,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";
import { sharedFolder } from "../helpers/temporary-folder";
import { desktopIpc } from "../../contracts/ipc";
import { askedParts, inPieces } from "../../src/features/extensions/extension-session-ui";

/** `/ask` and its tool open all questions in ask.json at once, as any extension can. */
const askingExtension = String.raw`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

async function ask(_args, { cwd, ui }) {
  const questions = JSON.parse(readFileSync(join(cwd, "ask.json"), "utf8"));
  if (questions[0].isHeld) {
    // The test takes this file away when the question may come.
    const held = join(cwd, "held.txt");
    writeFileSync(held, "");
    while (existsSync(held)) await new Promise((done) => setTimeout(done, 20));
  }
  // Written down in the moment in which the extension gets it.
  const note = (title) => (answer = null) => {
    appendFileSync(join(cwd, "answers.jsonl"), JSON.stringify([title, answer]) + "\n");
    return answer;
  };
  const answers = questions.map(({ kind, title, value, timeout }) =>
    ui[kind](title, value, timeout === undefined ? undefined : { timeout }).then(note(title)),
  );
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
let logs: string;
let closeServer: () => Promise<void>;

test.beforeAll(async () => {
  const userDataDir = await makeUserDataDir(undefined, sharedFolder);
  const agentDir = join(userDataDir, "agent");
  logs = join(userDataDir, "logs");
  workspace = await makeWorkspace("question-window", sharedFolder);
  await writeProjectExtension(workspace, "asking.ts", askingExtension);
  const server = await startScriptedOpenAiServer(({ messages, toolNames }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    const task = messages.map(({ role }) => role).lastIndexOf("user");
    if (messages[task]?.content.includes("Delete both.")) {
      const done = messages.slice(task).filter(({ role }) => role === "tool").length;
      const file = ["one.txt", "two.txt"][done];
      if (file) return { tool: "bash", args: { command: `rm ${file}` } };
    }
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
  await takeTimers();
  await takeTimeLimits();
  await createNamedThread(window, "Questions");
});

test.afterAll(async () => {
  await harness?.close();
  await closeServer?.();
});

const dialog = () => window.getByTestId("extension-dialog");
const body = () => dialog().locator(".extension-dialog__body");
const step = () => dialog().locator(".extension-dialog__step code");
const no = () => window.getByTestId("extension-dialog-cancel");
const yes = () => window.getByTestId("extension-dialog-confirm");
const more = () => dialog().getByText("More below");

/** How long a question has to be there before it can get a yes. */
const SETTLE_MS = 600;

/**
 * Two timers of the window, in the hands of the test. So a slow computer changes nothing in it, and
 * each side of the moment when a question can get a yes can be tried.
 */
interface Timers {
  /** The next piece of each long text by its number, while the test holds those back. */
  readonly pieces: Map<number, () => void>;
  holdsPieces: boolean;
  /** The ends of the waits before a yes, by their number. More than one would be a mistake. */
  readonly waits: Map<number, () => void>;
  /** How many of these waits the window has begun so far. */
  begun: number;
  holdsWaits: boolean;
  /** The next picture, even while a test holds back those of the window. */
  readonly nextFrame: (then: () => void) => number;
}
const takeTimers = () =>
  window.evaluate((settleMs) => {
    const [set, clear] = [globalThis.setTimeout, globalThis.clearTimeout];
    const timers: Timers = {
      ...{ pieces: new Map(), holdsPieces: false },
      ...{ waits: new Map(), begun: 0, holdsWaits: true },
      nextFrame: requestAnimationFrame.bind(globalThis),
    };
    let last = 0;
    const later = (then: () => void, ms?: number, ...rest: unknown[]) => {
      // Playwright has timers of its own on this page.
      const isOurs = new Error().stack?.includes("/renderer/assets/");
      // Only a piece is asked for without any time, not even 0.
      if (isOurs && ms === undefined && timers.holdsPieces) timers.pieces.set((last -= 1), then);
      else if (isOurs && ms === settleMs && timers.holdsWaits) {
        timers.begun += 1;
        timers.waits.set((last -= 1), then);
      } else return set.call(globalThis, then, ms, ...rest);
      return last;
    };
    const forget = (which: number) => {
      if (!timers.waits.delete(which) && !timers.pieces.delete(which))
        clear.call(globalThis, which);
    };
    Object.assign(globalThis, { timers, setTimeout: later, clearTimeout: forget });
  }, SETTLE_MS);

type WithTimers = typeof globalThis & { readonly timers: Timers };
const waitsBegun = () => window.evaluate(() => (globalThis as WithTimers).timers.begun);
const waitsGoingOn = () => window.evaluate(() => (globalThis as WithTimers).timers.waits.size);

/** Whether a press can say yes by now. For a yes, the wait that is going on comes to its end. */
async function ready(is: boolean) {
  if (is)
    await expect
      .poll(() =>
        window.evaluate(() => {
          const { waits } = (globalThis as WithTimers).timers;
          const ends = [...waits.values()];
          waits.clear();
          for (const end of ends) end();
          return ends.length > 0 || document.querySelector("[data-ready=true]") !== null;
        }),
      )
      .toBe(true);
  await expect(dialog()).toHaveAttribute("data-ready", String(is));
}

/** Whatever the window does by the second picture from now, such as begin a wait, is done. */
const untilDrawn = () =>
  window.evaluate(async () => {
    const { nextFrame } = (globalThis as WithTimers).timers;
    for (let frames = 0; frames < 4; frames += 1)
      await new Promise<void>((done) => nextFrame(done));
  });

/** Something is missing, or lies over it: the wait before a yes has not even begun. */
async function expectNotCounting() {
  await untilDrawn();
  await ready(false);
  expect(await waitsGoingOn()).toBe(0);
}

/** This press says nothing, and the wait before a yes begins again. */
async function expectToWaitAgain(press: () => Promise<unknown>) {
  await expect.poll(waitsGoingOn).toBe(1);
  const before = await waitsBegun();
  await press();
  await expect.poll(waitsBegun).toBeGreaterThan(before);
  await expect.poll(waitsGoingOn).toBe(1);
  await ready(false);
}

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
  await rm(join(workspace, "answers.jsonl"), { force: true });
  const composer = window.getByTestId("composer");
  await composer.fill(text);
  await composer.press("Enter");
}

interface Question {
  readonly kind: "confirm" | "select" | "input" | "editor";
  readonly title: string;
  readonly value: unknown;
  /** Whether the extension asks only once the test says so. */
  readonly isHeld?: boolean;
  /** After so many milliseconds the extension goes on without an answer. */
  readonly timeout?: number;
}

/** What the extension got since the last message, as titles and answers. Null is no answer. */
async function answers(): Promise<readonly (readonly [title: string, answer: unknown])[]> {
  const file = join(workspace, "answers.jsonl");
  if (!existsSync(file)) return [];
  const lines = (await readFile(file, "utf8")).trim().split("\n");
  return lines.map((line) => JSON.parse(line) as [string, unknown]);
}

/**
 * Answers go one after the other. So once this one, to a question that nobody asked, has been all
 * the way, every answer before it has arrived. Returns the questions that still wait for theirs.
 */
async function untilHeard(): Promise<readonly string[]> {
  const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(window);
  return window.evaluate(
    async ([workspaceId, sessionId]) => {
      const response = { requestId: "nobody-asked", cancelled: true } as const;
      const app = globalThis.window.piApp!;
      const state = await app.respondToHostUiRequest(workspaceId, sessionId, response);
      const ui = state.sessionExtensionUiBySession[`${workspaceId}:${sessionId}`];
      return (ui?.pendingDialogs ?? []).map(({ title }) => title);
    },
    [selectedWorkspaceId, selectedSessionId] as const,
  );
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
  expect(await body().evaluate((element) => element.textContent)).toBe(
    "The command below needs the write level and you are at look. A yes covers shell steps of this kind until your next message.",
  );
  expect(await step().evaluate((element) => element.textContent)).toBe(COMMAND);

  await test.step("a second line is not part of the comment above it", async () => {
    const [comment, second] = await drawn(["# only says", "touch made"], step());
    expect(second!.top).toBeGreaterThan(comment!.top);
  });

  await test.step("nothing hides, and nothing changes the order of what follows", async () => {
    const marks = await step()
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
    const [d, e, g] = await drawn(["def", "ef", "ghi"], step());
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
    const copied = await step().evaluate((element) => {
      const selection = getSelection();
      selection?.selectAllChildren(element);
      return selection?.toString();
    });
    expect(copied).toBe(COMMAND);
    await ready(true);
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
  await ready(true);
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

const holdPieces = () =>
  window.evaluate(() => void ((globalThis as WithTimers).timers.holdsPieces = true));
const drawHeldPieces = () =>
  window.evaluate(() => {
    const { pieces } = (globalThis as WithTimers).timers;
    const draws = [...pieces.values()];
    pieces.clear();
    for (const draw of draws) draw();
  });
async function drawNextPiece() {
  // The window asks for it only after it has drawn the one before.
  await window.waitForFunction(() => (globalThis as WithTimers).timers.pieces.size > 0);
  await drawHeldPieces();
}
async function drawAllPieces() {
  await window.evaluate(() => void ((globalThis as WithTimers).timers.holdsPieces = false));
  await drawHeldPieces();
}

/** React gives an element new properties each time it draws it. The same ones: it was left alone. */
const propertiesOf = (part: Locator) =>
  part.evaluateHandle((element) => {
    const entry = Object.entries(element).find(([name]) => name.startsWith("__reactProps$"));
    if (!entry) throw new Error("React keeps its properties elsewhere now.");
    return entry[1] as unknown;
  });

test("a very long step is drawn piece by piece, and the window goes on meanwhile", async () => {
  await resize(1000, 800, 1);
  const lines = Array.from({ length: 3_000 }, (_, n) => `echo ${n}\t# ${n}`);
  const step = ["echo first", "a word 👩‍💻 ".repeat(5_000), ...lines, "the end"].join("\n");
  const pieces = inPieces(askedParts(step)).map((piece) => piece.map(({ text }) => text).join(""));
  expect(pieces.length).toBeGreaterThan(8);
  await writeFile(
    join(workspace, "ask.json"),
    JSON.stringify([{ kind: "confirm", title: "Held", value: step }]),
  );
  await holdPieces();
  // Asked by the agent, because news waits while a command of an extension asks.
  await send("Ask me.");
  await ready(true);
  await yes().click();
  await expect(dialog()).toContainText("Held");
  const shows = (count: number) =>
    expect
      .poll(async () => (await body().textContent()) === pieces.slice(0, count).join(""))
      .toBe(true);
  const mark = body().locator("[data-mark]").first();
  const drawnOnce = await propertiesOf(mark);
  const wasLeftAlone = async () =>
    window.evaluate(([one, other]) => one === other, [drawnOnce, await propertiesOf(mark)]);

  for (let count = 1; count < pieces.length; count += 1) {
    await shows(count);
    await expect(more()).toBeVisible();
    await ready(false);
    if (count < pieces.length - 1) await drawNextPiece();
  }

  await test.step("the window reacts while the last piece is still to come", async () => {
    await window.keyboard.press("End");
    const left = () =>
      dialog()
        .locator(".extension-dialog__content")
        .evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop);
    await expect.poll(left).toBeLessThanOrEqual(1);
    // This is the end of what is there, and not of the step.
    await expect(more()).toBeVisible();
    for (const theme of ["dark", "light"] as const) {
      await window.evaluate((next) => globalThis.window.piApp?.setThemeMode(next), theme);
      await expect(window.locator("html")).toHaveCSS("color-scheme", theme);
    }
    expect(await wasLeftAlone()).toBe(true);
    await expectNotCounting();
    await shows(pieces.length - 1);
  });

  await drawAllPieces();
  await shows(pieces.length);
  await ready(true);
  expect(await wasLeftAlone()).toBe(true);
  await window.keyboard.press("End");
  await expect(more()).toBeHidden();
  const [last] = await drawn(["the end"]);
  expect(last!.top).toBeLessThan((await no().boundingBox())!.y);
  const copied = await body().evaluate((element) => {
    getSelection()?.selectAllChildren(element);
    return getSelection()?.toString();
  });
  expect(copied === step).toBe(true);
  await no().click();
  await expect(dialog()).toHaveCount(0);
});

test("a piece of a long step takes the same work, however many came before it", async () => {
  await resize(1000, 800, 1);
  // Every character is a part of its own, so a piece has as many parts as it can hold.
  const step = "a\tb\t".repeat(12_000);
  const pieces = inPieces(askedParts(step));
  expect(pieces.length).toBeGreaterThan(40);
  await holdPieces();
  await ask({ kind: "confirm", title: "Allow this?", value: step });
  // Every time that a list of parts is gone through, by the number of its parts.
  await window.evaluate(() => {
    const counted = { parts: 0 };
    const lists = Array.prototype as unknown as Record<string | symbol, unknown>;
    const ways = [
      ...["map", "filter", "reduce", "forEach", "some", "every", "flatMap"],
      Symbol.iterator,
    ].map((way) => [way, lists[way] as (...rest: unknown[]) => unknown] as const);
    for (const [way, go] of ways)
      lists[way] = function (this: readonly { readonly text?: unknown }[], ...rest: unknown[]) {
        if (typeof this[0]?.text === "string") counted.parts += this.length;
        return go.apply(this, rest);
      };
    const stop = () => {
      for (const [way, go] of ways) lists[way] = go;
    };
    Object.assign(globalThis, { counted, stop });
  });
  const work: number[] = [];
  let length = pieces[0]!.reduce((sum, { text }) => sum + text.length, 0);
  for (const piece of pieces.slice(1)) {
    await drawNextPiece();
    length += piece.reduce((sum, { text }) => sum + text.length, 0);
    await window.waitForFunction(
      (wanted) => document.querySelector(".extension-dialog__body")?.textContent?.length === wanted,
      length,
    );
    work.push(
      await window.evaluate(() => {
        const { counted } = globalThis as unknown as { counted: { parts: number } };
        return counted.parts;
      }),
    );
  }
  await window.evaluate(() => (globalThis as unknown as { stop: () => void }).stop());
  await drawAllPieces();
  const each = work.map((parts, n) => (parts - (work[n - 1] ?? 0)) / pieces[n + 1]!.length);
  // Once to draw it, and a few times to see how high it is. Nothing at all would be a wrong count.
  expect(Math.min(...each)).toBeGreaterThanOrEqual(1);
  expect(Math.max(...each)).toBeLessThanOrEqual(4);
  await window.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);
});

test("nothing says yes before all of the question is there, and then one press does", async () => {
  test.setTimeout(90_000);
  await resize(1000, 800, 1);
  const long = `Held ${"and more ".repeat(5_000)}`;
  const next: Question = { kind: "confirm", title: "Next", value: "Go on?" };
  const submit = () => window.getByTestId("extension-dialog-submit");
  const choices = () => dialog().locator(".extension-dialog__option");
  const cases: readonly (readonly [Question, () => Locator, answer: string])[] = [
    [{ kind: "confirm", title: "Allow this?", value: long }, yes, "true"],
    [{ kind: "confirm", title: long, value: "Go on?" }, yes, "true"],
    [{ kind: "input", title: long, value: "Name" }, submit, '""'],
    [{ kind: "editor", title: long, value: "Text" }, submit, '"Text"'],
    [
      { kind: "select", title: "Which?", value: [long, "Short"] },
      () => choices().first(),
      JSON.stringify(long),
    ],
    [
      { kind: "select", title: "Which?", value: ["Short", long] },
      () => choices().first(),
      '"Short"',
    ],
  ];
  for (const [question, button, answer] of cases)
    await test.step(`${question.kind}, ${String(question.value).slice(0, 12)}`, async () => {
      await holdPieces();
      // The same one twice: what was there of the first says nothing about the second.
      await ask(question, { ...question }, next);
      await drawNextPiece();
      await expectNotCounting();
      const box = (await button().boundingBox())!;
      // A choice of many lines goes on far below the window.
      const place = [box.x + box.width / 2, box.y + Math.min(box.height, 30) / 2] as const;
      await clickAt(place);
      await button().press("Enter");
      await button().press("Space");
      await button().evaluate((element: HTMLElement) => element.click());
      if (question.kind !== "select")
        for (const key of ["Meta+Enter", "Control+Enter"]) await window.keyboard.press(key);
      await expectNotCounting();

      await drawAllPieces();
      await ready(true);
      await holdPieces();
      await button().press("Enter");
      await expect(window.getByTestId("extension-notices")).toContainText(
        `Answer: ${answer}`.slice(0, 40),
      );
      // The next one starts from nothing, and can get a no at once.
      await ready(false);
      await expectNotCounting();
      await window.keyboard.press("Escape");
      await expect(dialog()).toContainText("Next");
      await drawAllPieces();
      await expectNoAnswer("Next");
      await window.keyboard.press("Escape");
      await expect(dialog()).toHaveCount(0);
    });
});

test("a title that is still being drawn says all the while that it goes on", async () => {
  await resize(1000, 800, 1);
  await holdPieces();
  await ask({ kind: "select", title: `Held ${"on and on ".repeat(5_000)}`, value: ["Yes", "No"] });
  const title = dialog().locator(".extension-dialog__title");
  const left = () => title.evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop);
  const goesOn = dialog().getByText("The title goes on");
  await window.keyboard.press("Tab");
  await expect(title).toBeFocused();
  await window.keyboard.press("End");
  await expect.poll(left).toBeLessThanOrEqual(1);
  await expectNotCounting();
  await expect(goesOn).toBeVisible();
  await drawAllPieces();
  await ready(true);
  await window.keyboard.press("End");
  await expect(goesOn).toBeHidden();
  await window.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);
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
      await expect(dialog()).toBeFocused();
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
  await ready(true);
  await window.keyboard.press("ControlOrMeta+Enter");
  await expect(window.getByRole("dialog", { name: "The second" })).toBeVisible();
  await expect(window.getByTestId("extension-notices")).toContainText("Answer: true");
  await expect(more()).toBeVisible();
  await expect(dialog()).toBeFocused();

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

test("the next question opens at its beginning at four times the size too", async () => {
  await resize(560, 600, 4);
  const title = dialog().locator(".extension-dialog__title");
  const submit = window.getByTestId("extension-dialog-submit");
  const at = (part: Locator) => part.evaluate((element) => element.scrollTop);
  for (const [kind, value, button] of [
    ["confirm", LONG, yes()],
    // Its choices scroll by themselves. Only Cancel is further down.
    ["select", ["Alpha", "Beta", "Gamma"], no()],
    ["input", "Name", submit],
    ["editor", LONG, submit],
  ] as const)
    await test.step(kind, async () => {
      const titles = ["The first", "The second", "The third"];
      await ask(...titles.map((name) => ({ kind, title: name, value })));
      for (const [n, name] of titles.entries()) {
        await expect(title).toHaveText(name);
        // Now, and not a while later.
        expect(await at(dialog())).toBe(0);
        await expectReachable(title);
        // The window itself scrolls down to a button, which then gives the answer.
        await button.focus();
        expect(await at(dialog())).toBeGreaterThan(20);
        await ready(true);
        await window.keyboard.press(n === 0 ? "Enter" : "Escape");
      }
      await expect(dialog()).toHaveCount(0);
    });
});

test("the next text to edit starts at its own beginning, and in its own size", async () => {
  await resize(1000, 800, 1);
  const question = { kind: "editor", value: LONG } as const;
  await ask({ ...question, title: "The first" }, { ...question, title: "The second" });
  const field = dialog().locator("textarea");
  const state = () =>
    field.evaluate((e: HTMLElement) => ({ top: e.scrollTop, height: e.offsetHeight }));
  const fresh = await state();
  expect(fresh.top).toBe(0);
  // Its corner makes it taller.
  const box = (await field.boundingBox())!;
  const corner = [box.x + box.width - 5, box.y + box.height - 5] as const;
  await window.mouse.move(...corner);
  await window.mouse.down();
  await window.mouse.move(corner[0], corner[1] + 60, { steps: 4 });
  await window.mouse.up();
  await field.evaluate((element) => element.scrollTo(0, 500));
  expect(await state()).toEqual({ top: 500, height: fresh.height + 60 });
  await window.keyboard.press("Escape");
  await expect(window.getByRole("dialog", { name: "The second" })).toBeVisible();
  expect(await state()).toEqual(fresh);
  await expect(field).toBeFocused();
  await window.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);
});

test("no choice of one question stays behind in the next, even when two were alike", async () => {
  await resize(1000, 800, 1);
  const lists = [["main", "main", "next"], ["next", "other", "other"], ["last"]];
  await ask(...lists.map((value, n) => ({ kind: "select", title: `List ${n}`, value }) as const));
  const choices = dialog().locator(".extension-dialog__option");
  for (const [n, list] of lists.entries()) {
    await expect(window.getByRole("dialog", { name: `List ${n}` })).toBeVisible();
    await expect(dialog()).toBeFocused();
    expect(await choices.allInnerTexts()).toEqual(list);
    await choices.last().focus();
    await window.keyboard.press("Escape");
  }
  await expect(dialog()).toHaveCount(0);
});

test("a title that is too long can be read to its end from the keyboard", async () => {
  await resize(560, 600, 1);
  const name = `The first line. ${"It goes on and on. ".repeat(60)}The last line.`;
  const title = () => dialog().locator(".extension-dialog__title");
  const left = () => title().evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop);
  const field = dialog().getByPlaceholder("Name");
  for (const [question, start, keyToTitle, next] of [
    [{ kind: "confirm", title: name, value: LONG }, dialog(), "Tab", no()],
    [{ kind: "input", title: name, value: "Name" }, field, "Shift+Tab", field],
    [
      { kind: "select", title: name, value: ["Alpha", "Beta"] },
      ...([dialog(), "Tab", dialog().getByText("Alpha")] as const),
    ],
  ] as const) {
    await ask(question, question);
    await expect(start).toBeFocused();
    expect(await left()).toBeGreaterThan(100);
    const goesOn = dialog().getByText("The title goes on");
    await expect(goesOn).toBeVisible();
    const content = dialog().locator(".extension-dialog__content");
    const before = await content.evaluate((element) => element.scrollTop);
    await window.keyboard.press(keyToTitle);
    await expect(title()).toBeFocused();
    await window.keyboard.press("PageDown");
    await window.keyboard.press("End");
    await expect.poll(left).toBeLessThanOrEqual(1);
    await expect(goesOn).toBeHidden();
    expect(await content.evaluate((element) => element.scrollTop)).toBe(before);
    await window.keyboard.press("Tab");
    await expect(next).toBeFocused();

    // The next question takes its place, and is read from its own first line.
    await window.keyboard.press("Escape");
    await expect.poll(() => title().evaluate((element) => element.scrollTop)).toBe(0);
    await expect(start).toBeFocused();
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
  // Beside the question, where nothing can have the keyboard.
  const dark = async () => window.mouse.click(8, (await no().boundingBox())!.y);
  // The same kind of question again keeps its parts on the page, and with them the keyboard.
  for (const [kind, value, first, others] of [
    ["confirm", LONG, dialog(), [title, text, no(), yes()]],
    ["input", "Name", field, [title, submit, no()]],
    ["editor", "Text", field, [title, submit, no()]],
    ["select", ["Alpha", "Beta"], dialog(), [title, option("Alpha"), option("Beta"), no()]],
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
      if (place === text) await text.click({ position: { x: 20, y: 20 } });
      else if (place) await place.focus();
      else await dark();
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
    const first = { confirm: dialog(), input: field, editor: field, select: dialog() };
    await ask(...kinds.map((kind, n) => ({ kind, title: `${n} ${name}`, value: values[kind] })));
    for (const [n, kind] of kinds.entries()) {
      await expect(dialog().getByText(`${n} The first line.`)).toBeVisible();
      await expect(first[kind]).toBeFocused();
      await title.focus();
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
    await no().click();
    await expect(dialog()).toHaveCount(0);
  }

  await test.step("four times as large it no longer fits at once, but all of it can be reached", async () => {
    await resize(560, 600, 4);
    await ask(question);
    for (const part of parts) await expectBetweenTheSides(part);
    for (const button of [no(), yes()]) {
      await window.keyboard.press("Tab");
      await expect(button).toBeFocused();
      await expectReachable(button);
    }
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

test("Tab and the arrow keys go from the question to its buttons and choices", async () => {
  const goes = async (...steps: readonly (readonly [string, Locator])[]) => {
    for (const [key, to] of steps) {
      await window.keyboard.press(key);
      await expect(to).toBeFocused();
    }
  };
  // A title that fits is no stop.
  const question = { kind: "confirm", title: "Allow this?", value: "Go on?" } as const;
  await ask(question, question, question);
  await goes(
    ["Tab", no()],
    ["Tab", yes()],
    ["Tab", no()],
    ["Shift+Tab", yes()],
    ["ArrowUp", yes()],
  );
  await window.keyboard.press("Escape");
  await expect(dialog()).toBeFocused();
  await goes(["Shift+Tab", yes()]);
  await window.keyboard.press("Escape");
  await expect(dialog()).toBeFocused();
  await goes(["ArrowRight", no()]);
  await window.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);

  await ask({ kind: "select", title: "Which?", value: ["Alpha", "Beta"] });
  const [alpha, beta] = [dialog().getByText("Alpha"), dialog().getByText("Beta")];
  await goes(["ArrowUp", alpha], ["ArrowDown", beta], ["ArrowDown", beta], ["ArrowUp", alpha]);
  await goes(["ArrowUp", alpha], ["Tab", beta], ["Tab", no()], ["Tab", alpha]);
  await window.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);
});

test("the other questions of an extension stay whole in a small window", async () => {
  await resize(560, 600, 2);
  await test.step("a choice of many", async () => {
    const options = Array.from({ length: 40 }, (_, n) => `Option ${n + 1}`);
    await ask({ kind: "select", title: "Pick one", value: options });
    await expect(dialog()).toBeFocused();
    await expectReachable(dialog().getByText("Pick one"), no());
    await expect(more()).toBeVisible();
    await no().press("Shift+Tab");
    const last = dialog().getByRole("button", { name: "Option 40" });
    await expect(last).toBeFocused();
    await expectReachable(last);
    await ready(true);
    await last.press("Enter");
    await expect(window.getByTestId("extension-notices")).toContainText('Answer: "Option 40"');
  });
  await test.step("a text to edit", async () => {
    await ask({ kind: "editor", title: `A long title. ${"It goes on. ".repeat(40)}`, value: "b" });
    await expectReachable(no(), window.getByTestId("extension-dialog-submit"));
    const editor = dialog().locator("textarea");
    await editor.press("Home");
    await editor.pressSequentially("a");
    await ready(true);
    await editor.press("ControlOrMeta+Enter");
    await expect(window.getByTestId("extension-notices")).toContainText('Answer: "ab"');
  });
  await test.step("a text being typed while the app has other news", async () => {
    const question: Question = { kind: "input", title: "Your name", value: "Name" };
    await writeFile(join(workspace, "ask.json"), JSON.stringify([question]));
    await send("Ask me.");
    // The step has a box of its own, and in a window this small its end is below the fold.
    await expect(dialog()).toBeFocused();
    await window.keyboard.press("End");
    await ready(true);
    await yes().click();
    const name = dialog().getByPlaceholder("Name");
    await name.pressSequentially("Zoë");
    await window.keyboard.press("Shift+Tab");
    await expect(window.getByTestId("extension-dialog-submit")).toBeFocused();
    await window.evaluate(() => globalThis.window.piApp?.setThemeMode("light"));
    await expect(window.locator("html")).toHaveCSS("color-scheme", "light");
    await expect(window.getByTestId("extension-dialog-submit")).toBeFocused();
    await expect(name).toHaveValue("Zoë");
    await ready(true);
    await name.press("ControlOrMeta+Enter");
    await expect(window.getByTestId("extension-notices")).toContainText('Answer: "Zoë"');
  });
});

/** A real click there, also when the button is not ready. */
async function clickAt([x, y]: readonly [number, number], clicks = 1) {
  await window.mouse.move(x, y);
  await window.mouse.down({ clickCount: clicks });
  await window.mouse.up({ clickCount: clicks });
}

async function middleOf(button: Locator): Promise<[number, number]> {
  const { x, y, width, height } = (await button.boundingBox())!;
  return [x + width / 2, y + height / 2];
}

/** The press before this said nothing: the same question still waits, and gets ready. */
async function expectNoAnswer(title: string) {
  expect((await untilHeard())[0]).toBe(title);
  expect((await answers()).map(([asked]) => asked)).not.toContain(title);
  await expect(window.getByRole("dialog", { name: title })).toBeVisible();
  await ready(true);
}

/** As soon as it is there, and not a poll later: what comes next has to be quick. */
const shown = (text: string) =>
  window.waitForFunction(
    (wanted) => document.querySelector("[role=dialog]")?.textContent?.includes(wanted),
    text,
  );

/** Hidden test windows always count as visible, so the change is made by hand. */
const setVisibility = (state: "hidden" | "visible") =>
  window.evaluate((next) => {
    Object.defineProperty(document, "visibilityState", { value: next, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);

test("the second click of a double-click says nothing to the next step", async () => {
  await resize(1000, 800, 1);
  const left = () => ["one.txt", "two.txt"].filter((file) => existsSync(join(workspace, file)));
  for (const file of ["one.txt", "two.txt"]) await writeFile(join(workspace, file), "");
  await send("Delete both.");
  await expect(step()).toHaveText("rm one.txt");
  await ready(true);
  const place = await middleOf(yes());
  await clickAt(place);
  await shown("rm two.txt");
  await clickAt(place, 2);
  await expectNoAnswer("Allow this shell step?");
  expect(left()).toEqual(["two.txt"]);

  await clickAt(place);
  await expect(dialog()).toHaveCount(0);
  await expect.poll(left).toEqual([]);
});

test("only a press that began while a question could be read says yes to it", async () => {
  await resize(1000, 800, 1);
  const titles = ["First", "Second", "Third", "Fourth", "Fifth"];
  await ask(...titles.map((title) => ({ kind: "confirm", title, value: "Go on?" }) as const));
  await ready(true);
  const place = await middleOf(yes());

  await test.step("not one with the mouse held down since the question before", async () => {
    await window.mouse.move(...place);
    await window.mouse.down();
    await window.keyboard.press("ControlOrMeta+Enter");
    await shown("Second");
    await ready(true);
    await window.mouse.up();
    await expectNoAnswer("Second");
  });

  await test.step("not a key pressed twice, or held down", async () => {
    await window.keyboard.press("ControlOrMeta+Enter");
    await shown("Third");
    await window.keyboard.press("ControlOrMeta+Enter");
    await expectNoAnswer("Third");
    await window.keyboard.down("ControlOrMeta");
    await window.keyboard.down("Enter");
    await shown("Fourth");
    await ready(true);
    await window.keyboard.down("Enter");
    await window.keyboard.up("Enter");
    await window.keyboard.up("ControlOrMeta");
    await expectNoAnswer("Fourth");
  });

  await test.step("not one made while the app was too busy to show it", async () => {
    await window.keyboard.press("ControlOrMeta+Enter");
    await shown("Fifth");
    const past = Date.now();
    await window.waitForTimeout(50);
    await ready(true);
    // As the app gets it then: a click of the past, delivered once the question looks ready.
    const input = await window.context().newCDPSession(window);
    const [x, y] = place;
    for (const type of ["mousePressed", "mouseReleased"] as const)
      await input.send("Input.dispatchMouseEvent", {
        ...{ type, x, y, button: "left", clickCount: 1 },
        timestamp: past / 1_000,
      });
    await input.detach();
    await expectNoAnswer("Fifth");
  });

  await clickAt(place);
  await expect(dialog()).toHaveCount(0);
});

test("a slow double-click, and a window that comes back, start the wait again", async () => {
  await resize(1000, 800, 1);
  const question = { kind: "confirm", value: "Go on?" } as const;
  await ask({ ...question, title: "First" }, { ...question, title: "Second" });
  await ready(true);
  const place = await middleOf(yes());
  await clickAt(place);
  await shown("Second");
  await ready(true);
  await clickAt(place, 2);
  await ready(false);
  await expectNoAnswer("Second");

  await setVisibility("hidden");
  await expectNotCounting();
  // The picture can be late as well, and then so is the reader.
  await window.evaluate(() => {
    const [frames, draw] = [[] as FrameRequestCallback[], globalThis.requestAnimationFrame];
    const drawAgain = () => {
      globalThis.requestAnimationFrame = draw;
      for (const frame of frames) draw(frame);
    };
    Object.assign(globalThis, { drawAgain, requestAnimationFrame: frames.push.bind(frames) });
  });
  await setVisibility("visible");
  await expectNotCounting();
  await clickAt(place, 3);
  await expectNotCounting();
  await window.evaluate(() => (globalThis as unknown as { drawAgain: () => void }).drawAgain());
  await expectNoAnswer("Second");
  // Somebody who has set a slow double-click is not kept waiting for ever.
  await clickAt(place, 4);
  await expect(dialog()).toHaveCount(0);
});

test("a question that is not ready yet looks and reads that way, and can get a no at once", async () => {
  await resize(1000, 800, 1);
  const question = { kind: "confirm", value: "Go on?" } as const;
  await window.mouse.move(1, 1);
  await ask({ ...question, title: "First" }, { ...question, title: "Second" });
  const state = () =>
    yes().evaluate((button) => ({
      off: button.ariaDisabled,
      colour: getComputedStyle(button).backgroundColor,
      place: JSON.stringify(button.getBoundingClientRect()),
      keyboard: document.activeElement?.textContent,
    }));
  await ready(true);
  const settled = () => yes().evaluate((button) => button.getAnimations().length);
  await expect.poll(settled).toBe(0);
  const on = await state();

  await setVisibility("hidden");
  await ready(false);
  await expect.poll(settled).toBe(0);
  const off = await state();
  expect(off.colour).not.toBe(on.colour);
  expect(off).toEqual({ ...on, off: "true", colour: off.colour });
  await no().press("Enter");
  await shown("Second");
  await window.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);
  await setVisibility("visible");
  await expect(window.getByTestId("extension-notices")).toContainText("Answer: false");
});

test("a press of VoiceOver waits as long as any other, and no longer", async () => {
  // It clicks the button without a key or a mouse, which a script can do as well.
  const press = () => yes().evaluate((button: HTMLElement) => button.click());
  const question = { kind: "confirm", value: "Go on?" } as const;
  await setVisibility("hidden");
  await ask({ ...question, title: "First" }, { ...question, title: "Second" });
  await press();
  await setVisibility("visible");
  await expectNoAnswer("First");
  await no().press("Enter");
  await shown("Second");
  await ready(true);
  await press();
  await expect(dialog()).toHaveCount(0);
  await expect(window.getByTestId("extension-notices")).toContainText("Answer: true");
});

test("the other questions of an extension wait in the same way", async () => {
  await resize(1000, 800, 1);
  const choice = { kind: "select", value: ["Alpha", "Beta"] } as const;
  await ask({ ...choice, title: "One" }, { ...choice, title: "Two" });
  await ready(true);
  const beta = () => dialog().getByRole("button", { name: "Beta" });
  const place = await middleOf(beta());
  await clickAt(place);
  await shown("Two");
  await clickAt(place, 2);
  await window.keyboard.press("Enter");
  await expectNoAnswer("Two");
  await beta().press("Enter");
  await expect(dialog()).toHaveCount(0);

  for (const kind of ["input", "editor"] as const) {
    await ask({ kind, title: "One", value: "a" }, { kind, title: "Two", value: "b" });
    await ready(true);
    const submit = await middleOf(window.getByTestId("extension-dialog-submit"));
    await clickAt(submit);
    await shown("Two");
    await clickAt(submit, 2);
    await window.keyboard.press("ControlOrMeta+Enter");
    await expectNoAnswer("Two");
    await no().click();
    await expect(dialog()).toHaveCount(0);
  }
});

/**
 * The extension has this question, and asks it once the test calls what this returns. Until then
 * somebody goes on with something else, for as long as that takes.
 */
async function askLater(question: Question) {
  return holdQuestions([question], () => send("/ask "));
}
async function holdQuestions(
  [first, ...others]: readonly [Question, ...Question[]],
  start: () => Promise<void>,
) {
  const held = join(workspace, "held.txt");
  const questions = [{ ...first, isHeld: true }, ...others];
  await writeFile(join(workspace, "ask.json"), JSON.stringify(questions));
  await start();
  await expect.poll(() => existsSync(held)).toBe(true);
  await expect(window.getByTestId("composer")).toHaveValue("");
  return async () => {
    expect(await dialog().count()).toBe(0);
    await rm(held);
  };
}

test("a word that is being typed when a question comes says nothing to it", async () => {
  test.setTimeout(90_000);
  await resize(1000, 800, 1);
  const field = dialog().locator("input, textarea");
  for (const [kind, value, keys, answer] of [
    ["confirm", "rm -r old", ["Tab", "Tab", "Enter"], "true"],
    ["select", ["Yes", "No"], ["ArrowDown", "Enter"], '"Yes"'],
    ["input", "Name", ["ControlOrMeta+Enter"], '"'],
    ["editor", "", ["ControlOrMeta+Enter"], '"'],
  ] as const)
    await test.step(kind, async () => {
      const comes = await askLater({ kind, title: "Dangerous command. Allow?", value });
      const type = (key: string) => window.keyboard.press(key === " " ? "Space" : key);
      const composer = window.getByTestId("composer");
      await expect(composer).toBeFocused();
      for (const key of "the old ") await type(key);
      await expect(composer).toHaveValue("the old ");
      await comes();
      while (!(await dialog().count())) for (const key of "the old ") await type(key);
      for (const key of "a new place") await expectToWaitAgain(() => type(key));
      for (const key of ["Space", "Enter", "ControlOrMeta+Enter"])
        await expectToWaitAgain(() => window.keyboard.press(key));
      await expectNoAnswer("Dangerous command. Allow?");
      if (kind === "confirm" || kind === "select") {
        await expect(dialog()).toBeFocused();
        // Not after a pause either, as long as the keyboard is on no button.
        await window.keyboard.press("Space");
        await window.keyboard.press("Enter");
        await expectNoAnswer("Dangerous command. Allow?");
      } else await expect(field).toHaveValue(/new place/);

      for (const key of keys) await window.keyboard.press(key);
      await expect(dialog()).toHaveCount(0);
      await expect(window.getByTestId("extension-notices")).toContainText(`Answer: ${answer}`);
      await composer.fill("");
    });
});

test("a question under another window of the app waits until it is in front", async () => {
  test.setTimeout(90_000);
  await resize(1000, 800, 1);
  const title = "Dangerous command. Allow?";
  const palette = window.getByTestId("command-palette-input");
  for (const [kind, value] of [
    ["confirm", "rm -r old"],
    ["select", ["Yes", "No"]],
    ["input", "Name"],
  ] as const)
    for (const first of ["the command window", "the question"])
      await test.step(`${kind}, after ${first}`, async () => {
        const comes = first === "the question" ? undefined : await askLater({ kind, title, value });
        if (!comes) {
          await ask({ kind, title, value });
          await ready(true);
        }
        await window.keyboard.press("ControlOrMeta+K");
        await expect(palette).toBeFocused();
        await comes?.();
        await expect(dialog()).toBeVisible();
        await expectNotCounting();
        await expect(palette).toBeFocused();
        await window.keyboard.type("no such command");
        await window.keyboard.press("Enter");
        await expect(palette).toHaveValue("no such command");

        await window.keyboard.press("Escape");
        await expect(palette).toHaveCount(0);
        await expectToWaitAgain(() => window.keyboard.press("ControlOrMeta+Enter"));
        await expectNoAnswer(title);
        await expect(kind === "input" ? dialog().locator("input") : dialog()).toBeFocused();
        await window.keyboard.press("Escape");
        await expect(dialog()).toHaveCount(0);
      });
});

test("the agent's question stays under the history window, which only shows an error", async () => {
  await resize(1000, 800, 1);
  const question = { kind: "confirm", title: "Allow this?", value: "ls" } as const;
  const comes = await holdQuestions([question], async () => {
    await send("Ask me.");
    await expect(dialog()).toBeVisible();
    await ready(true);
    await yes().press("Enter");
  });
  await window.getByTestId("composer").fill("/tree");
  await window.keyboard.press("Enter");
  const history = window.getByTestId("tree-modal");
  await history.locator(".tree-row__content", { hasText: "Ask me." }).last().click();
  await history.getByRole("button", { name: "Continue" }).click();
  await comes();
  await expect(dialog()).toBeVisible();
  const before = await waitsBegun();

  await history.getByRole("button", { name: "Switch branch" }).click();
  await expect(window.getByTestId("tree-modal-error")).toContainText("Wait for the current");
  await expectNotCounting();
  expect(await waitsBegun()).toBe(before);

  await history.getByRole("button", { name: "Close thread history" }).click();
  await window.keyboard.press("Escape");
  await expect(history).toHaveCount(0);
  await expectNoAnswer("Allow this?");
  await expect(dialog()).toBeFocused();
  await window.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);
  await expect(window.getByTestId("transcript")).toContainText("Finished.");
});

test("the question takes the keyboard back when a click or the app takes it away", async () => {
  await resize(1000, 800, 1);
  const { x, y } = await ask({ kind: "confirm", title: "Allow this?", value: "ls" }).then(
    async () => (await dialog().boundingBox())!,
  );
  await window.keyboard.press("Escape");
  const title = dialog().locator(".extension-dialog__title");
  const field = dialog().locator("input");
  for (const [way, take, inText] of [
    ["a click on the title", () => title.click(), dialog()],
    ["a click on its edge", () => window.mouse.click(x + 4, y + 40), dialog()],
    ["a click on the dark", () => window.mouse.click(x - 40, y + 40), field],
    ["the message box takes it", () => window.getByTestId("composer").focus(), field],
  ] as const)
    await test.step(way, async () => {
      const question = { kind: "confirm", title: "Allow this?", value: "ls" } as const;
      await ask(question, question, { kind: "input", title: "Name?", value: "Name" });
      await take();
      await expect(dialog()).toBeFocused();
      await window.keyboard.press("Escape");
      await ready(true);
      await take();
      await expect(dialog()).toBeFocused();
      await ready(true);
      await window.keyboard.press("ControlOrMeta+Enter");
      await expect(window.getByRole("dialog", { name: "Name?" })).toBeVisible();
      await take();
      await expect(inText).toBeFocused();
      await window.keyboard.press("Escape");
      await expect(dialog()).toHaveCount(0);
    });
});

test("Escape while a word is put together, as in Japanese, belongs to that word", async () => {
  await ask({ kind: "input", title: "Name?", value: "Name" });
  const field = dialog().locator("input");
  await field.pressSequentially("Report ");
  await ready(true);
  const input = await window.context().newCDPSession(window);
  const compose = { text: "ni hao", selectionStart: 6, selectionEnd: 6 };
  await input.send("Input.imeSetComposition", compose);
  for (const key of ["Escape", "ControlOrMeta+Enter"]) await window.keyboard.press(key);
  await expectNoAnswer("Name?");
  await expect(field).toHaveValue(/^Report /);
  await input.detach();
  await window.getByTestId("extension-dialog-cancel").click();
  await expect(dialog()).toHaveCount(0);
});

test("a no pressed twice is one no, and a no of its own needs no wait", async () => {
  await resize(1000, 800, 1);
  const question = { kind: "confirm", value: "Go on?" } as const;
  await ask(...["One", "Two", "Three", "Four", "Five"].map((title) => ({ ...question, title })));
  const place = await middleOf(no());
  await clickAt(place);
  await shown("Two");
  await clickAt(place, 2);
  await expectNoAnswer("Two");
  await clickAt(place);
  await shown("Three");
  await clickAt(place);
  await shown("Four");
  await no().focus();
  await window.keyboard.press("Enter");
  await shown("Five");
  await window.keyboard.press("Enter");
  await window.keyboard.press("Space");
  await expectNoAnswer("Five");
  await window.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);
});

test("clicking on and on, as at an app that seems stuck, says nothing more until a pause", async () => {
  await resize(1000, 800, 1);
  const question = { kind: "confirm", value: "Go on?" } as const;
  for (const [isRun, where] of [
    [true, yes()],
    [false, yes()],
    // The buttons of the next question can be somewhere else.
    [true, body()],
  ] as const) {
    await ask({ ...question, title: "One" }, { ...question, title: "Two" });
    await ready(true);
    const place = await middleOf(yes());
    const goesOn = await middleOf(where);
    await clickAt(place);
    await shown("Two");
    let clicks = 1;
    for (const slow of [false, false, true, false]) {
      // The time of the test itself does not matter, only the wait of the window.
      if (slow) await window.waitForTimeout(SETTLE_MS + 200);
      clicks += 1;
      // The Mac counts on when they come quickly.
      await expectToWaitAgain(() => clickAt(goesOn, isRun ? clicks : 1));
    }
    await expectNoAnswer("Two");
    await clickAt(place, isRun ? clicks + 1 : 1);
    await expect(dialog()).toHaveCount(0);
  }
});

test("a yes counts from the end of the wait on, and not a moment before", async () => {
  await resize(1000, 800, 1);
  const place = async () => middleOf(yes());
  for (const [way, press] of [
    ["a click", async () => clickAt(await place())],
    ["Enter on the button", () => yes().press("Enter")],
    ["Space on the button", () => yes().press("Space")],
    ["the shortcut", () => window.keyboard.press("ControlOrMeta+Enter")],
  ] as const)
    await test.step(way, async () => {
      await ask({ kind: "confirm", title: "Allow this?", value: "Go on?" });
      await expectToWaitAgain(press);
      await expect(dialog()).toBeVisible();
      await ready(true);
      await press();
      await expect(dialog()).toHaveCount(0);
      await expect(window.getByTestId("extension-notices")).toContainText("Answer: true");
    });

  await test.step("and in real time that is as long as it should be", async () => {
    await window.evaluate(() => {
      const { timers } = globalThis as WithTimers;
      timers.holdsWaits = false;
      const seen: Record<string, number> = {};
      new MutationObserver((_, observer) => {
        const state = document.querySelector("[data-ready]")?.getAttribute("data-ready");
        if (state) seen[state] ??= performance.now();
        if (state === "true") observer.disconnect();
      }).observe(document.body, { attributes: true, childList: true, subtree: true });
      Object.assign(globalThis, { seen });
    });
    await ask({ kind: "confirm", title: "Allow this?", value: "Go on?" });
    // As somebody would: it waits for the button by itself.
    await yes().click();
    await expect(dialog()).toHaveCount(0);
    const took = await window.evaluate(() => {
      (globalThis as WithTimers).timers.holdsWaits = true;
      const { seen } = globalThis as unknown as { seen: Record<string, number> };
      return seen.true! - seen.false!;
    });
    expect(took).toBeGreaterThanOrEqual(SETTLE_MS);
  });
});

test("a choice that cannot be seen is never picked", async () => {
  test.setTimeout(120_000);
  await resize(1000, 800, 1);
  const options = Array.from({ length: 60 }, (_, n) => `Option ${n + 1}`);
  const option = (n: number) => dialog().getByRole("button", { name: `Option ${n}`, exact: true });
  const content = dialog().locator(".extension-dialog__content");
  const at = () => content.evaluate((e) => e.scrollTop);
  const wheel = async (by: number) => {
    await content.hover();
    await window.mouse.wheel(0, by);
  };
  const drag = (to: number) => content.evaluate((e, top) => e.scrollTo(0, top), to);
  for (const [way, from, scroll] of [
    ["End", 1, () => window.keyboard.press("End")],
    ["Page Down", 1, () => window.keyboard.press("PageDown")],
    ["Home", 60, () => window.keyboard.press("Home")],
    ["Page Up", 60, () => window.keyboard.press("PageUp")],
    ["the wheel or a touch pad, down", 1, () => wheel(900)],
    ["the wheel or a touch pad, up", 60, () => wheel(-900)],
    ["the scroll bar, down", 1, () => drag(100_000)],
    ["the scroll bar, up", 60, () => drag(0)],
  ] as const)
    await test.step(way, async () => {
      await ask({ kind: "select", title: "Which?", value: options });
      await option(from).focus();
      await expectReachable(option(from));
      const before = await at();
      await scroll();
      await expect.poll(at).not.toBe(before);
      await expect(dialog()).toBeFocused();
      await expect(option(from)).not.toBeInViewport();
      await ready(true);
      for (const key of ["Enter", "Space"]) await window.keyboard.press(key);
      await expectNoAnswer("Which?");

      // The next arrow goes to a choice that is there to see.
      const scrolled = await at();
      await window.keyboard.press("ArrowDown");
      const picked = dialog().locator(".extension-dialog__option:focus");
      await expectReachable(picked);
      expect(await at()).toBe(scrolled);
      const name = await picked.innerText();
      await window.keyboard.press("Enter");
      await expect(dialog()).toHaveCount(0);
      await expect(window.getByTestId("extension-notices")).toContainText(`"${name}"`);
    });

  await test.step("a press in the same moment only shows it", async () => {
    await ask({ kind: "select", title: "Which?", value: options });
    await option(1).focus();
    await ready(true);
    // As a key or VoiceOver clicks it, before the window can have moved the keyboard.
    await option(1).evaluate((button: HTMLElement) => {
      button.closest(".extension-dialog__content")!.scrollTo(0, 100_000);
      button.click();
    });
    await ready(false);
    await expectReachable(option(1));
    await expectNoAnswer("Which?");
    await window.keyboard.press("Escape");
  });

  await test.step("a choice with more text than fits can still be picked", async () => {
    const long = dialog().getByRole("button", { name: "line 0 of" });
    // From the choice above it, and from the one below.
    for (const keys of [
      ["ArrowDown", "ArrowDown"],
      ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp"],
    ]) {
      await ask({ kind: "select", title: "Which?", value: ["Short", LONG, "Last"] });
      for (const key of keys) await window.keyboard.press(key);
      // Its own scroll is no reason to let it go.
      await untilDrawn();
      await expect(long).toBeFocused();
      // It is there to see as far as there is room, and the window says that it goes on.
      await expect(more()).toBeVisible();
      await ready(true);
      await window.keyboard.press("Enter");
      await expect(dialog()).toHaveCount(0);
      await expect(window.getByTestId("extension-notices")).toContainText("line 0 of the script");
    }
  });

  await test.step("a scroll that leaves it in view changes nothing", async () => {
    await ask({ kind: "select", title: "Which?", value: options });
    await option(5).focus();
    await wheel(60);
    await expect.poll(at).toBe(60);
    await expect(option(5)).toBeFocused();
    await ready(true);
    await window.keyboard.press("Enter");
    await expect(window.getByTestId("extension-notices")).toContainText('"Option 5"');
  });

  await test.step("a button that is scrolled away at four times the size", async () => {
    await resize(560, 600, 4);
    await ask({ kind: "confirm", title: "Allow this shell step?", value: LONG });
    await yes().focus();
    await expectReachable(yes());
    await dialog().evaluate((e) => e.scrollTo(0, 0));
    await expect(dialog()).toBeFocused();
    await ready(true);
    await window.keyboard.press("Enter");
    await expectNoAnswer("Allow this shell step?");
    await window.keyboard.press("Escape");
    await expect(dialog()).toHaveCount(0);
  });
});

/**
 * Clicks with the mouse on what is left of a button at the lower edge of the window, which is so
 * little that none of its words can be seen.
 */
async function clickOnEdge(button: Locator) {
  const { x, y, width } = (await button.boundingBox())!;
  const around = (await dialog().boundingBox())!;
  const edge = around.y + around.height - 1;
  expect(edge - y).toBeGreaterThan(2);
  expect(edge - y).toBeLessThan(8);
  await button.evaluate((element: HTMLElement) => {
    const note = ({ detail }: globalThis.MouseEvent) => Object.assign(globalThis, { hit: detail });
    element.addEventListener("click", note, { once: true });
  });
  await clickAt([x + width / 2, (y + edge) / 2]);
  // It was a click with the mouse, and on this button.
  expect(await window.evaluate(() => (globalThis as unknown as { hit: number }).hit)).toBe(1);
}

test("what is cut off is never picked, however large the text is", async () => {
  const title = `The first line. ${"It goes on and on. ".repeat(60)}`;
  const alpha = dialog().getByRole("button", { name: "Alpha" });
  /** Scrolls the window back, so that only so much of the list is left at its lower edge. */
  const scrollBack = (left: number) =>
    alpha.evaluate((button, wanted) => {
      const question = button.closest("[role=dialog]")!;
      const list = button.closest(".extension-dialog__content")!;
      list.scrollTo(0, 0);
      const [edge, top] = [
        question.getBoundingClientRect().bottom,
        list.getBoundingClientRect().top,
      ];
      question.scrollBy(0, top - edge + wanted);
      return edge - list.getBoundingClientRect().top;
    }, left);
  /** The Space key scrolls the question by a page, which takes the window a while. */
  const untilStill = () =>
    alpha.evaluate(async (button) => {
      const { nextFrame } = (globalThis as WithTimers).timers;
      let [last, frames] = [NaN, 0];
      while (frames < 5) {
        await new Promise<void>((done) => nextFrame(done));
        const { top } = button.getBoundingClientRect();
        frames = top === last ? frames + 1 : 0;
        last = top;
      }
    });
  for (const [zoom, left] of [
    [5, -4],
    [5, 0],
    [5, 10],
    [4, 10],
    [4, 20],
  ] as const)
    await test.step(`${left} pixels of the list in the window, at ${zoom} times the size`, async () => {
      await resize(560, 600, zoom);
      await ask({ kind: "select", title, value: ["Alpha", "Beta"] });
      await ready(true);
      for (const [way, press] of [
        ["Enter", () => window.keyboard.press("Enter")],
        ["Space", () => window.keyboard.press("Space")],
        // VoiceOver clicks it without a key or a mouse, wherever the keyboard is.
        ["VoiceOver", () => alpha.evaluate((button: HTMLElement) => button.click())],
        ...(left === 10 ? ([["the mouse", () => clickOnEdge(alpha)]] as const) : []),
      ] as const)
        await test.step(way, async () => {
          await alpha.focus();
          await expect(alpha).toBeFocused();
          expect(Math.abs((await scrollBack(left)) - left)).toBeLessThan(1);
          await untilDrawn();
          await expect(dialog()).toBeFocused();
          await press();
          await expectNoAnswer(title);
          await untilStill();
        });
      // That brought it into view as far as there is room, and so a press can pick it now.
      await expect(alpha).toBeInViewport({ ratio: 0.5 });
      if (left === 10) await clickAt(await middleOf(alpha));
      else await alpha.evaluate((button: HTMLElement) => button.click());
      await expect(dialog()).toHaveCount(0);
      expect(await answers()).toEqual([[title, "Alpha"]]);
    });

  await resize(560, 600, 4);
  const submit = window.getByTestId("extension-dialog-submit");
  const click = (button: Locator) => button.evaluate((element: HTMLElement) => element.click());
  for (const [kind, value, button, answer] of [
    ["confirm", LONG, yes(), true],
    ["input", "Name", submit, ""],
    ["editor", LONG, submit, LONG],
  ] as const)
    for (const [way, left, press, again] of [
      ["VoiceOver", -1, () => click(button), () => click(button)],
      ["the mouse", 6, () => clickOnEdge(button), async () => clickAt(await middleOf(button))],
      ...([-1, 6] as const).map((left) => {
        const press = () => window.keyboard.press("ControlOrMeta+Enter");
        return ["the shortcut", left, press, press] as const;
      }),
    ] as const)
      await test.step(`${kind}, ${way}, with ${left} pixels of its button`, async () => {
        await ask({ kind, title: "Allow this shell step?", value });
        await dialog().evaluate((element) => element.scrollTo(0, 0));
        if (left > 0)
          await button.evaluate((element, wanted) => {
            const question = element.closest("[role=dialog]")!;
            const edge = question.getBoundingClientRect().bottom - 1;
            question.scrollBy(0, element.getBoundingClientRect().top - edge + wanted);
          }, left);
        else await expect(button).not.toBeInViewport();
        await untilDrawn();
        await ready(true);
        await press();
        await expectNoAnswer("Allow this shell step?");
        await expectReachable(button);
        await again();
        await expect(dialog()).toHaveCount(0);
        expect(await answers()).toEqual([["Allow this shell step?", answer]]);
      });

  await test.step("nor by a press that began before its button was in view", async () => {
    for (const way of ["the mouse", "Space"])
      await test.step(way, async () => {
        await ask({ kind: "confirm", title: "Allow this shell step?", value: LONG });
        await yes().focus();
        await expectReachable(yes());
        await ready(true);
        const [x, y] = await middleOf(yes());
        const { height } = (await yes().boundingBox())!;
        if (way === "the mouse") {
          await window.mouse.move(x, y + height * 0.4);
          await dialog().evaluate((element, by) => {
            element.scrollBy(0, -by);
            element.addEventListener("mousedown", () => element.scrollBy(0, by), { once: true });
          }, height * 0.7);
          await window.mouse.down();
          await expectReachable(yes());
          await window.mouse.up();
        } else
          // In one go, before the window can have moved the keyboard.
          await yes().evaluate((button: HTMLElement) => {
            const question = button.closest("[role=dialog]")!;
            question.scrollTo(0, 0);
            button.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
            button.scrollIntoView({ block: "nearest" });
            button.click();
          });
        await expectNoAnswer("Allow this shell step?");
        await expectReachable(yes());
        await clickAt(await middleOf(yes()));
        await expect(dialog()).toHaveCount(0);
      });
  });

  await test.step("a choice that is cut in half, at the usual size", async () => {
    await resize(1000, 800, 1);
    const value = Array.from({ length: 60 }, (_, n) => `Option ${n + 1}`);
    await ask({ kind: "select", title: "Which?", value });
    await ready(true);
    const fifth = dialog().getByRole("button", { name: "Option 5", exact: true });
    await fifth.evaluate((button) => {
      const list = button.closest(".extension-dialog__content")!;
      const { top, height } = button.getBoundingClientRect();
      list.scrollBy(0, top + height / 2 - list.getBoundingClientRect().top);
    });
    const { x, y, width, height } = (await fifth.boundingBox())!;
    await clickAt([x + width / 2, y + height * 0.75]);
    await expectNoAnswer("Which?");
    await expectReachable(fifth);
    await clickAt(await middleOf(fifth));
    await expect(dialog()).toHaveCount(0);
    expect(await answers()).toEqual([["Which?", "Option 5"]]);
  });
});

test("thousands of choices are measured together, and wait like any other", async () => {
  await resize(1000, 800, 1);
  const value = Array.from({ length: 2_000 }, (_, n) => `Choice ${n + 1}`);
  // After another question, when the parts of the window are there to be measured.
  const before: Question = { kind: "confirm", title: "Before", value: "Go on?" };
  await ask(before, { kind: "select", title: "Which?", value });
  await window.evaluate(() => {
    const height = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!;
    const counted = { measured: 0 };
    Object.defineProperty(Element.prototype, "scrollHeight", {
      configurable: true,
      get(this: Element) {
        if (this.classList.contains("extension-dialog__content")) counted.measured += 1;
        return height.get!.call(this) as number;
      },
    });
    const stop = () => Object.defineProperty(Element.prototype, "scrollHeight", height);
    Object.assign(globalThis, { counted, stop });
  });
  await window.keyboard.press("Escape");
  const first = dialog().getByRole("button", { name: "Choice 1", exact: true });
  await expect(first).toHaveAttribute("aria-disabled", "true");
  await ready(true);
  await expect(first).toHaveAttribute("aria-disabled", "false");
  const measured = await window.evaluate(() => {
    const page = globalThis as unknown as { counted: { measured: number }; stop: () => void };
    page.stop();
    return page.counted.measured;
  });
  expect(measured).toBeLessThan(20);
  await window.keyboard.press("ArrowDown");
  await window.keyboard.press("Enter");
  await expect(window.getByTestId("extension-notices")).toContainText('"Choice 1"');
});

/** What Enter and Space do in every kind of question and in every state it can be in. */
test("Enter says only what can be seen to be meant", async () => {
  test.setTimeout(180_000);
  await resize(1000, 800, 1);
  const submit = window.getByTestId("extension-dialog-submit");
  const field = dialog().locator("input, textarea");
  const choice = dialog().locator(".extension-dialog__option").first();
  const palette = window.getByTestId("command-palette-input");
  const long = `Held ${"and more ".repeat(5_000)}`;
  const many = Array.from({ length: 60 }, (_, n) => `Option ${n + 1}`);
  const kinds = [
    { kind: "confirm", value: LONG, start: dialog(), button: yes() },
    { kind: "select", value: many, start: dialog(), button: choice },
    { kind: "input", value: "Name", start: field, button: submit },
    { kind: "editor", value: LONG, start: field, button: submit },
  ] as const;
  for (const { kind, value, start, button } of kinds)
    for (const state of ["drawn", "settling", "ready", "covered", "scrolled"] as const)
      await test.step(`${kind}, ${state}`, async () => {
        const title = state === "drawn" ? long : "Held";
        if (state === "drawn") await holdPieces();
        await ask({ kind, title, value }, { kind: "confirm", title: "Next", value: "Go on?" });
        await expect(start).toBeFocused();
        if (state === "drawn") await expectNotCounting();
        if (state === "ready" || state === "scrolled") await ready(true);

        // Where the keyboard starts there is nothing to press.
        for (const key of ["Enter", "Space"]) await window.keyboard.press(key);
        expect(await untilHeard()).toEqual([title, "Next"]);
        await expect(dialog()).toContainText("Held");
        await expect(start).toBeFocused();

        if (state === "covered") {
          await button.focus();
          await window.keyboard.press("ControlOrMeta+K");
          await expect(palette).toBeFocused();
          await window.keyboard.type("no such command");
          for (const key of ["Enter", "Space"]) await window.keyboard.press(key);
          await expectNotCounting();
          await window.keyboard.press("Escape");
          await expect(start).toBeFocused();
        }
        if (state === "scrolled") {
          await button.focus();
          await window.keyboard.press("End");
          // The buttons below stay in view, and a choice does not.
          await expect(kind === "select" ? dialog() : button).toBeFocused();
        }
        if (state !== "scrolled") await button.focus();
        await window.keyboard.press("Enter");
        const says = state === "ready" || (state === "scrolled" && kind !== "select");
        expect(await untilHeard()).toEqual(says ? ["Next"] : [title, "Next"]);
        expect(await answers()).toHaveLength(says ? 1 : 0);
        await expect(dialog()).toContainText(says ? "Next" : "Held");
        await drawAllPieces();
        // A no needs no wait in any of them.
        if (!says) {
          await no().press("Enter");
          await expect(dialog()).toContainText("Next");
        }
        await window.keyboard.press("Escape");
        await expect(dialog()).toHaveCount(0);
      });
});

/** A limit of a question that the test ends, by its number. The driver keeps it in the app. */
const TIME_LIMIT = 987_654;
const takeTimeLimits = () =>
  harness.electronApp.evaluate((_, limit) => {
    const [set, clear] = [globalThis.setTimeout, globalThis.clearTimeout];
    const limits = new Map<unknown, () => void>();
    const later = (then: () => void, ms?: number, ...rest: unknown[]) => {
      const timer = set(then, ms, ...rest);
      if (ms === limit) limits.set(timer, then);
      return timer;
    };
    const forget = (timer: NodeJS.Timeout) => {
      limits.delete(timer);
      clear(timer);
    };
    const endFirst = () => {
      const [first] = limits.values();
      if (!first) throw new Error("No question has a time limit.");
      first();
    };
    Object.assign(globalThis, { endFirst, setTimeout: later, clearTimeout: forget });
  }, TIME_LIMIT);
/** The time of the question that was asked first is up. */
const endTime = () =>
  harness.electronApp.evaluate(() =>
    (globalThis as unknown as { endFirst: () => void }).endFirst(),
  );

/**
 * The window hears of the app in two ways: it is sent something, or gets the answer to what it asked
 * for. The test can hold back both, but for what the app says to an answer of the person.
 */
async function takeNews() {
  await harness.electronApp.evaluate(({ BrowserWindow, ipcMain }, answer) => {
    type Handler = (...args: unknown[]) => unknown;
    const { _invokeHandlers: handlers } = ipcMain as typeof ipcMain & {
      readonly _invokeHandlers: Map<string, Handler>;
    };
    const { webContents } = BrowserWindow.getAllWindows()[0]!;
    const send = webContents.send.bind(webContents);
    const before = [...handlers];
    const held: string[] = [];
    let isHeld = false;
    const hold = () => {
      isHeld = true;
      webContents.send = () => undefined;
    };
    const released = new Promise<void>((release) => {
      const goOn = () => {
        for (const [channel, handler] of before) handlers.set(channel, handler);
        webContents.send = send;
        release();
      };
      Object.assign(globalThis, { news: { held, hold, goOn } });
    });
    for (const [channel, handler] of before)
      if (channel !== answer)
        handlers.set(channel, async (...args) => {
          const reply = await handler(...args);
          if (isHeld) {
            held.push(channel);
            await released;
          }
          return reply;
        });
  }, desktopIpc.respondToHostUiRequest);
  type WithNews = typeof globalThis & {
    readonly news: { readonly held: string[]; hold(): void; goOn(): void };
  };
  return {
    hold: () => harness.electronApp.evaluate(() => (globalThis as WithNews).news.hold()),
    /** What the window asked for and has no answer to. */
    held: () => harness.electronApp.evaluate(() => (globalThis as WithNews).news.held),
    goOn: () => harness.electronApp.evaluate(() => (globalThis as WithNews).news.goOn()),
  };
}

async function readLog(): Promise<string> {
  const [name] = await readdir(logs);
  return readFile(join(logs, name!), "utf8");
}
const loggedSince = async (length: number) =>
  [...(await readLog()).slice(length).matchAll(/ permission\.(asked|answered) /g)].map(
    ([, what]) => what,
  );

const ended = () => dialog().getByText("This question has ended. No answer was taken.");
const nextWaits = () => dialog().getByText("Another question is waiting.");

test("a question whose time is up says so, and takes no answer any more", async () => {
  await resize(1000, 800, 1);
  const field = dialog().locator("input");
  const choice = dialog().locator(".extension-dialog__option").first();
  const submit = window.getByTestId("extension-dialog-submit");
  for (const [kind, value, start, button, nothing] of [
    ["confirm", "Go on?", dialog(), yes(), false],
    ["select", ["Yes", "No"], dialog(), choice, null],
    ["input", "Name", field, submit, null],
  ] as const)
    await test.step(kind, async () => {
      await ask({ kind, title: "In time?", value, timeout: TIME_LIMIT });
      await ready(true);
      if (kind === "input") await window.keyboard.type("my long na");
      await expect(ended()).toHaveCount(0);
      const place = await middleOf(button);
      await endTime();
      // The keys that somebody goes on with do nothing, here or behind it.
      await window.keyboard.type("me and more");
      await expect(ended()).toBeVisible();
      await window.keyboard.type("and more");
      await expect(start).toBeFocused();
      // The extension did not wait any longer than it said.
      const wentOn = [["In time?", nothing]];
      expect(await answers()).toEqual(wentOn);
      await expectReachable(ended());
      await expect(nextWaits()).toHaveCount(0);
      await expectNotCounting();

      await window.keyboard.press("ControlOrMeta+Enter");
      for (const key of ["Enter", "Space"]) await button.press(key);
      await clickAt(place);
      await button.evaluate((element: HTMLElement) => element.click());
      expect(await untilHeard()).toEqual([]);
      expect(await answers()).toEqual(wentOn);
      await expectNotCounting();
      await expect(ended()).toBeVisible();
      if (kind === "input") {
        // It is not lost, and can be copied.
        await expect(field).toHaveValue(/^my long na/);
        await expect(field).not.toBeEditable();
      }

      if (kind === "confirm") await window.keyboard.press("Escape");
      else await dialog().getByRole("button", { name: "Close" }).click();
      await expect(dialog()).toHaveCount(0);
      expect(await answers()).toEqual(wentOn);
      await expect(window.getByTestId("composer")).toBeFocused();
      await expect(window.getByTestId("composer")).toHaveValue("");
    });

  await test.step("also under another window of the app, once that is closed", async () => {
    const palette = window.getByTestId("command-palette-input");
    await ask({ kind: "input", title: "In time?", value: "Name", timeout: TIME_LIMIT });
    await window.keyboard.press("ControlOrMeta+K");
    await expect(palette).toBeFocused();
    await endTime();
    await expect(ended()).toBeAttached();
    await untilDrawn();
    await expect(palette).toBeFocused();
    await window.keyboard.press("Escape");
    await expect(palette).toHaveCount(0);
    await expect(ended()).toBeVisible();
    await expect(field).toBeFocused();
    await window.keyboard.press("Escape");
    await expect(dialog()).toHaveCount(0);
  });

  await test.step("and with an answer in time the limit means nothing", async () => {
    await ask({ kind: "confirm", title: "In time?", value: "Go on?", timeout: TIME_LIMIT });
    await ready(true);
    await yes().press("Enter");
    await expect(dialog()).toHaveCount(0);
    expect(await answers()).toEqual([["In time?", true]]);
    await expect(endTime()).rejects.toThrow("No question has a time limit.");
  });
});

test("a limit too short for any answer still says that it is over", async () => {
  await resize(1000, 800, 1);
  // The real time. A yes takes more than any of these, and a no was never given.
  await window.evaluate(() => void ((globalThis as WithTimers).timers.holdsWaits = false));
  for (const timeout of [0, 1, 40, 400]) {
    await ask({ kind: "confirm", title: "Quick?", value: "Go on?", timeout });
    await expect(ended()).toBeVisible();
    expect(await answers()).toEqual([["Quick?", false]]);
    await window.keyboard.press("ControlOrMeta+Enter");
    await untilHeard();
    await expect(ended()).toBeVisible();
    await window.keyboard.press("Escape");
    await expect(dialog()).toHaveCount(0);
    expect(await answers()).toEqual([["Quick?", false]]);
  }
  await window.evaluate(() => void ((globalThis as WithTimers).timers.holdsWaits = true));
});

test("a yes that comes too late is not lost quietly", async () => {
  await resize(1000, 800, 1);
  await test.step("the window has not heard yet that the time is up", async () => {
    const news = await takeNews();
    await ask({ kind: "confirm", title: "Too late?", value: "Go on?", timeout: TIME_LIMIT });
    await ready(true);
    await news.hold();
    await endTime();
    await expect.poll(answers).toEqual([["Too late?", false]]);
    // The command ends with its question. So the app answers it now, and would tell the window.
    await expect.poll(news.held).toContain(desktopIpc.submitComposer);
    await untilDrawn();
    await expect(ended()).toHaveCount(0);
    await yes().press("Enter");
    await expect(ended()).toBeVisible();
    await news.goOn();
    await untilHeard();
    await expect(ended()).toBeVisible();
    await no().press("Enter");
    await expect(dialog()).toHaveCount(0);
    expect(await answers()).toEqual([["Too late?", false]]);
  });

  await test.step("nor has the app, but nobody waits for the answer any more", async () => {
    const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(window);
    const request = { requestId: "gone", title: "Allow this shell step?" } as const;
    for (const [kind, press] of [
      ["confirm", () => yes().press("Enter")],
      ["input", () => window.keyboard.press("ControlOrMeta+Enter")],
    ] as const) {
      const before = (await readLog()).length;
      await emitTestSessionEvent(harness, {
        type: "hostUiRequest",
        sessionRef: { workspaceId: selectedWorkspaceId, sessionId: selectedSessionId },
        timestamp: new Date().toISOString(),
        request: kind === "confirm" ? { ...request, kind, message: "ls" } : { ...request, kind },
      });
      await expect(dialog()).toBeVisible();
      if (kind === "input") await window.keyboard.type("my name");
      await ready(true);
      await press();
      await expect(ended()).toBeVisible();
      if (kind === "input") await expect(dialog().locator("input")).toHaveValue("my name");
      // The log of the run tells of the question, and of no answer.
      expect(await loggedSince(before)).toEqual(kind === "confirm" ? ["asked"] : []);
      await window.keyboard.press("Escape");
      await expect(dialog()).toHaveCount(0);
    }
  });
});

test("a question that has ended makes room for the next one only when it is closed", async () => {
  await resize(1000, 800, 1);
  const question = { kind: "confirm", value: "Go on?" } as const;
  await ask(
    { ...question, title: "First", timeout: TIME_LIMIT },
    { ...question, title: "Second", timeout: TIME_LIMIT },
    { ...question, title: "Third" },
  );
  await ready(true);
  await endTime();
  await expect(ended()).toBeVisible();
  await expect(nextWaits()).toBeVisible();
  // The one behind it was never there to be read, so nothing is said of it later.
  await endTime();
  await expect.poll(answers).toEqual([
    ["First", false],
    ["Second", false],
  ]);
  expect(await untilHeard()).toEqual(["Third"]);
  await expect(window.getByRole("dialog", { name: "First" })).toBeVisible();
  await expectNotCounting();
  await window.keyboard.press("Escape");
  await expect(window.getByRole("dialog", { name: "Third" })).toBeVisible();
  await expect(ended()).toHaveCount(0);
  await ready(false);
  await expectNoAnswer("Third");
  await yes().press("Enter");
  await expect(dialog()).toHaveCount(0);
  expect((await answers())[2]).toEqual(["Third", true]);
});

test("only a question that was on the screen stays there when it has ended", async () => {
  test.setTimeout(90_000);
  await resize(1000, 800, 1);
  const question = { kind: "confirm", value: "Go on?" } as const;
  const first = { ...question, title: "First", timeout: TIME_LIMIT } as const;
  const live = { ...question, title: "Live" } as const;
  await createNamedThread(window, "Elsewhere");
  for (const others of [[live], []])
    await test.step(`not in a thread that no window showed, with ${others.length} more`, async () => {
      await selectSession(window, "Questions");
      const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(window);
      const key = `${selectedWorkspaceId}:${selectedSessionId}`;
      const waiting = async () =>
        (await getDesktopState(window)).sessionExtensionUiBySession[key]?.pendingDialogs.map(
          ({ title }) => title,
        );
      const isRunning = async () =>
        (await getDesktopState(window)).workspaces
          .flatMap(({ sessions }) => sessions)
          .some(({ id, status }) => id === selectedSessionId && status === "running");
      // By the agent, because a window cannot go to another thread while a command asks.
      const come = await holdQuestions([first, ...others], async () => {
        await send("Ask me.");
        await expect(dialog()).toBeVisible();
        await ready(true);
        await yes().press("Enter");
      });
      await selectSession(window, "Elsewhere");
      await come();
      const titles = others.map(({ title }) => title);
      await expect.poll(waiting).toEqual(["First", ...titles]);
      await endTime();
      await expect.poll(waiting).toEqual(titles);
      expect(await answers()).toEqual([["First", false]]);
      await expect(dialog()).toHaveCount(0);

      await selectSession(window, "Questions");
      await untilDrawn();
      if (others.length > 0) {
        await expect(window.getByRole("dialog", { name: "Live" })).toBeVisible();
        await expect(ended()).toHaveCount(0);
        await ready(true);
        await yes().press("Enter");
      }
      await expect(dialog()).toHaveCount(0);
      expect(await untilHeard()).toEqual([]);
      expect((await answers()).slice(1)).toEqual(others.map(({ title }) => [title, true]));
      await expect.poll(isRunning).toBe(false);
    });

  await test.step("nor in a window that could not be seen", async () => {
    await setVisibility("hidden");
    await ask(first, live);
    await endTime();
    await expect(window.getByRole("dialog", { name: "Live" })).toBeVisible();
    await expect(ended()).toHaveCount(0);
    await setVisibility("visible");
    await expectNoAnswer("Live");
    await yes().press("Enter");
    await expect(dialog()).toHaveCount(0);
  });

  await test.step("but that one stays, even when the one behind it ends with it", async () => {
    const named = { kind: "input", title: "First", value: "Name", timeout: TIME_LIMIT } as const;
    await ask(named, { ...first, title: "Second" });
    await window.keyboard.type("my name");
    await untilDrawn();
    await harness.electronApp.evaluate(() => {
      const { endFirst } = globalThis as unknown as { endFirst: () => void };
      endFirst();
      endFirst();
    });
    await expect(ended()).toBeVisible();
    await expect.poll(answers).toEqual([
      ["First", null],
      ["Second", false],
    ]);
    await untilHeard();
    await untilDrawn();
    await expect(dialog().getByText("First")).toBeVisible();
    await expect(dialog().locator("input")).toHaveValue("my name");
    await expect(nextWaits()).toHaveCount(0);
    await window.keyboard.press("Escape");
    await expect(dialog()).toHaveCount(0);
  });
});

test("that a question has ended is in view at every size of the text", async () => {
  for (const zoom of [1, 2, 3, 4]) {
    await resize(560, 600, zoom);
    await ask({ kind: "confirm", title: "In time?", value: LONG, timeout: TIME_LIMIT });
    await endTime();
    await expect(ended()).toBeVisible();
    await expectBetweenTheSides(ended());
    await expectReachable(ended());
    await no().focus();
    await expectReachable(no());
    await window.keyboard.press("Enter");
    await expect(dialog()).toHaveCount(0);
  }
});
