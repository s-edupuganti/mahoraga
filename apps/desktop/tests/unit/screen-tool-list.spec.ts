import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Tool } from "@earendil-works/pi-ai";
import { NOTHING_KNOWN } from "../../contracts/built-in-permissions";
import { builtInScreenTool, builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { OFFERED_FIELDS, shortenScreenTools } from "../../electron/mahoraga/screen-tool-fields";
import { createBuiltInScreenExtension } from "../../electron/screen-driver/extension";

interface DriverTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: {
    readonly properties: Readonly<Record<string, unknown>>;
    readonly required?: readonly string[];
  };
}

/** What the driver offered in a real request, before this list was shortened. */
const SAVED_VERSION = "0.91.0";
const SAVED_LIST = join(__dirname, "screen-driver-tool-list.json");
const BEFORE = 75_221;
const AFTER = 48_869;

const DROPPED = [
  "health_report",
  "check_permissions",
  "end_session",
  "set_agent_cursor",
  "get_agent_cursor_state",
  "parse_visual_regions",
];
const DECIDING = [
  ...["delivery_mode", "foreground_fallback", "scope", "target", "screenshot_out_file"],
  ...["since", "query", "element_token", "pid", "window_id"],
];

/** An MCP server with the driver's saved list, which answers a call with what it was given. */
const PEER = `
const tools = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const results = {
  initialize: ({ protocolVersion }) => ({
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: "saved-list", version: "1" },
  }),
  "tools/list": () => ({ tools }),
  "tools/call": (params) => ({ content: [{ type: "text", text: JSON.stringify(params) }] }),
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = results[method]?.(params) ?? {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});`;

async function savedList(): Promise<readonly DriverTool[]> {
  return JSON.parse(await readFile(SAVED_LIST, "utf8")) as DriverTool[];
}

function size({
  name,
  description,
  parameters,
}: Pick<Tool, "name" | "description" | "parameters">) {
  return name.length + description.length + JSON.stringify(parameters).length;
}

function total(tools: readonly Tool[]): number {
  return tools.reduce((sum, tool) => sum + size(tool), 0);
}

function asOffered({ name, description, inputSchema }: DriverTool): Tool {
  return {
    name: builtInScreenToolName(name),
    description,
    parameters: inputSchema as unknown as Tool["parameters"],
  };
}

function shortened(tools: readonly Tool[]): readonly Tool[] {
  const [message] = shortenScreenTools([
    { role: "system", content: "", toolsAdded: [...tools], timestamp: 0 },
  ]);
  return message?.role === "system" ? (message.toolsAdded ?? []) : [];
}

/** One message in a real Pi session whose screen driver is the peer above, once the thread uses it. */
async function ask(call?: { readonly tool: string; readonly args: Record<string, unknown> }) {
  const pi = await import("@earendil-works/pi-coding-agent");
  const { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall, getCurrentTools } =
    await import("@earendil-works/pi-ai");
  const home = test.info().outputPath("home");
  const [agentDir, cwd] = [join(home, "agent"), join(home, "project")];
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd);
  const requests: (readonly Tool[])[] = [];
  const replies = [
    fauxToolCall(builtInScreenToolName("start_session"), {}),
    ...(call ? [fauxToolCall(builtInScreenToolName(call.tool), call.args)] : []),
  ];
  const settingsManager = pi.SettingsManager.inMemory({
    packages: [],
    cacheWarming: "off",
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noSkills: true,
    noThemes: true,
    extensionFactories: [
      pi.createMcpExtension({
        logPath: join(home, "mcp.log"),
        loadConfig: () => ({ errors: [], servers: [] }),
      }),
      createBuiltInScreenExtension(
        {
          state: () => ({
            status: "ready",
            generation: 1,
            mcp: { command: process.execPath, args: ["-e", PEER, SAVED_LIST] },
          }),
          subscribe: () => () => undefined,
          check: () => Promise.resolve(NOTHING_KNOWN),
        },
        () => "drive",
      ),
      (api) =>
        api.registerProvider("scripted", {
          baseUrl: "http://127.0.0.1:9/never-contacted",
          apiKey: "unused",
          api: "scripted",
          models: [
            {
              id: "local",
              name: "Scripted",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 4096,
            },
          ],
          streamSimple(model, context) {
            requests.push(
              getCurrentTools(context.messages).filter(({ name }) => builtInScreenTool(name)),
            );
            const reply = replies.shift();
            const reason = reply ? "toolUse" : "stop";
            const message = {
              ...fauxAssistantMessage(reply ?? "Done", { stopReason: reason }),
              api: model.api,
              provider: model.provider,
              model: model.id,
            };
            const stream = createAssistantMessageEventStream();
            stream.push({ type: "start", partial: { ...message, content: [] } });
            stream.push({ type: "done", reason, message });
            return stream;
          },
        }),
    ],
  });
  await resourceLoader.reload();
  const { session } = await pi.createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    sessionManager: pi.SessionManager.inMemory(cwd),
    modelRuntime: await pi.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
      refreshOnCreate: false,
    }),
  });
  try {
    await session.bindExtensions({ mode: "rpc" });
    const model = session.modelRuntime.getModel("scripted", "local");
    if (!model) throw new Error("The scripted model is missing");
    await session.setModel(model);
    await expect
      .poll(() => session.getActiveToolNames().filter((name) => builtInScreenTool(name)).length)
      .toBeGreaterThan(0);
    await session.prompt("Look.");
    const result = session.messages.filter((message) => message.role === "toolResult").at(-1);
    const text = result?.content.find((part) => part.type === "text")?.text ?? "";
    return { offered: requests.at(-1) ?? [], text, isError: result?.isError };
  } finally {
    session.dispose();
  }
}

