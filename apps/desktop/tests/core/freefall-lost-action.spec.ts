import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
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
  TINY_PNG_BASE64,
  writeProjectExtension,
  waitForTimelineLayout,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const ACT = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_act`;
const RECEIVER = join(__dirname, "lost-action-receiver.mjs");
const THREAD = "Lost action";
const OTHER_THREAD = "Another thread";
const DRAFT = "Not sent yet";
const WAITING = ", stopped while it waits";
const TOLD = ", stopped once the model was told";
type Route = "Direct" | "Script" | "Delegated";

const step = (action: string) => ({ tool: "screen_do", args: { lines: [action] } });
/** The model's reply to a message that names one of these and an action. */
const ROUTES: Readonly<Record<Route, (action: string) => ScriptedReply>> = {
  Direct: step,
  Script: (action) => ({
    tool: "codemode",
    args: { code: `return await tools.${ACT}(${JSON.stringify(step(action).args)});` },
  }),
  Delegated: (action) => ({ tool: "screen_work", args: { task: `Do ${action}` } }),
};

/** What the thread says about a lost action: what made the step, and the step. */
function lostRows(route: Route, action: string): readonly RegExp[] {
  const lost = new RegExp(
    `^(?:Do on screen|Screen step): ${action}\\D.*\\(May have acted in a live app\\)(?:failed|unclear)$`,
    "s",
  );
  const made: Readonly<Record<Route, RegExp>> = {
    Direct: lost,
    Script: /^Ran codemode.*failed$/s,
    Delegated: new RegExp(`^Screen work with Eyes: Do ${action}\\D.*unclear$`, "s"),
  };
  return [made[route], lost];
}
const doneRows = (action: string) => [
  new RegExp(`^Worked on the screen with Eyes: Do ${action}\\D.*done$`, "s"),
  new RegExp(`^Screen step: ${action}\\D.*done$`, "s"),
  /^Looked at the screen.*done$/s,
];
const LOST_TOLD: Readonly<Record<Route, RegExp>> = {
  Direct: /^MCP connection closed\n/,
  Script: /^Script failed\n.*Error: MCP connection closed\n/s,
  Delegated: /^Mahoraga's result for Eyes \(Eyes Co\): unclear\./,
};
/** Shows the test which tools each thread would offer next, so it never has to ask the model. */
const SHOW_TOOLS = `export default (pi) => {
  pi.on("session_start", () => {
    (globalThis.chatTools ??= []).push(() => pi.getActiveTools());
  });
};
`;

/** One line of what the connections wrote down. */
interface Recorded {
  readonly connection: number;
  readonly action?: string;
  readonly ended?: true;
}

test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");

const isMessage = ({ role, content }: ScriptedChatRequest["messages"][number]) =>
  role === "user" && !content.startsWith("Attached image(s)");
const messageOf = ({ messages }: ScriptedChatRequest) =>
  messages.filter(isMessage).at(-1)?.content ?? "";
const resultsOf = ({ messages }: ScriptedChatRequest) =>
  messages
    .slice(messages.map(isMessage).lastIndexOf(true))
    .flatMap(({ role, content }) => (role === "tool" ? [content] : []));

const actionIn = (message: string) => /click \d+ 20/.exec(message)?.[0] ?? "";

/**
 * Lets the page itself note everything its rows ever say, so words that are corrected at once still
 * count. The old words of a change are noted too: they can be gone before anyone could look.
 */
const watchRows = (window: Page) =>
  window.evaluate(() => {
    const said = new Set<string>();
    const note = (row: Element | null | undefined, words: string | null) => {
      if (row && words) said.add(JSON.stringify([row.textContent, words]));
    };
    const noteAll = (part: ParentNode) => {
      for (const row of part.querySelectorAll(".timeline-tool")) note(row, row.textContent);
    };
    new MutationObserver((changes) => {
      for (const { target, oldValue, removedNodes } of changes) {
        const row = (target instanceof Element ? target : target.parentElement)?.closest(
          ".timeline-tool",
        );
        note(row, oldValue);
        for (const node of removedNodes) {
          note(row, node.textContent);
          if (!(node instanceof Element)) continue;
          if (node.matches(".timeline-tool")) note(node, node.textContent);
          noteAll(node);
        }
      }
      noteAll(document);
    }).observe(document, { childList: true, subtree: true, characterDataOldValue: true });
    noteAll(document);
    Object.assign(globalThis, { rowsSaid: said });
  });
const DONE = /done$|^(?:Clicked|Acted|Did on screen|Worked on the screen)/;
/** The rows with any of these words that ever said they were done, and what they said. */
const everDone = async (window: Page, ...words: readonly string[]) => {
  const said = await window.evaluate(() => [
    ...(globalThis as unknown as { rowsSaid: Set<string> }).rowsSaid,
  ]);
  return said
    .map((each) => JSON.parse(each) as readonly [row: string, words: string])
    .filter(([row, claim]) => DONE.test(claim) && words.some((part) => row.includes(part)));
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

for (const [loss, stoppedWaiting, stoppedTold] of [
  ["closes", "Direct", "Script"],
  ["loses its connection", "Script", "Direct"],
  // Delegated work stopped while its step waits says "not done", which is #406.
  ["is replaced on the same port", "Direct", "Delegated"],
] as const) {
  test(`an action is sent once and never shown as done when Freefall ${loss} before it answers`, async () => {
    test.setTimeout(120_000);
    const userDataDir = await makeUserDataDir();
    const agentDir = join(userDataDir, "agent");
    const workspace = await makeWorkspace("freefall-lost-action");
    await writeProjectExtension(workspace, "show-tools.ts", SHOW_TOOLS);
    const home = await mkdtemp(join(tmpdir(), "la-"));
    const freefall = await makeFreefall(home, { needsToken: true });
    await freefall.allow();
    // Freefall's tools are this test's own, so it knows which connection took an action.
    const record = join(home, "record");
    await mkdir(record);
    await writeFile(
      join(freefall.appPath, "Contents/Resources/brain/python/bin/python3"),
      `#!/bin/sh\nexec "${process.execPath}" "${RECEIVER}" "${record}" "${TINY_PNG_BASE64}"\n`,
    );
    const recorded = async () =>
      (await readFile(join(record, "record.jsonl"), "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Recorded);
    /** The connection that took this action. */
    const connectionOf = async (action: string) =>
      (await recorded()).find((each) => each.action === action)?.connection ?? 0;
    const actions = async () => (await recorded()).flatMap(({ action }) => action ?? []);
    const decide = (action: string, what: "ok" | "gone") => writeFile(join(record, action), what);

    const chat = await startScriptedOpenAiServer((request) => {
      if (!request.toolNames.includes("bash")) return { text: "Thread title" };
      const message = messageOf(request);
      // A stopped run asks nothing more. If it did, it would be running still.
      if (resultsOf(request).length > 0) {
        return message.includes("stopped")
          ? new Promise(() => {})
          : { text: `Finished: ${message}` };
      }
      return ROUTES[message.split(" ")[0] as Route](actionIn(message));
    });
    const eyes = await startScriptedOpenAiServer((request) =>
      resultsOf(request).length > 0
        ? { text: "Done: clicked it." }
        : step(actionIn(messageOf(request))),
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
    const told = (message: string) =>
      chat.requests.filter((request) => messageOf(request) === message).flatMap(resultsOf);
    const sent: string[] = [];
    const rows: RegExp[] = [];
    /** The thread draws only the rows near its view, so each half is checked at its own end. */
    const expectRows = async (window: Page, half: "first" | "last", count: number) => {
      const part = <T>(all: readonly T[]) =>
        half === "first" ? all.slice(0, count) : all.slice(-count);
      await expect
        .poll(async () =>
          part(await rowsIn(window).evaluateAll((all) => all.map((row) => row.textContent))),
        )
        .toEqual(part(rows).map((row) => expect.stringMatching(row) as unknown));
    };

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
              () =>
                first.electronApp.evaluate(
                  (_, tool) =>
                    ((globalThis as { chatTools?: (() => string[])[] }).chatTools ?? []).map(
                      (tools) => tools().includes(tool),
                    ),
                  ACT,
                ),
              { timeout: 20_000 },
            )
            .toEqual([offered, offered]);
        const lose = async (action: string) => {
          if (loss === "closes") await freefall.quit();
          else if (loss === "loses its connection") await decide(action, "gone");
          else await freefall.replaceDuring("tasks", { mode: "drive" });
        };
        const comeBack = async (connection: number) => {
          // While Freefall itself stays, so do its tools. They connect again when they are used.
          if (loss !== "loses its connection") await screenIs(false);
          await expect
            .poll(async () =>
              (await recorded()).some((each) => each.connection === connection && each.ended),
            )
            .toBe(true);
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
        // Its connection is newer than the one that takes the actions.
        await createNamedThread(window, OTHER_THREAD);
        await selectSession(window, THREAD);
        await screenIs(true);
        await watchRows(window);
        const lost = new Set<number>();
        const loseOne = (route: Route, how = "") => {
          const action = `click ${10 + sent.length} 20`;
          const message = `${route} ${action}${how}`;
          return test.step(message, async () => {
            await send(message);
            await expect.poll(actions).toEqual(sent.map(actionIn));
            const connection = await connectionOf(action);
            expect(lost).not.toContain(connection);
            lost.add(connection);
            await bar.getByRole("button", { name: `Screen step: ${action}` }).click();
            // The composer has a Stop button only while it is empty.
            const stop = window.getByRole("button", { name: "Stop run", exact: true });
            if (how === WAITING) {
              // Freefall has the action and says nothing, as one that is gone and not yet missed.
              await stop.click();
              await expect.poll(status).toBe("idle");
              await expect(rowsIn(window).filter({ hasText: action }).last()).toContainText(
                "MCP request aborted",
              );
              expect(told(message)).toEqual([]);
              expect((await recorded()).filter((each) => each.connection === connection)).toEqual([
                { connection, action },
              ]);
            }
            if (!how) await composer.fill(DRAFT);
            await lose(action);
            if (how !== WAITING) {
              await expect
                .poll(() => told(message))
                .toEqual([expect.stringMatching(LOST_TOLD[route])]);
            }
            rows.push(...lostRows(route, action));
            if (how === TOLD) {
              // The model has the result and waits, so only the loss can have made these rows.
              await expectRows(window, "last", 2);
              await stop.click();
            }
            await expect.poll(status).toBe("idle");
            await comeBack(connection);

            expect(await actions()).toEqual(sent.map(actionIn));
            expect(asked()).toEqual(sent);
            expect(told(message)).toHaveLength(how === WAITING ? 0 : 1);
            await expect(composer).toHaveValue(how ? "" : DRAFT);
            await expectRows(window, "last", 2);
            // A script's own row does not name the action. Every script here lost its one.
            expect(await everDone(window, "codemode", ...sent.map(actionIn))).toEqual([]);
          });
        };
        await loseOne("Direct");
        await loseOne("Script");
        await loseOne(stoppedWaiting, WAITING);
        if (stoppedTold !== "Delegated") await loseOne(stoppedTold, TOLD);
        await letAnotherModelWorkTheScreen(window);
        await loseOne("Delegated");
        if (stoppedTold === "Delegated") await loseOne(stoppedTold, TOLD);

        await test.step("a new message uses the screen again, and its result is done", async () => {
          const action = `click ${10 + sent.length} 20`;
          await decide(action, "ok");
          await send(`Delegated ${action}`);
          await expect(window.getByTestId("transcript")).toContainText(
            `Finished: Delegated ${action}`,
          );
          const before = sent.slice(0, -1).map(actionIn);
          rows.push(...doneRows(action));
          await expectRows(window, "last", 3);
          expect(await everDone(window, action)).not.toEqual([]);
          expect(await everDone(window, "codemode", ...before)).toEqual([]);
          expect(asked()).toEqual(sent);
          expect(await actions()).toEqual(sent.map(actionIn));
          expect(lost).not.toContain(await connectionOf(action));
        });
        // The app opens with the last thread. This one's rows must wait until they are watched.
        await selectSession(window, OTHER_THREAD);
        await expect(rowsIn(window)).toHaveCount(0);
      } finally {
        await first.close();
      }
      const second = await launch();
      try {
        const window = await second.firstWindow();
        await expect(window.locator(".chat-header__title")).toHaveText(OTHER_THREAD);
        await expect(rowsIn(window)).toHaveCount(0);
        await watchRows(window);
        await selectSession(window, THREAD);
        const half = Math.ceil(rows.length / 2);
        await expectRows(window, "last", half);
        // Until it has measured its rows, it can follow the bottom and undo the scroll.
        await waitForTimelineLayout(window);
        await window.getByTestId("timeline-pane").evaluate((pane) => {
          pane.scrollTop = 0;
        });
        await expectRows(window, "first", half);
        const [good, ...before] = sent.map(actionIn).reverse();
        expect(await everDone(window, good ?? "")).not.toEqual([]);
        expect(await everDone(window, "codemode", ...before)).toEqual([]);
      } finally {
        await second.close();
      }
      // With both apps closed nothing can come any more, so a late repeat would be here.
      expect(asked()).toEqual(sent);
      expect(await actions()).toEqual(sent.map(actionIn));
    } finally {
      await chat.close();
      await eyes.close();
      await freefall.quit();
    }
  });
}
