import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  createAgentSessionRuntimeWithNpmFallback,
  createSettingsManagerWithoutNpmPackages,
} from "../dist/npm-package-fallback.js";
import { openPiSettings } from "../dist/pi-settings.js";
import { startSideSession } from "../dist/side-session.js";
import { startMessagesApi } from "./fixtures/messages-api.mts";

const MODEL = { provider: "anthropic", modelId: "claude-opus-5-6" };

/** A folder for Pi with these settings of the person, and a stand-in for Anthropic. */
async function prepare(t: TestContext, settings: object) {
  const { asked, baseUrl } = await startMessagesApi(t, []);
  const root = await mkdtemp(join(tmpdir(), "pi-gui-cache-warming-"));
  const [agentDir, cwd] = [join(root, "agent"), join(root, "workspace")];
  await Promise.all([mkdir(agentDir), mkdir(cwd)]);
  const write = (name: string, value: object) =>
    writeFile(join(agentDir, name), JSON.stringify(value));
  await write("auth.json", { anthropic: { type: "api_key", key: "sk-test" } });
  await write("models.json", { providers: { anthropic: { baseUrl } } });
  await write("settings.json", settings);
  return { asked, agentDir, cwd };
}

/** What Pi means to do with the kept conversation once an answer is complete. */
async function afterAnAnswer(t: TestContext, settings: object) {
  const { asked, agentDir, cwd } = await prepare(t, settings);
  const runtime = await createAgentSessionRuntimeWithNpmFallback({
    cwd,
    agentDir,
    sessionManager: SessionManager.inMemory(cwd),
    resolveInitialModel: (models) => models.getModel(MODEL.provider, MODEL.modelId),
  });
  t.after(() => runtime.dispose());
  const { session } = runtime;
  await session.prompt("Hello");
  assert.equal(asked.length, 1);
  const first = session.cacheWarmingStatus;
  // A setting that the app saves, and a reload, leave it as it is.
  session.settingsManager.setDefaultThinkingLevel("low");
  await session.settingsManager.flush();
  await session.reload();
  const saved = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as object;
  assert.deepEqual(saved, { ...settings, defaultThinkingLevel: "low" });
  await session.prompt("Hello again");
  assert.deepEqual(session.cacheWarmingStatus?.state, first?.state);
  return first;
}

await test("nothing is sent between runs when the person chose nothing, and their file stays theirs", async (t) => {
  for (const settings of [{}, { cacheWarming: "no such choice" }])
    assert.partialDeepStrictEqual(await afterAnAnswer(t, settings), {
      state: "inactive",
      reason: "agent run settled",
    });
});

await test("what the person chose in Pi's settings is kept", async (t) => {
  assert.equal((await afterAnAnswer(t, { cacheWarming: "idle" }))?.state, "scheduled");
  assert.partialDeepStrictEqual(await afterAnAnswer(t, { cacheWarming: "off" }), {
    state: "inactive",
    reason: "cache warming disabled",
  });
});

await test("the same holds without npm packages and in a session beside the threads", async (t) => {
  for (const [chosen, expected] of [
    [undefined, "streaming"],
    ["idle", "idle"],
  ] as const) {
    const { agentDir, cwd } = await prepare(t, {
      packages: ["npm:some-package"],
      ...(chosen ? { cacheWarming: chosen } : {}),
    });
    const without = createSettingsManagerWithoutNpmPackages(openPiSettings(cwd, agentDir));
    assert.equal(without?.getCacheWarmingMode(), expected);
    const side = await startSideSession({ cwd, agentDir, systemPrompt: "", model: MODEL });
    t.after(() => side?.dispose());
    assert.equal(side?.settingsManager.getCacheWarmingMode(), expected);
  }
});
