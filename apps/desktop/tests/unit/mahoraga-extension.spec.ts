import { expect, test } from "@playwright/test";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { wasHeldBack } from "../../contracts/held-step";
import {
  PERMISSION_LEVELS,
  type PermissionLevel,
  type ScreenCompanionState,
} from "../../contracts/mahoraga";
import { FREEFALL_STOPPED_NOTE } from "../../contracts/screen-outcome";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Mahoraga itself, which every thread shares. */
function startApp(firstLevel: PermissionLevel, answerLimitMs?: () => number | undefined) {
  let level = firstLevel;
  let screenIs: (state: ScreenCompanionState) => void = () => undefined;
  const stops: string[] = [];
  const extension = createMahoragaExtension({
    stopped: {
      found: (callId) => stops.push(callId),
      working: () => stops.push("working"),
    },
    settings: () => ({ defaultLevel: level, shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
    answerLimitMs,
    screen: {
      subscribe: (listener) => {
        screenIs = listener;
        return () => undefined;
      },
    },
  });
  return {
    extension,
    stops,
    screenIs: (state: ScreenCompanionState) => screenIs(state),
    setLevel: (next: PermissionLevel) => {
      level = next;
    },
  };
}

async function load(
  level: PermissionLevel,
  tools: readonly Partial<ToolInfo>[] = [],
  app = startApp(level),
) {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    getAllTools: () => tools,
  } as unknown as ExtensionAPI;
  await app.extension(pi);
  const notices: string[] = [];
  const asked: string[] = [];
  let answer: boolean | Promise<boolean> = true;
  let runSignal: AbortSignal | undefined;
  const ctx = (hasUI: boolean) => ({
    cwd: "/project",
    hasUI,
    hasPendingMessages: () => false,
    // As Pi does it: a stopped run's signal is gone once the run is over.
    get signal() {
      return runSignal;
    },
    sessionManager: { getSessionId: () => "thread-1", getSessionFile: () => undefined },
    ui: {
      notify: (message: string) => notices.push(message),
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
    notices,
    screenIs: app.screenIs,
    setLevel: app.setLevel,
    stops: app.stops,
    otherThread: () => load(level, tools, app),
    setAnswer: (next: boolean | Promise<boolean>) => {
      answer = next;
    },
    stopWith: (signal: AbortSignal | undefined) => {
      runSignal = signal;
    },
    steer: () => handlers.get("input")?.({ type: "input", streamingBehavior: "steer" }, ctx(true)),
    reply: (...calls: (readonly [string, Record<string, unknown>])[]) => {
      const content = calls.map(([name, args]) => ({ type: "toolCall", name, arguments: args }));
      return handlers.get("message_end")?.(
        { type: "message_end", message: { role: "assistant", content } },
        ctx(true),
      );
    },
    /** A new message from the person, as Pi reports it when the agent takes it up. */
    say: () =>
      handlers.get("message_start")?.(
        { type: "message_start", message: { role: "user", content: "Next." } },
        ctx(true),
      ),
    call: (
      toolName: string,
      input: Record<string, unknown>,
      hasUI = true,
      toolCallId = "t1",
      parentToolCallId?: string,
    ) =>
      handlers.get("tool_call")?.(
        { type: "tool_call", toolCallId, toolName, input, parentToolCallId },
        ctx(hasUI),
      ),
    result: (
      toolName: string,
      input: Record<string, unknown>,
      text: string | readonly string[],
      isError = false,
      toolCallId = "t1",
      parentToolCallId?: string,
      structuredContent?: unknown,
    ) =>
      handlers.get("tool_result")?.(
        {
          type: "tool_result",
          toolCallId,
          parentToolCallId,
          toolName,
          input,
          content: (typeof text === "string" ? [text] : text).map((reply) => ({
            type: "text",
            text: reply,
          })),
          details: toolName === "bash" ? undefined : { server: "freefall" },
          structuredContent,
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

test("the agent is told once per step that Freefall was stopped, and only then", async () => {
  const harness = await load("drive");
  const lines = { lines: ["click 1 2"] };
  const reply = (line: string, tool = "act", isError = false) =>
    harness.result(screen(tool), lines, line, isError, "c1");
  expect(await reply("click 1 2 (error: mode_unavailable)")).toEqual({
    content: [
      { type: "text", text: "click 1 2 (error: mode_unavailable)" },
      { type: "text", text: FREEFALL_STOPPED_NOTE },
    ],
  });
  expect(harness.stops).toEqual(["c1"]);
  expect(await reply("click 1 2 (error: stale_target)")).toBeUndefined();
  expect(await reply('say "(error: mode_unavailable)" (ok)')).toBeUndefined();
  expect(await reply("mode unavailable on this client", "set_mode", true)).toBeUndefined();
  expect(harness.stops).toEqual(["c1"]);
  expect(await reply("click 1 2 (ok)")).toBeUndefined();
  expect(harness.stops).toEqual(["c1", "working"]);
});

test("a stopped step keeps the mode it was asked in", async () => {
  const harness = await load("drive");
  await harness.result(screen("observe"), {}, '{"mode": "drive"}');
  await harness.call(screen("act"), { lines: ["click 1 2"] });
  expect(
    await harness.result(
      screen("act"),
      { lines: ["click 1 2"] },
      "click 1 2 (error: mode_unavailable)",
    ),
  ).toMatchObject({
    content: [{}, { text: FREEFALL_STOPPED_NOTE }],
    details: { screenMode: "drive" },
  });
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

test("a yes to an ordinary command does not cover one that captures or drives the screen", async () => {
  const click = `osascript -e 'tell application "System Events" to click button 1 of window 1'`;
  const harness = await load("look");
  await harness.call("bash", { command: "npm install" });
  await harness.call("bash", { command: "screencapture a.png" });
  await harness.call("bash", { command: click });
  expect(harness.asked).toHaveLength(3);
  expect(harness.asked[1]).toContain("needs the write level and you are at look");
  expect(harness.asked[2]).toContain("Allow this shell step?");
  expect(harness.asked[2]).toContain("needs the drive level and you are at look");

  const driver = await load("drive");
  await driver.call("bash", { command: click });
  expect(driver.asked).toEqual([]);
});

test("a yes to a command that captures or drives the screen covers no ordinary command", async () => {
  const click = `osascript -e 'tell application "System Events" to click button 1 of window 1'`;
  for (const first of ["screencapture a.png", click]) {
    const harness = await load("look");
    const input = { command: first };
    await harness.call("bash", input);
    await harness.result("bash", input, "(no output)", false, "t1", undefined, {
      ...completedShell,
      output: "",
    });
    await harness.call("bash", { command: first });
    expect(harness.asked).toHaveLength(1);
    await harness.call("bash", { command: "npm install" });
    expect(harness.asked, first).toHaveLength(2);
  }
});

test("a yes to a screen step covers those that need less, until the next message", async () => {
  const click = [screen("act"), { lines: ["click 1 2"] }] as const;
  const point = [screen("act"), { lines: ["point 1 2"] }] as const;
  const inBackground = [screen("set_mode"), { mode: "background" }] as const;
  const harness = await load("look");
  expect(await harness.call(...click)).toBeUndefined();
  expect(harness.asked).toEqual([
    "Allow this screen step?: “click 1 2” needs the drive level and you are at look. A yes covers screen steps up to the drive level until your next message.",
  ]);
  expect(await harness.call(...point)).toBeUndefined();
  expect(await harness.call(...inBackground)).toBeUndefined();
  expect(harness.asked).toHaveLength(1);

  await harness.call("bash", { command: "npm install" });
  await harness.call("mcp__crm__update_contact", {});
  await harness.call("bash", { command: "rm x" });
  await harness.call("write", { path: "/own/agent/mcp.json" });
  expect(harness.asked).toHaveLength(5);

  await harness.say();
  await harness.call(...point);
  expect(harness.asked).toHaveLength(6);
  await harness.call(...inBackground);
  expect(harness.asked).toHaveLength(7);
  await harness.call(...point);
  expect(harness.asked).toHaveLength(7);
  await harness.call(...click);
  expect(harness.asked).toHaveLength(8);
});

/** A question that stays open until it is answered. */
function openAnswer(harness: Pick<Harness, "setAnswer">) {
  let answer: (yes: boolean) => void = () => undefined;
  harness.setAnswer(new Promise((resolve) => (answer = resolve)));
  return (yes: boolean) => answer(yes);
}

test("after the level drops to talk nothing that waited is asked about or runs", async () => {
  for (const [first, second] of [
    ["mkdir a", "mkdir b"],
    ["rm a", "rm b"],
    ["touch /own/agent/a", "touch /own/agent/b"],
  ] as const) {
    for (const yes of [true, false]) {
      const harness = await load("look");
      const answer = openAnswer(harness);
      const steps = [
        harness.call("bash", { command: first }, true, "t1"),
        harness.call("bash", { command: second }, true, "t2"),
      ];
      await expect.poll(() => harness.asked).toHaveLength(1);
      harness.setLevel("talk");
      answer(yes);
      const tooLow = {
        block: true,
        reason: expect.stringContaining("the current level is talk") as string,
      };
      const saidNo = { block: true, reason: expect.stringContaining("said no") as string };
      expect(await Promise.all(steps), first).toEqual([yes ? tooLow : saidNo, tooLow]);
      expect(harness.asked, first).toHaveLength(1);
    }
  }
});

test("a yes given after the level dropped to talk is not remembered", async () => {
  const harness = await load("look");
  const answer = openAnswer(harness);
  const step = harness.call("bash", { command: "mkdir a" });
  await expect.poll(() => harness.asked).toHaveLength(1);
  harness.setLevel("talk");
  answer(true);
  expect(await step).toMatchObject({ block: true });
  harness.setLevel("look");
  await harness.call("bash", { command: "mkdir b" });
  expect(harness.asked).toHaveLength(2);
});

test("a step that waited is judged by the level of its turn", async () => {
  for (const [level, asked] of [
    ["write", 1],
    ["point", 2],
  ] as const) {
    const harness = await load("look");
    const answer = openAnswer(harness);
    const steps = [
      harness.call("bash", { command: "rm a" }, true, "t1"),
      harness.call("bash", { command: "mkdir b" }, true, "t2"),
    ];
    await expect.poll(() => harness.asked).toHaveLength(1);
    harness.setLevel(level);
    answer(true);
    expect(await Promise.all(steps)).toEqual([undefined, undefined]);
    expect(harness.asked, level).toHaveLength(asked);
    if (asked === 2) expect(harness.asked[1]).toContain("you are at point");
  }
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

test("Drive gives each risky shell or third-party action its own yes, even after an earlier yes", async () => {
  const commands = [
    "python3 -c \"import shutil; shutil.rmtree('old')\"",
    "bash cleanup.sh",
    "make clean",
    "aws s3 rm s3://example/object",
    "kubectl delete pod example",
    "terraform destroy",
    "docker push example",
    "vercel deploy --prod",
    "mail user@example.test",
    "osascript -e 'tell application \"Mail\" to send draft'",
    "mv source destination",
    "env FOO=1 bash -c 'docker image push example'",
  ];
  const tools = [
    "create_issue",
    "add_issue_comment",
    "create_pull_request",
    "share_file",
    "create_tweet",
    "mcp__github__createPullRequest",
  ];
  const harness = await load("drive");
  for (const action of [...commands, ...tools]) {
    const call = (hasUI = true) =>
      tools.includes(action)
        ? harness.call(action, {}, hasUI)
        : harness.call("bash", { command: action }, hasUI);
    const before = harness.asked.length;
    harness.setAnswer(true);
    expect(await call(), action).toBeUndefined();
    expect(await call(), action).toBeUndefined();
    harness.setAnswer(false);
    for (const hasUI of [true, false]) {
      const blocked = await call(hasUI);
      expect(blocked, action).toMatchObject({ block: true });
      expect(isHeld(blocked), action).toBe(true);
    }
    expect(harness.asked.slice(before), action).toEqual(
      Array(3).fill(expect.stringContaining("asked every time")),
    );
  }
});

test("a broken approval UI holds the step back and leaves the next question usable", async () => {
  const harness = await load("drive");
  harness.setAnswer(Promise.reject(new Error("unavailable")));
  const blocked = await harness.call("bash", { command: "rm x" });
  expect(blocked).toMatchObject({ block: true });
  expect(isHeld(blocked)).toBe(true);
  harness.setAnswer(true);
  expect(await harness.call("bash", { command: "rm x" })).toBeUndefined();
  expect(harness.asked).toHaveLength(2);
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
  const input = { lines: ["click 1 2", 'type "delete and send"'] };
  await harness.call(screen("act"), input);
  await harness.result(
    screen("act"),
    input,
    input.lines.map((line) => line + " (ok)"),
  );
  await harness.call(screen("run_task"), { text: "Send the email" });
  expect(harness.asked).toEqual([]);
});

test("a whole task after the same click and typing needs confirmation if the receipt is lost", async () => {
  const harness = await load("drive");
  harness.setAnswer(false);
  await harness.call(screen("act"), { lines: ["click 1 2", 'type "delete and send"'] });
  expect(isHeld(await harness.call(screen("run_task"), { text: "Send the email" }))).toBe(true);
  expect(harness.asked).toEqual([expect.stringContaining("repeat")]);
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
    "mcp__share_file__list_files",
    "create_draft",
    "list_issue_comments",
    "add_row",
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
  const input = { instruction: "Show Export" };
  expect(await harness.call(screen("point"), input)).toBeUndefined();
  await harness.result(
    screen("point"),
    input,
    'point "Show Export" (refused: guide mode never acts)',
  );

  await harness.result(screen("observe"), {}, '{"mode": "background"}');
  expect(await harness.call(screen("point"), { instruction: "Click Export" })).toMatchObject({
    block: true,
  });
  expect(harness.asked).toHaveLength(1);
  expect(harness.asked[0]).toContain("act level");
});

test("an unanswered Guide instruction still needs one-step approval after a stronger mode", async () => {
  const h = await load("point");
  h.setAnswer(false);
  await h.result(screen("set_mode"), { mode: "guide" }, '{"mode":"guide"}');
  expect(await h.call(screen("point"), { instruction: "Show Export" })).toBeUndefined();
  await h.result(screen("observe"), {}, '{"mode":"background"}');
  expect(isHeld(await h.call(screen("point"), { instruction: "Click Export" }))).toBe(true);
  expect(h.asked).toHaveLength(1);
  expect(h.asked[0]).toContain("repeat");
  expect(h.asked[0]).toContain("this one step");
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

test("the screen mode is shared by every thread of the app", async () => {
  const harness = await load("point");
  const other = await harness.otherThread();
  await harness.result(screen("observe"), {}, '{"mode": "guide"}');
  expect(await other.call(screen("act"), {})).toBeUndefined();
  expect(other.asked).toEqual([]);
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

const CLICK_LINE = { lines: ["click 1 2"] };

async function expectModeForgotten(harness: Harness) {
  harness.asked.length = 0;
  harness.setAnswer(false);
  expect(await harness.call(screen("act"), CLICK_LINE)).toMatchObject({ block: true });
  expect(harness.asked).toEqual([expect.stringContaining("needs the drive level")]);
}

test("a screen step that fails forgets the mode, whatever the step was", async () => {
  for (const tool of ["observe", "act", "point", "run_task", "task_status"]) {
    const harness = await load("point");
    await harness.result(screen("observe"), {}, '{"mode": "guide"}');
    await harness.result(screen(tool), {}, "Connection closed", true);
    await expectModeForgotten(harness);
  }
});

test("the mode is forgotten when Freefall goes away, and when it comes back", async () => {
  const harness = await load("point");
  for (const state of [
    { status: "stopped" },
    { status: "ready", mcp: { command: "freefall", args: [] } },
  ] as const) {
    await harness.result(screen("observe"), {}, '{"mode": "guide"}');
    harness.screenIs(state);
    await expectModeForgotten(harness);
  }
});

test("a look that began before a newer mode change does not set the mode", async () => {
  const harness = await load("point");
  const other = await harness.otherThread();
  const change = { mode: "drive" };
  const beginLook = () => harness.call(screen("observe"), {}, true, "look");
  const endLook = () => harness.result(screen("observe"), {}, '{"mode": "guide"}', false, "look");

  await beginLook();
  await other.call(screen("set_mode"), change);
  await other.result(screen("set_mode"), change, '{"mode": "drive"}');
  await endLook();
  await expectModeForgotten(harness);

  const task = { text: "Fill the form", mode: "drive" };
  await beginLook();
  await other.call(screen("run_task"), task);
  await other.result(screen("run_task"), task, "{}");
  await endLook();
  await expectModeForgotten(harness);

  await beginLook();
  harness.screenIs({ status: "stopped" });
  await endLook();
  await expectModeForgotten(harness);

  await beginLook();
  await endLook();
  expect(await harness.call(screen("act"), CLICK_LINE)).toBeUndefined();
});

test("of two looks the one that began last sets the mode, in whatever order they end", async () => {
  for (const order of [
    ["old", "new"],
    ["new", "old"],
  ]) {
    const harness = await load("point");
    await harness.call(screen("observe"), {}, true, "old");
    await harness.call(screen("observe"), {}, true, "new");
    for (const look of order) {
      const mode = look === "new" ? "background" : "guide";
      await harness.result(screen("observe"), {}, JSON.stringify({ mode }), false, look);
    }
    harness.setAnswer(false);
    await harness.call(screen("act"), CLICK_LINE);
    expect(harness.asked, order.join()).toEqual([expect.stringContaining("needs the act level")]);
  }
});

/** A click asked about at the act level, with the question still open. */
async function openQuestion(level: PermissionLevel = "point") {
  const harness = await load(level);
  await harness.result(screen("observe"), {}, '{"mode": "background"}');
  let yes: () => void = () => undefined;
  harness.setAnswer(new Promise((resolve) => (yes = () => resolve(true))));
  const step = harness.call(screen("act"), CLICK_LINE);
  await expect.poll(() => harness.asked).toHaveLength(1);
  expect(harness.asked[0]).toContain("needs the act level");
  const change = async (mode: string) =>
    (await harness.otherThread()).result(screen("set_mode"), { mode }, JSON.stringify({ mode }));
  return { harness, step, yes, change };
}

test("a yes does not run a step that needs more by then: it is asked about once more", async () => {
  for (const [secondAnswer, outcome] of [
    [true, undefined],
    [false, { block: true, reason: expect.stringContaining("said no") as string }],
  ] as const) {
    const { harness, step, yes, change } = await openQuestion();
    await change("drive");
    harness.setAnswer(secondAnswer);
    yes();
    expect(await step).toEqual(outcome);
    expect(harness.asked).toHaveLength(2);
    expect(harness.asked[1]).toContain("needs the drive level");
  }
});

test("a yes is asked for again when the mode was forgotten meanwhile", async () => {
  const { harness, step, yes } = await openQuestion();
  harness.screenIs({ status: "stopped" });
  harness.setAnswer(false);
  yes();
  expect(await step).toMatchObject({ block: true });
  expect(harness.asked[1]).toContain("needs the drive level");
});

test("a yes still counts when the step needs the same or less by then", async () => {
  for (const mode of ["background", "guide"]) {
    const { harness, step, yes, change } = await openQuestion();
    await change(mode);
    harness.setAnswer(false);
    yes();
    expect(await step, mode).toBeUndefined();
    expect(harness.asked, mode).toHaveLength(1);
  }
});

test("a stop closes the second question too", async () => {
  const stop = new AbortController();
  const harness = await load("point");
  harness.stopWith(stop.signal);
  await harness.result(screen("observe"), {}, '{"mode": "background"}');
  let yes: (answer: boolean) => void = () => undefined;
  harness.setAnswer(new Promise((resolve) => (yes = resolve)));
  const step = harness.call(screen("act"), CLICK_LINE);
  await expect.poll(() => harness.asked).toHaveLength(1);
  await harness.result(screen("observe"), {}, '{"mode": "drive"}');
  harness.setAnswer(new Promise<boolean>(() => undefined));
  yes(true);
  await expect.poll(() => harness.asked).toHaveLength(2);
  stop.abort();
  expect(await step).toMatchObject({ block: true });
});

test("a step that waited for its turn is asked about at the level it needs by then", async () => {
  const harness = await load("point");
  await harness.result(screen("observe"), {}, '{"mode": "background"}');
  await Promise.all([
    harness.call(screen("set_mode"), { mode: "background" }, true, "change"),
    harness.call(screen("act"), CLICK_LINE, true, "act"),
  ]);
  expect(harness.asked).toEqual([
    expect.stringContaining("needs the act level"),
    expect.stringContaining("“click 1 2” needs the drive level"),
  ]);
});

const NOBODY_ANSWERED =
  "This shell step needs the user's yes, but a schedule started this run and nobody answered within 10 minutes. Do not try another way to do it; finish what you can and tell the user what you wanted to do.";
const never = new Promise<boolean>(() => undefined);

/** A thread whose run a schedule started, until the person writes in it. */
async function loadScheduled(level: PermissionLevel = "look", limitMs = 20) {
  let scheduled = true;
  const app = startApp(level, () => (scheduled ? limitMs : undefined));
  const harness = await load(level, [], app);
  harness.setAnswer(never);
  return {
    ...harness,
    personSays: () => {
      scheduled = false;
      harness.say();
    },
  };
}

test("in a scheduled run a question nobody answers closes, and the step is held back", async () => {
  const harness = await loadScheduled();
  const blocked = await harness.call("bash", { command: "npm install" });
  expect(blocked).toEqual({ block: true, reason: NOBODY_ANSWERED });
  expect(isHeld(blocked)).toBe(true);
  expect(harness.asked).toHaveLength(1);
});

test("after one unanswered question the rest of a scheduled run is not asked about", async () => {
  const harness = await loadScheduled();
  const together = [
    harness.call("bash", { command: "npm install" }, true, "t1"),
    harness.call("bash", { command: "rm x" }, true, "t2"),
    harness.call("write", { path: "/own/agent/settings.json" }, true, "t3"),
  ];
  for (const blocked of await Promise.all(together)) {
    expect(blocked).toEqual({ block: true, reason: NOBODY_ANSWERED });
  }
  expect(await harness.call("edit", { path: "a.txt" })).toEqual({
    block: true,
    reason: NOBODY_ANSWERED,
  });
  expect(harness.asked).toHaveLength(1);
  expect(await harness.call("bash", { command: "ls" })).toBeUndefined();
});

test("a yes given earlier in a scheduled run still covers its steps after a question goes unanswered", async () => {
  const harness = await loadScheduled();
  harness.setAnswer(true);
  expect(await harness.call("bash", { command: "npm install" })).toBeUndefined();
  harness.setAnswer(never);
  expect(await harness.call("bash", { command: "rm x" })).toMatchObject({ block: true });
  expect(await harness.call("bash", { command: "npm test" })).toBeUndefined();
});

test("a yes or a no in time answers a scheduled run's question as usual", async () => {
  const harness = await loadScheduled("look", 60_000);
  harness.setAnswer(false);
  expect(await harness.call("bash", { command: "npm install" })).toEqual({
    block: true,
    reason: expect.stringContaining("The user said no") as string,
  });
  harness.setAnswer(true);
  expect(await harness.call("bash", { command: "npm install" })).toBeUndefined();
  expect(harness.asked).toHaveLength(2);
});

test("stopping a scheduled run closes its question without calling it unanswered", async () => {
  const harness = await loadScheduled("look", 60_000);
  const stop = new AbortController();
  harness.stopWith(stop.signal);
  const waiting = harness.call("bash", { command: "npm install" });
  await expect.poll(() => harness.asked.length).toBe(1);
  stop.abort();
  expect(await waiting).toEqual({
    block: true,
    reason: expect.stringContaining("The user said no") as string,
  });
});

test("after a scheduled run went unanswered, the person's message is asked about without a limit", async () => {
  const harness = await loadScheduled();
  await harness.call("bash", { command: "npm install" });
  harness.personSays();
  let answer: (yes: boolean) => void = () => undefined;
  harness.setAnswer(new Promise((resolve) => (answer = resolve)));
  let settled = false;
  const waiting = Promise.resolve(harness.call("bash", { command: "npm install" })).finally(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(harness.asked).toHaveLength(2);
  expect(settled).toBe(false);
  answer(true);
  expect(await waiting).toBeUndefined();
});

test("a stop reaches a step that waits behind another question", async () => {
  const harness = await loadScheduled("look", 60_000);
  const stop = new AbortController();
  harness.stopWith(stop.signal);
  const first = harness.call("bash", { command: "npm install" }, true, "t1");
  const second = harness.call("bash", { command: "rm x" }, true, "t2");
  await expect.poll(() => harness.asked.length).toBe(1);
  stop.abort();
  harness.stopWith(undefined);
  expect(await first).toMatchObject({ block: true });
  expect(await second).toMatchObject({ block: true });
  expect(harness.asked).toHaveLength(1);
});

test("a direct Freefall act over 12 lines is held before approval, even in Drive", async () => {
  for (const level of ["drive", "look"] as const) {
    const harness = await load(level);
    const lines = Array.from({ length: 13 }, () => "click 1 2");
    const blocked = await harness.call(screen("act"), { lines });
    expect(blocked).toMatchObject({
      block: true,
      reason: expect.stringMatching(/13 lines.*at most 12.*none ran/i) as string,
    });
    expect(isHeld(blocked)).toBe(true);
    expect(harness.asked).toEqual([]);
    expect(await harness.call(screen("act"), { lines: lines.slice(1) })).toBeUndefined();
    expect(harness.asked).toHaveLength(level === "look" ? 1 : 0);
  }
});

test("typing after a focus change is held before approval without repeating the text", async () => {
  for (const level of ["look", "drive"] as const) {
    const harness = await load(level);
    for (const lines of [
      ['open "TextEdit"', "wait 400", 'type "private"', "press cmd+s"],
      ["press cmd+n", "wait 100", 'type #3 "private"'],
      ["press cmd+shift+t", 'type "private"'],
      ["press `cmd+shift+t`;", 'type "private"'],
      [" PRESS Shift + Command + T ", "click 1 2", ' TYPE "private"'],
      ["hotkey cmd+n", 'write "private"'],
      ["1. key(⌘+⇧+t)", '2. type("private")'],
    ]) {
      const blocked = await harness.call(screen("act"), { lines });
      expect(isHeld(blocked), lines.join(", ")).toBe(true);
      expect(blocked).toMatchObject({
        block: true,
        reason: expect.stringMatching(/no input.*focus.*type separately/i) as string,
      });
      expect(JSON.stringify(blocked)).not.toContain("private");
    }
    expect(harness.asked).toEqual([]);
    for (const lines of [
      ['open "TextEdit"', "press cmd+n"],
      ['type "open a new file"', "press tab", 'type "press cmd+n"'],
      ["press cmd+l", 'type "address"', "press return"],
      ['type "first"', "press cmd+shift+t"],
      ["press cmd+shift+n", 'type "folder"'],
    ]) {
      expect(await harness.call(screen("act"), { lines })).toBeUndefined();
      await harness.result(
        screen("act"),
        { lines },
        lines.map((line) => line + " (ok)"),
      );
    }
    expect(harness.asked).toHaveLength(level === "look" ? 1 : 0);
  }
});

test("a cached dry-run cannot waive the focus check before typing", async () => {
  const h = await load("look");
  await h.result(screen("observe"), {}, '{"mode":"dry-run"}');
  for (const change of ['open "TextEdit"', "press cmd+n", "press cmd+shift+t"]) {
    const input = { lines: [change, "wait 100", 'type "example"'] };
    expect(isHeld(await h.call(screen("act"), input)), change).toBe(true);
  }
  expect(h.asked).toEqual([]);
});

test("dry-run typing keeps its approval rules and a change to Drive needs a new approval", async () => {
  const harness = await load("look");
  const input = { lines: ['type "example"', "wait 100"] };
  await harness.result(screen("observe"), {}, '{"mode":"dry-run"}');
  expect(await harness.call(screen("act"), input)).toBeUndefined();
  expect(harness.asked).toHaveLength(1);
  harness.say();
  let approve!: (yes: boolean) => void;
  harness.setAnswer(
    new Promise<boolean>((resolve) => {
      approve = resolve;
    }),
  );
  const pending = harness.call(screen("act"), input);
  await expect.poll(() => harness.asked.length).toBe(2);
  await harness.result(screen("observe"), {}, '{"mode":"drive"}');
  harness.setAnswer(false);
  approve(true);
  expect(isHeld(await pending)).toBe(true);
  expect(harness.asked).toHaveLength(3);
  expect(harness.asked.at(-1)).toContain("needs the drive level");
});

const burst = { lines: ["click 20 30", "click 80 30", "click 160 30"] };

test("replay approval covers one step even under a remembered Drive grant", async () => {
  const harness = await load("look");
  await harness.result(screen("observe"), {}, '{"mode":"drive"}');
  const send = (lines: string[]) => harness.call(screen("act"), { lines });
  expect(await send(burst.lines)).toBeUndefined();
  expect(await send(["click(160, 30)"])).toBeUndefined();
  expect(harness.asked).toHaveLength(2);
  expect(harness.asked[1]).toMatch(/repeat.*click\(160, 30\)/i);
  harness.setAnswer(false);
  expect(isHeld(await send(["wait 100", "CLICK 160 30 left"]))).toBe(true);
  expect(harness.asked).toHaveLength(3);
  expect(isHeld(await harness.call(screen("act"), burst, false))).toBe(true);
  harness.say();
  harness.setAnswer(true);
  expect(await send(burst.lines)).toBeUndefined();
  expect(harness.asked).toHaveLength(4);
  expect(harness.asked.at(-1)).toContain("needs the drive level");
});

test("expired replay evidence or a Stop while asking cannot release input", async () => {
  for (const stale of ["message", "reconnect", "stop"]) {
    const harness = await load("drive");
    await harness.result(screen("observe"), {}, '{"mode":"drive"}');
    await harness.call(screen("act"), burst);
    const stop = new AbortController();
    harness.stopWith(stop.signal);
    let approve!: (answer: boolean) => void;
    harness.setAnswer(new Promise((yes) => (approve = yes)));
    const request = harness.call(screen("act"), burst);
    await expect.poll(() => harness.asked.length).toBe(1);
    if (stale === "message") harness.say();
    if (stale === "reconnect") harness.screenIs({ status: "stopped" });
    if (stale === "stop") stop.abort();
    approve(true);
    expect(isHeld(await request)).toBe(true);
  }
});

/** Successful controller round trips, unlike a lost answer after dispatch. */
async function acknowledged(harness: Harness, lines: string[]) {
  const input = { lines };
  const held = await harness.call(screen("act"), input);
  if (!held)
    await harness.result(
      screen("act"),
      input,
      lines.map((line) => line + " (ok)"),
    );
  return held;
}

for (const [mode, practice] of [
  ["guide", " (refused: guide mode never acts)"],
  ["dry-run", " (ok, simulated)"],
] as const) {
  test(`a cached ${mode} cannot dismiss a live or unresolved document change`, async () => {
    const act = screen("act");
    for (const parent of [undefined, "work"]) {
      for (const fault of ["live", "changed", "lost", "mixed", "late", "practice"]) {
        const h = await load("drive");
        const observe = (value: string) =>
          h.result(screen("observe"), {}, JSON.stringify({ mode: value }), false, "look");
        await observe(mode);
        const open = { lines: ["press cmd+n"] };
        expect(await h.call(act, open, true, "open", parent)).toBeUndefined();
        if (fault === "changed") await observe("drive");
        if (fault === "late") await h.result(act, open, "lost", true, "open", parent);
        if (fault !== "lost") {
          const reply =
            fault === "live"
              ? "press cmd+n (ok)"
              : fault === "mixed"
                ? ["press cmd+n (ok)", "press cmd+n" + practice]
                : "press cmd+n" + practice;
          await h.result(act, open, reply, false, "open", parent);
        }
        h.setAnswer(false);
        const click = () => h.call(act, { lines: ["click 3 4"] }, false, "click", parent);
        if (fault === "live") expect.soft(isHeld(await click()), fault).toBe(true);
        await observe("drive");
        expect.soft(isHeld(await click()), fault).toBe(fault !== "practice");
        expect(h.asked).toEqual([]);
      }
    }
  });

  test(`a pending or simulated ${mode} target keeps the earlier live document guard`, async () => {
    for (const result of ["practice", "live", "mixed"]) {
      const h = await load("drive");
      await h.result(screen("observe"), {}, JSON.stringify({ mode }));
      await acknowledged(h, ["press cmd+n"]);
      const target = { lines: ["click 1 2"] };
      const other = () => h.call(screen("act"), { lines: ["click 80 90"] }, false, "other");
      expect(await h.call(screen("act"), target)).toBeUndefined();
      expect(h.asked[0]).toContain("document changed");
      expect(isHeld(await other())).toBe(true);
      const reply = result === "practice" ? ["click 1 2" + practice] : ["click 1 2 (ok)"];
      if (result === "mixed") reply.push("click 1 2" + practice);
      await h.result(screen("act"), target, reply);
      expect(isHeld(await other()), result).toBe(result !== "live");
    }
  });

  test(`only the matching ${mode} simulation can retire its own provisional transition`, async () => {
    for (const parent of [undefined, "work"]) {
      for (const reversed of [false, true]) {
        const h = await load("drive");
        const act = screen("act");
        const open = { lines: ["press cmd+n"] };
        await h.result(screen("observe"), {}, JSON.stringify({ mode }));
        expect(await h.call(act, burst, true, "same", parent)).toBeUndefined();
        expect(await h.call(act, open, true, "same", parent)).toBeUndefined();
        const clicked = () =>
          h.result(
            act,
            burst,
            burst.lines.map((line) => line + " (ok)"),
            false,
            "same",
            parent,
          );
        if (!reversed) await clicked();
        await h.result(act, open, "press cmd+n" + practice, false, "same", parent);
        if (reversed) await clicked();
        await h.result(screen("observe"), {}, '{"mode":"drive"}');
        h.setAnswer(false);
        expect(await h.call(act, { lines: ["click 3 4"] }, true, "other", parent)).toBeUndefined();
        expect
          .soft(isHeld(await h.call(act, { lines: ["click 160 30"] }, true, "retry", parent)))
          .toBe(true);
        expect.soft(h.asked[0]).toContain("earlier click or batch");
      }
    }
  });
}

test("after direct or nested New Document, pointer instructions need a fresh answer", async () => {
  for (const parent of [undefined, "work"]) {
    for (const [tool, input] of [
      [screen("act"), { lines: ['point "Click Apply"'] }],
      [screen("point"), { instruction: "Click Apply" }],
    ] as const) {
      const h = await load("drive");
      await h.result(screen("observe"), {}, '{"mode":"drive"}');
      const open = { lines: ["press cmd+n"] };
      expect(await h.call(screen("act"), open, true, "open", parent)).toBeUndefined();
      await h.result(screen("act"), open, "press cmd+n (ok)", false, "open", parent);
      h.setAnswer(false);
      const overlay = { lines: ['point 160 30 "Click Apply"', "point #3"] };
      expect(await h.call(screen("act"), overlay, true, "overlay", parent)).toBeUndefined();
      expect(h.asked).toEqual([]);
      // A delegated worker cannot ask Freefall's pointer model. The main
      // model can still try the same target directly or through screen_do.
      const retryParent = parent && tool === screen("act") ? "fast" : undefined;
      expect.soft(isHeld(await h.call(tool, input, true, "pointer", retryParent)), tool).toBe(true);
      expect.soft(h.asked[0]).toContain("document changed");
      expect.soft(isHeld(await h.call(tool, input, false, "unattended", retryParent))).toBe(true);
      expect.soft(h.asked).toHaveLength(1);
    }
  }
});

test("after an acknowledged burst, both routes guard an equivalent mouse down on the final control", async () => {
  for (const parent of [undefined, "work"]) {
    for (const lines of [["move 160 30", "hold mouse", "release mouse"], ["drag 160 30 160 30"]]) {
      const h = await load("drive");
      await h.result(screen("observe"), {}, '{"mode":"drive"}');
      expect(await h.call(screen("act"), burst, true, "burst", parent)).toBeUndefined();
      await h.result(
        screen("act"),
        burst,
        burst.lines.map((line) => line + " (ok)"),
        false,
        "burst",
        parent,
      );
      h.setAnswer(false);
      expect
        .soft(isHeld(await h.call(screen("act"), { lines }, true, "down", parent)), lines.join())
        .toBe(true);
      expect.soft(h.asked[0]).toContain("earlier click or batch");
      expect(
        await h.call(screen("act"), { lines: ["release mouse"] }, true, "up", parent),
      ).toBeUndefined();
    }
  }
});

test("replay checks leave ordinary navigation, dense controls and separate threads alone", async () => {
  const harness = await load("drive");
  await harness.result(screen("observe"), {}, '{"mode":"drive"}');
  const send = (lines: string[]) => acknowledged(harness, lines);
  for (let i = 0; i < 3; i++) {
    await send(["click 30 30"]);
    await send(["press esc"]);
  }
  await send(burst.lines);
  await send(["point 160 30"]);
  await send(["wait 50"]);
  await send(["click 20 30", "click 40 30", "click 60 30"]);
  await send(["click 80 30", "click 100 30", "click 120 30"]);
  const other = await harness.otherThread();
  await other.call(screen("act"), { lines: ["click 120 30"] });
  expect(other.asked).toEqual([]);
  expect(harness.asked).toEqual([]);
  await send(["press cmd+n"]);
  await send(["press cmd+n"]);
  expect(harness.asked).toHaveLength(1);
  expect(harness.asked[0]).toMatch(/repeat.*cmd\+n/i);
});

test("replay guards mixed New Document, but not reused element numbers or ordinary toolbar visits", async () => {
  const harness = await load("drive");
  await harness.result(screen("observe"), {}, '{"mode":"drive"}');
  const send = (lines: string[]) => acknowledged(harness, lines);
  await send(["click #1", "click #2", "click #3"]);
  await harness.result(screen("observe"), {}, '{"mode":"drive","seq":5}');
  await send(["click #3"]);
  await send(burst.lines);
  await send(["click 160 30", "click 450 260"]);
  await send(["click 450 260"]);
  await send(["click 450 260"]);
  expect(harness.asked).toEqual([]);
  await send(['open "Editor"', "wait 300", "1. hotkey(⌘+n)"]);
  harness.setAnswer(false);
  expect(isHeld(await send(["click 90 45"]))).toBe(true);
  expect(harness.asked[0]).toContain("target");
});

test("replay cannot take the approval of a concurrent batch or act after a different input", async () => {
  const harness = await load("look");
  await harness.result(screen("observe"), {}, '{"mode":"drive"}');
  let approve!: (answer: boolean) => void;
  harness.setAnswer(new Promise((yes) => (approve = yes)));
  const first = harness.call(screen("act"), burst, true, "1");
  const duplicate = harness.call(screen("act"), burst, true, "2");
  await expect.poll(() => harness.asked).toHaveLength(1);
  approve(true);
  expect(await first).toBeUndefined();
  expect(isHeld(await duplicate)).toBe(true);
  harness.setAnswer(new Promise((yes) => (approve = yes)));
  const again = harness.call(screen("act"), burst, true, "3");
  await expect.poll(() => harness.asked).toHaveLength(2);
  await harness.call(screen("act"), { lines: ["press esc"] }, true, "4");
  approve(true);
  expect(isHeld(await again)).toBe(true);
});

test("replay matches command aliases and ordered clicks, never typed text", async () => {
  const harness = await load("drive");
  const send = (lines: string[]) => harness.call(screen("act"), { lines });
  harness.setAnswer(false);
  await send(["click(20, 30)", "click 80,30", "click 160 30 left"]);
  await send(['type "click 160 30"']);
  expect(harness.asked).toEqual([]);
  expect(isHeld(await send(burst.lines))).toBe(true);
  expect(harness.asked[0]).toContain("repeat");
});

test("a yes to a target after New Document cannot cover its retry after a lost reply", async () => {
  const harness = await load("drive");
  await harness.call(screen("act"), { lines: ["press cmd+n"] });
  const click = { lines: ["click 20 30"] };
  expect(await harness.call(screen("act"), click)).toBeUndefined();
  await harness.result(screen("act"), click, "lost reply", true);
  harness.setAnswer(false);
  expect(isHeld(await harness.call(screen("act"), click))).toBe(true);
  expect(harness.asked).toHaveLength(2);
  expect(await harness.call(screen("act"), { lines: ["click 600 300"] })).toBeUndefined();
});

test("replay after a lost chooser reply cannot rely on a frame-local element number", async () => {
  const harness = await load("drive");
  await harness.call(screen("act"), { lines: ["press cmd+n"] });
  const target = { lines: ["click #3"] };
  await harness.call(screen("act"), target);
  await harness.result(screen("act"), target, "lost reply", true);
  harness.setAnswer(false);
  for (const line of [
    "press #4",
    "click 100 300",
    "double click 100 300",
    "click 100.0 300.0",
    "right-click 100 300",
  ]) {
    expect(isHeld(await harness.call(screen("act"), { lines: [line] })), line).toBe(true);
  }
});

test("a live mode change cannot authorize a pending Drive replay", async () => {
  const harness = await load("drive");
  await harness.result(screen("observe"), {}, '{"mode":"background"}');
  await acknowledged(harness, burst.lines);
  await acknowledged(harness, burst.lines);
  expect(harness.asked).toEqual([]);
  await harness.result(screen("observe"), {}, '{"mode":"drive"}');
  await harness.call(screen("act"), burst);
  await harness.result(screen("observe"), {}, '{"mode":"background"}');
  harness.setAnswer(false);
  expect(isHeld(await harness.call(screen("act"), burst))).toBe(true);
});

test("a commented document shortcut or extra punctuation still changes the target", async () => {
  const harness = await load("drive");
  harness.setAnswer(false);
  for (const line of [
    "press cmd+n;",
    "key `cmd+n` // note",
    "hotkey((cmd)+(n));",
    "keypress rightcmd+(n); # blank",
    "press cmd+n\u2028// note",
    "press cmd+n # note\u2029more",
    "press cmd+n #٣",
    "press cmd+n # blank",
    "key cmd+n // blank",
    "hotkey(cmd+n) // blank",
    "hotkey(cmd+n) // new (blank)",
    "1. keypress(⌘+n); # blank",
  ]) {
    harness.say();
    expect(isHeld(await harness.call(screen("act"), { lines: [line, 'type "draft"'] }))).toBe(true);
    await harness.call(screen("act"), { lines: [line] });
    expect(isHeld(await harness.call(screen("act"), { lines: ["click 20 30"] }))).toBe(true);
  }
});

test("a numbered click needs a fresh decision after New Document", async () => {
  const harness = await load("drive");
  harness.setAnswer(false);
  for (const line of [
    "click #٣",
    "press #３",
    "1. click(#𝟛 // target)",
    "dblclick #3",
    "double_click #3",
    "double-click #3",
    "double click #3",
    "click(#3) // target",
    "click(#3\u2028// target)",
    "double_click(#3) // target",
    "press(#3) # target",
  ]) {
    harness.say();
    await harness.call(screen("act"), { lines: ["press cmd+n"] });
    expect(isHeld(await harness.call(screen("act"), { lines: [line] })), line).toBe(true);
    expect(harness.asked.at(-1)).toContain("target");
  }
});

test("command spelling protects typing and replay after New Document without inspecting typed text", async () => {
  const harness = await load("drive");
  harness.setAnswer(false);
  const send = (...lines: string[]) => harness.call(screen("act"), { lines });
  const shortcut = "` keypress(⌘+n) `";
  expect(isHeld(await send(shortcut, '> write("notes")'))).toBe(true);
  expect(harness.asked).toEqual([]);
  expect(await send(shortcut)).toBeUndefined();
  expect(isHeld(await send("1) key(#3)"))).toBe(true);
  expect(harness.asked[0]).toContain("target");
  harness.say();
  expect(await send('write "cmd+n, click 20 30, task add"', 'type "new"')).toBeUndefined();
  expect(await send("key #3")).toBeUndefined();
  expect(harness.asked).toHaveLength(1);
});

test("an expired batch question cannot grant Drive to the next request", async () => {
  const harness = await load("look");
  let approve!: (answer: boolean) => void;
  harness.setAnswer(new Promise((yes) => (approve = yes)));
  const pending = harness.call(screen("act"), burst);
  await expect.poll(() => harness.asked).toHaveLength(1);
  harness.say();
  approve(true);
  expect(isHeld(await pending)).toBe(true);
  harness.setAnswer(false);
  expect(isHeld(await harness.call(screen("act"), { lines: ["press esc"] }))).toBe(true);
});

test("a steer holds the queued screen step without cancelling a terminal question", async () => {
  const harness = await load("look");
  let yes!: (answer: boolean) => void;
  harness.setAnswer(new Promise<boolean>((resolve) => (yes = resolve)));
  const terminal = harness.call("bash", { command: "npm test" });
  const queued = harness.call(screen("act"), { lines: ['type "old.rtf"'] }, true, "t2");
  await expect.poll(() => harness.asked.length).toBe(1);
  await harness.steer();
  yes(true);
  expect(await terminal).toBeUndefined();
  expect(isHeld(await queued)).toBe(true);
  expect(harness.asked).toHaveLength(1);
});

test("steering holds screen writes in this thread until Pi takes up the new message, preserving cleanup", async () => {
  const harness = await load("drive");
  const other = await harness.otherThread();
  const input = { lines: ['type "name.rtf"'] };
  await harness.steer();
  for (const tool of [screen("act"), screen("set_mode"), screen("unknown"), "screen_task"]) {
    expect(isHeld(await harness.call(tool, input)), tool).toBe(true);
  }
  for (const tool of [screen("stop"), screen("task_status"), screen("observe")]) {
    expect(await harness.call(tool, {}), tool).toBeUndefined();
  }
  expect(await other.call(screen("act"), input)).toBeUndefined();
  await harness.say();
  expect(await harness.call(screen("act"), input)).toBeUndefined();
  expect(harness.asked).toEqual([]);
});

test("a steer between the final approval check and the answer to Pi still holds the step", async () => {
  const harness = await load("look");
  let yes!: (answer: boolean) => void;
  harness.setAnswer(new Promise<boolean>((resolve) => (yes = resolve)));
  // Signal at the last synchronous inspection of the command, without depending on
  // the number of promises between the dialog and the reply to Pi.
  let rechecking = false;
  const pending = harness.call(screen("act"), {
    get lines() {
      if (rechecking) {
        rechecking = false;
        queueMicrotask(() => harness.steer());
      }
      return ['type "old.rtf"'];
    },
  });
  await expect.poll(() => harness.asked.length).toBe(1);
  rechecking = true;
  yes(true);
  expect(isHeld(await pending)).toBe(true);
});

test("a missing or uncertain Return receipt holds alternatives across looks until a new message", async () => {
  const act = screen("act");
  const retry = { lines: ["click 1 2"] };
  for (const [line, reply] of [
    ["press return", undefined],
    ["press return once", "press return once (denied: not confirmed)"],
    ["press return, 1", "press return, 1 (denied: not confirmed)"],
    ["hold return 1", "hold return 1 (denied: not confirmed)"],
    ["1. hotkey(enter)", "press enter (unconfirmed: timed out)"],
    ["key ret", "press tab (ok)"],
    ["keypress ↩", "keypress ↩ (ok, simulated)"],
    ["press cmd+return", "press cmd+return (denied: not confirmed)"],
    ["press return", "press return (ok)\npress return (denied: not confirmed)"],
  ] as const) {
    const h = await load("drive");
    const input = { lines: [line] };
    expect(await h.call(act, input, true, "first")).toBeUndefined();
    if (reply !== undefined) await h.result(act, input, reply, false, "first");
    expect(await h.call(screen("observe"), {})).toBeUndefined();
    await h.result(screen("observe"), {}, '{"mode":"drive"}');
    expect(await h.call(screen("stop"), {})).toBeUndefined();
    for (const tool of ["act", "run_task", "decide", "point"])
      expect(isHeld(await h.call(screen(tool), retry)), line).toBe(true);
    expect(h.asked).toEqual([]);
    await h.say();
    expect(await h.call(act, retry)).toBeUndefined();
  }
});

const shellClick = {
  command: `osascript -e 'tell application "System Events" to click button 1 of window 1'`,
};

// Pi's built-in Bash reports process completion separately from command output.
const completedShell = { exit_code: 0, output: "done", truncated: false, wall_time_seconds: 0.1 };

test("a lost shell screen step protects shell and Freefall input without blocking recovery", async () => {
  for (const parent of [undefined, "script"]) {
    const h = await load("drive");
    expect(await h.call("bash", { ...shellClick }, true, "first", parent)).toBeUndefined();
    h.setAnswer(false);
    expect(isHeld(await h.call("bash", { ...shellClick }))).toBe(true);
    expect(h.asked[0]).toContain("repeat");
    for (const tool of ["observe", "stop"])
      expect(await h.call(screen(tool), {}, false)).toBeUndefined();
    for (const command of ["pwd", "screencapture a.png"])
      expect(await h.call("bash", { command }, false)).toBeUndefined();
    for (const caller of [undefined, "fast", "work"])
      expect(
        isHeld(await h.call(screen("act"), { lines: ["click 10 20"] }, false, "retry", caller)),
      ).toBe(true);
    expect(isHeld(await h.call(screen("run_task"), { text: "Click the button" }, false))).toBe(
      true,
    );
    expect(h.asked).toHaveLength(1);
  }
});

test("only the matching successful shell exit settles its own screen input", async () => {
  for (const fault of [
    "error",
    "lost",
    "nonzero",
    "copy",
    "id",
    "parent",
    "changed",
    "malformed",
    "none",
  ]) {
    const h = await load("drive");
    const input = { ...shellClick };
    expect(await h.call("bash", input, true, "first", "script")).toBeUndefined();
    const result =
      fault === "nonzero"
        ? { ...completedShell, exit_code: 1 }
        : fault === "lost"
          ? undefined
          : fault === "malformed"
            ? { exit_code: 0 }
            : completedShell;
    if (fault === "changed") input.command += " ";
    await h.result(
      "bash",
      fault === "copy" ? { ...input } : input,
      "done",
      fault === "error",
      fault === "id" ? "next" : "first",
      fault === "parent" ? undefined : "script",
      result,
    );
    const retry = await h.call(screen("act"), { lines: ["press tab"] }, false);
    if (fault === "none") expect(retry).toBeUndefined();
    else expect(isHeld(retry), fault).toBe(true);
  }
});

test("a successful shell retry cannot discharge a lost call with the same ID", async () => {
  const h = await load("drive");
  const second = { ...shellClick };
  expect(await h.call("bash", { ...shellClick })).toBeUndefined();
  expect(await h.call("bash", second)).toBeUndefined();
  await h.result("bash", second, "done", false, "t1", undefined, completedShell);
  expect(h.asked).toHaveLength(1);
  expect(isHeld(await h.call("bash", { ...shellClick }, false))).toBe(true);
});

test("shell replay after an unresolved screen step asks once per input, even after a Drive grant", async () => {
  // The side session calls the same raw tool under its screen_work parent.
  // The shell call belongs to the main thread. Only the hooks run here.
  for (const parent of [undefined, "fast", "work"]) {
    const h = await load("look");
    expect(await h.call("bash", shellClick)).toBeUndefined();
    await h.result("bash", shellClick, "done", false, "t1", undefined, completedShell);
    h.setLevel("drive");
    const action = { lines: ["click 10 20"] };
    expect(await h.call(screen("act"), action, true, "first", parent)).toBeUndefined();
    if (parent) await h.result(screen("act"), action, "lost", true, "first", parent);
    await h.result(screen("observe"), {}, '{"mode":"drive","seq":2}');
    expect(await h.call("bash", shellClick)).toBeUndefined();
    expect(h.asked).toHaveLength(2);
    expect(h.asked[1]).toContain("repeat");
    expect(h.asked[1]).toContain(shellClick.command);
    h.setLevel("look");
    h.setAnswer(false);
    const key = {
      command: shellClick.command.replace("click button 1 of window 1", "key code 48"),
    };
    expect(isHeld(await h.call("bash", key))).toBe(true);
    expect(h.asked).toHaveLength(3);
    expect(h.asked[2]).toContain("repeat");
    expect(h.asked[2]).toContain(key.command);
    h.setLevel("drive");
    expect(isHeld(await h.call(screen("act"), { lines: [...action.lines] }))).toBe(true);
    expect(h.asked[3]).toContain("repeat");
  }
});

test("shell replay warns about both an uncertain click and a separate destructive operation", async () => {
  const h = await load("drive");
  h.setAnswer(false);
  expect(await h.call(screen("act"), { lines: ["click 10 20"] })).toBeUndefined();
  const command = shellClick.command + " && rm draft.txt";
  expect(isHeld(await h.call("bash", { command }))).toBe(true);
  expect(h.asked).toHaveLength(1);
  expect(h.asked[0]).toContain("deletes files");
  expect(h.asked[0]).toContain("repeat");
  expect(h.asked[0]).toContain(command);
});

test("shell replay holds headless input but not reads, captures or an acknowledged click", async () => {
  const h = await load("drive");
  expect(await acknowledged(h, ["click 10 20"])).toBeUndefined();
  expect(await h.call("bash", shellClick, false)).toBeUndefined();
  await h.result("bash", shellClick, "done", false, "t1", undefined, completedShell);
  expect(await h.call(screen("act"), { lines: ["press tab"] })).toBeUndefined();
  for (const command of ["pwd", "npm test", "screencapture a.png"])
    expect(await h.call("bash", { command }, false)).toBeUndefined();
  const refusal = await h.call("bash", shellClick, false);
  expect(isHeld(refusal)).toBe(true);
  expect(refusal).toMatchObject({
    block: true,
    reason: expect.stringMatching(/^This shell step was not run, because .*Nobody can confirm/),
  });
  expect(h.asked).toEqual([]);
});

test("shell replay rechecks an ordinary pending approval after new screen uncertainty", async () => {
  const h = await load("look");
  const approve = openAnswer(h);
  const pending = h.call("bash", shellClick, true, "shell");
  await expect.poll(() => h.asked.length).toBe(1);
  h.setLevel("drive");
  expect(await h.call(screen("act"), { lines: ["click 10 20"] }, true, "first")).toBeUndefined();
  approve(true);
  expect(isHeld(await pending)).toBe(true);
  expect(h.asked).toHaveLength(1);
});

test("shell replay refuses a stale yes when the screen or the request changes", async () => {
  for (const change of ["reconnect", "steer", "receipt"]) {
    const h = await load("drive");
    const first = { lines: ["click 10 20"] };
    expect(await h.call(screen("act"), first, true, "first")).toBeUndefined();
    h.setLevel("look");
    const approve = openAnswer(h);
    const pending = h.call("bash", shellClick, true, "shell");
    await expect.poll(() => h.asked.length).toBe(1);
    if (change === "reconnect") h.screenIs({ status: "stopped" });
    if (change === "steer") await h.steer();
    if (change === "receipt")
      await h.result(screen("act"), first, "click 10 20 (ok)", false, "first");
    approve(true);
    const refusal = await pending;
    expect(isHeld(refusal), change).toBe(true);
    expect.soft(refusal, change).toMatchObject({
      block: true,
      reason: expect.stringMatching(/^This shell step was not run, because /),
    });
    expect(h.asked).toHaveLength(1);
  }
});

test("a codemode boundary survives nested fast actions, a good receipt and a look", async () => {
  for (const line of ["hotkey(cmd+shift+g)", "key enter"]) {
    const h = await load("drive");
    await h.reply(["codemode", {}]);
    expect(await h.call("codemode", {}, true, "script")).toBeUndefined();
    const nested = (name: string, args: Record<string, unknown>, id = "child") =>
      h.call(name, args, true, id, "script");
    const input = { lines: [line] };
    expect(await nested("screen_do", input, "fast")).toBeUndefined();
    expect(await h.call(screen("act"), input, true, "raw", "fast")).toBeUndefined();
    await h.result(screen("act"), input, line + " (ok)", false, "raw");
    expect(await nested(screen("observe"), {})).toBeUndefined();
    expect(await nested("screen_do", { lines: [] })).toBeUndefined();
    expect(await nested(screen("stop"), {})).toBeUndefined();
    expect(await nested("bash", { command: "pwd" })).toBeUndefined();
    expect(isHeld(await nested("bash", shellClick))).toBe(true);
    expect(isHeld(await nested("screen_do", { lines: ["press return"] }))).toBe(true);
    expect(isHeld(await nested(screen("act"), { lines: ['type "Drafts"'] }))).toBe(true);
    expect(h.asked).toEqual([]);
  }
});

test("codemode siblings cannot preapprove shell or script screen input in the same reply", async () => {
  const script = ["codemode", {}] as const;
  const h = await load("drive");
  await h.reply(["bash", shellClick], script);
  expect(isHeld(await h.call("bash", shellClick))).toBe(true);
  for (const other of [script, ["screen_do", { lines: ["press return"] }]] as const) {
    await h.reply(script, other);
    expect(await h.call(...script, true, "one")).toBeUndefined();
    expect(await h.call("bash", { command: "pwd" }, true, "one/1", "one")).toBeUndefined();
    expect(await h.call(screen("observe"), {}, true, "one/2", "one")).toBeUndefined();
    expect(
      isHeld(await h.call(screen("act"), { lines: ["click 1 2"] }, true, "one/3", "one")),
    ).toBe(true);
    expect(isHeld(await h.call("bash", shellClick, true, "one/4", "one"))).toBe(true);
  }
  expect(h.asked).toEqual([]);
});

test("codemode keeps a nested task launch reserved across status and Stop until a new turn", async () => {
  const h = await load("drive");
  const start = { text: "Check the window" };
  await h.reply(["codemode", {}]);
  await h.call("codemode", {}, true, "script");
  expect(await h.call("screen_task", start, true, "fast", "script")).toBeUndefined();
  expect(await h.call(screen("run_task"), start, true, "job", "fast")).toBeUndefined();
  await h.result(screen("run_task"), start, '{"task_id":1,"state":"active"}', false, "job");
  for (const name of ["task_status", "tasks", "observe", "stop"])
    expect(await h.call(screen(name), { id: 1 }, true, name, "fast")).toBeUndefined();
  expect(await h.call("bash", { command: "pwd" }, true, "read", "script")).toBeUndefined();
  expect(isHeld(await h.call("bash", shellClick, true, "click", "script"))).toBe(true);
  expect(isHeld(await h.call(screen("run_task"), start, true, "second", "script"))).toBe(true);
  expect(h.asked).toEqual([]);
});

test("codemode holds Return or a task launch if a prior nested screen input is still running", async () => {
  const h = await load("drive");
  await h.reply(["codemode", {}]);
  await h.call("codemode", {}, true, "script");
  expect(await h.call("bash", shellClick, true, "click", "script")).toBeUndefined();
  const input = { lines: ["press return"] };
  expect(isHeld(await h.call(screen("act"), input, true, "early", "script"))).toBe(true);
  expect(
    isHeld(await h.call(screen("run_task"), { text: "Check the window" }, true, "job", "script")),
  ).toBe(true);
  await h.result("bash", shellClick, "done", false, "click", "script", completedShell);
  expect(await h.call(screen("act"), input, true, "later", "script")).toBeUndefined();
});

test("a fast Return cannot preapprove parallel shell input in either order", async () => {
  const click = ["bash", shellClick] as const;
  for (const action of [
    ["screen_do", { lines: ["press return"] }],
    ["screen_work", { task: "Select a folder" }],
    ["screen_task", { text: "Select a folder" }],
  ] as const) {
    const h = await load("drive");
    for (const calls of [
      [action, click],
      [click, action],
    ]) {
      await h.reply(...calls);
      for (const [name, args] of calls) {
        const result = await h.call(name, args);
        if (name === "bash") expect(isHeld(result)).toBe(true);
        else expect(result).toBeUndefined();
      }
    }
    await h.reply(click);
    expect(await h.call(...click)).toBeUndefined();
    expect(h.asked).toEqual([]);
  }
});

test("parallel looks and ordinary shell calls stay available beside a fast Return", async () => {
  const h = await load("drive");
  const click = ["bash", shellClick] as const;
  await h.reply(["screen_do", { lines: [] }], click);
  expect(await h.call(...click)).toBeUndefined();
  for (const command of ["pwd", "npm test", "screencapture a.png"]) {
    await h.reply(["screen_do", { lines: ["press return"] }], ["bash", { command }]);
    expect(await h.call("bash", { command })).toBeUndefined();
  }
  expect(h.asked).toEqual([]);
});

test("an uncertain Return holds shell screen input but allows ordinary commands, looks and Stop", async () => {
  const h = await load("drive");
  const input = { lines: ["press return"] };
  expect(await h.call(screen("act"), input)).toBeUndefined();
  await h.result(screen("act"), input, "press return (denied: not confirmed)");
  for (const command of ["pwd", "npm test", "screencapture a.png"])
    expect(await h.call("bash", { command })).toBeUndefined();
  expect(await h.call(screen("observe"), {})).toBeUndefined();
  expect(await h.call(screen("stop"), {})).toBeUndefined();
  expect(isHeld(await h.call("bash", shellClick))).toBe(true);
  expect(h.asked).toEqual([]);
  await h.say();
  expect(await h.call("bash", shellClick)).toBeUndefined();
});

test("a pending shell screen approval cannot override a new Return hold", async () => {
  const h = await load("look");
  const approve = openAnswer(h);
  const pending = h.call("bash", shellClick, true, "shell");
  await expect.poll(() => h.asked.length).toBe(1);
  h.setLevel("drive");
  const input = { lines: ["press return"] };
  expect(await h.call(screen("act"), input, true, "return")).toBeUndefined();
  await h.result(screen("act"), input, "press return (denied: not confirmed)", false, "return");
  approve(true);
  expect(isHeld(await pending)).toBe(true);
  expect(h.asked).toHaveLength(1);
});

test("each command beside Return needs a single acknowledgement after its exact echo", async () => {
  const path = 'type "Folder (denied) (ok)"';
  const input = { lines: [path, "press return"] };
  const act = screen("act");
  for (const [outcome, held] of [
    [" (ok)", false],
    [' (ok, into textfield "Folder (work) (ok)")', false],
    [" (denied: not confirmed) (ok)", true],
    [' (ok, into textfield "PathTextField") (ok)', true],
    [' (ok, into textfield "PathTextField") (denied: not confirmed) (ok)', true],
    [" (ok) (ok)", true],
  ] as const) {
    const h = await load("drive");
    expect(await h.call(act, input)).toBeUndefined();
    await h.result(act, input, [path + outcome, "press return (ok)"]);
    expect(isHeld(await h.call(act, { lines: ["click 1 2"] })), outcome).toBe(held);
  }
});

test("a Return batch only accepts complete typing reports for the corresponding command", async () => {
  const path = 'type "Drafts"';
  const act = screen("act");
  const focus = ' (ok, into textfield "Path")';
  for (const [line, reply, held] of [
    [path, path + ' (ok, into textfield "Path", denied: not confirmed)', true],
    [path, path + " (ok, into textfield, denied: not confirmed)", true],
    [path, path + " (ok, into textfield) (denied: not confirmed)", true],
    [path, path + " (ok, into textfield )", true],
    [path, path + " (ok, into textfield2)", true],
    [path, path + " (ok, into securetextfield)", true],
    ["wait 100", "wait 100 (ok, into textfield)", true],
    [path, path + " (ok, into textfield)", false],
    [path, path + " (ok, into textarea)", false],
    [path, path + " (ok, into searchfield)", false],
    [path, path + " (ok, into combobox)", false],
    [path, path + ' (ok, into textfield "Path" stopped)', true],
    [path, path + ' (ok, into textfield "Path" "Other")', true],
    [path, path + ' (ok, into textfield "Path", ok)', true],
    [path, path + ' (ok, into textfield denial "Path")', true],
    [path, path + ' (ok, into textfield2 "Path")', true],
    [path, path + ' (ok, into securetextfield "Path")', true],
    [path, path + ' (ok, into textfield "")', true],
    [path, path + ' (ok, into textfield "   ")', true],
    [path, path + ' (ok, into textfield "Path\nOther")', true],
    [path, path + ' (ok, into textfield "Path\u2028Other")', true],
    [path, path + ' (ok, into textfield "Path\\q")', true],
    [path, path + ' (ok, into textfield "' + "x".repeat(81) + '")', true],
    [path, path + " (ok, its menu closed)", true],
    [path, "denied: " + path + focus, true],
    [path, path + focus + "\n", true],
    [path, path + focus + " (ok)", true],
    ["wait 100", "wait 100" + focus, true],
    ["click 1 2", "click 1 2" + focus, true],
    [path, path + ' (ok, into textarea "Folder, \\"A\\" (work)")', false],
    [path, path + ' (ok, into combobox "Path (x), denied: no")', false],
    [path, path + ' (ok, into searchfield "' + "x".repeat(80) + '")', false],
  ] as const) {
    const h = await load("drive");
    const input = { lines: [line, "press return"] };
    expect(await h.call(act, input)).toBeUndefined();
    await h.result(act, input, [reply, "press return (ok)"]);
    expect(isHeld(await h.call(act, { lines: ["press tab"] })), reply).toBe(held);
  }
});

test("Return includes Control chords and line breaks Freefall would type", async () => {
  const act = screen("act");
  for (const line of [
    "press ctrl+m",
    "key control+j",
    "keypress ⌃+o",
    "hotkey(rightctrl+shift+M)",
    "press ctl + j",
    "press o+rightcontrol",
    'type "/Demo/Folder\\n"',
    "write: ‘It’s done\\n’",
    'type(#4 "abc\\n")',
    'type #4 "abc\\n" on textfield',
    'type "a\nb"',
    'type "a\u2028b"',
    'type "a\u0003b"',
    'type "a\\\\\\nb"',
  ]) {
    const h = await load("drive");
    const input = { lines: [line] };
    expect(isHeld(await h.call(act, { lines: [line, "wait 100", "click 1 2"] })), line).toBe(true);
    expect(await h.call(act, input), line).toBeUndefined();
    await h.result(act, input, line + " (denied: not confirmed)");
    expect(isHeld(await h.call(act, { lines: ["click 1 2"] })), line).toBe(true);
  }
});

test("only an exact multiline typing echo can contain a line break in a Return receipt", async () => {
  const act = screen("act");
  const typed = 'type "first\nsecond"';
  const pressed = "press return\nclick 1 2";
  for (const [line, receipt, held] of [
    [typed, typed + " (ok)", false],
    [typed, typed + " (ok, into textarea)", false],
    [typed, 'type "first second" (ok)', true],
    [typed, 'type "first\nother" (ok)', true],
    [typed, typed + " (denied: not confirmed)", true],
    [typed, typed + " (denied: not confirmed) (ok)", true],
    [typed, typed + " (ok)\n (ok)", true],
    [typed, typed + ' (ok, into textarea "Bad\nField")', true],
    [typed, typed + " (ok, into textarea)\n", true],
    [pressed, pressed + " (ok)", true],
  ] as const) {
    const h = await load("drive");
    const input = { lines: [line] };
    expect(await h.call(act, input)).toBeUndefined();
    await h.result(act, input, receipt);
    expect(isHeld(await h.call(act, { lines: ["press tab"] })), receipt).toBe(held);
  }
});

test("Return accepts Freefall's exact cleaned echo without rewriting the receipt", async () => {
  const act = screen("act");
  for (const [line, echo, held] of [
    ["type “It’s done”", 'type "It\'s done" (ok, into textarea "Message")', false],
    ["type „It’s  done”", 'type "It\'s done" (ok)', true],
    ["type “Drafts”", 'write "Drafts" (ok)', true],
    ['type "A"', "type “A” (ok)", true],
    ["press #4", "press #4 (ok, its window came to the front first)", false],
    ["press tab", "press tab (ok, its window came to the front first)", true],
    ["press #4", "press #4 (ok, its window came to the front first) (denied)", true],
    ["press tab # keep", "press tab (ok)", true],
  ] as const) {
    const h = await load("drive");
    const input = { lines: [line, "wait 100", "  - press(return);  "] };
    expect(await h.call(act, input)).toBeUndefined();
    await h.result(act, input, [echo, "wait 100 (ok)", "press return (ok)"]);
    expect(isHeld(await h.call(act, { lines: ["click 1 2"] })), echo).toBe(held);
  }
});

test("Return needs aligned evidence even after a guide or dry-run observation", async () => {
  const key = "press return";
  const simulated = key + " (ok, simulated)";
  const guided = key + " (refused: guide mode never acts)";
  for (const [mode, lines, reply, held] of [
    ["guide", [key], [guided], false],
    ["guide", [key, "wait 10"], [guided, "wait 10 (ok)"], true],
    ["guide", [key, "wait 10"], [guided], false],
    [
      "guide",
      ["wait 10", key, "wait 10"],
      ["wait 10 (refused: guide mode never acts)", guided],
      true,
    ],
    ["guide", [key + " // choose"], [guided], true],
    ["dry-run", [key + " // choose"], [simulated], true],
    [
      "guide",
      ["wait 100", "press tab", key],
      ["wait 100 (ok)", "press tab (refused: guide mode never acts)"],
      false,
    ],
    [
      "guide",
      ["press tab", "press space", key],
      ["press tab (ok)", "press space (refused: guide mode never acts)"],
      true,
    ],
    [
      "guide",
      ['type "Drafts"', "wait 100", key],
      ['type "Drafts" (refused: guide mode never acts)'],
      false,
    ],
    ["guide", ["press tab", key], ["press tab (ok)", guided], true],
    [
      "guide",
      ["press tab", key],
      ["press tab (refused: guide mode never acts)", key + " (ok)"],
      true,
    ],
    ["guide", ["press tab", key], ["press tab (denied: not confirmed)"], true],
    ["guide", ["press tab", key], ["press tab (error: guide_mode: Guide never acts)"], true],
    ["guide", ["point 10 20", key], ["point 10 20 (ok)", guided], false],
    ["guide", [key], ["press tab (refused: guide mode never acts)"], true],
    ["guide", [key], ["press return (denied: not confirmed)"], true],
    ["dry-run", [key], [simulated], false],
    ["dry-run", [key], [key + " (ok, would ask user)"], false],
    ["drive", [key], [key + " (ok, would ask user)"], true],
    ["dry-run", [key], [key + " (ok, would ask user) (denied)"], true],
    ["guide", [key], [key + " (ok, would ask user)"], true],
    ["dry-run", [key], [key + " (ok, simulated, would ask user)"], false],
    ["dry-run", [key], ["press tab (ok, simulated)"], true],
    ["dry-run", [key], [simulated + " (denied: not confirmed)"], true],
    ["dry-run", ['type "Drafts"', key], ['type "Drafts" (ok)', simulated], true],
    ["dry-run", [key], [simulated, simulated], true],
    ["drive", ['type "Test\\n"'], ['type "Test\\n" (ok, into textarea)'], false],
    ["drive", ['type #4 "abc\\n" on textfield'], ['type #4 "abc\\n" (ok)'], true],
    ["drive", ["1. press(return);"], ["press tab (ok)"], true],
    ["drive", ["- press return "], ["press return (ok)"], false],
    ["drive", ["- press return "], ["press return (ok) (denied: not confirmed)"], true],
  ] as const) {
    const h = await load("drive");
    await h.result(screen("observe"), {}, JSON.stringify({ mode }));
    const input = { lines };
    expect(await h.call(screen("act"), input, true, "select")).toBeUndefined();
    expect(isHeld(await h.call(screen("act"), { lines: ["click 1 2"] }, true, "pending"))).toBe(
      true,
    );
    await h.result(screen("act"), input, reply, false, "select");
    await h.result(screen("observe"), {}, '{"mode":"drive"}');
    expect(
      isHeld(await h.call(screen("act"), { lines: ["click 1 2"] })),
      JSON.stringify(reply),
    ).toBe(held);
  }
});

test("a stale mode cannot let a script combine Return with sibling input", async () => {
  for (const [mode, line, next] of [
    ["guide", "press return", "click 1 2"],
    ["dry-run", "press return", "click 1 2"],
    ["guide", "press cmd+shift+g", "press return"],
    ["dry-run", "press cmd+shift+g", "press return"],
  ] as const) {
    const h = await load("drive");
    await h.result(screen("observe"), {}, JSON.stringify({ mode }));
    await h.reply(["codemode", {}]);
    await h.call("codemode", {}, true, "script");
    const key = { lines: [line] };
    expect(await h.call(screen("act"), key, true, "script/1", "script")).toBeUndefined();
    await h.result(screen("act"), key, line + " (ok)", false, "script/1");
    await h.result(screen("observe"), {}, '{"mode":"drive"}');
    expect(isHeld(await h.call(screen("act"), { lines: [next] }, true, "script/2", "script"))).toBe(
      true,
    );
  }
});

test("persistent modifier holds are refused even alone and before a permission question", async () => {
  const h = await load("look");
  const modifiers =
    "cmd command meta super win ⌘ rightcmd rightwin shift ⇧ rightshift fn control ctrl ctl ⌃ rightcontrol rightctrl option opt alt ⌥ rightoption rightalt";
  for (const line of [
    ...modifiers.split(" ").map((key) => "hold " + key),
    "  - HOLD(RightCTRL); ",
    "1. hold,  ⇧,2",
    "hold⌘",
    "hold ctrl // comment",
    "`hold ctrl`",
    "\u0085３)\u001chold\u0085CTRL\u001f1",
  ]) {
    const result = await h.call(screen("act"), { lines: [line] });
    expect(isHeld(result), line).toBe(true);
    expect(result, line).toMatchObject({ reason: expect.stringContaining("modifier") as string });
  }
  expect(h.asked).toEqual([]);
  expect(await h.call(screen("act"), { lines: ["hotkey(cmd+a)"] })).toBeUndefined();
  expect(h.asked).toHaveLength(1);
});

test("a refused nested modifier leaves only read-only screen calls and Stop until a new reply", async () => {
  for (const name of ["screen_do", screen("act")]) {
    const h = await load("drive");
    const script = ["codemode", { code: "hold ctrl" }] as const;
    await h.reply(script);
    await h.call(...script, true, "script");
    const nested = (tool: string, args: Record<string, unknown>) =>
      h.call(tool, args, true, "script/1", "script");
    expect(isHeld(await nested(name, { lines: ["wait 10", "hold(command)"] }))).toBe(true);
    expect(await nested(screen("observe"), {})).toBeUndefined();
    expect(await nested(screen("stop"), {})).toBeUndefined();
    expect(await nested("bash", { command: "pwd" })).toBeUndefined();
    expect(isHeld(await nested("screen_do", { lines: ["press n"] }))).toBe(true);
    expect(isHeld(await nested(screen("act"), { lines: ["key n"] }))).toBe(true);
    expect(isHeld(await nested("bash", shellClick))).toBe(true);
    await h.reply(script);
    await h.call(...script, true, "script");
    expect(await nested(screen("act"), { lines: ["release cmd"] })).toBeUndefined();
    expect(h.asked).toEqual([]);
  }
});

test("a raw modifier prevents sibling screen clicks but not ordinary shell work", async () => {
  const h = await load("drive");
  const hold = [screen("act"), { lines: ["hold ctl"] }] as const;
  const click = ["bash", shellClick] as const;
  for (const calls of [
    [hold, click],
    [click, hold],
  ]) {
    await h.reply(...calls);
    expect(isHeld(await h.call(...click))).toBe(true);
    expect(isHeld(await h.call(...hold))).toBe(true);
    expect(await h.call("bash", { command: "pwd" })).toBeUndefined();
  }
  expect(h.asked).toEqual([]);
});

test("a mode change cannot enable a persistent modifier or disable explicit releases and Stop", async () => {
  const h = await load("drive");
  const act = (...lines: string[]) => h.call(screen("act"), { lines });
  for (const mode of ["dry-run", "guide", "background", "drive"]) {
    await h.result(screen("observe"), {}, JSON.stringify({ mode }));
    expect(isHeld(await act("hold cmd"))).toBe(true);
    expect(isHeld(await act("press tab", "hold ctl", "press m", "release ctl"))).toBe(true);
    expect(await h.call(screen("observe"), {})).toBeUndefined();
    expect(await h.call(screen("stop"), {})).toBeUndefined();
  }
  for (const line of [
    "release rightctrl",
    "release all",
    "hold mouse left",
    "move 1 2",
    "release mouse",
    "hold tab",
    "release tab",
    "press cmd+a",
    "press tab # hold cmd",
    'type "hold ctrl"',
    'write "hold(⌘)"',
  ]) {
    const input = { lines: [line] };
    expect(await h.call(screen("act"), input), line).toBeUndefined();
    // The later commented Tab is intentional. A release alone would not
    // establish whether the earlier key down ran.
    if (line === "hold tab") await h.result(screen("act"), input, "hold tab (ok)");
  }
  expect(h.asked).toEqual([]);
});

test("Return ends the input in any batch, including across waits and before approval", async () => {
  const h = await load("look");
  const act = (...lines: string[]) => h.call(screen("act"), { lines });
  for (const mode of [undefined, "drive", "background"]) {
    if (mode) await h.result(screen("observe"), {}, JSON.stringify({ mode }));
    for (const after of [
      "click 1 2",
      'type "another"',
      "press return",
      "press cmd+shift+g",
      "waiter",
    ]) {
      expect(isHeld(await act("press return", after)), after).toBe(true);
      expect(isHeld(await act("1. hotkey(cmd+enter)", "wait 100", after)), after).toBe(true);
      expect(isHeld(await act("hold ret 1", "sleep 10", after)), after).toBe(true);
    }
  }
  expect(h.asked).toEqual([]);
  h.setLevel("drive");
  for (const mode of ["guide", "dry-run"]) {
    await h.result(screen("observe"), {}, JSON.stringify({ mode }));
    expect(isHeld(await act("press return", "click 1 2"))).toBe(true);
    expect(isHeld(await act("press cmd+shift+g", "press return"))).toBe(true);
  }
  await h.result(screen("observe"), {}, '{"mode":"drive"}');
  const lines = ['type "Drafts"', "press return", "wait 100", "sleep 20"];
  expect(await act(...lines)).toBeUndefined();
  await h.result(
    screen("act"),
    { lines },
    lines.map((line) => line + " (ok)"),
  );
  expect(await act("click 1 2")).toBeUndefined();
});

test("Return and Go to Folder are isolated from opaque jobs and duplicate fast input", async () => {
  for (const shortcut of ["key enter", "hotkey(cmd+shift+g)"]) {
    const action = ["screen_do", { lines: [shortcut] }] as const;
    for (const other of [
      action,
      ["screen_task", { text: "Select a folder" }],
      ["screen_work", { task: "Select a folder" }],
    ] as const) {
      const h = await load("drive");
      await h.reply(action, other, ["screen_do", { lines: [] }]);
      expect(isHeld(await h.call(...action))).toBe(true);
      expect(isHeld(await h.call(other[0], other[1]))).toBe(true);
      expect(await h.call("screen_do", { lines: [] })).toBeUndefined();
      expect(await h.call(screen("stop"), {})).toBeUndefined();
      expect(h.asked).toEqual([]);
    }
  }
});

test("Return checks do not trigger on typed text, commands in comments or unrelated shortcuts", async () => {
  const h = await load("drive");
  for (const line of [
    'type "press return"',
    "press tab # return",
    "press tab return",
    "hold tab return",
    "press cmd+r",
    "press cmd+l",
    "press cmd+m",
    "press ctrl+k",
    'type "press ctrl+j"',
    'type "literal \\\\n"',
    'type #4 "safe" on textfield "not\\ninput"',
    'write "literal \\r"',
    "type raw\\n",
  ]) {
    const input = { lines: [line] };
    expect(await h.call(screen("act"), input)).toBeUndefined();
    await h.result(screen("act"), input, line + " (denied: not confirmed)");
  }
  expect(await h.call(screen("act"), { lines: ["click 1 2"] })).toBeUndefined();
});

test("Go to Folder recognizes spaced keys before comments without reading their contents", async () => {
  const h = await load("drive");
  await h.result(screen("observe"), {}, '{"mode":"drive"}');
  const go = "press cmd+" + " ".repeat(40_000) + "shift+g";
  const act = (...lines: string[]) => h.call(screen("act"), { lines });
  expect(isHeld(await act(go, "press return"))).toBe(true);
  for (const marker of ["#", "//"]) {
    const folder = "hotkey(shift+cmd+g)  \t  " + marker + " cancel";
    expect(isHeld(await act(folder, "press return    " + marker + " tab"))).toBe(true);
    expect(await act("press tab    " + marker + " return", folder)).toBeUndefined();
    expect(await act(folder, "wait 100")).toBeUndefined();
  }
});

test("Go to Folder separates later input regardless of the last observed mode", async () => {
  const h = await load("drive");
  const go = "1. hotkey(⇧+⌘+g) // choose a folder";
  const act = (...lines: string[]) => h.call(screen("act"), { lines });
  expect(isHeld(await act(go, "press return"))).toBe(true);
  await h.result(screen("observe"), {}, '{"mode":"drive"}');
  for (const after of [
    '- write "Drafts"',
    "key ret",
    "press cmd+enter",
    "hold return 1",
    "click 600 420",
    "press cmd+v",
  ]) {
    expect(isHeld(await act(go, "wait 100", after)), after).toBe(true);
  }
  expect(h.notices).toEqual([]);
  expect(h.asked).toEqual([]);
  expect(await act('type "press cmd+shift+g"', 'type "Drafts"')).toBeUndefined();
  expect(await act("press tab # cmd+shift+g", 'type "Drafts"')).toBeUndefined();
  expect(await act('type "name"', go)).toBeUndefined();
  expect(await act(go)).toBeUndefined();
  for (const mode of ["background", "guide", "dry-run"]) {
    await h.result(screen("observe"), {}, JSON.stringify({ mode }));
    expect(isHeld(await act(go, 'type "Drafts"')), mode).toBe(true);
    expect(isHeld(await act(go, "sleep 10", "press cmd+v")), mode).toBe(true);
    expect(await act(go, "wait 100"), mode).toBeUndefined();
  }
});

test("only an acknowledged Drive shortcut gives a folder hint, at most once per request", async () => {
  const h = await load("drive");
  const go = "hotkey Shift + Command + G";
  const action = async (line: string, status: string) => {
    const input = { lines: [line] };
    expect(await h.call(screen("act"), input)).toBeUndefined();
    await h.result(screen("act"), input, line + " (" + status + ")");
  };
  await action(go, "ok");
  for (const mode of ["dry-run", "guide", "background"]) {
    await h.result(screen("observe"), {}, JSON.stringify({ mode }));
    await action(go, "ok");
  }
  await h.result(screen("observe"), {}, '{"mode":"drive"}');
  await action(go, "denied: not confirmed");
  await action('type "press cmd+shift+g"', "ok");
  expect(h.notices).toEqual([]);
  await action(go, "ok");
  await action(go, "ok");
  expect(h.notices).toHaveLength(1);
  await h.say();
  await action(go, "ok");
  expect(h.notices).toHaveLength(2);
});

test("a late receipt after a denied Return cannot release the hold", async () => {
  const h = await load("drive");
  const input = { lines: ["press return"] };
  expect(await h.call(screen("act"), input)).toBeUndefined();
  await h.result(screen("act"), input, "press return (denied: not confirmed)");
  await h.result(screen("act"), input, "press return (ok)");
  expect(isHeld(await h.call(screen("act"), input))).toBe(true);
  await h.say();
  expect(await h.call(screen("act"), input)).toBeUndefined();
  await h.result(screen("act"), input, "press return (ok)");
  expect(await h.call(screen("act"), { lines: ["click 1 2"] })).toBeUndefined();
});

test("release all joins printable edits without blocking releases or settled repeats", async () => {
  const act = screen("act");
  for (const settled of [false, true]) {
    const h = await load("drive");
    h.setAnswer(false);
    await h.result(screen("observe"), {}, '{"mode":"drive"}');
    const input = { lines: ["hold a", "release all", "press b"] };
    expect(await h.call(act, input)).toBeUndefined();
    if (settled)
      await h.result(
        act,
        input,
        input.lines.map((line) => line + " (ok)"),
      );
    expect(await h.call(act, { lines: ["release all"] })).toBeUndefined();
    expect(h.asked).toEqual([]);
    expect(isHeld(await h.call(act, { lines: ['type "ab"'] }))).toBe(!settled);
    expect(h.asked).toHaveLength(settled ? 0 : 1);
  }
});

test("an unanswered act cannot be repeated under another spelling, even after a new frame", async () => {
  for (const [lines, again] of [
    [["click １０ ２０"], ["double click(10, 20)"]],
    [["click 20 30", "click 80 30"], ["click ８０,３０"]],
    [burst.lines, ["click(80,30)", "click 160 30"]],
    [["click #٣"], ["keypress #4"]],
    [["press #3"], ["click 10 20"]],
    [["click 10 20"], ["click #1"]],
    [['type "draft"'], ["write 'draft'"]],
    [["press cmd+s"], ["1. hotkey(s+⌘)"]],
    [["press ctrl+option+k"], ["key k + ⌥ + ⌃"]],
    [["press tab"], ["keypress tab, twice"]],
    [["key esc"], ["press escape"]],
    [['type #3: "draft"'], ["write draft"]],
    [['type #3 "draft" on textfield "Title"'], ["write draft"]],
    [["open TextEdit"], ['open "textedit"']],
    [["open TextEdit"], ["open TextEdit"]],
    [["scroll down 3"], ["scroll down 3"]],
  ] as const) {
    const h = await load("drive");
    h.setAnswer(false);
    await h.result(screen("observe"), {}, '{"mode":"drive"}');
    expect(await h.call(screen("act"), { lines })).toBeUndefined();
    await h.result(screen("observe"), {}, '{"mode":"drive","seq":2}');
    expect(isHeld(await h.call(screen("act"), { lines: again })), lines.join()).toBe(true);
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0]).toContain("repeat");
  }
});

test("lost point phrases and clicks guard each other without treating drawings or text as clicks", async () => {
  const act = screen("act");
  for (const [point, held] of [
    ['point "Click the Apply button"', true],
    ['point("Click the Apply button")', true],
    ["point 10 20", false],
    ["point #3", false],
    [`type 'point "Click the Apply button"'`, false],
  ] as const) {
    for (const click of ["click 10 20", "click #3", "key #4"]) {
      for (const [first, again] of [
        [point, click],
        [click, point],
      ] as const) {
        const h = await load("drive");
        h.setAnswer(false);
        await h.result(screen("observe"), {}, '{"mode":"drive"}');
        const input = { lines: [first] };
        expect(await h.call(act, input)).toBeUndefined();
        await h.result(act, input, "lost", true);
        const retry = { lines: [again] };
        const parent = point.startsWith("point(") ? "fast" : undefined;
        if (parent) expect(await h.call("screen_do", retry, true, parent)).toBeUndefined();
        const result = await h.call(act, retry, true, "retry", parent);
        expect.soft(isHeld(result), `${first} → ${again}`).toBe(held);
        if (held) expect.soft(h.asked[0]).toContain("repeat");
        else expect(h.asked).toEqual([]);
      }
    }
  }
});

test("the pointer lane and its possible gestures share replay protection in either direction", async () => {
  for (const [tool, input] of [
    [screen("point"), { instruction: "Click Apply" }],
    [screen("point"), { instruction: "point 10 20" }],
    [screen("act"), { lines: ['point("Click Apply")'] }],
  ] as const) {
    for (const line of [
      "click 10 20",
      "key #4",
      "scroll 10 20 0 -40",
      "drag 1 2 3 4",
      "hover 2 3",
    ]) {
      const gesture = [screen("act"), { lines: [line] }] as const;
      const pointer = [tool, input] as const;
      for (const [first, again] of [
        [gesture, pointer],
        [pointer, gesture],
      ] as const) {
        const h = await load("drive");
        h.setAnswer(false);
        await h.result(screen("observe"), {}, '{"mode":"drive"}');
        expect(await h.call(first[0], first[1])).toBeUndefined();
        await h.result(first[0], first[1], "lost", true);
        await h.result(screen("observe"), {}, '{"mode":"drive","seq":4}');
        const held = isHeld(await h.call(again[0], again[1]));
        expect.soft(held, `${first[0]} → ${again[0]} (${line})`).toBe(true);
        expect.soft(h.asked[0]).toContain("repeat");
      }
    }
  }
});

test("only actionable pointer instructions claim gestures and never block drawings or releases", async () => {
  const h = await load("drive");
  h.setAnswer(false);
  await h.result(screen("observe"), {}, '{"mode":"drive"}');
  for (const instruction of [" ", "not\nprintable", "a".repeat(201)]) {
    await h.call(screen("point"), { instruction });
  }
  for (const line of [
    "point #3",
    "point 10 20",
    'point ""',
    'point "unfinished',
    "Point here please",
  ]) {
    await h.call(screen("act"), { lines: [line] });
  }
  expect(await h.call(screen("act"), { lines: ["click 1 2"] })).toBeUndefined();
  expect(h.asked).toEqual([]);
  await h.say();
  expect(await h.call(screen("point"), { instruction: "Move to Apply" })).toBeUndefined();
  for (const line of ["point #3", "point 10 20", "release mouse", 'type "click Apply"']) {
    expect(await h.call(screen("act"), { lines: [line] }), line).toBeUndefined();
  }
  expect(h.asked).toEqual([]);
  expect(isHeld(await h.call(screen("point"), { instruction: "Click Apply" }))).toBe(true);
});

test("a complete pointer lane receipt settles just its own dispatch", async () => {
  const echo = 'point "Click Apply"';
  const done = echo + " (pointer done, 1 steps, setup 9 ms)";
  for (const [tool, input, mode, rows] of [
    [screen("point"), { instruction: "Click Apply" }, "drive", ["click 1 2 (ok)", done]],
    [
      screen("act"),
      { lines: ['point("Click Apply")'] },
      "drive",
      [
        "move 10 20 (ok)",
        "click 1 2 right (ok)",
        echo +
          " (pointer done, 3 steps, step median 17 ms, max 41 ms, inference median 9 ms, setup 12 ms, first press 54 ms)",
      ],
    ],
    [
      screen("point"),
      { instruction: '  Drag "Apply"  ' },
      "drive",
      ["drag 10 20 30 40 (ok)", 'point "Drag \\"Apply\\"" (pointer done, 3 steps, setup 5 ms)'],
    ],
    [screen("act"), { lines: [echo] }, "drive", ["double 1 2 (ok)", echo + " (pointer done)"]],
    [screen("act"), { lines: [echo] }, "drive", ["scroll 1 2 0 -40 (ok)", done]],
    [screen("act"), { lines: [echo] }, "drive", ["move 1 2 (ok)", done]],
    [screen("act"), { lines: [echo] }, "drive", [echo + " (error: no pointer lane)"]],
    [
      screen("point"),
      { instruction: "Click Apply" },
      "guide",
      [echo + " (refused: guide mode never acts)"],
    ],
    [
      screen("act"),
      { lines: [echo] },
      "dry-run",
      ["click 1 2 (ok, simulated)", echo + " (pointer pressed, 1 steps, setup 9 ms)"],
    ],
  ] as const) {
    const h = await load("drive");
    h.setAnswer(false);
    await h.result(screen("observe"), {}, JSON.stringify({ mode }));
    expect(await h.call(tool, input)).toBeUndefined();
    await h.result(tool, input, rows);
    await h.result(screen("observe"), {}, '{"mode":"drive"}');
    expect
      .soft(await h.call(screen("act"), { lines: ["click 99 99"] }), rows.join())
      .toBeUndefined();
    expect.soft(h.asked).toEqual([]);
  }
});

test("incomplete, mixed or stale pointer lane reports leave the gesture uncertain", async () => {
  const echo = 'point "Click Apply"';
  const ok = "click 1 2 (ok)";
  const done = echo + " (pointer done, 1 steps, setup 9 ms)";
  for (const rows of [
    [echo + " (ok)"],
    [done],
    [ok],
    [ok, done, done],
    [done, ok],
    [ok, echo + " (error: no pointer lane)"],
    [ok, done.replace("Apply", "Cancel")],
    [ok, done.replace("done", "pressed")],
    [ok, done.replace("done", "stopped")],
    [ok, done + "\n(stale)"],
    [ok, done.replace("1 steps", "0 steps")],
    ["type draft (ok)", done],
    ["click 1 (ok)", done],
    ["click 01 2 (ok)", done],
    ["scroll 1 2 0 11 (ok)", done],
    ["move 1 2 (ok)", done.replace("9 ms", "9 ms, first press 5 ms")],
    [ok, done.replace("1 steps", "2 steps, step median 51 ms, max 21 ms")],
    [
      ok,
      echo +
        " (pointer done, 2 steps, step median 12 ms, max 12 ms, inference median 4 ms, setup 9 ms)",
    ],
    [ok, ok, echo + " (pointer done)"],
    [
      "move 1 2 (ok)",
      "move 2 3 (ok)",
      echo + " (pointer done, inference median 9 ms, setup 12 ms)",
    ],
    ["click 1 2 (ok, simulated)", done],
    ["click 1 2 (denied) (ok)", done],
    ["move 1 2 (ok)", ok, done],
  ]) {
    const h = await load("drive");
    h.setAnswer(false);
    await h.result(screen("observe"), {}, '{"mode":"drive"}');
    const input = { lines: [echo] };
    expect(await h.call(screen("act"), input)).toBeUndefined();
    await h.result(screen("act"), input, rows);
    await h.result(screen("act"), input, [ok, done]);
    expect
      .soft(isHeld(await h.call(screen("act"), { lines: ["click 99 99"] })), rows.join())
      .toBe(true);
  }
});

test("a second pointer lane answer with a reused ID cannot settle an earlier lost action", async () => {
  for (const first of ["click 1 2", 'point "Click Apply"']) {
    const h = await load("drive");
    await h.result(screen("observe"), {}, '{"mode":"drive"}');
    expect(await h.call(screen("act"), { lines: [first] })).toBeUndefined();
    const input = { instruction: "Click Apply" };
    expect(await h.call(screen("point"), input)).toBeUndefined();
    expect(h.asked).toHaveLength(1);
    await h.result(screen("point"), input, ['point "Click Apply" (error: no pointer lane)']);
    h.setAnswer(false);
    expect(isHeld(await h.call(screen("act"), { lines: ["click 1 2"] }))).toBe(true);
    expect(h.asked).toHaveLength(2);
  }
});

test("pointer lane settlement needs its original tool, arguments, route, ID and mode", async () => {
  const point = screen("point");
  const rows = ["click 1 2 (ok)", 'point "Click Apply" (pointer done, 1 steps, setup 9 ms)'];
  for (const change of [
    "tool",
    "input",
    "mutation",
    "route",
    "id",
    "mode",
    "missing",
    "error",
    "parallel",
  ]) {
    const h = await load("drive");
    if (change !== "missing") await h.result(screen("observe"), {}, '{"mode":"drive"}');
    const input = { instruction: "Click Apply" };
    expect(await h.call(point, input)).toBeUndefined();
    if (change === "parallel") expect(await h.call(point, { ...input })).toBeUndefined();
    if (change === "mode") await h.result(screen("observe"), {}, '{"mode":"background"}');
    if (change === "mutation") input.instruction += " ";
    await h.result(
      change === "tool" ? screen("act") : point,
      change === "input" ? { ...input } : input,
      rows,
      change === "error",
      change === "id" ? "other" : "t1",
      change === "route" ? "parent" : undefined,
    );
    h.setAnswer(false);
    expect.soft(isHeld(await h.call(screen("act"), { lines: ["click 99 99"] })), change).toBe(true);
  }
});

test("uncertain clicks round signed ties to even on either axis", async () => {
  const act = screen("act");
  for (const [value, even] of [
    [0.5, 0],
    [1.5, 2],
    [2.5, 2],
  ] as const) {
    for (const sign of [-1, 1]) {
      for (const x of [false, true]) {
        const click = (n: number) => (x ? `click ${sign * n} 20` : `click 20 ${sign * n}`);
        // Rounding to the odd neighbor would reverse both boundary decisions.
        for (const offset of [4, -5]) {
          const target = even + Math.sign(even - value) * offset;
          for (const [first, again] of [
            [value, target],
            [target, value],
          ] as const) {
            const h = await load("drive");
            h.setAnswer(false);
            const input = { lines: [click(first)] };
            expect(await h.call(act, input)).toBeUndefined();
            await h.result(act, input, "lost", true);
            expect
              .soft(isHeld(await h.call(act, { lines: [click(again)] })), click(first))
              .toBe(offset === 4);
          }
        }
      }
    }
  }
});

test("only unresolved clicks protect nearby pixels and each attempt needs its own answer", async () => {
  const h = await load("drive");
  const act = screen("act");
  expect(await acknowledged(h, ["click 100 200"])).toBeUndefined();
  expect(await acknowledged(h, ["double 101 200"])).toBeUndefined();
  for (const line of ["click 100 200", "double 108 200"]) {
    const input = { lines: [line] };
    expect(await h.call(act, input)).toBeUndefined();
    await h.result(act, input, "lost", true);
  }
  // Outside both circles even though both axes are within four pixels.
  expect(await acknowledged(h, ["click 104 201"])).toBeUndefined();
  expect(h.asked).toEqual([]);
  // Approve one attempt where the circles meet. Both originals remain unresolved.
  expect(await acknowledged(h, ["click 104 200"])).toBeUndefined();
  expect(h.asked).toHaveLength(1);
  h.setAnswer(false);
  for (const line of ["double 103 198", "click 105 202"]) {
    expect(isHeld(await h.call(act, { lines: [line] }))).toBe(true);
  }
  expect(h.asked).toHaveLength(3);
});

test("unclear act replies survive unrelated successful input and approval for one retry", async () => {
  for (const result of [
    [],
    ["click 20 30 (ok)"],
    ["click 20 30 (ok)", "click 81 30 (ok)"],
    ["click 20 30 (ok)", "click 80 30 (ok, denied: not confirmed)"],
    ["click 20 30 (ok)", "click 80 30 (ok)", "click 80 30 (error: lost)"],
  ]) {
    const h = await load("drive");
    const first = { lines: ["click 20 30", "click 80 30"] };
    const other = { lines: ["click 1 2"] };
    const last = { lines: ["click 80 30"] };
    await h.call(screen("act"), first);
    await h.result(screen("act"), first, result);
    await h.call(screen("act"), other);
    await h.result(screen("act"), other, "click 1 2 (ok)");
    expect(h.asked).toEqual([]);
    expect(await h.call(screen("act"), last)).toBeUndefined();
    await h.result(screen("act"), last, "click 80 30 (ok)");
    h.setAnswer(false);
    expect(isHeld(await h.call(screen("act"), last))).toBe(true);
    expect(h.asked).toHaveLength(2);
    await h.say();
    expect(await h.call(screen("act"), last)).toBeUndefined();
  }
});

test("clear act replies and unrelated typed content do not add replay questions", async () => {
  const h = await load("drive");
  const send = async (line: string, reply: string) => {
    const input = { lines: [line] };
    expect(await h.call(screen("act"), input)).toBeUndefined();
    await h.result(screen("act"), input, reply);
  };
  for (let i = 0; i < 2; i++) {
    await send("click 10 20", "click 10 20 (ok)");
    await send("click 2 3", "click 2 3 (ok, its menu is open now: press an item of it)");
    await send("press tab", "press tab (ok)");
    await send("press esc // close", "press esc (ok)");
    await send('type "draft"', 'type "draft" (ok, into textfield "Title")');
  }
  await send('type "draft"', 'type "draft" (error: lost)');
  await send('type "different"', 'type "different" (ok)');
  await send("press esc", "press esc (ok)");
  expect(h.asked).toEqual([]);
  expect(isHeld(await h.call(screen("act"), { lines: ['write("draft")'] }, false))).toBe(true);
});

test("a stale or conflicting act result cannot release a retry, even with a reused ID", async () => {
  const act = screen("act");
  const input = { lines: ["press tab"] };
  for (const wrong of ["other command", "late success", "contradiction", "lost"]) {
    const h = await load("drive");
    await h.call(act, input);
    if (wrong === "other command") await h.result(act, { lines: ["press esc"] }, "press esc (ok)");
    if (wrong === "late success") {
      await h.result(act, input, "lost", true);
      await h.result(act, input, "press tab (ok)");
    }
    if (wrong === "contradiction")
      await h.result(act, input, "press tab (ok, its menu closed, denied)");
    if (wrong === "lost") await h.result(act, input, "press tab (ok)", true);
    await h.result(screen("observe"), {}, '{"mode":"guide"}');
    h.setAnswer(false);
    expect(isHeld(await h.call(act, input)), wrong).toBe(true);
    expect(h.asked).toHaveLength(1);
  }
});

test("lost act recognizes Mac key names, punctuation, chords and escaped tabs", async () => {
  const act = screen("act");
  const h = await load("drive");
  h.setAnswer(false);
  for (const [issued, retry] of [
    ["press arrowleft", "key left"],
    ["hold up", "hold arrowup"],
    ["press backspace", "press delete"],
    ["press bksp", "press backspace"],
    ["key del", "press forwarddelete"],
    ["press pgup", "key pageup"],
    ["press page_down", "keypress pgdn"],
    ["press spacebar", "press space"],
    ["press cmd++", "hotkey(⌘+plus)"],
    ["press +", "key ="],
    ["press equals", "keypress +"],
    ["press ++", "hold ="],
    ["press cmd++", "key cmd+="],
    ['type "café"', "write cafe\u0301"],
    ["type cafe\u0301", 'write "café"'],
    ["press command+;", "key cmd+semicolon"],
    ["press cmd+,", "key command+comma"],
    ["press cmd+grave", "key(⌘+`)"],
    ["press cmd+shift+ctrl+opt+p", "hotkey(⌥+⌃+⇧+p+⌘)"],
    ['type "left\\tright"', 'write "left\tright"'],
  ] as const) {
    await h.say();
    const input = { lines: [issued] };
    expect(await h.call(act, input)).toBeUndefined();
    await h.result(act, input, "lost", true);
    expect.soft(isHeld(await h.call(act, { lines: [retry] })), retry).toBe(true);
  }
  await h.say();
  expect(await h.call(act, { lines: ["press delete"] })).toBeUndefined();
  expect(await h.call(act, { lines: ["press del"] })).toBeUndefined();
  expect(await h.call(act, { lines: ["press cmd+;"] })).toBeUndefined();
  expect(await h.call(act, { lines: ["press cmd+grave"] })).toBeUndefined();
  expect(await h.call(act, { lines: ["type ①"] })).toBeUndefined();
  expect(await h.call(act, { lines: ["type 1"] })).toBeUndefined();
});

test("replay compares the content inside the outer quotes and preserves ordinary on suffixes", async () => {
  const act = screen("act");
  for (const [first, again] of [
    ["type 'don't'", 'write "don\'t"'],
    ["type ‘don’t’", 'write "don\'t"'],
    ['type "first" on "second"', "type 'first\" on \"second'"],
    ['type "first" on textfield "Title"', "type 'first\" on textfield \"Title'"],
  ] as const) {
    const h = await load("drive");
    h.setAnswer(false);
    await h.call(act, { lines: [first] });
    expect.soft(isHeld(await h.call(act, { lines: [again] })), first).toBe(true);
  }
});

test("only complete raised-menu and typed-suggestion answers clear the act", async () => {
  const menu = "its window came to the front first, its menu is open now: press an item of it";
  const suggestions =
    "its list of suggestions is open now: press the suggestion you want to pick it";
  for (const [line, status, retry] of [
    ["press #2", menu, "click 80 50"],
    ['type "City"', suggestions, 'type "City"'],
    ['type "City"', suggestions + ', into combobox "From"', 'type "City"'],
  ] as const) {
    for (const suffix of ["", ", denied: not confirmed"]) {
      const h = await load("drive");
      const input = { lines: [line] };
      h.setAnswer(false);
      await h.call(screen("act"), input);
      await h.result(screen("act"), input, line + " (ok, " + status + suffix + ")");
      expect
        .soft(isHeld(await h.call(screen("act"), { lines: [retry] })), status)
        .toBe(Boolean(suffix));
    }
  }
});

test("overlapping copies of an act stay uncertain until each one has its own receipt", async () => {
  const act = screen("act");
  const h = await load("drive");
  const first = { lines: ["press tab"] };
  const second = { lines: ["press tab"] };
  await h.call(act, first);
  await h.call(act, second);
  expect(h.asked).toHaveLength(1);
  await h.result(act, first, "press tab (ok)");
  h.setAnswer(false);
  expect(isHeld(await h.call(act, { ...first }))).toBe(true);
  await h.result(act, second, "press tab (ok)");
  expect(await h.call(act, { ...first })).toBeUndefined();
});

test("a lost chord protects each main key in either order, including repeated modifiers", async () => {
  const act = screen("act");
  for (const [batch, single] of [
    ["press tab+tab", "key tab"],
    ["press esc+tab", "press tab"],
    ["press esc+tab", "press escape"],
    ["press command+cmd+n", "press cmd+n"],
    ["press ctrl+cmd+a+control+s", "press s+⌘+⌃"],
    ["press command+cmd", "press cmd"],
  ] as const) {
    for (const [sent, retry] of [
      [batch, single],
      [single, batch],
    ] as const) {
      const h = await load("drive");
      h.setAnswer(false);
      const input = { lines: [sent] };
      expect(await h.call(act, input)).toBeUndefined();
      await h.result(act, input, "lost", true);
      expect
        .soft(isHeld(await h.call(act, { lines: [retry] })), sent + " then " + retry)
        .toBe(true);
    }
  }
});

test("an acknowledged New still protects the document across equivalent chords", async () => {
  const act = screen("act");
  for (const key of ["press command+cmd+n", "press n+tab+rightcmd"]) {
    for (const [sent, retry] of [
      [key, "press cmd+n"],
      ["press cmd+n", key],
    ] as const) {
      const h = await load("drive");
      h.setAnswer(false);
      await acknowledged(h, [sent]);
      expect
        .soft(isHeld(await h.call(act, { lines: [retry] })), sent + " then " + retry)
        .toBe(true);
      expect.soft(h.asked[0]).toContain("repeat New Document");
      expect.soft(isHeld(await h.call(act, { lines: ["click 10 20"] }))).toBe(true);
    }
  }
});

test("new-document and format changes in chords still need a separate look before typing", async () => {
  const h = await load("drive");
  for (const line of ["press command+cmd+n", "key n+tab+cmd", "press ⇧+shift+⌘+t"]) {
    expect
      .soft(isHeld(await h.call(screen("act"), { lines: [line, 'type "draft"'] })), line)
      .toBe(true);
  }
  expect(h.asked).toEqual([]);
});

test("ordinary acknowledged chords and distinct modifiers do not need another approval", async () => {
  const h = await load("drive");
  h.setAnswer(false);
  await acknowledged(h, ["press tab+tab", "press esc"]);
  await acknowledged(h, ["press tab", "press esc"]);
  await acknowledged(h, ["press tab+esc"]);
  await h.call(screen("act"), { lines: ["press cmd+shift+n", "press ctrl+tab"] });
  expect(await h.call(screen("act"), { lines: ["press tab", "click 1 2"] })).toBeUndefined();
  expect(h.asked).toEqual([]);
});

test("a lost element edit with a colon protects both plausible payloads", async () => {
  const edit = 'type #3: "draft" on textfield "Title"';
  for (const retry of ["write draft", "type 'draft\" on textfield \"Title'"]) {
    for (const [first, second] of [
      [edit, retry],
      [retry, edit],
    ] as const) {
      const h = await load("drive");
      h.setAnswer(false);
      await h.call(screen("act"), { lines: [first] });
      expect.soft(isHeld(await h.call(screen("act"), { lines: [second] })), second).toBe(true);
    }
  }
  const h = await load("drive");
  h.setAnswer(false);
  await h.call(screen("act"), { lines: ['type "draft" on textfield "Title"'] });
  expect(await h.call(screen("act"), { lines: ["write draft"] })).toBeUndefined();
});

test("controller whitespace inside a chord cannot avoid replay or New Document checks", async () => {
  for (const gap of ["\u0085", "\u001c", "\u001d", "\u001e", "\u001f"]) {
    const h = await load("drive");
    h.setAnswer(false);
    await h.call(screen("act"), { lines: ["press cmd+" + gap + "s"] });
    expect.soft(isHeld(await h.call(screen("act"), { lines: ["press cmd+s"] }))).toBe(true);
    await h.say();
    await acknowledged(h, ["press cmd+" + gap + "n"]);
    expect.soft(isHeld(await h.call(screen("act"), { lines: ["click 1 2"] }))).toBe(true);
  }
});

test("only a single Drive denial before delivery retires its own pending edit", async () => {
  const line = 'type "draft"';
  const denial = line + " (denied: the focused element is unknown (not confirmed))";
  for (const fault of [
    "none",
    "error",
    "mixed",
    "foreign",
    "extra",
    "mismatch",
    "parallel",
    "lost",
    "guide",
    "unknown",
    "changed",
    "reused ID",
  ]) {
    const h = await load("drive");
    if (fault !== "unknown")
      await h.result(
        screen("observe"),
        {},
        JSON.stringify({ mode: fault === "guide" || fault === "reused ID" ? "guide" : "drive" }),
      );
    const input = { lines: fault === "mixed" ? [line, "wait 100"] : [line] };
    if (fault === "parallel") await h.call(screen("act"), { ...input }, true, "prior");
    await h.call(screen("act"), input);
    if (fault === "reused ID") {
      await h.result(screen("observe"), {}, '{"mode":"drive"}', false, "look");
      await h.call(screen("act"), { lines: ["press tab"] });
    }
    if (fault === "changed") await h.result(screen("observe"), {}, '{"mode":"background"}');
    if (fault !== "lost")
      await h.result(
        screen("act"),
        fault === "foreign" ? { ...input } : input,
        fault === "extra"
          ? [denial, line + " (ok)"]
          : fault === "mismatch"
            ? denial.replace("draft", "other")
            : denial,
        fault === "error",
      );
    h.setAnswer(false);
    expect
      .soft(isHeld(await h.call(screen("act"), { lines: ["write draft"] })), fault)
      .toBe(fault !== "none");
  }
});

test("an overlapping call with a reused ID cannot lend its mode to a lost Drive step", async () => {
  const simulated = "press tab (ok, simulated)";
  const guided = "press tab (refused: guide mode never acts)";
  for (const [first, second, receipt, held] of [
    ["drive", "dry-run", simulated, true],
    ["drive", "guide", guided, true],
    ["guide", "dry-run", simulated, true],
    ["dry-run", "guide", guided, true],
    ["guide", "guide", guided, false],
    ["dry-run", "dry-run", simulated, false],
    ["drive", "guide", "press tab (ok)", false],
  ] as const) {
    const h = await load("drive");
    const mode = (value: string) =>
      h.result(screen("observe"), {}, JSON.stringify({ mode: value }), false, "look");
    const act = screen("act");
    const original = { lines: ["press tab"] };
    await mode(first);
    expect(await h.call(act, original)).toBeUndefined();
    await mode(second);
    // Both calls use t1. The first receipt arrives while the other is pending.
    expect(await h.call(act, { lines: ["press esc"] })).toBeUndefined();
    await h.result(act, original, receipt);
    await mode("drive");
    h.setAnswer(false);
    expect
      .soft(isHeld(await h.call(act, { lines: ["press tab"] }, false)), first + " to " + second)
      .toBe(held);
    expect.soft(isHeld(await h.call(act, { lines: ["press esc"] }, false))).toBe(true);
    expect(h.asked).toEqual([]);
  }
});

for (const [mode, status] of [
  ["guide", " (refused: guide mode never acts)"],
  ["dry-run", " (ok, simulated)"],
] as const) {
  test(`both ${mode} receipts with a shared ID settle only their own replay claims`, async () => {
    for (const reversed of [false, true]) {
      for (const current of [mode, undefined, "drive"]) {
        const h = await load("drive");
        const observe = (mode?: string) =>
          h.result(screen("observe"), {}, JSON.stringify({ mode }), false, "look");
        const act = screen("act");
        const tab = { lines: ["press tab"] };
        const esc = { lines: ["press esc"] };
        await observe(mode);
        // Both dispatches use t1 but Pi retains distinct validated inputs.
        expect(await h.call(act, tab)).toBeUndefined();
        expect(await h.call(act, esc)).toBeUndefined();
        const first = reversed ? esc : tab;
        const last = reversed ? tab : esc;
        await h.result(act, first, first.lines[0] + status);
        if (current !== mode) await observe(current);
        await h.result(act, last, last.lines[0] + status);
        await observe("drive");
        expect(await h.call(act, { ...first }, false)).toBeUndefined();
        expect
          .soft(isHeld(await h.call(act, { ...last }, false)), last.lines[0])
          .toBe(current !== mode);
        expect(h.asked).toEqual([]);
      }
    }
  });
}

test("a lost release never needs approval to release again, even without a UI", async () => {
  for (const key of ["tab", "cmd", "mouse", "all"]) {
    const h = await load("drive");
    const release = { lines: ["release " + key] };
    expect(await h.call(screen("act"), release, false)).toBeUndefined();
    expect.soft(await h.call(screen("act"), { ...release }, false), key).toBeUndefined();
    expect(h.asked).toEqual([]);
  }
});

test("controller text spacing preserves leading BOM and element echo boundaries", async () => {
  for (const [first, same, different] of [
    ["type \uFEFFdraft", 'write "\uFEFFdraft"', "write draft"],
    ["type: \uFEFFdraft", 'write "\uFEFFdraft"', "write draft"],
    ['type #3 "draft"\u001fon textfield "Title"\u001f(ok)', "write draft", 'write "other"'],
    [
      'type #3 "draft"\uFEFFon textfield "Title"',
      "write 'draft\"\uFEFFon textfield \"Title'",
      "write draft",
    ],
  ]) {
    for (const [issued, retry] of [
      [first, same],
      [same, first],
    ]) {
      const h = await load("drive");
      h.setAnswer(false);
      const input = { lines: [issued] };
      expect(await h.call(screen("act"), input)).toBeUndefined();
      await h.result(screen("act"), input, "lost", true);
      expect.soft(await acknowledged(h, [different]), issued).toBeUndefined();
      expect.soft(isHeld(await h.call(screen("act"), { lines: [retry] })), issued).toBe(true);
      expect.soft(h.asked).toHaveLength(1);
    }
  }
});

test("controller click spacing cannot hide a repeated batch after a full receipt", async () => {
  for (const gap of ["\u0085", "\u001c", "\u001d", "\u001e", "\u001f"]) {
    for (const last of ["click 80" + gap + "30", "click 80 30" + gap + "left"]) {
      const h = await load("drive");
      h.setAnswer(false);
      await h.result(screen("observe"), {}, '{"mode":"drive"}');
      expect(await acknowledged(h, ["click 20 30", last])).toBeUndefined();
      expect
        .soft(isHeld(await h.call(screen("act"), { lines: ["click 20 30", "click 80 30"] })), last)
        .toBe(true);
      expect.soft(h.asked[0]).toContain("repeat");
    }
  }
});

test("target-specific reports cannot release a different kind of input", async () => {
  const raised = "its window came to the front first, ";
  const selected = "the file is selected now";
  const redrawn = "the row's look changed after the press";
  const menu = "its menu is open now: press an item of it";
  for (const [line, status, held] of [
    ["press cmd+s", raised + selected, true],
    ["key tab", selected, true],
    ["press cmd+s", redrawn, true],
    ["press tab", menu, true],
    ["press esc // dismiss", "its menu closed", true],
    ["press cmd+p", "no menu showed", true],
    ["click 10 20", raised + menu, true],
    ["click 10 20", selected, true],
    ["double 10 20", redrawn, true],
    ["click #2", menu, false],
    ["press #3", raised + selected, false],
    ["click #2 // choose", selected, false],
    ["press #4", redrawn, false],
    ["click 10 20", menu, false],
    ["click 10 20", "its menu closed", false],
    ["click 10 20", "no menu showed", false],
    ["press #2", menu + ", " + selected, true],
  ] as const) {
    const h = await load("drive");
    h.setAnswer(false);
    const input = { lines: [line] };
    expect(await h.call(screen("act"), input)).toBeUndefined();
    await h.result(screen("act"), input, line + " (ok, " + status + ")");
    expect
      .soft(isHeld(await h.call(screen("act"), { lines: [line] })), line + " / " + status)
      .toBe(held);
  }
});

test("controller decimal digits match pixel pairs across scripts and fractional ties", async () => {
  for (const zero of [0x660, 0x966, 0x104a0, 0x1d7d8, 0x1e950]) {
    const digits = (text: string) =>
      text.replace(/\d/g, (d) => String.fromCodePoint(zero + Number(d)));
    const localized = [digits("click 20.5 29.5"), digits("double 79.5,30.5")];
    const plain = ["click 20 30", "click 80 30"];
    for (const [first, retry] of [
      [localized, plain],
      [plain, localized],
    ]) {
      const h = await load("drive");
      h.setAnswer(false);
      await h.result(screen("observe"), {}, '{"mode":"drive"}');
      expect(await acknowledged(h, first)).toBeUndefined();
      expect
        .soft(isHeld(await h.call(screen("act"), { lines: retry })), first.join("; "))
        .toBe(true);
    }
    const h = await load("drive");
    h.setAnswer(false);
    const input = { lines: [localized[0]] };
    expect(await h.call(screen("act"), input)).toBeUndefined();
    await h.result(screen("act"), input, "lost", true);
    expect.soft(await acknowledged(h, ["click 25 30"])).toBeUndefined();
    expect.soft(isHeld(await h.call(screen("act"), { lines: ["click 16 30"] }))).toBe(true);
  }
});

test("settings approval keeps the replay warning with the exact shell command", async () => {
  const command = shellClick.command + " > /own/agent/settings.json";
  for (const parent of [undefined, "work"]) {
    const h = await load("drive");
    const action = { lines: ["click 10 20"] };
    expect(await h.call(screen("act"), action, true, "first", parent)).toBeUndefined();
    await h.result(screen("act"), action, "lost", true, "first", parent);
    h.setAnswer(false);
    expect(isHeld(await h.call("bash", { command }))).toBe(true);
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0]).toContain("Pi's own settings");
    expect(h.asked[0]).toContain("may repeat an earlier action whose result is unknown");
    expect(h.asked[0]?.split(command)).toHaveLength(2);
  }
  const clear = await load("drive");
  expect(await acknowledged(clear, ["click 10 20"])).toBeUndefined();
  expect(await clear.call("bash", { command })).toBeUndefined();
  expect(clear.asked).toHaveLength(1);
  expect(clear.asked[0]).toContain("Pi's own settings");
  expect(clear.asked[0]).not.toContain("repeat");
});
