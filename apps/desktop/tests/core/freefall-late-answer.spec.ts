import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const ACT = "mcp__freefall__freefall_act";

test("a running screen step outlives one missed status answer, and ends when Freefall stays silent", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(180_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const home = await mkdtemp(join(tmpdir(), "fa-"));
  const freefall = await makeFreefall(home, {
    needsToken: true,
    mcp: ["picked=background", "record-tools"],
  });
  await freefall.allow();
  const app = freefall.keepRunning();
  // The stand-in notes each check before it answers. This one gets no answer, the next one does.
  const { probes } = freefall;
  let missNext = false;
  probes.push = (...at) => {
    if (missNext) {
      missNext = false;
      freefall.answer(false);
      setImmediate(() => freefall.answer(true));
    }
    return Array.prototype.push.apply(probes, at);
  };
  const server = await startScriptedOpenAiServer(({ toolNames, messages }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    const last = messages.at(-1);
    if (last?.role === "tool") return { text: `Freefall said: ${last.content}` };
    return toolNames.includes(ACT)
      ? { tool: ACT, args: { lines: ["click 10 20"] } }
      : { text: "I have no screen tools." };
  });
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: ["scripted-test/scripted"],
  });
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
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [await makeWorkspace("freefall-late-answer")],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath, MAHORAGA_LEVEL: "drive" },
  });
  try {
    const window = await harness.firstWindow();
    const logs = join(userDataDir, "logs");
    /** What Mahoraga knew of Freefall, in order. */
    const states = async () => {
      const files = (await readdir(logs)).sort();
      const text = (
        await Promise.all(files.map((file) => readFile(join(logs, file), "utf8")))
      ).join("");
      return [...text.matchAll(/ freefall\.state status=(\S+)/g)].map((match) => match[1]);
    };
    const sent = async () => {
      const file = join(freefall.markerDir, "tools.txt");
      const names = existsSync(file) ? (await readFile(file, "utf8")).trim().split("\n") : [];
      return names.filter((name) => name === "freefall_act").length;
    };
    const hold = join(freefall.markerDir, "hold");
    await expect.poll(states).toEqual(["ready"]);
    await createNamedThread(window, "Late answer");
    const transcript = window.getByTestId("transcript");
    const steps = transcript.locator(".timeline-tool");
    const click = async () => {
      const composer = window.getByTestId("composer");
      await composer.fill("Click");
      await composer.press("Enter");
    };

    await test.step("one missed answer changes nothing for the step that is running", async () => {
      await expect
        .poll(() => existsSync(join(freefall.markerDir, "initialized.txt")), { timeout: 20_000 })
        .toBe(true);
      await writeFile(hold, "");
      await click();
      await expect.poll(sent, { timeout: 20_000 }).toBe(1);
      missNext = true;
      await expect.poll(states, { timeout: 20_000 }).toEqual(["ready", "starting", "ready"]);
      await expect(steps).toHaveCount(1);
      await expect(transcript).not.toContainText("Freefall said:");
      await rm(hold);
      await expect(transcript).toContainText("Freefall said: click 10 20 (ok)");
      expect(await sent()).toBe(1);
      expect(await freefall.toolPorts()).toEqual(["8765"]);
      const answered = server.requests.find(({ messages }) => messages.at(-1)?.role === "tool");
      expect(answered?.toolNames).toContain(ACT);
    });

    await test.step("a Freefall that stays silent ends the next one, and nothing is sent again", async () => {
      await writeFile(hold, "");
      await click();
      await expect.poll(sent).toBe(2);
      freefall.answer(false);
      await expect(transcript).toContainText("Freefall said: MCP connection closed", {
        timeout: 30_000,
      });
      const { toolNames } = server.requests.at(-1)!;
      expect(toolNames).not.toContain(ACT);
      freefall.answer(true);
      await rm(hold);
      await expect.poll(async () => (await states()).at(-1), { timeout: 20_000 }).toBe("ready");
      await expect.poll(async () => (await freefall.toolPorts()).length).toBe(2);
      expect(await sent()).toBe(2);
    });
    expect(existsSync(freefall.opened)).toBe(false);
  } finally {
    app.end();
    await harness.close();
    await server.close();
    await freefall.quit();
  }
});
