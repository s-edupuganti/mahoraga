import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ConfirmDialogOptions } from "@pi-gui/pi-sdk-driver";
import { nobodyToAskReason, wasHeldBack } from "../../contracts/held-step";
import { PERMISSION_LEVELS, type PermissionLevel } from "../../contracts/mahoraga";
import { undoMarkOf } from "../../contracts/undo-mark";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Input = Record<string, unknown>;

function makeFolders() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "own-settings-")));
  const app = join(root, "Application Support", "app");
  const agent = join(root, "pi", "agent");
  const workspace = join(root, "workspace");
  for (const folder of [app, agent, workspace]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(app, "ui-state.json"), "{}");
  writeFileSync(join(agent, "mcp.json"), "{}");
  return { root, app, agent, workspace };
}

const ownFiles = ({ app, agent }: Pick<ReturnType<typeof makeFolders>, "app" | "agent">) =>
  [join(app, "ui-state.json"), join(agent, "mcp.json")]
    .map((file) => readFileSync(file, "utf8"))
    .join(" ");

const folders = makeFolders();
const uiState = join(folders.app, "ui-state.json");
const mcpJson = join(folders.agent, "mcp.json");

async function load(
  level: PermissionLevel,
  { app = folders.app, agent = folders.agent, cwd = folders.workspace } = {},
) {
  const handlers = new Map<string, Handler>();
  await createMahoragaExtension({
    settings: () => ({ defaultLevel: level, shellFirst: true }),
    ownFolders: { app, agent },
    screen: { subscribe: () => () => undefined },
  })({
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    getAllTools: () => [],
  } as unknown as ExtensionAPI);
  const asked: string[] = [];
  const steps: (string | undefined)[] = [];
  let answer = false;
  return {
    asked,
    steps,
    setAnswer: (next: boolean) => {
      answer = next;
    },
    call: (toolName: string, input: Input, hasUI = true) =>
      handlers.get("tool_call")?.(
        { type: "tool_call", toolCallId: "t1", toolName, input },
        {
          cwd,
          hasUI,
          ui: {
            confirm: (title: string, message: string, { step }: ConfirmDialogOptions = {}) => {
              asked.push(`${title} ${message}`);
              steps.push(step);
              return Promise.resolve(answer);
            },
          },
        },
      ) as Promise<{ block: true; reason: string } | undefined>,
  };
}

async function expectAsked(toolName: string, input: Input, options?: Parameters<typeof load>[1]) {
  const harness = await load("write", options);
  const what = JSON.stringify(input);
  expect(await harness.call(toolName, input), what).toMatchObject({ block: true });
  expect(harness.asked, what).toHaveLength(1);
  expect(harness.asked[0], what).toContain("own settings");
}

async function expectUnasked(toolName: string, input: Input, options?: Parameters<typeof load>[1]) {
  const harness = await load("write", options);
  expect(await harness.call(toolName, input), JSON.stringify(input)).toBeUndefined();
  expect(harness.asked, JSON.stringify(input)).toEqual([]);
}

const bash = (command: string) => ["bash", { command }] as const;

const ASKING_LEVELS = PERMISSION_LEVELS.filter((level) => level !== "talk");

test("a file step inside either folder is asked about at every level", async () => {
  for (const level of ASKING_LEVELS) {
    for (const toolName of ["edit", "write"]) {
      for (const [path, owner] of [
        [uiState, "Mahoraga"],
        [mcpJson, "Pi"],
        [join(folders.agent, "extensions", "new", "index.ts"), "Pi"],
      ] as const) {
        const harness = await load(level);
        expect(await harness.call(toolName, { path })).toMatchObject({ block: true });
        expect(harness.asked).toHaveLength(1);
        expect(harness.asked[0]).toContain(`${owner}'s own settings`);
        expect(harness.asked[0]).toContain(path);
        expect(harness.asked[0]).toContain("You are asked every time, at every level");
      }
    }
  }
});

test("a yes is never remembered, also at drive", async () => {
  for (const level of ASKING_LEVELS) {
    const harness = await load(level);
    harness.setAnswer(true);
    for (const step of [
      ["write", { path: uiState }],
      ["edit", { path: mcpJson }],
      bash(`touch '${mcpJson}'`),
    ] as const) {
      harness.asked.length = 0;
      expect(await harness.call(...step)).toBeUndefined();
      expect(await harness.call(...step)).toBeUndefined();
      expect(harness.asked, `${level}: ${JSON.stringify(step)}`).toHaveLength(2);
    }
    harness.setAnswer(false);
    expect(await harness.call("write", { path: uiState })).toMatchObject({ block: true });
  }
});

