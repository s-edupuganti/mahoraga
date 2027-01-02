import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RuntimeSupervisor } from "../dist/runtime-supervisor.js";

const PROVIDER = "two-folders-test";
const MODELS = ["first", "second", "third"];
const pattern = (modelId: string) => `${PROVIDER}/${modelId}`;

/** Two open folders, which share Pi's own settings. */
async function twoFolders(settings: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-two-folders-"));
  const agentDir = join(root, "agent");
  const folder = async (name: string) => {
    const path = join(root, name);
    await mkdir(path, { recursive: true });
    return { workspaceId: name, path };
  };
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  for (const name of ["one", "two"]) {
    await writeFile(join(agentDir, "extensions", `${name}.ts`), "export default () => {};\n");
    await mkdir(join(agentDir, "skills", name), { recursive: true });
    await writeFile(
      join(agentDir, "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: The skill ${name}\n---\n`,
    );
  }
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify(settings));
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        [PROVIDER]: {
          baseUrl: "http://localhost:9/v1",
          api: "openai-completions",
          apiKey: "test-key",
          models: MODELS.map((id) => ({ id, input: ["text"], reasoning: true })),
        },
      },
    }),
  );
  const supervisor = new RuntimeSupervisor({ agentDir });
  const [here, there] = [await folder("here"), await folder("there")];
  // Both are open, so each has read the settings.
  await supervisor.getRuntimeSnapshot(here);
  await supervisor.getRuntimeSnapshot(there);
  const saved = async () =>
    JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>;
  return {
    supervisor,
    here,
    there,
    saved,
    /** As another program does. */
    change: async (settings: Record<string, unknown>) =>
      writeFile(
        join(agentDir, "settings.json"),
        JSON.stringify({ ...(await saved()), ...settings }),
      ),
    extension: (name: string) => join(agentDir, "extensions", `${name}.ts`),
    skill: (name: string) => join(agentDir, "skills", name, "SKILL.md"),
  };
}

await test("the default model set in one folder is the one that another folder shows", async () => {
  const { supervisor, here, there } = await twoFolders({
    defaultProvider: PROVIDER,
    defaultModel: "first",
    defaultThinkingLevel: "low",
  });

  await supervisor.setDefaultModel(here, { provider: PROVIDER, modelId: "second" });
  await supervisor.setDefaultThinkingLevel(here, "high");
  await supervisor.setScopedModelPatterns(here, [pattern("second"), pattern("third")]);

  assert.deepEqual(await supervisor.getGlobalModelSettings(there), {
    defaultProvider: PROVIDER,
    defaultModelId: "second",
    defaultThinkingLevel: "high",
    enabledModelPatterns: [pattern("second"), pattern("third")],
  });
});

await test("saving one setting in another folder still shows what the first folder chose", async () => {
  const changes = {
    model: (supervisor: RuntimeSupervisor, folder: { workspaceId: string; path: string }) =>
      supervisor.setDefaultModel(folder, { provider: PROVIDER, modelId: "second" }),
    level: (supervisor: RuntimeSupervisor, folder: { workspaceId: string; path: string }) =>
      supervisor.setDefaultThinkingLevel(folder, "high"),
    list: (supervisor: RuntimeSupervisor, folder: { workspaceId: string; path: string }) =>
      supervisor.setScopedModelPatterns(folder, [pattern("second")]),
  };
  for (const last of Object.values(changes)) {
    const { supervisor, here, there } = await twoFolders({
      defaultProvider: PROVIDER,
      defaultModel: "first",
      defaultThinkingLevel: "low",
      enabledModels: MODELS.map(pattern),
    });
    for (const change of Object.values(changes)) {
      if (change !== last) await change(supervisor, here);
    }
    await last(supervisor, there);

    for (const folder of [here, there]) {
      assert.deepEqual(await supervisor.getGlobalModelSettings(folder), {
        defaultProvider: PROVIDER,
        defaultModelId: "second",
        defaultThinkingLevel: "high",
        enabledModelPatterns: [pattern("second")],
      });
    }
  }
});

await test("an extension switched off in one folder stays off when another folder switches one", async () => {
  const { supervisor, here, there, extension, saved } = await twoFolders();

  await supervisor.setExtensionEnabled(here, extension("one"), false);
  const { extensions } = await supervisor.setExtensionEnabled(there, extension("two"), false);

  assert.deepEqual((await saved()).extensions, ["-extensions/one.ts", "-extensions/two.ts"]);
  assert.deepEqual(
    extensions.filter(({ path }) => path.endsWith(".ts")).map(({ enabled }) => enabled),
    [false, false],
  );
});

