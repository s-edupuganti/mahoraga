import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  createSessionViaIpc,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  waitForWorkspaceByPath,
  type PiAppWindow,
} from "../helpers/electron-app";

/** A provider whose sign-in ends at once. Nothing goes out. */
const STAND_IN = `export default (pi) => {
  pi.registerProvider("stand-in", {
    baseUrl: "http://127.0.0.1:9/v1",
    api: "openai-completions",
    apiKey: "STAND_IN_API_KEY",
    models: [{
      id: "signed-in", name: "Signed in", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000, maxTokens: 100,
    }],
    oauth: {
      name: "Stand-in",
      login: async () => ({ access: "made-up", refresh: "made-up", expires: Date.now() + 3600000 }),
      refreshToken: async (credentials) => credentials,
      getApiKey: (credentials) => credentials.access,
    },
  });
};
`;

/** Two folders with settings of their own. The first is open. */
async function perFolder(
  check: (app: {
    readonly window: Page;
    readonly open: string;
    readonly other: string;
    readonly saved: () => Promise<Record<string, unknown>>;
    /** As Pi's terminal does. */
    readonly changeInTerminal: (settings: Record<string, unknown>) => Promise<void>;
    readonly switchOff: (
      kind: "setSkillEnabled" | "setExtensionEnabled",
      workspaceId: string,
      name: string,
    ) => Promise<void>;
  }) => Promise<void>,
) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const folders = [await makeWorkspace("terminal-a"), await makeWorkspace("terminal-b")];
  await seedAgentDir(agentDir);
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  for (const name of ["one", "two"]) {
    await mkdir(join(agentDir, "skills", name), { recursive: true });
    await writeFile(
      join(agentDir, "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: A skill\n---\n`,
    );
    await writeFile(join(agentDir, "extensions", `${name}.ts`), "export default () => {};\n");
  }
  await writeFile(join(agentDir, "extensions", "stand-in.ts"), STAND_IN);
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: folders,
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    const open = await waitForWorkspaceByPath(window, folders[0] ?? "");
    const other = await waitForWorkspaceByPath(window, folders[1] ?? "");
    await createNamedThread(window, "Other thread", { workspaceName: other.name });
    await createNamedThread(window, "Open thread", { workspaceName: open.name });
    await window.evaluate(() =>
      (window as PiAppWindow).piApp?.setModelSettingsScopeMode("per-repo"),
    );
    const settings = join(agentDir, "settings.json");
    const saved = async () =>
      JSON.parse(await readFile(settings, "utf8")) as Record<string, unknown>;
    await check({
      window,
      open: open.id,
      other: other.id,
      saved,
      changeInTerminal: async (changes) =>
        writeFile(settings, JSON.stringify({ ...(await saved()), ...changes })),
      switchOff: async (kind, workspaceId, name) => {
        const path =
          kind === "setSkillEnabled"
            ? join(agentDir, "skills", name, "SKILL.md")
            : join(agentDir, "extensions", `${name}.ts`);
        await window.evaluate(
          ([method, id, file]) => (window as PiAppWindow).piApp?.[method](id, file, false),
          [kind, workspaceId, path] as const,
        );
      },
    });
  } finally {
    await harness.close();
  }
}

const IN_TERMINAL = { defaultModel: "gpt-4.1", defaultThinkingLevel: "low" };

for (const [kind, list] of [
  ["setSkillEnabled", ["-skills/one/SKILL.md", "-skills/two/SKILL.md"]],
  ["setExtensionEnabled", ["-extensions/one.ts", "-extensions/two.ts"]],
] as const) {
  test(`with settings per folder, ${kind} leaves the model that Pi's terminal chose`, async () => {
    await perFolder(async ({ window, open, other, saved, changeInTerminal, switchOff }) => {
      await changeInTerminal(IN_TERMINAL);
      await switchOff(kind, other, "one");
      expect(await saved()).toMatchObject(IN_TERMINAL);
      await switchOff(kind, open, "two");
      // Going to the other folder refreshes with that one open.
      await selectSession(window, "Other thread");
      await createSessionViaIpc(window, other, "Second");
      expect(await saved()).toMatchObject({
        ...IN_TERMINAL,
        [kind === "setSkillEnabled" ? "skills" : "extensions"]: list,
      });
    });
  });
}

test("with settings per folder, looking at MCP servers leaves the model that Pi's terminal chose", async () => {
  await perFolder(async ({ window, open, other, saved, changeInTerminal, switchOff }) => {
    await switchOff("setExtensionEnabled", other, "one");
    await changeInTerminal(IN_TERMINAL);
    await window.evaluate((id) => (window as PiAppWindow).piApp?.listMcpServers(id), other);
    await createSessionViaIpc(window, open, "Second");
    expect(await saved()).toMatchObject(IN_TERMINAL);
  });
});

test("with settings per folder, a sign-in in another folder leaves the model that Pi's terminal chose", async () => {
  await perFolder(async ({ window, open, other, saved, changeInTerminal }) => {
    await changeInTerminal(IN_TERMINAL);
    const state = await window.evaluate(
      (id) => (window as PiAppWindow).piApp?.loginProvider(id, "stand-in"),
      other,
    );
    expect(
      state?.runtimeByWorkspace[other]?.providers.find(({ id }) => id === "stand-in"),
    ).toMatchObject({ hasAuth: true });
    await createSessionViaIpc(window, open, "Second");
    expect(await saved()).toMatchObject(IN_TERMINAL);
  });
});