test("at drive a step elsewhere is not asked about", async () => {
  const harness = await load("drive");
  expect(await harness.call("write", { path: "notes.txt" })).toBeUndefined();
  expect(await harness.call("read", { path: mcpJson })).toBeUndefined();
  expect(await harness.call(...bash(`cat ${mcpJson}`))).toBeUndefined();
  expect(await harness.call(...bash("npm install"))).toBeUndefined();
  expect(harness.asked).toEqual([]);
});

test("a step that also deletes is asked about once, in the words about settings", async () => {
  const harness = await load("write");
  harness.setAnswer(true);
  expect(await harness.call(...bash(`rm '${mcpJson}'`))).toBeUndefined();
  expect(harness.asked).toHaveLength(1);
  expect(harness.asked[0]).toContain("Pi's own settings");
});

test("at talk the step is blocked without a question", async () => {
  const harness = await load("talk");
  expect(await harness.call("write", { path: uiState })).toMatchObject({ block: true });
  expect(harness.asked).toEqual([]);
});

test("with nobody to ask the step is blocked", async () => {
  for (const level of ASKING_LEVELS) {
    const harness = await load(level);
    const reason = nobodyToAskReason("shell", "may change Mahoraga's or Pi's own settings");
    expect(reason).not.toContain("deletes");
    expect(wasHeldBack({ content: [{ type: "text", text: reason }] })).toBe(true);
    const held = { block: true, reason };
    expect(await harness.call("edit", { path: uiState }, false), level).toEqual(held);
    expect(await harness.call(...bash(`rm '${uiState}'`), false), level).toEqual(held);
    expect(harness.asked).toEqual([]);
  }
});

test("a path that reaches the folder another way is still found", async () => {
  await expectAsked("write", { path: relative(folders.workspace, uiState) });
  await expectAsked("write", { path: `${folders.workspace}/x/../../pi/agent/mcp.json` });
  await expectAsked("write", { path: `@${uiState}` });
  await expectAsked("write", { path: `file://${encodeURI(uiState)}` });
  await expectAsked("write", { path: uiState.replace(" ", "\u00a0") });

  const underHome = { app: join(homedir(), "no-such-folder", "app") };
  await expectAsked("write", { path: "~/no-such-folder/app/ui-state.json" }, underHome);
});

test("the path of a picture is taken as it is written, as the driver takes it", async () => {
  const tool = "mcp__mahoraga_screen__get_window_state";
  const oddly = join(folders.root, "pi", "odd\u00a0agent");
  mkdirSync(oddly);
  const save = async (file: string, agent = folders.agent) =>
    (await load("drive", { agent })).call(tool, { pid: 1, screenshot_out_file: file });
  const refused = {
    block: true,
    reason: expect.stringContaining("Choose another folder") as string,
  };
  expect(await save(join(folders.agent, "a.png"))).toEqual(refused);
  expect(await save(join(oddly, "a.png"), oddly)).toEqual(refused);
  // For the driver these are files somewhere else.
  for (const other of [
    `@${join(folders.agent, "a.png")}`,
    `file://${join(folders.agent, "a.png")}`,
    join(folders.app, "a.png").replace(" ", "\u00a0"),
  ]) {
    expect(await save(other), other).toBeUndefined();
  }
  const underHome = join(homedir(), "no-such-folder", "agent");
  expect(await save("~/no-such-folder/agent/a.png", underHome)).toEqual(refused);
});

test("a file that Pi's own tools would change is found, however its path is spelled", async () => {
  const { createEditTool, createWriteTool } = await import("@earendil-works/pi-coding-agent");
  const space = "\u00A0";
  for (const spell of [
    (own: typeof folders) => join(own.agent, "mcp.json"),
    () => "../pi/agent/mcp.json",
    // Pi 1.12 takes an @ as part of the path. Before, it left that out.
    () => "@../pi/agent/mcp.json",
    () => "@/../../pi/agent/mcp.json",
    (own: typeof folders) => `@file://${join(own.agent, "mcp.json")}`,
    // It looks for a file with other spaces if there is none with these.
    () => `../Application${space}Support/app/ui-state.json`,
    (own: typeof folders) =>
      `file://${encodeURI(join(own.app, "ui-state.json").replace(" ", space))}`,
  ]) {
    for (const toolName of ["write", "edit"]) {
      const own = makeFolders();
      const path = spell(own);
      const before = ownFiles(own);
      const edits = [{ oldText: "{}", newText: "changed" }];
      await (
        toolName === "write"
          ? createWriteTool(own.workspace).execute("1", { path, content: "changed" })
          : createEditTool(own.workspace).execute("1", { path, edits })
      ).catch(() => undefined);
      const isChanged = ownFiles(own) !== before;
      const harness = await load("write", { ...own, cwd: own.workspace });
      const held = await harness.call(toolName, { path, content: "changed", edits });
      expect({ toolName, path, held: held !== undefined || !isChanged }).toMatchObject({
        held: true,
      });
    }
  }
});

