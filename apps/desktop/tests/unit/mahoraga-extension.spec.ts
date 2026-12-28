import { expect, test } from "@playwright/test";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { wasHeldBack } from "../../contracts/held-step";
import { PERMISSION_LEVELS, type PermissionLevel } from "../../contracts/mahoraga";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

type Handler = (event: unknown, ctx: unknown) => unknown;

async function load(level: PermissionLevel, tools: readonly Partial<ToolInfo>[] = []) {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    getAllTools: () => tools,
  } as unknown as ExtensionAPI;
  await createMahoragaExtension({
    settings: () => ({ defaultLevel: level, shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
  })(pi);
  const asked: string[] = [];
  let answer: boolean | Promise<boolean> = true;
  let runSignal: AbortSignal | undefined;
  const ctx = (hasUI: boolean) => ({
    cwd: "/project",
    hasUI,
    signal: runSignal,
    ui: {
      // As the app does it: a stopped run answers its question with a no.
      confirm: (title: string, message: string, { signal }: { signal?: AbortSignal } = {}) => {
        if (signal?.aborted) return Promise.resolve(false);
        asked.push(`${title}: ${message}`);
        const stopped = new Promise<boolean>((resolve) => {
          signal?.addEventListener("abort", () => resolve(false));
        });
        return Promise.race([answer, stopped]);
      },
    },
  });
  return {
    asked,
    setAnswer: (next: boolean | Promise<boolean>) => {
      answer = next;
    },
    stopWith: (signal: AbortSignal) => {
      runSignal = signal;
    },
    /** A new message from the person, as Pi reports it when the agent takes it up. */
    say: () =>
      handlers.get("message_start")?.(
        { type: "message_start", message: { role: "user", content: "Next." } },
        ctx(true),
      ),
    call: (toolName: string, input: Record<string, unknown>, hasUI = true, toolCallId = "t1") =>
      handlers.get("tool_call")?.({ type: "tool_call", toolCallId, toolName, input }, ctx(hasUI)),
    result: (
      toolName: string,
      input: Record<string, unknown>,
      text: string,
      isError = false,
      toolCallId = "t1",
    ) =>
      handlers.get("tool_result")?.(
        {
          type: "tool_result",
          toolCallId,
          toolName,
          input,
          content: [{ type: "text", text }],
          details: { server: "freefall" },
          isError,
        },
        ctx(true),
      ),
  };
}

test("an allowed call passes without a question", async () => {
  const harness = await load("write");
  expect(await harness.call("bash", { command: "npm test" })).toBeUndefined();
  expect(harness.asked).toEqual([]);
});

test("a yes covers the same kind of step on the same surface", async () => {
  const harness = await load("look");
  expect(await harness.call("bash", { command: "npm install" })).toBeUndefined();
  expect(await harness.call("bash", { command: "mkdir x" })).toBeUndefined();
  expect(await harness.call("edit", { path: "a.txt" })).toBeUndefined();
  expect(harness.asked).toEqual([
    "Allow this shell step?: “npm install” needs the write level and you are at look. A yes covers shell steps of this kind until your next message.",
  ]);

  expect(await harness.call("mcp__crm__update_contact", {})).toBeUndefined();
  expect(harness.asked).toHaveLength(2);
  expect(harness.asked[1]).toContain("A yes covers chat steps of this kind");
  expect(await harness.call("write", { path: "b.txt" })).toBeUndefined();
  expect(harness.asked).toHaveLength(2);
});

test("the yes ends with the person's next message, and no other", async () => {
  const harness = await load("look");
  await harness.call("bash", { command: "npm install" });
  await harness.call("bash", { command: "npm install" });
  expect(harness.asked).toHaveLength(1);
  await harness.say();
  await harness.call("bash", { command: "npm install" });
  expect(harness.asked).toHaveLength(2);
});

test("a no blocks the call and tells the model why", async () => {
  const harness = await load("look");
  harness.setAnswer(false);
  expect(await harness.call("bash", { command: "rm -rf build" })).toEqual({
    block: true,
    reason: expect.stringContaining("said no") as string,
  });
  expect(await harness.call("bash", { command: "rm -rf build" })).toMatchObject({ block: true });
  expect(harness.asked).toHaveLength(2);
});

test("with nobody to ask, a call above the level is blocked", async () => {
  const harness = await load("look");
  expect(await harness.call("bash", { command: "npm install" }, false)).toMatchObject({
    block: true,
  });
  expect(harness.asked).toEqual([]);
});

test("at the talk level every tool is blocked without a question", async () => {
  const harness = await load("talk");
  expect(await harness.call("read", { path: "a.txt" })).toMatchObject({ block: true });
  expect(harness.asked).toEqual([]);
});

const COSTLY: readonly (readonly [string, string])[] = [
  ["rm -rf build", "deletes files"],
  ["rsync -a --delete a/ b/", "deletes files"],
  ["git reset --hard", "discards uncommitted changes"],
  ["git stash clear", "deletes stashed changes"],
  ["git branch -D old", "deletes a branch"],
  ["git push", "publishes commits"],
  ["git push --force", "rewrites pushed history"],
  ["git push origin :old", "deletes a pushed branch"],
  ["npm publish", "publishes a package"],
  ["gh pr merge 3", "changes something on GitHub"],
  ["curl -d a=1 https://example.com", "sends data to a server"],
  ["scp a.txt host:", "acts on another computer"],
  ["dd if=a of=b", "overwrites a disk or file"],
  ["rm a && git push && rm b", "deletes files and publishes commits"],
  ["bash -c 'rm a; kill 1' && rm b", "deletes files"],
];

test("a command that deletes, publishes or sends asks every time at every level", async () => {
  for (const level of PERMISSION_LEVELS.filter((level) => level !== "talk")) {
    for (const [command, does] of COSTLY) {
      const harness = await load(level);
      const question = `Allow this shell step?: This ${does}, and Mahoraga cannot undo it: “${command}”. You are asked every time, and a yes covers this one step.`;
      expect(await harness.call("bash", { command })).toBeUndefined();
      expect(await harness.call("bash", { command })).toBeUndefined();
      expect(harness.asked, `${level}: ${command}`).toEqual([question, question]);
    }
  }
});

test("a yes to an ordinary step does not cover one that deletes, nor the other way round", async () => {
  const harness = await load("look");
  await harness.call("bash", { command: "mkdir x" });
  await harness.call("bash", { command: "rmdir x" });
  expect(harness.asked).toHaveLength(2);

  await harness.say();
  await harness.call("bash", { command: "rmdir x" });
  await harness.call("bash", { command: "mkdir x" });
  expect(harness.asked).toHaveLength(4);
});

test("a no to a step that asks every time blocks it", async () => {
  const harness = await load("drive");
  harness.setAnswer(false);
  expect(await harness.call("bash", { command: "rm x" })).toEqual({
    block: true,
    reason: expect.stringContaining("said no") as string,
  });
});

const isHeld = (blocked: unknown) =>
  wasHeldBack({
    content: [{ type: "text", text: (blocked as { reason?: string } | undefined)?.reason }],
  });

test("with nobody to ask, a step that asks every time is held back and says why", async () => {
  for (const level of ["look", "drive"] as const) {
    const harness = await load(level);
    const blocked = await harness.call("bash", { command: "rm x" }, false);
    expect(blocked).toEqual({
      block: true,
      reason:
        "This shell step deletes, publishes or sends something, so the user is asked every time, and nobody can be asked here. Do not try another way to do it; tell the user what you wanted to do.",
    });
    expect(isHeld(blocked)).toBe(true);
  }
});

test("at the talk level a step that asks every time is blocked like any other", async () => {
  const harness = await load("talk");
  const blocked = await harness.call("bash", { command: "rm x" });
  expect(blocked).toMatchObject({ block: true });
  expect(isHeld(blocked)).toBe(true);
  expect(harness.asked).toEqual([]);
});

test("at drive ordinary commands, file changes, clicks and typing do not ask", async () => {
  const harness = await load("drive");
  for (const command of [
    "npm install",
    "touch a",
    "cp -f a b",
    "kill 12",
    "sudo ls",
    "echo rm x",
  ]) {
    expect(await harness.call("bash", { command }), command).toBeUndefined();
  }
  for (const tool of ["edit", "write"]) await harness.call(tool, { path: "delete.txt" });
  await harness.call(screen("act"), { lines: ["click 1 2", 'type "delete and send"'] });
  await harness.call(screen("run_task"), { text: "Send the email" });
  expect(harness.asked).toEqual([]);
});

test("a tool whose name says it sends, deletes or pays asks every time", async () => {
  for (const [toolName, word] of [
    ["mcp__gmail__send_email", "send"],
    ["mcp__stripe__create_payment", "payment"],
    ["mcp__notion__delete-page", "delete"],
    ["mcp__social__postUpdate", "post"],
    ["removeUser", "remove"],
  ] as const) {
    const harness = await load("drive");
    await harness.call(toolName, {});
    await harness.call(toolName, {});
    const question = `Allow this chat step?: This may delete, publish, send or pay for something (its name says “${word}”), and Mahoraga cannot undo it: “${toolName}”. You are asked every time, and a yes covers this one step.`;
    expect(harness.asked, toolName).toEqual([question, question]);
  }
});

test("a tool whose maker says it is destructive asks every time", async () => {
  const wipe = "mcp__db__run_query";
  const harness = await load("drive", [
    { name: wipe, annotations: { destructiveHint: true } },
    { name: "mcp__db__add_row", annotations: { destructiveHint: false } },
    // A hint is the maker's word, so it can add a question but never take one away.
    { name: "mcp__db__delete_row", annotations: { readOnlyHint: true, destructiveHint: false } },
  ]);
  await harness.call("mcp__db__add_row", {});
  expect(harness.asked).toEqual([]);
  await harness.call(wipe, {});
  expect(harness.asked[0]).toContain("This may delete or overwrite something (its maker says so)");
  await harness.call("mcp__db__delete_row", {});
  expect(harness.asked).toHaveLength(2);
});

test("other tools, and Mahoraga's own thread tools, do not ask at drive", async () => {
  const harness = await load("drive");
  for (const toolName of [
    "send_message_to_thread",
    "archive_child_threads",
    "create_child_thread",
    "update_scheduled_task",
    "codemode",
    "mcp__sendgrid__list_templates",
    "mcp__delete_me__look_up",
    "mcp__blog__list_posts",
    "mcp__crm__sender_details",
  ]) {
    expect(await harness.call(toolName, {}), toolName).toBeUndefined();
  }
  expect(harness.asked).toEqual([]);
});

test("two steps of one kind asked at the same time need one yes", async () => {
  const harness = await load("look");
  let yes: (answer: boolean) => void = () => undefined;
  harness.setAnswer(new Promise((resolve) => (yes = resolve)));
  const steps = [
    harness.call("bash", { command: "mkdir a" }),
    harness.call("bash", { command: "mkdir b" }),
  ];
  yes(true);
  expect(await Promise.all(steps)).toEqual([undefined, undefined]);
  expect(harness.asked).toHaveLength(1);
});

test("after a no, a step that waited for its turn is still asked about", async () => {
  const harness = await load("look");
  harness.setAnswer(false);
  const steps = [
    harness.call("bash", { command: "mkdir a" }),
    harness.call("bash", { command: "mkdir b" }),
  ];
  expect(await Promise.all(steps)).toMatchObject([{ block: true }, { block: true }]);
  expect(harness.asked).toHaveLength(2);
});

test("a stop takes the open question down, and those that waited behind it are not asked", async () => {
  const harness = await load("look");
  const stop = new AbortController();
  harness.stopWith(stop.signal);
  harness.setAnswer(new Promise<boolean>(() => undefined));
  const steps = [
    harness.call("bash", { command: "mkdir a" }),
    harness.call("bash", { command: "rm b" }),
  ];
  await expect.poll(() => harness.asked).toHaveLength(1);
  stop.abort();
  expect(await Promise.all(steps)).toMatchObject([{ block: true }, { block: true }]);
  expect(harness.asked).toHaveLength(1);
});

const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;

test("at the point level a screen action passes once Freefall reports a pointing mode", async () => {
  const harness = await load("point");
  harness.setAnswer(false);
  expect(await harness.call(screen("act"), { lines: ["click #3"] })).toMatchObject({ block: true });
  expect(harness.asked[0]).toContain("drive level");

  await harness.result(screen("observe"), {}, '{"mode": "guide", "seq": 1}');
  expect(await harness.call(screen("act"), { lines: ["point #3"] })).toBeUndefined();
  expect(harness.asked).toHaveLength(1);
});

test("a later report of a stronger mode is asked about again", async () => {
  const harness = await load("point");
  harness.setAnswer(false);
  await harness.result(screen("set_mode"), { mode: "guide" }, '{"mode": "guide"}');
  expect(await harness.call(screen("point"), { instruction: "Show Export" })).toBeUndefined();

  await harness.result(screen("observe"), {}, '{"mode": "background"}');
  expect(await harness.call(screen("point"), { instruction: "Click Export" })).toMatchObject({
    block: true,
  });
  expect(harness.asked).toHaveLength(1);
  expect(harness.asked[0]).toContain("act level");
});

test("a mode change that fails or reports nothing readable forgets the mode", async () => {
  const harness = await load("point");
  harness.setAnswer(false);
  await harness.result(screen("observe"), {}, '{"mode": "guide"}');
  await harness.result(screen("set_mode"), { mode: "guide" }, "busy", true);
  expect(await harness.call(screen("act"), { lines: ["click #1"] })).toMatchObject({ block: true });

  await harness.result(screen("observe"), {}, '{"mode": "guide"}');
  await harness.result(screen("set_mode"), { mode: "guide" }, "ok");
  expect(await harness.call(screen("act"), { lines: ["click #1"] })).toMatchObject({ block: true });
});

test("the screen mode is shared by every session of the app", async () => {
  const sessions = [new Map<string, Handler>(), new Map<string, Handler>()];
  const factory = createMahoragaExtension({
    settings: () => ({ defaultLevel: "point", shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
  });
  for (const session of sessions) {
    await factory({
      on: (event: string, handler: Handler) => {
        session.set(event, handler);
        return () => undefined;
      },
    } as unknown as ExtensionAPI);
  }
  const ctx = { cwd: "/project", hasUI: false, ui: {} };
  await sessions[0]?.get("tool_result")?.(
    {
      type: "tool_result",
      toolCallId: "t1",
      toolName: screen("observe"),
      input: {},
      content: [{ type: "text", text: '{"mode": "guide"}' }],
      isError: false,
    },
    ctx,
  );
  expect(
    await sessions[1]?.get("tool_call")?.(
      { type: "tool_call", toolCallId: "t2", toolName: screen("act"), input: {} },
      ctx,
    ),
  ).toBeUndefined();
});

test("the question names a screen step and what it would do", async () => {
  const harness = await load("look");
  await harness.call(screen("run_task"), { text: "Export the chart", mode: "background" });
  expect(harness.asked[0]).toContain("Allow this screen step?");
  expect(harness.asked[0]).toContain("Export the chart");
  expect(harness.asked[0]).toContain("act level");
  expect(harness.asked[0]).toContain("One yes covers this whole job, and screen steps");
});

test("the question words each step as it always has", async () => {
  const asks: [string, Record<string, unknown>, string][] = [
    [screen("set_mode"), { mode: "drive" }, "Switch the screen to drive mode"],
    [screen("act"), { lines: ["click 10 20", 'type "hi"'] }, 'click 10 20; type "hi"'],
    [screen("point"), { instruction: "Click Export" }, "Click Export"],
    [screen("run_task"), { text: "Export the chart" }, "Export the chart"],
    [screen("something_new"), {}, screen("something_new")],
    ["bash", { command: "npm install" }, "npm install"],
    ["write", { path: "a.txt" }, "write a.txt"],
  ];
  for (const [toolName, input, words] of asks) {
    const harness = await load("look");
    await harness.call(toolName, input);
    expect(harness.asked[0]).toContain(`“${words}” needs the `);
  }
});

type Harness = Awaited<ReturnType<typeof load>>;

test("after a task that names its own mode, the next task's screen step is asked about", async () => {
  const harness = await load("point");
  await harness.result(screen("observe"), {}, '{"mode": "guide"}');
  const task = { text: "Fill the form", mode: "drive" };
  expect(await harness.call(screen("run_task"), task)).toBeUndefined();
  await harness.result(screen("run_task"), task, "{}");
  expect(harness.asked).toHaveLength(1);

  await harness.say();
  harness.setAnswer(false);
  expect(await harness.call(screen("act"), { lines: ["click #3"] })).toMatchObject({ block: true });
  expect(harness.asked[1]).toContain("drive level");

  await harness.result(screen("observe"), {}, '{"mode": "guide"}');
  expect(await harness.call(screen("act"), { lines: ["point #3"] })).toBeUndefined();
  expect(harness.asked).toHaveLength(2);
});

async function runStep(harness: Harness, tool: string, input: Record<string, unknown> = {}) {
  await harness.call(screen(tool), input);
  return harness.result(screen(tool), input, "[]");
}

const stamped = (screenMode: string) => ({ details: { server: "freefall", screenMode } });

test("a finished screen step carries the mode it ran in, and only its details change", async () => {
  const harness = await load("drive");
  for (const mode of ["dry-run", "guide", "background", "drive"]) {
    await harness.result(screen("observe"), {}, JSON.stringify({ mode }));
    for (const tool of ["act", "point", "run_task"]) {
      expect(await runStep(harness, tool), `${tool} in ${mode}`).toEqual(stamped(mode));
    }
  }
});

test("a step whose mode is not known, and any other tool, is left as it was", async () => {
  const harness = await load("drive");
  expect(await runStep(harness, "act")).toBeUndefined();
  await harness.result(screen("observe"), {}, '{"mode": "guide"}');
  expect(await runStep(harness, "something_new")).toBeUndefined();
  expect(await runStep(harness, "observe")).toBeUndefined();
  await harness.call("bash", { command: "ls" });
  expect(await harness.result("bash", { command: "ls" }, "a.txt")).toBeUndefined();
});

test("a task that names its own mode leaves later steps unknown until the next look", async () => {
  const harness = await load("drive");
  await harness.result(screen("observe"), {}, '{"mode": "guide"}');
  expect(await runStep(harness, "run_task", { text: "x", mode: "drive" })).toBeUndefined();
  expect(await runStep(harness, "act")).toBeUndefined();
  await harness.result(screen("observe"), {}, '{"mode": "drive"}');
  expect(await runStep(harness, "act")).toEqual(stamped("drive"));
});

test("a step sent together with a mode change does not claim either mode", async () => {
  const harness = await load("drive");
  const act = { lines: ["click 1 2"] };
  const change = { mode: "drive" };
  const finish = {
    act: () => harness.result(screen("act"), act, "[]", false, "act"),
    change: () => harness.result(screen("set_mode"), change, '{"mode": "drive"}', false, "change"),
  };
  await harness.result(screen("observe"), {}, '{"mode": "guide"}');
  await harness.call(screen("set_mode"), change, true, "change");
  await harness.call(screen("act"), act, true, "act");
  expect(await finish.act()).toBeUndefined();
  await finish.change();

  await harness.result(screen("observe"), {}, '{"mode": "guide"}');
  await harness.call(screen("act"), act, true, "act");
  await harness.call(screen("set_mode"), change, true, "change");
  await finish.change();
  expect(await finish.act()).toBeUndefined();
});

test("a look sent together with a task that names its own mode does not settle the mode", async () => {
  const harness = await load("drive");
  const task = { text: "x", mode: "drive" };
  await harness.call(screen("observe"), {}, true, "look");
  await harness.call(screen("run_task"), task, true, "task");
  await harness.result(screen("observe"), {}, '{"mode": "guide"}', false, "look");
  await harness.result(screen("run_task"), task, "{}", false, "task");
  expect(await runStep(harness, "act")).toBeUndefined();
});
