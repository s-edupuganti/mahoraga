import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionRef } from "@pi-gui/session-driver";
import { viewSession } from "../dist/session-history.js";
import { transcriptFromMessages, transcriptFromSession } from "../dist/session-supervisor-utils.js";
import { ownStepIdsExtension } from "../dist/step-ids.js";
import { unreportedStepsExtension } from "../dist/unreported-steps.js";
import { openDriver } from "./fixtures/unfinished-threads.mts";

/**
 * A result must stay with the step it is of, also when the model gives several steps one ID or none:
 * while they run, in the saved thread, and in what the model reads.
 */
const LAUNCH = { timeout: 60_000 };
type App = ReturnType<typeof openDriver>;

const call = (id: string, command: string) => ({
  type: "toolCall" as const,
  id,
  name: "bash",
  arguments: { command },
});

const textOf = (output: unknown) =>
  ((output as { content?: { text?: string }[] } | undefined)?.content ?? [])
    .map((part) => part.text ?? "")
    .join("")
    .trim();
/** The end of each command says what its result has to say. */
const commandOf = (input: unknown) => (input as { command: string } | undefined)?.command;

/**
 * Each step as the open thread shows it: by its events alone, joined by their ID as the app does. A
 * second step with the ID of an earlier one takes its row. The events come later than the steps, and
 * those of an earlier run can still come.
 */
function follow({ driver }: App, ref: SessionRef) {
  const steps = new Map<string, string>();
  const over = new Promise<void>((resolve) => {
    driver.subscribe(ref, (event) => {
      if (event.type === "toolStarted") {
        steps.set(event.callId, `${commandOf(event.input)}: runs`);
      } else if (event.type === "toolFinished") {
        const text = `${event.success ? "success" : "error"} ${textOf(event.output)}`;
        steps.set(event.callId, (steps.get(event.callId) ?? "nobody: runs").replace(/runs$/, text));
      } else if (event.type === "runCompleted" && steps.size > 0) resolve();
    });
  });
  return { ids: () => [...steps.keys()], rows: () => [...steps.values()], over };
}

const savedSteps = async ({ driver }: App, ref: SessionRef) =>
  (await driver.getTranscript(ref)).flatMap((item) =>
    item.kind === "tool" ? [`${commandOf(item.input)}: ${item.status} ${textOf(item.output)}`] : [],
  );

/** What the model reads: every step with the result of the same ID behind its reply. */
function toldSteps({ histories }: App, name: string) {
  const told: string[] = [];
  const open = new Map<string, string>();
  for (const message of histories.get(name)!) {
    if (message.role === "assistant") {
      assert.deepEqual([...open.values()], [], "a step without a result");
      for (const part of message.content) {
        if (part.type !== "toolCall") continue;
        assert.ok(part.id && !open.has(part.id), "a step without an ID of its own");
        open.set(part.id, commandOf(part.arguments)!);
      }
    } else if (message.role === "toolResult") {
      const command = open.get(message.toolCallId);
      open.delete(message.toolCallId);
      told.push(`${command}: ${message.isError ? "error" : "success"} ${textOf(message)}`);
    }
  }
  return told;
}

const inFolder = (name: string) => openDriver(mkdtempSync(join(tmpdir(), `pi-${name}-`)));
const failed = "\n\n\nCommand exited with code 3";

for (const [name, expected] of [
  ["ID again", ["echo first: success first", `echo second; exit 3: error second${failed}`]],
  [
    "no ID",
    ["echo first: success first", "echo second: success second", "echo third: success third"],
  ],
] as const) {
  await test(`steps of one run keep their own results: ${name}`, LAUNCH, async () => {
    const app = inFolder("step-ids");
    const ref = await app.create(name);
    const live = follow(app, ref);
    await app.driver.sendUserMessage(ref, { text: name });
    await live.over;
    assert.deepEqual(live.rows(), expected, "while they run");
    assert.deepEqual(await savedSteps(app, ref), expected, "in the open thread");
    assert.deepEqual(toldSteps(app, name), expected, "for the model");
    await app.driver.closeSession(ref);
    assert.deepEqual(await savedSteps(app, ref), expected, "from the file alone");
  });
}