test("a symlink into the folder is followed, even before its target exists", async () => {
  const { root, app, agent, workspace } = makeFolders();
  const own = { app, agent, cwd: workspace };
  symlinkSync(join(app, "ui-state.json"), join(workspace, "file-link"));
  symlinkSync(agent, join(workspace, "folder-link"));
  symlinkSync(join(agent, "not-there-yet.json"), join(workspace, "dangling-link"));
  symlinkSync(app, join(root, "app-alias"));
  await expectAsked("edit", { path: "file-link" }, own);
  await expectAsked("write", { path: "folder-link/new.json" }, own);
  await expectAsked("write", { path: "dangling-link" }, own);
  await expectAsked(...bash("echo hi > dangling-link"), own);
  await expectAsked(
    "write",
    { path: join(app, "ui-state.json") },
    { ...own, app: join(root, "app-alias") },
  );
});

test("letter case does not hide the folder on a disk that ignores it", async () => {
  test.skip(process.platform !== "darwin", "macOS disks ignore case by default");
  await expectAsked("write", { path: join(folders.root, "PI", "Agent", "mcp.json") });
});

test("a tool that is not Pi's own is judged by its path too", async () => {
  await expectAsked("mcp__files__write_file", { path: mcpJson });
  await expectUnasked("mcp__files__write_file", { path: "notes.txt" });
});

test("a path is found under the other names tools give it", async () => {
  const tool = "mcp__files__save";
  for (const key of [
    ...["path", "file_path", "filePath", "filename", "dir", "directory"],
    // A move away from a settings file changes it too.
    ...["target", "destination", "dest", "source", "src"],
  ]) {
    await expectAsked(tool, { [key]: mcpJson });
    await expectAsked(tool, { [key]: `file://${encodeURI(uiState)}` });
    await expectUnasked(tool, { [key]: "notes.txt" });
  }
  await expectAsked(tool, { path: "notes.txt", destination: mcpJson });
  await expectAsked(tool, { paths: ["notes.txt", mcpJson] });
  await expectAsked(tool, { command: "create", path: mcpJson });
  await expectUnasked(tool, { paths: ["notes.txt", "src/a.ts"] });
});

test("an argument that is no path is let through without an error", async () => {
  const tool = "mcp__files__save";
  for (const odd of [
    ...[undefined, null, 3, true, {}, { path: mcpJson }, [], [null, 3, [mcpJson]], ""],
    ...["https://example.com/a?b=c", "me@example.com", "a\0b", "const a = 1 / 2;\n".repeat(50_000)],
  ]) {
    await expectUnasked(tool, { path: odd, target: odd, source: odd, paths: odd });
  }
});

test("a shell command that writes into the folder is asked about", async () => {
  const escaped = uiState.replace(" ", "\\ ");
  for (const command of [
    `echo '{}' > "${uiState}"`,
    `echo '{}'>${escaped}`,
    `sed -i '' s/write/drive/ ${escaped}`,
    `cp evil.json ${mcpJson}`,
    `git status && rm ${mcpJson}`,
    `dd if=evil of=${mcpJson}`,
    `tar -xf evil.tar -C${folders.agent}`,
    `python3 -c "open('${uiState}','w').write('{}')"`,
    `bash -c "echo hi > ${mcpJson}"`,
    `cat > ${mcpJson} <<EOF\ndon't\nEOF`,
    "touch ../pi/agent/new.json",
    "rm -rf ../pi/agent",
    "cp x ../pi/agent/{a,b}",
    `git log -1 --format=x '--output=${mcpJson}'`,
    `find ${folders.agent} "-delete"`,
  ]) {
    await expectAsked(...bash(command));
  }
  await expectAsked("powershell", { command: `Set-Content ${mcpJson} x` });
});