await test("a skill switched off in one folder stays off when another folder switches one", async () => {
  const { supervisor, here, there, skill, saved } = await twoFolders();

  await supervisor.setSkillEnabled(here, skill("one"), false);
  const { skills } = await supervisor.setSkillEnabled(there, skill("two"), false);

  assert.deepEqual((await saved()).skills, ["-skills/one/SKILL.md", "-skills/two/SKILL.md"]);
  assert.deepEqual(
    skills
      .filter(({ filePath }) => [skill("one"), skill("two")].includes(filePath))
      .map(({ enabled }) => enabled),
    [false, false],
  );
});

await test("what Pi's terminal changed is known to a folder only once that folder is refreshed", async () => {
  const { supervisor, here, there, change, extension, skill } = await twoFolders({
    defaultProvider: PROVIDER,
    defaultModel: "first",
  });
  await supervisor.setDefaultModel(here, { provider: PROVIDER, modelId: "second" });
  const known = async () =>
    Promise.all(
      [here, there].map(
        async (folder) => (await supervisor.getGlobalModelSettings(folder)).defaultModelId,
      ),
    );

  await change({ defaultModel: "third" });
  // Each of these reads Pi's settings again, for something else.
  await supervisor.setExtensionEnabled(there, extension("one"), false);
  await supervisor.setSkillEnabled(there, skill("one"), false);
  await supervisor.setEnableSkillCommands(there, false);
  await supervisor.getCodemodeAlwaysOn(there);
  await supervisor.setCodemodeAlwaysOn(there, true);
  await supervisor.setProjectDefaultThinkingLevel(there, "high");
  await supervisor.logout(there, PROVIDER);
  await supervisor.setProviderApiKey(there, "openai", "made-up");
  assert.deepEqual(await known(), ["second", "second"]);

  await supervisor.refreshRuntime(there);
  assert.deepEqual(await known(), ["second", "third"]);
});

/** An extension of Pi that answers for OpenAI, so that nothing goes out. */
const standIn = (baseUrl: string) => `export default (pi) => {
  pi.registerProvider("openai", {
    baseUrl: ${JSON.stringify(baseUrl)},
    api: "openai-completions",
    apiKey: "OPENAI_API_KEY",
    models: [{
      id: "signed-in", name: "Signed in", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000, maxTokens: 100,
    }],
    oauth: {
      name: "Stand-in",
      async login(callbacks) {
        await callbacks.onPrompt({ message: "Code" });
        return { access: "made-up", refresh: "made-up", expires: Date.now() + 3600000 };
      },
      refreshToken: async (credentials) => credentials,
      getApiKey: (credentials) => credentials.access,
    },
  });
};
`;

const signIn = (onPrompt: () => Promise<string>) => ({
  onAuth: () => undefined,
  onPrompt,
});

for (const moment of ["before the sign-in", "while it asks", "while it reads the list"]) {
  await test(`models switched off in one folder ${moment} stay off in another`, async (t) => {
    const { supervisor, here, there, extension, saved } = await twoFolders({
      enabledModels: MODELS.map(pattern),
    });
    const switchOff = async (now: string) => {
      if (now === moment) await supervisor.setScopedModelPatterns(here, [pattern("first")]);
    };
    const server = createServer((_request, response) => {
      const answer = () => response.writeHead(500).end();
      switchOff("while it reads the list").then(answer, answer);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    await writeFile(extension("one"), standIn(`http://127.0.0.1:${port}/v1`));
    await supervisor.refreshRuntime(there);

    await switchOff("before the sign-in");
    await supervisor.login(
      there,
      "openai",
      signIn(async () => {
        await switchOff("while it asks");
        return "code";
      }),
    );

    assert.deepEqual((await saved()).enabledModels, [pattern("first"), "openai/signed-in"]);
  });
}

await test("models switched off in one folder stay off when a key is added in another", async () => {
  const { supervisor, here, there, saved } = await twoFolders({
    enabledModels: MODELS.map(pattern),
  });

  await supervisor.setScopedModelPatterns(here, [pattern("first")]);
  // This only saves the key. Nothing is asked of the provider.
  await supervisor.setProviderApiKey(there, "openai", "made-up");

  const { enabledModels } = (await saved()) as { enabledModels: string[] };
  assert.deepEqual(
    enabledModels.filter((each) => !each.startsWith("openai/")),
    [pattern("first")],
  );
  assert.ok(enabledModels.length > 1);
});
