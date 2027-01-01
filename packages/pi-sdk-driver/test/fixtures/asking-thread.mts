import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { HostUiRequest } from "@pi-gui/session-driver";
import { PiSdkDriver } from "../../dist/pi-sdk-driver.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../../dist/npm-package-fallback.js";

export type Ask = (ui: ExtensionCommandContext["ui"]) => Promise<unknown>;

/** A real thread with an extension that asks what the test wants. It never uses the network. */
export async function openAskingThread(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-asking-"));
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

  let now!: Ask;
  let answered!: (answer: Promise<unknown>) => void;
  let asked!: (request: HostUiRequest) => void;
  let dismissed!: (request: HostUiRequest) => void;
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
                  const answer = now(ui);
                  answered(answer);
                  await answer.catch(() => undefined);
                },
              });
            },
          ],
        },
      }),
  });
  const { ref } = await driver.createSession({ workspaceId: "asking", path: cwd });
  const unsubscribe = driver.subscribe(ref, (event) => {
    if (event.type !== "hostUiRequest") return;
    if (event.request.kind === "dismiss") dismissed(event.request);
    else asked(event.request);
  });
  t.after(async () => {
    unsubscribe();
    await driver.closeSession(ref);
  });
  return {
    respond: driver.respondToHostUiRequest.bind(driver, ref),
    /** The question as the app gets it, the news that it is over, and what the extension hears. */
    ask: (question: Ask) => {
      now = question;
      const answer = new Promise<unknown>((resolve) => (answered = resolve));
      const request = new Promise<HostUiRequest>((resolve) => (asked = resolve));
      const dismissal = new Promise<HostUiRequest>((resolve) => (dismissed = resolve));
      const command = driver.sendUserMessage(ref, { text: "/ask", extensionCommandOnly: true });
      return { answer, request, dismissal, command };
    },
  };
}
