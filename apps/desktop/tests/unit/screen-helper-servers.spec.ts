import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { wasHeldBack } from "../../contracts/held-step";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Servers = Readonly<Record<string, unknown>>;

let root: string;
let helper: string;

test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mahoraga-helper-servers-"));
  const programs = join(root, "Mahoraga Screen.app", "Contents", "MacOS");
  helper = join(programs, "mahoraga-screen");
  for (const folder of [programs, join(root, "agent"), join(root, "project", ".pi")]) {
    mkdirSync(folder, { recursive: true });
  }
  // Stand-ins: nothing here starts them.
  for (const program of [helper, join(programs, "cua-driver"), join(root, "other-server")]) {
    writeFileSync(program, "");
  }
});

test.afterEach(() => rmSync(root, { recursive: true, force: true }));

const globalFile = () => join(root, "agent", "mcp.json");
const projectFile = () => join(root, "project", ".pi", "mcp.json");

function tool(server: string, name: string, toolName?: string): Partial<ToolInfo> {
  const namespace = `mcp__${server.replaceAll("-", "_")}`;
  return { name: toolName ?? `${namespace}__${name}`, namespace: { name: namespace } };
}

async function start(
  servers: { readonly global?: Servers; readonly project?: Servers },
  tools: readonly Partial<ToolInfo>[],
  { level = "write" as PermissionLevel, trusted = true } = {},
) {
  if (servers.global) writeFileSync(globalFile(), JSON.stringify({ mcpServers: servers.global }));
  if (servers.project) {
    writeFileSync(projectFile(), JSON.stringify({ mcpServers: servers.project }));
  }
  const handlers = new Map<string, Handler>();
  await createMahoragaExtension({
    stopped: { found: () => undefined, working: () => undefined },
    settings: () => ({ defaultLevel: level, shellFirst: true }),
    ownFolders: { app: join(root, "app"), agent: join(root, "agent") },
    screen: { subscribe: () => () => undefined },
    screenHelper: helper,
  })({
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    getAllTools: () => tools,
  } as unknown as ExtensionAPI);
  const asked: string[] = [];
  const ctx = {
    cwd: join(root, "project"),
    hasUI: true,
    isProjectTrusted: () => trusted,
    ui: {
      confirm: async (title: string) => {
        asked.push(title);
        return true;
      },
    },
  };
  await handlers.get("session_start")?.({ type: "session_start" }, ctx);
  return {
    asked,
    call: async (toolName: string) =>
      (await handlers.get("tool_call")?.(
        { type: "tool_call", toolCallId: "t1", toolName, input: {} },
        ctx,
      )) as { block: true; reason: string } | undefined,
  };
}

test("a server in mcp.json that starts the screen helper is refused at every level, with a plain reason", async () => {
  for (const level of ["talk", "look", "write", "act", "drive"] as const) {
    const h = await start(
      { global: { "my-tools": { command: helper, args: ["mcp"] } } },
      [tool("my-tools", "click")],
      { level },
    );
    const refused = await h.call("mcp__my_tools__click");
    expect(refused, level).toEqual({
      block: true,
      reason: `This screen step was not run, because the MCP server “my-tools” in ${globalFile()} starts Mahoraga's own screen helper. Only Mahoraga itself may start it. Do not try another way to do it; tell the user to remove that server from the file.`,
    });
    expect(wasHeldBack({ content: [{ type: "text", text: refused?.reason }] })).toBe(true);
    expect(h.asked).toEqual([]);
  }
});

test("the helper is recognised however the entry names it", async () => {
  const link = join(root, "link");
  symlinkSync(helper, link);
  const entries: Servers = {
    link: { command: link },
    relative: { command: "../link", args: ["mcp"] },
    folder: { command: "./mahoraga-screen", cwd: join(helper, "..") },
    found: { command: "mahoraga-screen", env: { PATH: `/nowhere:${join(helper, "..")}` } },
    env: { command: "/usr/bin/env", args: [link, "mcp"] },
    shell: { command: "/bin/sh", args: ["-c", `exec "${helper}" mcp`] },
    driver: { command: join(helper, "..", "cua-driver"), args: ["mcp"] },
    off: { command: helper, enabled: false },
  };
  const h = await start(
    { global: entries },
    Object.keys(entries).map((name) => tool(name, "click")),
  );
  for (const name of Object.keys(entries)) {
    expect((await h.call(`mcp__${name}__click`))?.reason, name).toContain("screen helper");
  }
});

test("a tool name that Pi shortened still belongs to its server", async () => {
  const server = "a".repeat(62);
  const short = `mcp__${"a".repeat(50)}_12345678`;
  const h = await start({ global: { [server]: { command: helper } } }, [
    tool(server, "click", short),
  ]);
  expect((await h.call(short))?.reason).toContain("screen helper");
});

test("a project's own mcp.json counts once the project is trusted", async () => {
  const servers = { project: { mine: { command: helper } } };
  const tools = [tool("mine", "click")];
  const trusted = await start(servers, tools);
  expect((await trusted.call("mcp__mine__click"))?.reason).toContain(projectFile());
  const untrusted = await start(servers, tools, { trusted: false });
  expect(await untrusted.call("mcp__mine__click")).toBeUndefined();
});

test("nothing changes for other servers, or for Mahoraga's own screen tools", async () => {
  const h = await start(
    {
      global: {
        mine: { command: helper },
        other: { command: join(root, "other-server"), args: ["mcp", root] },
        web: { url: "https://example.com/mcp" },
        broken: 7,
      },
    },
    [
      tool("mine", "click"),
      tool("mine__other", "click"),
      tool("other", "click"),
      tool("web", "click"),
      tool("mahoraga_screen", "click"),
    ],
  );
  for (const name of ["mcp__other__click", "mcp__web__click", "mcp__mine__other__click", "read"]) {
    expect(await h.call(name), name).toBeUndefined();
  }
  expect(h.asked).toEqual([]);
  expect(await h.call(builtInScreenToolName("click"))).toBeUndefined();
  expect(h.asked).toEqual(["Allow this screen step?"]);
});

test("the helper under Mahoraga's own server name keeps the table's levels", async () => {
  const h = await start({ global: { "mahoraga-screen": { command: helper } } }, [
    tool("mahoraga-screen", "click"),
    tool("mahoraga-screen", "list_windows"),
  ]);
  expect(await h.call(builtInScreenToolName("list_windows"))).toBeUndefined();
  expect(h.asked).toEqual([]);
  expect(await h.call(builtInScreenToolName("click"))).toBeUndefined();
  expect(h.asked).toEqual(["Allow this screen step?"]);
});

test("an mcp.json that cannot be read refuses nothing", async () => {
  writeFileSync(globalFile(), "{");
  const h = await start({}, [tool("other", "click")]);
  expect(await h.call("mcp__other__click")).toBeUndefined();
});
