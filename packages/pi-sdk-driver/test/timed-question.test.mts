import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { HostUiRequest } from "@pi-gui/session-driver";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";

await test("a question that is out of time says so, and an answer after that is not taken", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-timed-question-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  await mkdir(agentDir);
  await mkdir(cwd);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("This test must never use the network");
  });
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [] }));

  let ask!: (ui: ExtensionCommandContext["ui"]) => Promise<unknown>;
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    createAgentSessionRuntimeImpl: async (options) =>
      createAgentSessionRuntimeWithNpmFallback({
        ...options,
        tools: [],
        resourceLoaderOptions: {
          ...options.resourceLoaderOptions,
          extensionFactories: [
            ...(options.resourceLoaderOptions?.extensionFactories ?? []),
            (pi) => {
              pi.registerCommand("ask", {
                description: "Asks what the test wants",
                handler: async (_args, { ui }) => {
                  answered(await ask(ui));
                },
              });
            },
          ],
        },
      }),
  });
  let answered!: (answer: unknown) => void;
  let asked!: (request: HostUiRequest) => void;
  let dismissed!: (request: HostUiRequest) => void;
  const { ref } = await driver.createSession({ workspaceId: "timed", path: cwd });
  const unsubscribe = driver.subscribe(ref, (event) => {
    if (event.type !== "hostUiRequest") return;
    if (event.request.kind === "dismiss") dismissed(event.request);
    else asked(event.request);
  });
  t.after(async () => {
    unsubscribe();
    await driver.closeSession(ref);
  });

  for (const [timeout, question, nothing, answer] of [
    [1, (ui) => ui.confirm("Go on?", "", { timeout: 1 }), false, { confirmed: true }],
    [0, (ui) => ui.select("Which?", ["A"], { timeout: 0 }), undefined, { value: "A" }],
    [1, (ui) => ui.input("Name?", "", { timeout: 1 }), undefined, { value: "me" }],
  ] as const satisfies readonly (readonly [number, typeof ask, unknown, object])[]) {
    ask = question;
    const answers = new Promise((resolve) => (answered = resolve));
    const asks = new Promise<HostUiRequest>((resolve) => (asked = resolve));
    const dismissal = new Promise<HostUiRequest>((resolve) => (dismissed = resolve));
    await driver.sendUserMessage(ref, { text: "/ask", extensionCommandOnly: true });
    const { requestId } = await asks;
    assert.equal(await answers, nothing, `after ${timeout} ms`);
    assert.deepEqual(await dismissal, { kind: "dismiss", requestId, timedOut: true });
    assert.equal(await driver.respondToHostUiRequest(ref, { requestId, ...answer }), false);
  }

  ask = (ui) => ui.confirm("Go on?", "", { timeout: 60_000 });
  const answers = new Promise((resolve) => (answered = resolve));
  const asks = new Promise<HostUiRequest>((resolve) => (asked = resolve));
  dismissed = () => assert.fail("it was answered in time");
  const command = driver.sendUserMessage(ref, { text: "/ask", extensionCommandOnly: true });
  const { requestId } = await asks;
  assert.equal(await driver.respondToHostUiRequest(ref, { requestId, confirmed: true }), true);
  assert.equal(await answers, true);
  assert.equal(await driver.respondToHostUiRequest(ref, { requestId, confirmed: true }), false);
  await command;
});
