import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
const SCREEN_TOOL = "mcp__freefall__write_marker";
const ASK = "Use the screen.";

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  const last = request.messages[request.messages.length - 1];
  if (last?.role === "tool") return { text: `Screen said: ${last.content}` };
  if (!request.toolNames.includes(SCREEN_TOOL)) return { text: "I have no screen tools." };
  return { tool: SCREEN_TOOL, args: { text: "hello" } };
}

/** A stand-in for an installed, open Freefall: its bundle, readiness file and control socket. */
async function makeFreefall(home: string) {
  const appPath = join(home, "Freefall.app");
  const markerDir = join(home, "markers");
  const bin = join(appPath, "Contents", "Resources", "brain", "python", "bin");
  await mkdir(bin, { recursive: true });
  const python = join(bin, "python3");
  await writeFile(
    python,
    `#!/bin/sh\nexec "${process.execPath}" "${MCP_FIXTURE}" "${markerDir}"\n`,
  );
  await chmod(python, 0o755);

  const support = join(home, "Library", "Application Support", "Freefall");
  await mkdir(support, { recursive: true });
  await mkdir(join(home, ".freefall"), { mode: 0o700 });
  let accessibility = false;
  const record = () =>
    writeFile(
      join(support, "readiness.json"),
      JSON.stringify({ version: 1, screen_recording: true, accessibility }),
    );
  await record();
  const brain: Server = createServer((socket) => {
    socket.once("data", (chunk: Buffer) => {
      const { op } = JSON.parse(chunk.toString()) as { op: string };
      const held = op === "observe" && !accessibility;
      socket.end(`${JSON.stringify(held ? { error: "held" } : { value: [] })}\n`);
    });
  });
  await new Promise<void>((done) =>
    brain.listen(join(home, ".freefall", "control-8765.sock"), done),
  );
  return {
    appPath,
    markerDir,
    allow: async () => {
      accessibility = true;
      await record();
    },
    quit: () => new Promise<void>((done) => brain.close(() => done())),
  };
}

test("an open chat gains screen tools when Freefall is allowed, and loses them when it quits", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("freefall-companion");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  const server = await startScriptedOpenAiServer(scriptAgent);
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
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath, MAHORAGA_LEVEL: "drive" },
  });

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Screen thread");
    const composer = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    const answers = (text: string) => transcript.getByText(text);
    const ask = async () => {
      await composer.fill(ASK);
      await composer.press("Enter");
    };

    await test.step("without the permission the agent has no screen tools", async () => {
      await ask();
      await expect(answers("I have no screen tools.")).toHaveCount(1);
    });

    await test.step("once allowed, the same chat can use the screen", async () => {
      await freefall.allow();
      await expect
        .poll(() => existsSync(join(freefall.markerDir, "initialized.txt")), { timeout: 20_000 })
        .toBe(true);
      await ask();
      await expect(transcript).toContainText("Screen said: wrote hello");
      expect(await readFile(join(freefall.markerDir, "called.txt"), "utf8")).toBe("hello\n");
    });

    await test.step("nothing was written to the user's MCP config", () => {
      expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
    });

    await test.step("after Freefall quits the tools are gone", async () => {
      await freefall.quit();
      await expect(async () => {
        const before = server.requests.length;
        await ask();
        await expect.poll(() => server.requests.length).toBeGreaterThan(before);
        expect(server.requests[before]?.toolNames).not.toContain(SCREEN_TOOL);
      }).toPass({ timeout: 20_000 });
    });
  } finally {
    await harness.close();
    await server.close();
    await freefall.quit();
  }
});