await test("two steps of one reply with one ID: each shows its own end", LAUNCH, async (t) => {
  const app = inFolder("same-id");
  const ref = await app.create("same ID");
  const live = follow(app, ref);
  const sent = app.driver.sendUserMessage(ref, { text: "same ID" });
  t.after(() => app.driver.closeSession(ref));
  const words = (rows: readonly string[]) => rows.map((row) => row.replace(/^.*: /, "").trim());
  while (!existsSync(app.file("same.txt"))) await delay(20);
  while (live.rows().every((row) => row.endsWith("runs"))) await delay(20);
  assert.deepEqual(words(live.rows()), ["success quick", "runs"]);
  assert.deepEqual(words(await savedSteps(app, ref)), ["success quick", "running"]);
  writeFileSync(app.file("go.txt"), "");
  await sent;
  await live.over;
  assert.deepEqual(words(live.rows()), ["success quick", "success slow"]);
  assert.deepEqual(words(await savedSteps(app, ref)), ["success quick", "success slow"]);
});

/** A thread whose step was cut off, or of which only a result is left, both with the ID "command". */
async function olderThread(t: TestContext, only: "the step" | "a result") {
  const app = inFolder("older");
  const ref = await app.create("finished");
  await app.driver.sendUserMessage(ref, { text: "finished" });
  const file = (await app.driver.getSessionFilePath(ref))!;
  await app.driver.closeSession(ref);
  const manager = SessionManager.open(file);
  const [answer] = manager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
    );
  const { id } = manager.getEntry(manager.appendMessage(cutOff(answer!)))!;
  if (only === "a result") {
    manager.appendMessage(resultOf("command", "its end"));
    const lines = readFileSync(file, "utf8").split("\n");
    writeFileSync(file, lines.filter((line) => !line.includes(`"id":"${id}"`)).join("\n"));
  }
  t.after(() => app.driver.closeSession(ref));
  return { app, ref };
}
const cutOff = (answer: object) =>
  ({
    ...answer,
    content: [call("command", "echo cut off")],
    stopReason: "toolUse",
  }) as Parameters<SessionManager["appendMessage"]>[0];
const resultOf = (toolCallId: string, text: string) => ({
  role: "toolResult" as const,
  toolCallId,
  toolName: "bash",
  content: [{ type: "text" as const, text }],
  isError: false,
  timestamp: 1,
});

for (const [only, before] of [
  ["the step", /^echo cut off: error No result was saved/],
  ["a result", /^undefined: success its end$/],
] as const) {
  await test(`a new step takes no row of an older one with its ID: ${only}`, LAUNCH, async (t) => {
    const { app, ref } = await olderThread(t, only);
    await app.driver.openSession(ref);
    const [older] = await savedSteps(app, ref);
    assert.match(older!, before);
    const used = (await app.driver.getTranscript(ref)).flatMap((item) =>
      item.kind === "tool" ? [item.callId] : [],
    );
    assert.deepEqual(used, ["command"]);
    const live = follow(app, ref);
    await app.driver.sendUserMessage(ref, { text: "command again" });
    await live.over;
    assert.deepEqual(live.rows(), ["echo later: success later"]);
    assert.ok(!live.ids().includes("command"), "it would be shown in the older row");
    assert.deepEqual(await savedSteps(app, ref), [older, "echo later: success later"]);
  });
}

type Ask = (
  event: object,
  context: object,
) => { message: { content: { id: string }[] } } | undefined;
/** The IDs of a reply once Pi has asked about it, or undefined if it stays as it is. */
async function idsFor(manager: SessionManager, ids: readonly string[]) {
  let ask: Ask | undefined;
  await ownStepIdsExtension({
    on: (type: string, handler: Ask) => {
      assert.equal(type, "message_end");
      ask = handler;
    },
  } as unknown as Parameters<typeof ownStepIdsExtension>[0]);
  const content = [{ type: "text", text: "Now" }, ...ids.map((id) => call(id, "true"))];
  const answer = ask!({ message: { role: "assistant", content } }, { sessionManager: manager });
  return answer?.message.content.slice(1).map(({ id }) => id);
}

/** What the model is asked with, once each step without a saved result has the words for it. */
async function withResults(manager: SessionManager, model?: object) {
  type Told = { messages: { role: string }[] };
  let ask: ((event: object, context: object) => Told) | undefined;
  await unreportedStepsExtension({
    on: (_: string, handler: typeof ask) => (ask = handler),
  } as unknown as Parameters<typeof unreportedStepsExtension>[0]);
  return ask!(manager.buildSessionContext(), { sessionManager: manager, model }).messages;
}

type Saved = Parameters<SessionManager["appendMessage"]>[0];

