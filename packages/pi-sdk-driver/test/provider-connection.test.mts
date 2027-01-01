import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RECOMMENDED_MODELS, recommendedModel } from "../dist/recommended-models.js";
import { ProviderKeyRejectedError, RuntimeSupervisor } from "../dist/runtime-supervisor.js";

await test("the recommended models are the ones Pi itself starts with", async () => {
  const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const resolver = pathToFileURL(join(entry, "..", "core", "model-resolver.js")).href;
  const { defaultModelPerProvider } = (await import(resolver)) as {
    defaultModelPerProvider: Record<string, string>;
  };
  for (const [provider, model] of Object.entries(RECOMMENDED_MODELS)) {
    assert.equal(model, defaultModelPerProvider[provider], provider);
  }
});

await test("a provider without its recommended model falls back to one that is available", () => {
  const model = (providerId: string, modelId: string, available: boolean) => ({
    providerId,
    modelId,
    available,
  });
  const models = [
    model("openai", RECOMMENDED_MODELS.openai!, false),
    model("google", "other", true),
    model("openai", "small", true),
  ];
  assert.equal(recommendedModel(models, "openai")?.modelId, "small");
  assert.equal(recommendedModel(models, "anthropic"), undefined);
});

await test("a pasted key is tried with a real request, and nothing is saved by trying", async () => {
  const keys: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    keys.push(request.headers.authorization);
    if (request.headers.authorization === "Bearer limited-key") {
      response.writeHead(403, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "This model is not open to you" } }));
      return;
    }
    if (request.headers.authorization !== "Bearer good-key") {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "No auth credentials found" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: unknown, finish: string | null) =>
      `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.end(
      `${chunk({ role: "assistant", content: "OK" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const agentDir = await mkdtemp(join(tmpdir(), "pi-connect-"));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({ providers: { openrouter: { baseUrl } } }),
    );
    const supervisor = new RuntimeSupervisor({ agentDir });
    const workspace = { workspaceId: "w", path: agentDir };
    await assert.rejects(
      supervisor.testProviderApiKey(workspace, "openrouter", "bad-key"),
      (error: Error) =>
        error instanceof ProviderKeyRejectedError &&
        /OpenRouter did not accept this key/.test(error.message),
    );
    // A good key gets a 403 for a model it may not use, so that must not count as a wrong key.
    await assert.rejects(
      supervisor.testProviderApiKey(workspace, "openrouter", "limited-key"),
      (error: Error) =>
        !(error instanceof ProviderKeyRejectedError) && /could not be used/.test(error.message),
    );
    await supervisor.testProviderApiKey(workspace, "openrouter", " good-key ");
    assert.deepEqual(keys, ["Bearer bad-key", "Bearer limited-key", "Bearer good-key"]);
    const auth = await readFile(join(agentDir, "auth.json"), "utf8").catch(() => "{}");
    assert.ok(!auth.includes("key"), auth);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

await test("Claude plan sign-in and plan tokens are refused, as Anthropic requires", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-claude-plan-"));
  const supervisor = new RuntimeSupervisor({ agentDir });
  const workspace = { workspaceId: "w", path: agentDir };
  const callbacks = {
    onAuth: () => assert.fail("no sign-in page may open"),
    onPrompt: () => assert.fail("no code may be asked for"),
  };
  await assert.rejects(supervisor.login(workspace, "anthropic", callbacks), /does not allow/);
  await assert.rejects(
    supervisor.testProviderApiKey(workspace, "anthropic", "sk-ant-oat01-example"),
    ProviderKeyRejectedError,
  );
  const { providers } = await supervisor.getRuntimeSnapshot(workspace);
  const offered = (id: string) => providers.find((provider) => provider.id === id)?.oauthSupported;
  assert.equal(offered("anthropic"), false);
  assert.equal(offered("openrouter"), true);
});

await test("signing in to Google's AI Ultra plan is left to Pi, for which Google approved it", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-google-plan-"));
  const supervisor = new RuntimeSupervisor({ agentDir });
  const workspace = { workspaceId: "w", path: agentDir };
  const callbacks = {
    onAuth: () => assert.fail("no sign-in page may open"),
    onPrompt: () => assert.fail("no code may be asked for"),
  };
  await assert.rejects(supervisor.login(workspace, "google-ai-ultra", callbacks), /not allowed/);
  const { providers } = await supervisor.getRuntimeSnapshot(workspace);
  const plan = providers.find((provider) => provider.id === "google-ai-ultra");
  assert.equal(plan?.oauthSupported, false);
});
