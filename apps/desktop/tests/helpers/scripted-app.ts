import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { launchDesktop, makeUserDataDir, makeWorkspace, seedAgentDir } from "./electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "./scripted-openai-server";

/** The files a message like "Create one.txt, two.txt" asks for. */
export function filesAskedFor(request: ScriptedChatRequest): readonly string[] {
  const ask =
    [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "";
  return /Create (.+)/.exec(ask)?.[1]?.match(/\w+\.txt/g) ?? [];
}

/** The app at a level of its own choosing, with a model whose replies the test scripts. */
export async function scriptedApp(
  name: string,
  reply: (request: ScriptedChatRequest) => ScriptedReply | Promise<ScriptedReply>,
  makeFolder: (name: string) => Promise<string> = makeWorkspace,
) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeFolder(name);
  const server = await startScriptedOpenAiServer(reply);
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
  const launch = (level?: string, env: Readonly<Record<string, string>> = {}) =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: { MAHORAGA_LEVEL: level, ...env },
    });
  const ask = async (window: Page, files: string) => {
    const composer = window.getByTestId("composer");
    await composer.fill(`Create ${files}`);
    await composer.press("Enter");
  };
  return { userDataDir, workspace, server, launch, ask };
}
