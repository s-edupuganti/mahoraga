import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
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

/** `/ask` opens the questions in ask.json one after another, as any extension of a person can. */
const askingExtension = String.raw`
import { readFileSync } from "node:fs";
import { join } from "node:path";

export default function asking(pi) {
  pi.registerCommand("ask", {
    description: "Open the questions of the test",
    handler: async (_args, { cwd, ui }) => {
      for (const { kind, title, value } of JSON.parse(readFileSync(join(cwd, "ask.json"), "utf8")))
        ui.notify("Answer: " + JSON.stringify(await ui[kind](title, value)), "info");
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
    return { tool: "bash", args: { command: COMMAND } };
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

/** Where each of these words is drawn, in the order given. */
const drawn = (words: readonly string[]) =>
  body().evaluate((element, wanted) => {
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

test("a question is announced once, with its title, and without the drawn line ends", async () => {
  await ask({ kind: "confirm", title: "Allow this?", value: `one\n\ttwo${ZERO_WIDTH}three` });
  const accessibility = await window.context().newCDPSession(window);
  const { nodes } = await accessibility.send("Accessibility.getFullAXTree");
  const found = nodes.filter(({ role }) => role?.value === "dialog");
  expect(found.map(({ name, description }) => [name?.value, description?.value])).toEqual([
    ["Allow this?", `one two U+200B ${ZERO_WIDTH}three`],
  ]);
  const read = nodes.filter(({ ignored, role }) => !ignored && role?.value === "StaticText");
  expect(read.filter(({ name }) => /[↵→]/.test(String(name?.value)))).toEqual([]);
  await accessibility.detach();
  await no().click();
});