/** What each service gets from Pi for the steps of a thread: the ID of each call and of each result. */
const SERVICES = {
  // Pi cuts at 64 signs here, as for Anthropic and Bedrock.
  "the Responses API": {
    api: "openai-responses",
    send: (model: object, messages: object[]) =>
      convertResponsesMessages(
        model as Parameters<typeof convertResponsesMessages>[0],
        { messages } as unknown as Parameters<typeof convertResponsesMessages>[1],
        new Set(["openai"]),
      ).flatMap((item) =>
        item.type === "function_call"
          ? [[item.call_id, commandOf(JSON.parse(item.arguments))]]
          : item.type === "function_call_output"
            ? [[item.call_id, item.output]]
            : [],
      ),
  },
  // And at 40 here.
  "OpenAI's older API": {
    api: "openai-completions",
    send: (model: object, messages: object[]) =>
      convertMessages(
        model as Parameters<typeof convertMessages>[0],
        { messages } as unknown as Parameters<typeof convertMessages>[1],
        {} as Parameters<typeof convertMessages>[2],
      ).flatMap((item) =>
        item.role === "assistant"
          ? (item.tool_calls ?? []).map((step) => [
              step.id,
              commandOf(
                JSON.parse((step as { function: { arguments: string } }).function.arguments),
              ),
            ])
          : item.role === "tool"
            ? [[item.tool_call_id, item.content]]
            : [],
      ),
  },
} as const;

/** Of Mahoraga's own tools, and of a longer name that a person's server can have. */
const SCREEN = "functions.mcp__mahoraga_screen__get_window_state";
const LONG = "functions.mcp__design_library__export_every_selected_component_as_image";

for (const [service, { api, send }] of Object.entries(SERVICES)) {
  const other = { api: "fixture", provider: "other", model: "kimi" };
  const now = { api, provider: "openai", model: "gpt" };
  // What a reply was made with, and the IDs of its steps.
  const threads: Record<string, [made: object, ids: string[]][]> = {
    "one ID in a reply of another model and in one of this": [
      [other, ["functions.bash:0"]],
      [now, ["functions.bash:0"]],
    ],
    "one ID in two replies of this model": [
      [now, ["call_0"]],
      [now, ["call_0", "call_1"]],
    ],
    "one ID twice in one reply": [[now, ["call_0", "call_0", "call_1"]]],
    "long IDs that differ only at their end": [[other, [`${LONG}:0`, `${LONG}:1`]]],
    "two looks at the screen": [[other, [`${SCREEN}:0`, `${SCREEN}:1`]]],
    "long IDs of two replies": [
      [other, [`${LONG}_1767225600000_1`]],
      [other, [`${LONG}_1767225600000_2`]],
    ],
  };
  for (const [name, replies] of Object.entries(threads)) {
    await test(`each step goes to ${service} with its own result: ${name}`, async () => {
      const manager = SessionManager.inMemory();
      const commands: string[] = [];
      manager.appendMessage({ role: "user", content: "Go on", timestamp: 1 });
      for (const [made, ids] of replies) {
        const own = ids.map((id) => [id, `step ${commands.push(id)}`] as const);
        manager.appendMessage({
          ...cutOff({ role: "assistant", ...made, timestamp: commands.length }),
          content: own.map(([id, command]) => call(id, command)),
        } as Saved);
        for (const [id, command] of own) manager.appendMessage(resultOf(id, command));
      }
      const model = { ...now, id: now.model, input: ["text"] };
      const asked = await withResults(manager, model);
      const sent = send(model, asked);
      // The call and its result name the same step, and no other has that ID.
      const steps = new Map<unknown, unknown[]>();
      for (const [id, command] of sent) steps.set(id, [...(steps.get(id) ?? []), command]);
      assert.deepEqual(
        [...steps.values()],
        commands.map((_, at) => [`step ${at + 1}`, `step ${at + 1}`]),
      );
      assert.deepEqual(send(model, await withResults(manager, model)), sent, "the next time too");
    });
  }
}

await test("an ID that no service has to cut, and that no other step has, goes out as it is", async () => {
  const manager = SessionManager.inMemory();
  const made = { api: "fixture", provider: "fixture", model: "kimi" };
  manager.appendMessage({ role: "user", content: "Go on", timestamp: 1 });
  manager.appendMessage({
    ...cutOff({ role: "assistant", ...made, timestamp: 1 }),
    content: [call("functions.bash:0", "one"), call(`${LONG}:1`, "two")],
  } as Saved);
  const idsSent = async (model: object) =>
    (await withResults(manager, model)).flatMap((message) =>
      "toolCallId" in message ? [message.toolCallId] : [],
    );
  // A model can depend on the form of its own IDs.
  assert.deepEqual(await idsSent({ ...made, id: made.model }), ["functions.bash:0", `${LONG}:1`]);
  const [short, cut] = await idsSent({ ...made, id: "another" });
  assert.equal(short, "functions.bash:0");
  assert.match(cut as string, /^[a-z0-9]{9}$/);
});

