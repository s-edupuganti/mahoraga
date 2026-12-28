import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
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
const OBSERVE = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_observe`;
const SCRIPT = `
for (let i = 0; i < 2; i += 1) {
  const look = await tools.${OBSERVE}({});
  for (const part of look.content) if (part.type === "image") image(part);
}
`;
const TURNS = [
  { tool: OBSERVE, args: {} },
  { tool: OBSERVE, args: {} },
  { tool: OBSERVE, args: {} },
  { tool: "codemode", args: { code: SCRIPT } },
  { tool: OBSERVE, args: {} },
];

const lookResults = (request: ScriptedChatRequest) =>
  request.messages.filter((message) => message.role === "tool").map((message) => message.content);
const pictures = (request: ScriptedChatRequest) =>
  request.messages.flatMap((message) => message.images);

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  if (!request.toolNames.includes(OBSERVE)) return { text: "No screen tools yet." };
  return TURNS[lookResults(request).length] ?? { text: "Done looking." };
}

test("older screen pictures leave in batches, also those of a script, and every one is on disk", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-captures");
  const workspaceBefore = await readdir(workspace);
  const home = await mkdtemp(join(tmpdir(), "mc-"));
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
      defaultTools: ["+codemode"],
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
  await writeFile(
    join(agentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        [SCREEN_MCP_SERVER_NAME]: {
          command: process.execPath,
          args: [MCP_FIXTURE, join(home, "markers")],
          exposure: "direct",
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: home,
      MAHORAGA_FREEFALL_APP: join(home, "Freefall.app"),
      MAHORAGA_LEVEL: "look",
    },
  });

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Screen thread");
    const composer = window.getByTestId("composer");
    await composer.fill("Look at the screen a few times.");
    await composer.press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("Done looking.");

    const requests = server.requests.filter((request) => request.toolNames.includes(OBSERVE));
    const afterLooks = (looks: number) => {
      const request = requests.find((candidate) => lookResults(candidate).length === looks);
      if (!request) throw new Error(`The model was never asked after ${looks} looks`);
      return request;
    };
    const turns = TURNS.map((_, turn) => afterLooks(turn + 1));
    const seen = turns.map(pictures);
    expect(seen.map((urls) => urls.length)).toEqual([1, 2, 3, 2, 3]);
    const keepsPrefix = turns
      .slice(1)
      .map(({ messages }, turn) =>
        JSON.stringify(messages).startsWith(JSON.stringify(turns[turn]?.messages).slice(0, -1)),
      );
    expect(keepsPrefix).toEqual([true, true, false, true]);

    const taken = [...new Set(seen.flat())];
    const results = lookResults(afterLooks(TURNS.length));
    const older = results.flatMap((text) => /saved at (.+\.jpg)\]/.exec(text)?.[1] ?? []);
    const asUrl = async (path: string) =>
      `data:image/jpeg;base64,${(await readFile(path)).toString("base64")}`;
    expect(await Promise.all(older.map(asUrl))).toEqual(taken.slice(0, 3));

    const captures = dirname(older[0] ?? "");
    const saved = (await readdir(captures)).map((name) => asUrl(join(captures, name)));
    expect((await Promise.all(saved)).sort()).toEqual([...taken].sort());
    expect(taken).toHaveLength(6);
    expect(await readdir(workspace)).toEqual(workspaceBefore);

    const session = await readFile(captures.replace(/\.captures$/, ".jsonl"), "utf8");
    for (const url of taken) {
      expect(session).toContain(url.slice(url.indexOf(",") + 1));
    }
    expect(session).not.toContain("Screen capture taken at");
  } finally {
    await harness.close();
    await server.close();
  }
});