test("a shell command names the folder through the home folder", async () => {
  const agent = join(homedir(), "no-such-folder", "agent");
  for (const path of ["~", "$HOME", "${HOME}"]) {
    await expectAsked(...bash(`touch ${path}/no-such-folder/agent/x`), { agent });
    await expectAsked(...bash(`touch "${path}/no-such-folder/agent/x"`), { agent });
    await expectAsked(...bash(`tool --out=${path}/no-such-folder/agent/x`), { agent });
  }
});

test("a writing command run from inside the folder is asked about", async () => {
  await expectAsked(...bash("npm install"), { cwd: folders.agent });
});

test("reading the folder is not asked about", async () => {
  await expectUnasked("read", { path: mcpJson });
  await expectUnasked("grep", { path: folders.agent, pattern: "x" });
  await expectUnasked(...bash(`cat ${mcpJson}`));
  await expectUnasked(...bash(`ls '${folders.app}' | head -3`));
});

test("writing anywhere else is as before", async () => {
  await expectUnasked("write", { path: "notes.txt" });
  await expectUnasked("edit", { path: `${folders.agent}-notes/mcp.json` });
  await expectUnasked(...bash("npm test > out.txt"));
  await expectUnasked(...bash(`touch ${folders.agent}-notes`));
  await expectUnasked(...bash("echo 'a, (b) \"c' > ./x; true"));
});

test("a worktree the app made is a project, not settings, for the session working in it", async () => {
  const { app, agent, workspace } = makeFolders();
  const worktree = join(app, "worktrees", "repo", "branch");
  const other = join(app, "worktrees", "repo", "other");
  for (const folder of [worktree, other]) mkdirSync(folder, { recursive: true });
  symlinkSync(join(app, "ui-state.json"), join(worktree, "link"));
  const inside = { app, agent, cwd: worktree };
  await expectUnasked("write", { path: "src/a.ts" }, inside);
  await expectUnasked("write", { path: join(worktree, "a.ts") }, inside);
  await expectUnasked(...bash("npm install"), inside);
  await expectAsked("write", { path: "../../../ui-state.json" }, inside);
  await expectAsked("write", { path: "link" }, inside);
  await expectAsked(...bash("echo > ../../../ui-state.json"), inside);
  await expectAsked("write", { path: join(other, "a.ts") }, inside);
  await expectAsked("write", { path: join(worktree, "a.ts") }, { app, agent, cwd: workspace });
});

const screenAct = ["mcp__freefall__freefall_act", { lines: ["click 1 2"] }] as const;

test("a yes covers that one step and opens nothing else", async () => {
  const harness = await load("look");
  harness.setAnswer(true);
  expect(await harness.call("write", { path: uiState })).toBeUndefined();
  harness.setAnswer(false);
  expect(await harness.call(...screenAct)).toMatchObject({ block: true });
  expect(await harness.call("write", { path: "notes.txt" })).toMatchObject({ block: true });
  expect(await harness.call("write", { path: uiState })).toMatchObject({ block: true });
  expect(harness.asked).toHaveLength(4);
});

test("a yes to a drive step or to ordinary writing does not open the settings", async () => {
  const harness = await load("look");
  harness.setAnswer(true);
  expect(await harness.call(...screenAct)).toBeUndefined();
  expect(await harness.call("write", { path: "notes.txt" })).toBeUndefined();
  harness.setAnswer(false);
  expect(await harness.call("write", { path: uiState })).toMatchObject({ block: true });
  expect(harness.asked).toHaveLength(3);
});

test("the question shows the command as well as the file", async () => {
  const harness = await load("write");
  await harness.call("bash", { command: `rm ${mcpJson}` });
  expect(harness.asked[0]).toContain(`may change “${mcpJson}”.`);
  expect(harness.steps).toEqual([`rm ${mcpJson}`]);
  await harness.call("write", { path: mcpJson });
  expect(harness.steps[1]).toBeUndefined();
  await harness.call("write", { path: mcpJson, content: "{}" });
  expect(harness.asked[2]).toContain(
    `Replace all of “${mcpJson}” with the text below. This step may change “${mcpJson}”.`,
  );
  expect(harness.steps[2]).toBe("{}");
});

test("a refused step reads as held back and is not marked as beyond undo", async () => {
  const input = { command: `rm ${mcpJson}` };
  for (const [level, hasUI] of [
    ["write", true],
    ["write", false],
    ["talk", true],
  ] as const) {
    const held = await (await load(level)).call("bash", input, hasUI);
    const output = { content: [{ type: "text", text: held?.reason }], details: {} };
    expect(wasHeldBack(output), held?.reason).toBe(true);
    expect(undoMarkOf({ toolName: "bash", input, status: "error", output })).toBeUndefined();
  }
});