await test("only an ID that is missing or taken changes, and it keeps its form", async () => {
  const manager = SessionManager.inMemory();
  const base = { role: "assistant", api: "fixture", provider: "fixture", model: "fixture" };
  const first = manager.appendMessage({ role: "user", content: "Go on", timestamp: 1 });
  const steps = ["call_0", "functions.bash:9", "a1B2c3D49", "0"];
  for (const id of steps) {
    manager.appendMessage({
      ...cutOff({ ...base, timestamp: 1 }),
      content: [call(id, "true")],
    } as Parameters<SessionManager["appendMessage"]>[0]);
  }
  // Also what is only on another branch, and a result whose step is lost.
  manager.branch(first);
  manager.appendMessage(resultOf("call_1", "its end"));

  assert.equal(await idsFor(manager, ["toolu_01", "call_7"]), undefined);
  assert.equal(await idsFor(manager, []), undefined);
  assert.deepEqual(await idsFor(manager, ["call_0", "call_0", "call_7", "functions.bash:9"]), [
    ...["call_2", "call_3", "call_7", "functions.bash:10"],
  ]);
  const made = (await idsFor(manager, ["", "", "a1B2c3D49", "0", "new", "new"]))!;
  assert.equal(new Set([...made, ...steps]).size, made.length + steps.length);
  assert.equal(made[4], "new");
  for (const id of made.filter((_, at) => at !== 4)) assert.match(id, /^[a-z0-9]{9}$/);
});

/** Pi keeps `call|item` for the Responses API, which finds a step and its result by the call alone. */
await test("of an ID in two parts, the first is the one that must be free", async () => {
  const manager = SessionManager.inMemory();
  const base = { role: "assistant", api: "fixture", provider: "fixture", model: "fixture" };
  manager.appendMessage({ role: "user", content: "Go on", timestamp: 1 });
  manager.appendMessage({
    ...cutOff({ ...base, timestamp: 1 }),
    content: [call("call_0|fc_0", "true")],
  } as Parameters<SessionManager["appendMessage"]>[0]);

  assert.equal(await idsFor(manager, ["call_7|fc_7", "call_8|fc_8"]), undefined);
  assert.deepEqual(await idsFor(manager, ["call_0|fc_0"]), ["call_1|fc_1"], "in a later reply");
  assert.deepEqual(
    await idsFor(manager, ["call_5|fc_a", "call_5|fc_b", "call_0"]),
    ["call_5|fc_a", "call_6|fc_b", "call_1"],
    "in one reply",
  );
  const [made] = (await idsFor(manager, ["|fc_9"]))!;
  assert.match(made!, /^[a-z0-9]{9}\|fc_9$/);

  // As Pi sends them: each result with the call of its own step.
  const ids = (await idsFor(manager, ["call_0|fc_0", "call_5|fc_a", "call_5|fc_b"]))!;
  const model = { ...base, id: "fixture", api: "openai-responses", input: ["text"] };
  const reply = { ...cutOff({ ...base, ...model, timestamp: 1 }), model: "fixture" };
  const messages = [
    ...manager.buildSessionContext().messages,
    resultOf("call_0|fc_0", "first"),
    { ...reply, content: ids.map((id) => call(id, "true")) },
    ...ids.map((id) => resultOf(id, id)),
  ];
  const sent = convertResponsesMessages(
    model as unknown as Parameters<typeof convertResponsesMessages>[0],
    { messages } as Parameters<typeof convertResponsesMessages>[1],
    new Set(["fixture"]),
  ).flatMap((item) => ("call_id" in item && item.call_id ? [`${item.type} ${item.call_id}`] : []));
  const steps = ["call_1", "call_5", "call_6"];
  assert.deepEqual(sent, [
    ...["function_call call_0", "function_call_output call_0"],
    ...steps.map((step) => `function_call ${step}`),
    ...steps.map((step) => `function_call_output ${step}`),
  ]);
});

