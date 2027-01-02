import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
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
  return {
    supervisor,
    here,
    there,
    extension: (name: string) => join(agentDir, "extensions", `${name}.ts`),
    skill: (name: string) => join(agentDir, "skills", name, "SKILL.md"),
    saved: async () =>
      JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as Record<
        string,
        unknown
      >,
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
