import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SessionDriverEvent, SessionErrorInfo } from "@pi-gui/session-driver";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { recommendedModel } from "../dist/recommended-models.js";
import { RuntimeSupervisor } from "../dist/runtime-supervisor.js";

const SIGNED_IN = {
  type: "oauth",
  access: "test-access",
  refresh: "test-refresh",
  expires: Date.now() + 86_400_000,
  clientId: "test-client",
};

const signInRefusal = (model: string) => ({
  type: "invalid_request_error",
  code: "model_not_found",
  message: `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
  subreason: "model_not_in_accessible_catalog",
});

const keyRefusal = (model: string) => ({
  message: `The model \`${model}\` does not exist or you do not have access to it.`,
  type: "invalid_request_error",
  param: null,
  code: "model_not_found",
});

async function connect(
  t: TestContext,
  options: {
    readonly provider?: "openai" | "anthropic";
    readonly credential: object;
    readonly catalog?: unknown;
    readonly refusal?: (model: string) => object;
  },
) {
  const { provider = "openai" } = options;
  const listRequests: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      const answer = (status: number, value: unknown) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (request.url === "/v1/models") {
        listRequests.push(request.headers.authorization);
        if (options.catalog) answer(200, options.catalog);
        else answer(500, { error: { message: "No list today" } });
        return;
      }
      const { model } = JSON.parse(body) as { model: string };
      answer(400, { error: (options.refusal ?? signInRefusal)(model) });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const agentDir = await mkdtemp(join(tmpdir(), "pi-account-models-"));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}${provider === "openai" ? "/v1" : ""}`;
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({ providers: { [provider]: { baseUrl } } }),
  );
  await writeFile(join(agentDir, "auth.json"), JSON.stringify({ [provider]: options.credential }));
  const accountModelsPath = join(agentDir, "account-models.json");
  return {
    agentDir,
    accountModelsPath,
    listRequests,
    workspace: { workspaceId: "w", path: agentDir },
    supervisor: new RuntimeSupervisor({ agentDir, accountModelsPath }),
  };
}

await test("a ChatGPT sign-in starts with the model Pi starts ChatGPT accounts with", async (t) => {
  const { supervisor, workspace } = await connect(t, { credential: SIGNED_IN });
  const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const resolver = pathToFileURL(join(entry, "..", "core", "model-resolver.js")).href;
  const { defaultModelPerProvider } = (await import(resolver)) as {
    defaultModelPerProvider: Record<string, string>;
  };
  const { models } = await supervisor.getRuntimeSnapshot(workspace);
  const chosen = recommendedModel(models, "openai")?.modelId;
  assert.equal(chosen, defaultModelPerProvider["openai-codex"]);
});

await test("an API key still starts with the model Pi starts keys with", async (t) => {
  const { supervisor, workspace } = await connect(t, {
    credential: { type: "api_key", key: "sk-test" },
  });
  const { models } = await supervisor.getRuntimeSnapshot(workspace);
  assert.equal(recommendedModel(models, "openai")?.modelId, "gpt-6.2-sol");
  assert.equal(await supervisor.refreshAccountModels(workspace), false);
});

await test("only the models OpenAI lists for the ChatGPT account are offered", async (t) => {
  const { supervisor, workspace, listRequests, agentDir, accountModelsPath } = await connect(t, {
    credential: SIGNED_IN,
    catalog: {
      models: [
        { slug: "gpt-6-astra", visibility: "list" },
        { slug: "gpt-5.6-sol", visibility: "list" },
        { slug: "gpt-5.5", visibility: "hide" },
        { slug: "a-model-pi-does-not-know", visibility: "list" },
      ],
    },
  });
  const offered = async (from: RuntimeSupervisor) =>
    (await from.getRuntimeSnapshot(workspace)).models
      .filter((model) => model.providerId === "openai" && model.available)
      .map((model) => model.modelId);

  assert.ok((await offered(supervisor)).includes("gpt-4o"));
  assert.equal(await supervisor.refreshAccountModels(workspace), true);
  assert.deepEqual(listRequests, ["Bearer test-access"]);
  assert.deepEqual(await offered(supervisor), ["gpt-5.6-sol", "gpt-6-astra"]);
  assert.equal(await supervisor.refreshAccountModels(workspace), false);

  const { models } = await supervisor.getRuntimeSnapshot(workspace);
  assert.equal(recommendedModel(models, "openai")?.modelId, "gpt-6-astra");
  const hidden = models.find(
    (model) => model.modelId === "gpt-4o" && model.providerId === "openai",
  );
  assert.equal(hidden?.notOffered, true);

  const restarted = new RuntimeSupervisor({ agentDir, accountModelsPath });
  assert.deepEqual(await offered(restarted), ["gpt-5.6-sol", "gpt-6-astra"]);
  assert.ok(!(await readFile(accountModelsPath, "utf8")).includes("test-access"));
});

await test("no model is hidden when OpenAI gives no usable list", async (t) => {
  for (const catalog of [undefined, { models: [] }, { models: [{ slug: "unknown" }] }]) {
    const { supervisor, workspace } = await connect(t, {
      credential: SIGNED_IN,
      ...(catalog ? { catalog } : {}),
    });
    assert.equal(await supervisor.refreshAccountModels(workspace), false);
    const { models } = await supervisor.getRuntimeSnapshot(workspace);
    assert.ok(!models.some((model) => model.notOffered));
  }
});

await test("a refused model stays off the list until the provider is connected again", async (t) => {
  const { supervisor, workspace, agentDir, accountModelsPath } = await connect(t, {
    credential: { type: "api_key", key: "sk-test" },
  });
  const refused = { providerId: "openai", modelId: "gpt-6.2-sol" };
  const { models } = await supervisor.recordRefusedModel(workspace, refused);
  assert.equal(recommendedModel(models, "openai")?.modelId, "gpt-6.1-sol");

  const find = async (from: RuntimeSupervisor) =>
    (await from.getRuntimeSnapshot(workspace)).models.find(
      (model) => model.providerId === "openai" && model.modelId === "gpt-6.2-sol",
    );
  const restarted = new RuntimeSupervisor({ agentDir, accountModelsPath });
  assert.partialDeepStrictEqual(await find(restarted), { available: false, notOffered: true });
  await restarted.setProviderApiKey(workspace, "openai", "sk-another");
  assert.equal((await find(restarted))?.available, true);
});

async function failedRun(
  t: TestContext,
  options: Parameters<typeof connect>[1],
  modelId = "gpt-5.5",
) {
  const { agentDir, workspace } = await connect(t, options);
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(agentDir, "catalogs.json"),
  });
  const session = await driver.createSession(workspace, {
    initialModel: { provider: options.provider ?? "openai", modelId },
  });
  t.after(() => driver.closeSession(session.ref));
  const failed = new Promise<SessionErrorInfo>((resolve) => {
    driver.subscribe(session.ref, (event: SessionDriverEvent) => {
      if (event.type === "runFailed") resolve(event.error);
    });
  });
  await driver.sendUserMessage(session.ref, { text: "Hello" });
  return failed;
}

await test("a refused model is named in plain words", async (t) => {
  assert.partialDeepStrictEqual(await failedRun(t, { credential: SIGNED_IN }), {
    message: "OpenAI says your ChatGPT sign-in cannot use GPT-5.5.",
    refusedModel: { providerId: "openai", modelId: "gpt-5.5" },
  });
  const withKey = await failedRun(t, {
    credential: { type: "api_key", key: "sk-test" },
    refusal: keyRefusal,
  });
  assert.equal(withKey.message, "OpenAI says your API key cannot use GPT-5.5.");
});

await test("an account that keeps no data is told why it cannot use Opus 5.6", async (t) => {
  // As in https://platform.claude.com/docs/en/manage-claude/api-and-data-retention
  const refusal = () => ({
    type: "invalid_request_error",
    message:
      "In order to access this model, your organization or workspace must have data retention enabled.",
  });
  const credential = { type: "api_key", key: "sk-test" };
  assert.partialDeepStrictEqual(
    await failedRun(t, { provider: "anthropic", credential, refusal }, "claude-opus-5-6"),
    {
      message:
        "Anthropic offers this model only where it may keep data for 30 days, and your organization or workspace has that turned off. Choose another one.",
      modelFailure: { reason: "needsRetention", provider: "anthropic" },
      refusedModel: { providerId: "anthropic", modelId: "claude-opus-5-6" },
    },
  );
});

await test("another failure keeps the provider's own words", async (t) => {
  const error = await failedRun(t, {
    credential: SIGNED_IN,
    refusal: (model) => ({ code: "invalid_prompt", message: `'${model}' did not like that` }),
  });
  assert.match(error.message, /did not like that/);
  assert.equal(error.refusedModel, undefined);
});