for (const [name, saved] of [
  ["null", { content: null }],
  ["missing", {}],
] as const) {
  await test(`a saved reply without content counts as one without steps: ${name}`, async () => {
    const manager = SessionManager.inMemory();
    const base = { role: "assistant", api: "fixture", provider: "fixture", model: "fixture" };
    manager.appendMessage({ role: "user", content: "Go on", timestamp: 1 });
    for (const content of [saved, { content: [call("call_0", "true")] }]) {
      const reply = { ...base, stopReason: "toolUse", timestamp: 1, ...content };
      manager.appendMessage(reply as Parameters<SessionManager["appendMessage"]>[0]);
    }
    assert.deepEqual(await idsFor(manager, ["call_0"]), ["call_1"]);
    const told = await withResults(manager);
    assert.deepEqual(
      told.map(({ role }) => role),
      ["user", "assistant", "assistant", "toolResult"],
    );
  });
}

await test("in an older thread, steps with one ID have rows of their own", () => {
  const rows = transcriptFromMessages([
    { role: "assistant", content: [call("x", "one")] },
    resultOf("x", "first"),
    { role: "assistant", content: [call("x", "two"), call("y", "three")] },
    resultOf("x", "second"),
    resultOf("x", "of nobody"),
  ]);
  // The window finds a row, what is unfolded and the pictures by these.
  for (const key of ["id", "callId"] as const) {
    assert.deepEqual(
      rows.map((row) => (row.kind === "tool" ? row[key] : row.kind)),
      ["x", "x#2", "y", "x#3"],
    );
  }
});

/** An older thread in which one ID was used in three replies, each with a script of its own. */
function usedAgain() {
  const manager = SessionManager.inMemory();
  const base = { role: "assistant", api: "fixture", provider: "fixture", model: "fixture" };
  const ends = ["first", "second", "third"].map((name) => {
    manager.appendMessage({ role: "user", content: name, timestamp: 1 });
    manager.appendMessage({
      ...cutOff({ ...base, timestamp: 1 }),
      content: [call("x", name)],
    } as Saved);
    return manager.appendMessage({
      ...resultOf("x", name),
      nestedCalls: { complete: true, calls: [{ id: "x/1", name: "read", status: "ok" }] },
    } as Saved);
  });
  const rows = () =>
    transcriptFromSession(manager).flatMap((row) => (row.kind === "tool" ? [row] : []));
  return {
    manager,
    ends,
    rows,
    step: (name: string) => rows().find((row) => commandOf(row.input) === name),
  };
}

await test("in an older thread, a row is known by an ID that only its step has", () => {
  const { rows } = usedAgain();
  assert.equal(new Set(rows().map(({ callId }) => callId)).size, 6);
  const steps = rows().filter(({ parentCallId }) => !parentCallId);
  // What a script did stays with that script.
  assert.deepEqual(
    rows().flatMap(({ parentCallId }) => parentCallId ?? []),
    steps.map(({ callId }) => callId),
  );
  for (const { id, callId } of rows()) assert.equal(id, callId);
});

await test("in an older thread, a row's ID never becomes that of another step", () => {
  const { manager, ends, step } = usedAgain();
  const before = ["first", "second", "third"].map((name) => step(name)!.id);
  manager.branch(ends[1]!);
  assert.deepEqual([step("first")!.id, step("second")!.id], before.slice(0, 2), "another branch");
  manager.branch(ends[2]!);
  const kept = manager.getBranch().find(({ parentId }) => parentId === ends[1])!;
  manager.appendCompaction("What came before", kept.id, 1);
  assert.equal(step("second"), undefined, "summarized");
  assert.equal(step("third")!.id, before[2], "after a summary");
});

await test("in an older thread, a step that has no ID gets its result", () => {
  const rows = transcriptFromMessages([
    { role: "assistant", content: [call("", "one")] },
    resultOf("", "first"),
  ]);
  assert.deepEqual(
    rows.map(
      (row) => row.kind === "tool" && [commandOf(row.input), row.status, textOf(row.output)],
    ),
    [["one", "success", "first"]],
  );
});

