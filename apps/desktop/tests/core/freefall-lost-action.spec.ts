import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  writeProjectExtension,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const ACT = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_act`;
const THREAD = "Lost action";
const DRAFT = "Not sent yet";
const STEP = { tool: "screen_do", args: { lines: ["click 10 20"] } };
/** The model's reply to a message that ends with this word. */
const ROUTES: Readonly<Record<string, ScriptedReply>> = {
  Direct: STEP,
  Script: {
    tool: "codemode",
    args: { code: `return await tools.${ACT}(${JSON.stringify(STEP.args)});` },
  },
  Delegated: { tool: "screen_work", args: { task: "Click it" } },
};
const LOST =
  /^(?:Do on screen|Screen step): click 10 20.*\(May have acted in a live app\)(?:failed|unclear)$/s;
/** What the thread says about each after its action was lost: what made the step, and the step. */
const LOST_ROWS: Readonly<Record<string, readonly RegExp[]>> = {
  Direct: [LOST, LOST],
  Script: [/^Ran codemode.*failed$/s, LOST],
  Delegated: [/^Screen work with Eyes: Click it.*unclear$/s, LOST],
};
const DONE_ROWS = [
  /^Worked on the screen with Eyes: Click it.*done$/s,
  /^Screen step: click 10 20.*done$/s,
  /^Looked at the screen.*done$/s,
];
const LOST_TOLD = /^MCP connection closed\n|^Script failed\n|^Mahoraga's result for .*: unclear\./;
/** Shows the test which tools the chat would offer next, so it never has to ask the model. */
const SHOW_TOOLS = `export default (pi) => {
  pi.on("session_start", () => {
    globalThis.chatTools = () => pi.getActiveTools();
  });
};
`;

test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");

const isMessage = ({ role, content }: ScriptedChatRequest["messages"][number]) =>
  role === "user" && !content.startsWith("Attached image(s)");
const messageOf = ({ messages }: ScriptedChatRequest) =>
  messages.filter(isMessage).at(-1)?.content ?? "";
const resultsOf = ({ messages }: ScriptedChatRequest) =>
  messages
    .slice(messages.map(isMessage).lastIndexOf(true))
    .flatMap(({ role, content }) => (role === "tool" ? [content] : []));

const routeOf = (message: string) => message.split(" ").at(-1) ?? "";

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

async function letAnotherModelWorkTheScreen(window: Page) {
  await window.keyboard.press(desktopShortcut(","));
  const settings = window.getByTestId("settings-surface");
  await settings.getByRole("button", { name: "Models", exact: true }).click();
  await settings
    .getByRole("combobox", { name: "Screen model" })
    .selectOption({ label: "Eyes Co · Eyes" });
  await expect(settings.getByTestId("screen-model-row")).toContainText("go to Eyes Co.");
  await window.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
}

for (const [loss, stopped] of [
  ["closes", "Direct"],
  ["loses its connection", "Script"],
  ["is replaced on the same port", "Delegated"],
] as const) {
  test(`an action is sent once and never shown as done when Freefall ${loss} before it answers`, async () => {
    test.setTimeout(120_000);
    const userDataDir = await makeUserDataDir();
    const agentDir = join(userDataDir, "agent");
    const workspace = await makeWorkspace("freefall-lost-action");
    await writeProjectExtension(workspace, "show-tools.ts", SHOW_TOOLS);
    const home = await mkdtemp(join(tmpdir(), "la-"));
    const freefall = await makeFreefall(home, {
      needsToken: true,
      mcp: ["picked=drive", "record-tools"],
    });
    await freefall.allow();
    await mkdir(freefall.markerDir, { recursive: true });
    const hold = join(freefall.markerDir, "hold");
    const marks = async (name: string) =>
      (await readFile(join(freefall.markerDir, name), "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean);
    const actions = async () =>
      (await marks("tools.txt")).filter((name) => name === "freefall_act").length;

    const chat = await startScriptedOpenAiServer((request) => {
      if (!request.toolNames.includes("bash")) return { text: "Thread title" };
      const message = messageOf(request);
      // A stopped run asks nothing more. If it did, it would be running still.
      if (resultsOf(request).length > 0) {
        return message.startsWith("Stop")
          ? new Promise(() => {})
          : { text: `Finished: ${message}` };
      }
      return ROUTES[routeOf(message)] ?? { text: "Unknown message" };
    });
    const eyes = await startScriptedOpenAiServer((request) =>
      resultsOf(request).length > 0 ? { text: "Done: clicked it." } : STEP,
    );
    await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "chat-co",
        defaultModel: "chat",
        defaultTools: ["+codemode"],
      }),
    );
    const provider = (name: string, baseUrl: string, id: string, model: string) => ({
      name,
      baseUrl,
      api: "openai-completions",
      apiKey: "unused",
      models: [{ id, name: model, input: ["text", "image"] }],
    });
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "chat-co": provider("Chat Co", chat.baseUrl, "chat", "Chat"),
          "eyes-co": provider("Eyes Co", eyes.baseUrl, "eyes", "Eyes"),
        },
      }),
    );
    const launch = () =>
      launchDesktop(userDataDir, {
        agentDir,
        initialWorkspaces: [workspace],
        scrubProviderEnv: true,
        testMode: "background",
        envOverrides: {
          HOME: home,
          MAHORAGA_FREEFALL_APP: freefall.appPath,
          MAHORAGA_LEVEL: "drive",
        },
      });
    /** The message of each turn the chat's model was asked for. */
    const asked = () =>
      chat.requests
        .filter((request) => request.toolNames.includes("bash") && resultsOf(request).length === 0)
        .map(messageOf);
    const rowsIn = (window: Page) => window.getByTestId("transcript").locator(".timeline-tool");
    const sent: string[] = [];
    const rows: RegExp[] = [];

    try {
      const first = await launch();
      try {
        const window = await first.firstWindow();
        const composer = window.getByTestId("composer");
        const bar = window.getByTestId("screen-bar");
        const status = async () => {
          const { workspaces, selectedSessionId } = await getDesktopState(window);
          return workspaces
            .flatMap(({ sessions }) => sessions)
            .find(({ id }) => id === selectedSessionId)?.status;
        };
        const screenIs = (offered: boolean) =>
          expect
            .poll(
              async () =>
                (
                  await first.electronApp.evaluate(
                    () => (globalThis as { chatTools?: () => string[] }).chatTools?.() ?? [],
                  )
                ).includes(ACT),
              { timeout: 20_000 },
            )
            .toBe(offered);
        const lose = async (connection: number) => {
          if (loss === "closes") await freefall.quit();
          else if (loss === "loses its connection") process.kill(connection, "SIGKILL");
          else await freefall.replaceDuring("tasks", { mode: "drive" });
        };
        /** The lost connection is gone by then, so nothing it left behind can answer later. */
        const comeBack = async (connection: number) => {
          // While Freefall itself stays, so do its tools. They connect again when they are used.
          if (loss !== "loses its connection") await screenIs(false);
          await expect.poll(() => isAlive(connection)).toBe(false);
          await rm(hold);
          if (loss === "closes") await freefall.start();
          if (loss === "is replaced on the same port") await freefall.allow();
          await screenIs(true);
        };
        const send = async (message: string) => {
          await composer.fill(message);
          await composer.press("Enter");
          sent.push(message);
        };

        await createNamedThread(window, THREAD);
        await screenIs(true);
        for (const message of Object.keys(ROUTES).flatMap((route) =>
          route === stopped ? [route, `Stop ${route}`] : [route],
        )) {
          await test.step(message, async () => {
            if (message === "Delegated") await letAnotherModelWorkTheScreen(window);
            const stops = message.startsWith("Stop");
            const before = await actions();
            await writeFile(hold, "");
            await send(message);
            await expect.poll(actions).toBe(before + 1);
            const connection = Number((await marks("initialized.txt")).at(-1));
            await bar.getByRole("button", { name: /click 10 20/ }).click();
            // The composer has a Stop button only while it is empty.
            if (!stops) await composer.fill(DRAFT);
            const told = () =>
              chat.requests.filter((request) => messageOf(request) === message).flatMap(resultsOf);
            await lose(connection);
            // Only a closed Freefall takes a moment to be missed, so there Stop meets the action
            // itself. Elsewhere it comes once the model was told. Work stopped earlier is in #406.
            if (stops && loss !== "closes") await expect.poll(told).toHaveLength(1);
            if (stops) await window.getByRole("button", { name: "Stop run", exact: true }).click();
            await expect.poll(status).toBe("idle");
            await comeBack(connection);

            expect(await actions()).toBe(before + 1);
            expect(asked()).toEqual(sent);
            await expect(composer).toHaveValue(stops ? "" : DRAFT);
            rows.push(...(LOST_ROWS[routeOf(message)] ?? []));
            await expect(rowsIn(window)).toHaveText(rows);
            if (!stops) expect(told()).toHaveLength(1);
            for (const text of told()) expect(text).toMatch(LOST_TOLD);
          });
        }

        await test.step("a new message uses the screen again, and its result is done", async () => {
          await send("After Delegated");
          await expect(window.getByTestId("transcript")).toContainText("Finished: After Delegated");
          rows.push(...DONE_ROWS);
          await expect(rowsIn(window)).toHaveText(rows);
          expect(asked()).toEqual(sent);
          expect(await actions()).toBe(sent.length);
        });
      } finally {
        await first.close();
      }
      const second = await launch();
      try {
        const window = await second.firstWindow();
        await selectSession(window, THREAD);
        await expect(rowsIn(window)).toHaveText(rows);
        expect(asked()).toEqual(sent);
        expect(await actions()).toBe(sent.length);
      } finally {
        await second.close();
      }
    } finally {
      await chat.close();
      await eyes.close();
      await freefall.quit();
    }
  });
}