test("the built-in screen tools offered to a model stay within their size", async () => {
  const saved = (await savedList()).map(asOffered);
  expect(saved).toHaveLength(32);
  expect(total(saved)).toBe(BEFORE);

  const { offered } = await ask();
  const names = saved.map(({ name }) => name);
  expect(offered.map(({ name }) => name).sort()).toEqual(
    names.filter((name) => !DROPPED.map(builtInScreenToolName).includes(name)).sort(),
  );
  expect(
    total(offered),
    `${BEFORE} characters before it was shortened, ${AFTER} after`,
  ).toBeLessThanOrEqual(AFTER);
});

test("the saved list is the packed driver's, so save it again with a new driver", async () => {
  const { screenDriver } = await import("../../scripts/build-screen-helper.mjs");
  expect(screenDriver.version).toBe(SAVED_VERSION);
});

test("a shortened tool keeps what it requires and what decides its level, in the driver's words", async () => {
  const saved = await savedList();
  const offered = new Map(shortened(saved.map(asOffered)).map((tool) => [tool.name, tool]));
  const bySize = saved.map(asOffered).sort((one, other) => size(other) - size(one));
  expect([...OFFERED_FIELDS.keys()].map(builtInScreenToolName).sort()).toEqual(
    bySize
      .slice(0, 8)
      .map(({ name }) => name)
      .sort(),
  );
  for (const { name, description, inputSchema } of saved) {
    const tool = offered.get(builtInScreenToolName(name));
    const kept = OFFERED_FIELDS.get(name);
    if (!kept) {
      expect(tool?.parameters).toEqual(inputSchema);
      continue;
    }
    const fields = Object.keys(inputSchema.properties);
    const keeps = fields.filter((field) => kept.includes(field));
    expect([...keeps].sort(), name).toEqual([...kept].sort());
    expect(keeps, name).toEqual(
      expect.arrayContaining([
        ...(inputSchema.required ?? []),
        ...fields.filter((field) => DECIDING.includes(field)),
      ]),
    );
    expect(tool).toEqual({
      name: builtInScreenToolName(name),
      description,
      parameters: {
        ...inputSchema,
        properties: Object.fromEntries(
          keeps.map((field) => [field, inputSchema.properties[field]]),
        ),
      },
    });
  }
});

test("a field the driver comes to require is offered even when no one listed it", () => {
  const [tool] = shortened([
    asOffered({
      name: "click",
      description: "",
      inputSchema: { properties: { x: {}, added: {}, hold: {} }, required: ["added"] },
    }),
  ]);
  expect(tool?.parameters).toMatchObject({ properties: { x: {}, added: {} } });
  expect(tool?.parameters).not.toHaveProperty("properties.hold");
});

test("a field that is not offered still reaches the driver when a model sends it", async () => {
  const args = { pid: 7, window_id: 9, max_elements: 20 };
  const { offered, text, isError } = await ask({ tool: "get_window_state", args });
  const tool = offered.find(({ name }) => name === builtInScreenToolName("get_window_state"));
  expect(tool?.parameters).not.toHaveProperty("properties.max_elements");
  expect(isError).toBe(false);
  expect(JSON.parse(text)).toMatchObject({ name: "get_window_state", arguments: args });
});

test("a tool that is not offered does not run when a model calls it anyway", async () => {
  const { text, isError } = await ask({ tool: "health_report", args: {} });
  expect(isError).toBe(true);
  expect(text).toContain("not found");
});