await test("in an older damaged thread, two steps of one reply with one ID keep their results", () => {
  const manager = SessionManager.create(mkdtempSync(join(tmpdir(), "pi-twice-")), tmpdir());
  const base = { role: "assistant", api: "fixture", provider: "fixture", model: "fixture" };
  const lost = manager.appendMessage({ role: "user", content: "Lost", timestamp: 1 });
  manager.appendMessage({
    ...cutOff({ ...base, timestamp: 1 }),
    content: [call("x", "one"), call("x", "two"), call("y", "three")],
  } as Parameters<SessionManager["appendMessage"]>[0]);
  for (const [id, text] of [
    ["x", "first"],
    ["x", "second"],
    ["y", "third"],
  ] as const) {
    manager.appendMessage(resultOf(id, text));
  }
  const file = manager.getSessionFile()!;
  const lines = readFileSync(file, "utf8").split("\n");
  writeFileSync(file, lines.filter((line) => !line.includes(`"id":"${lost}"`)).join("\n"));
  const { messages } = viewSession(file).buildSessionContext();
  assert.deepEqual(
    messages.map((message) => (message.role === "toolResult" ? textOf(message) : message.role)),
    ["custom", "assistant", "first", "second", "third"],
  );
});

await test("behind something that is lost, a result is of no step before it", () => {
  // The model gave the step after the gap the ID of the one before it.
  const folder = mkdtempSync(join(tmpdir(), "pi-gap-"));
  const manager = SessionManager.create(folder, folder);
  const base = { api: "fixture", provider: "fixture", model: "fixture", timestamp: 1 };
  manager.appendMessage({ role: "user", content: "Clean up", timestamp: 1 });
  manager.appendMessage(cutOff({ role: "assistant", ...base }));
  const lost = [
    manager.appendMessage({ role: "user", content: "Look first", timestamp: 1 }),
    manager.appendMessage(cutOff({ role: "assistant", ...base })),
  ];
  manager.appendMessage(resultOf("command", "file.txt"));
  const file = manager.getSessionFile()!;
  const whole = readFileSync(file, "utf8").split("\n");
  for (const cut of ["gone", "half"] as const) {
    const lines = whole.flatMap((line) =>
      lost.some((id) => line.includes(`"id":"${id}"`))
        ? cut === "gone"
          ? []
          : [line.slice(0, 150)]
        : [line],
    );
    writeFileSync(file, lines.join("\n"));
    const rows = transcriptFromSession(viewSession(file));
    assert.deepEqual(
      rows.flatMap((row) =>
        row.kind === "tool" ? [`${commandOf(row.input)}: ${textOf(row.output).slice(0, 19)}`] : [],
      ),
      ["echo cut off: No result was saved", "undefined: file.txt"],
      cut,
    );
  }
});

for (const ids of [
  ["step", "step/1"],
  ["step/1", "step"],
  ["step", "step/2/3"],
]) {
  await test(`a model step cannot take a script step's ID: ${ids.join(", ")}`, async () => {
    const own = (await idsFor(SessionManager.inMemory(), ids)) ?? ids;
    assert.equal(own[ids.indexOf("step")], "step");
    assert.doesNotMatch(own[1 - ids.indexOf("step")]!, /^step\//);
  });
}

await test("a later reply leaves room for children of earlier steps, including other branches", async () => {
  const manager = SessionManager.inMemory();
  const first = manager.appendMessage({ role: "user", content: "Start", timestamp: 1 });
  manager.appendMessage(resultOf("script", "finished"));
  manager.appendMessage(resultOf("call|item", "finished"));
  manager.appendMessage(resultOf("earlier/1", "finished"));
  manager.branch(first);
  const unchanged = ["unrelated/1", "script/0", "script/01", "script/text", "script/1x", "call/1"];
  assert.equal(await idsFor(manager, unchanged), undefined);
  const ids = ["script/1", "script/1/2", "call|item/1", "earlier"];
  const own = (await idsFor(manager, ids)) ?? ids;
  assert.equal(new Set(own).size, ids.length);
  for (const id of own) assert.doesNotMatch(id, /^(?:script\/|call\|item\/|earlier$)/);
});

await test("a replacement ID cannot take a nested step's place either", async () => {
  const ids = ["step-0", "step-0", "step-1/1", "step-1/2"];
  const own = (await idsFor(SessionManager.inMemory(), ids)) ?? ids;
  assert.equal(new Set(own).size, ids.length);
  assert.equal(own[0], "step-0");
  assert.deepEqual(own.slice(2), ids.slice(2));
  assert.equal(own[1], "step-2", "keep counting in the provider's format");
});

await test("counting on from zero cannot create the first inner step", async () => {
  const ids = ["script/0", "script/0", "script"];
  const own = (await idsFor(SessionManager.inMemory(), ids)) ?? ids;
  assert.equal(own[0], "script/0");
  assert.equal(own[2], "script");
  assert.doesNotMatch(own[1]!, /^script\//);
});
