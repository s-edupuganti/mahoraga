import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  STOPPED_ANSWER,
  type SessionDriverEvent,
  type SessionTranscriptItem,
} from "@pi-gui/session-driver";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { transcriptFromMessages } from "../dist/session-supervisor-utils.js";
import { markEndedAfterStop } from "../dist/stopped-answer.js";
import { StepEnds } from "../dist/untold-ends.js";

const LINE = "stopped here";

/** What a person sees below their first message, one word or two for each row. */
const rowsOf = (items: readonly SessionTranscriptItem[]) =>
  items.slice(1).map((item) => {
    if (item.kind === "tool") return `${item.toolName} ${item.status}`;
    if (item.kind === "custom") return item.customType === STOPPED_ANSWER ? LINE : item.customType;
    return item.kind === "message" ? item.text : item.kind;
  });

type Reply =
  | { readonly text: string; readonly ends?: boolean }
  | {
      readonly tool: string;
      /** A second step in the same reply. */
      readonly and?: string;
      readonly args?: object;
      readonly ends?: boolean;
    }
  | "nothing"
  | "an error"
  /** Pi does not ask again after this one. */
  | "a refusal";

/** Pi as it is, with a model on this computer that gives these replies, one for each request. */
async function setUp(t: TestContext, replies: readonly Reply[], extension?: ExtensionFactory) {
  let asked = 0;
  const answer = (response: ServerResponse) => {
    const reply = replies[asked++] ?? "nothing";
    if (reply === "nothing") return;
    if (reply === "an error" || reply === "a refusal") {
      const [status, message] = reply === "an error" ? [503, "Overloaded"] : [401, "Wrong key"];
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const part = (delta: object, finish_reason: string | null = null) =>
      response.write(
        `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", model: "scripted", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    if ("text" in reply) part({ role: "assistant", content: reply.text });
    else {
      const names = [reply.tool, ...(reply.and ? [reply.and] : [])];
      part({
        role: "assistant",
        tool_calls: names.map((name, index) => ({
          index,
          id: index ? `step-${asked}-${index}` : `step-${asked}`,
          type: "function",
          function: { name, arguments: JSON.stringify(reply.args ?? {}) },
        })),
      });
    }
    if (reply.ends === false) return;
    part({}, "text" in reply ? "stop" : "tool_calls");
    response.end("data: [DONE]\n\n");
  };
  const server = createServer((request, response) => {
    request.resume().on("end", () => answer(response));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const root = await mkdtemp(join(tmpdir(), "pi-gui-stopped-answer-"));
  const [agentDir, cwd] = [join(root, "agent"), join(root, "workspace")];
  await mkdir(agentDir);
  await mkdir(cwd);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const save = (name: string, value: object) =>
    writeFile(join(agentDir, name), JSON.stringify(value));
  await save("auth.json", {});
  await save("settings.json", {
    packages: [],
    compaction: { enabled: false },
    cacheWarming: "off",
    defaultTools: ["+codemode"],
    // Long enough to be stopped in between, however busy the computer is.
    retry: { enabled: true, maxRetries: 3, baseDelayMs: 600_000 },
  });
  await save("models.json", {
    providers: {
      "stopped-test": {
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        apiKey: "unused",
        api: "openai-completions",
        models: [{ id: "scripted" }],
      },
    },
  });
  const open = () =>
    new PiSdkDriver({
      agentDir,
      catalogFilePath: join(root, "catalogs.json"),
      createAgentSessionRuntimeImpl: (options) =>
        createAgentSessionRuntimeWithNpmFallback({
          ...options,
          resourceLoaderOptions: {
            ...options.resourceLoaderOptions,
            extensionFactories: [
              ...(options.resourceLoaderOptions?.extensionFactories ?? []),
              ...(extension ? [extension] : []),
            ],
          },
        }),
    });
  const driver = open();
  const { ref } = await driver.createSession(
    { workspaceId: "stopped-workspace", path: cwd },
    { initialModel: { provider: "stopped-test", modelId: "scripted" } },
  );
  const events: SessionDriverEvent[] = [];
  const unsubscribe = driver.subscribe(ref, (event) => void events.push(event));
  t.after(async () => {
    unsubscribe();
    await driver.closeSession(ref);
    server.closeAllConnections();
    server.close();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  return {
    asked: () => asked,
    events,
    send: (text: string) => driver.sendUserMessage(ref, { text }),
    stop: () => driver.cancelCurrentRun(ref),
    shown: () => driver.getTranscript(ref),
    /** What another start of the app reads from the file. */
    afterRestart: () => open().getTranscript(ref),
    file: async () => readFile((await driver.getSessionFilePath(ref))!, "utf8"),
  };
}
type Thread = Awaited<ReturnType<typeof setUp>>;

async function until(isSo: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 20_000;
  while (!(await isSo())) {
    assert.ok(Date.now() < deadline, "it never happened");
    await delay(5);
  }
}

const has = (type: SessionDriverEvent["type"]) => (thread: Thread) =>
  until(() => thread.events.some((event) => event.type === type));
const isAsked = (times: number) => (thread: Thread) => until(() => thread.asked() === times);

/** Steps that a test can hold, and what each does when it is stopped. */
let begun = new Set<string>();
let holdsIn: string | undefined;
let goOn = () => {};
let letGo = () => {};
const steps: ExtensionFactory = (pi) => {
  const step = (name: string, work: (signal: AbortSignal | undefined) => Promise<void>) =>
    pi.registerTool({
      name,
      label: name,
      description: name,
      parameters: { type: "object", properties: {} } as never,
      execute: async (_id, _input, signal) => {
        begun.add(name);
        await work(signal);
        return { content: [{ type: "text", text: "done" }], details: undefined };
      },
    });
  const stopped = (signal: AbortSignal | undefined) =>
    new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
  step("quick", async () => undefined);
  step("wrong", async () => {
    throw new Error("It went wrong by itself");
  });
  step("waits", async (signal) => {
    await stopped(signal);
    throw new Error("The step was stopped");
  });
  step("cut", async (signal) => {
    await stopped(signal);
    throw new Error(ABORTED);
  });
  step("finishes", stopped);
  step("fine", async () => undefined);
  step("deaf", () => new Promise<void>((resolve) => (goOn = resolve)));
  // Gives up its own step before the person stops anything.
  pi.registerTool({
    name: "gives_up",
    label: "gives_up",
    description: "gives_up",
    parameters: { type: "object", properties: {} } as never,
    execute: async (_id, _input, signal, _onUpdate, context) => {
      const { result } = await context.executeTool("quick", {}, { signal: AbortSignal.abort() });
      begun.add("gives_up");
      await stopped(signal);
      return { content: result.content, details: undefined };
    },
  });
  // Gives up its own step too, and does not listen to the Stop.
  pi.registerTool({
    name: "lingers",
    label: "lingers",
    description: "lingers",
    parameters: { type: "object", properties: {} } as never,
    execute: async (_id, _input, _signal, _onUpdate, context) => {
      await context.executeTool("quick", {}, { signal: AbortSignal.abort() });
      begun.add("lingers");
      await new Promise<void>((resolve) => (letGo = resolve));
      return { content: [{ type: "text", text: "done" }], details: undefined };
    },
  });
  pi.registerTool({
    name: "outer",
    label: "outer",
    description: "outer",
    parameters: { type: "object", properties: {} } as never,
    execute: async (_id, _input, signal, _onUpdate, context) => {
      const { result } = await context.executeTool("quick", {}, signal ? { signal } : {});
      return { content: result.content, details: undefined };
    },
  });
  // Whatever Pi does before it asks the model, and after the answer.
  for (const moment of ["input", "before_agent_start", "agent_before_settle"] as const)
    (pi.on as (event: string, handler: () => Promise<void>) => void)(moment, async () => {
      if (holdsIn !== moment) return;
      holdsIn = undefined;
      begun.add(moment);
      await new Promise<void>((resolve) => (goOn = resolve));
    });
};
const stepBegan = (name: string) => () => until(() => begun.has(name));

for (const [name, { replies, begins, shows }] of Object.entries({
  "in the middle of it": {
    replies: [{ text: "Half of", ends: false }],
    begins: has("assistantDelta"),
    shows: ["Half of", LINE],
  },
  "before its first word": { replies: ["nothing"], begins: isAsked(1), shows: [LINE] },
  "after a step": {
    replies: [{ tool: "quick" }, "nothing"],
    begins: isAsked(2),
    shows: ["quick success", LINE],
  },
  "after a step that had failed by itself": {
    replies: [{ tool: "wrong" }, "nothing"],
    begins: isAsked(2),
    shows: ["wrong error", LINE],
  },
  "during a step, which tells it itself": {
    replies: [{ tool: "waits" }],
    begins: stepBegan("waits"),
    shows: ["waits error"],
  },
  "during a step that still ends well": {
    replies: [{ tool: "finishes" }],
    begins: stepBegan("finishes"),
    shows: ["finishes success", LINE],
  },
  "while it writes down a step, which never runs": {
    replies: [{ tool: "quick", ends: false }],
    begins: async (thread: Thread) => {
      await isAsked(1)(thread);
      await until(() => thread.events.some(({ type }) => type === "sessionUpdated"));
      await delay(200);
    },
    shows: [LINE],
  },
  "while Pi waits to ask again after an error": {
    replies: ["an error"],
    // Pi notes this when it begins to wait.
    begins: (thread: Thread) => until(async () => (await thread.file()).includes("context_edit")),
    shows: [LINE],
  },
} satisfies Record<
  string,
  {
    readonly replies: readonly Reply[];
    readonly begins: (thread: Thread) => Promise<void>;
    readonly shows: readonly string[];
  }
>)) {
  await test(`an answer that was stopped ${name}`, async (t) => {
    begun = new Set();
    const thread = await setUp(t, [...replies, { text: "Another answer" }], steps);
    const sent = thread.send("Begin");
    await begins(thread);
    await thread.stop();
    await sent;

    const live = await thread.shown();
    assert.deepEqual(rowsOf(live), shows);
    const lineOf = (items: readonly SessionTranscriptItem[]) =>
      items.find((item) => item.kind === "custom");
    // The open thread hears of the same row that a start of the app reads.
    const told = () =>
      thread.events.flatMap((event) =>
        event.type === "transcriptItemAppended" ? [event.item] : [],
      );
    const line = shows.includes(LINE) ? [lineOf(live)] : [];
    await until(() => told().length === line.length);
    const again = await thread.afterRestart();
    assert.deepEqual(rowsOf(again), shows);
    assert.deepEqual(lineOf(again), lineOf(live));

    await thread.send("Go on");
    const goesOn = [...shows, "Go on", "Another answer"];
    assert.deepEqual(rowsOf(await thread.shown()), goesOn);
    assert.deepEqual(rowsOf(await thread.afterRestart()), goesOn);
    await has("runCompleted")(thread);
    assert.deepEqual(told(), line);
  });
}

for (const [moment, replies, shows] of [
  ["input", [], [LINE]],
  ["before_agent_start", [], [LINE]],
  // The answer is all there.
  ["agent_before_settle", [{ text: "All of it" }], ["All of it"]],
  // One line under a message is enough, and the Stop came last.
  ["agent_before_settle", ["a refusal"], [LINE]],
] as const) {
  await test(`a Stop while an extension is asked at ${moment}, after ${replies.length ? JSON.stringify(replies) : "nothing"}`, async (t) => {
    begun = new Set();
    const thread = await setUp(t, replies, steps);
    holdsIn = moment;
    const sent = thread.send("Begin");
    await until(() => begun.has(moment));
    const stopped = thread.stop();
    goOn();
    await Promise.all([sent, stopped]);
    assert.deepEqual(rowsOf(await thread.shown()), shows);
    assert.deepEqual(rowsOf(await thread.afterRestart()), shows);
  });
}

/** What Pi says of a step that never began, and some tools of one that did. */
const ABORTED = "Operation aborted";
const NOT_RUN = "It was not run, because nobody answered before the Stop.";
/** Asks before `quick`, and puts its own words in the result if a Stop ends the question. */
const asksFirst: ExtensionFactory = async (pi) => {
  const unanswered = new Set<string>();
  await steps(pi);
  pi.on("tool_call", async ({ toolCallId, toolName }, { signal }) => {
    if (toolName === "wrong") return { block: true, reason: "The person said no" };
    if (toolName !== "quick") return undefined;
    begun.add("question");
    await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    unanswered.add(toolCallId);
    return { block: true, reason: NOT_RUN };
  });
  pi.on("message_end", ({ message }) =>
    message.role === "toolResult" && unanswered.delete(message.toolCallId)
      ? { message: { ...message, content: [{ type: "text", text: NOT_RUN }] } }
      : undefined,
  );
};

const script = (code: string) => ({ tool: "codemode", args: { code } });
const wordsOf = (output: unknown) =>
  (output as { content?: { text?: string }[] } | undefined)?.content?.[0]?.text;

for (const [what, reply, begins, says] of [
  ["at its question", { tool: "quick" }, "question", [NOT_RUN]],
  [
    "at its question, with one behind it",
    { tool: "quick", and: "finishes" },
    "question",
    [NOT_RUN, "Operation aborted"],
  ],
  [
    "at its question, after a no to the one before",
    { tool: "wrong", and: "quick" },
    "question",
    ["The person said no", NOT_RUN],
  ],
  ["while it ran", { tool: "waits" }, "waits", ["The step was stopped"]],
] as const) {
  await test(`a step that was stopped ${what} is told once, in the words that are saved`, async (t) => {
    begun = new Set();
    const thread = await setUp(t, [reply, { text: "Another answer" }], asksFirst);
    const sent = thread.send("Begin");
    await stepBegan(begins)();
    await thread.stop();
    await sent;
    // Whatever is told of the stopped run is told before this.
    await thread.send("Go on");
    await has("runCompleted")(thread);
    const saved = (await thread.afterRestart()).flatMap((item) =>
      item.kind === "tool" ? [[item.callId, item.status, item.output]] : [],
    );
    const told = thread.events.flatMap((event) =>
      event.type === "toolFinished"
        ? [[event.callId, event.success ? "success" : "error", event.output]]
        : [],
    );
    assert.deepEqual(told, saved);
    assert.deepEqual(
      told.map(([, , output]) => wordsOf(output)),
      says,
    );
  });
}

for (const [what, reply, stops, ends] of [
  ["a no", { tool: "wrong", and: "deaf" }, false, [["step-1", "The person said no"]]],
  [
    "a Stop while it ran",
    { tool: "waits", and: "deaf" },
    true,
    [["step-1", "The step was stopped"]],
  ],
  [
    "a Stop while it ran in a script, in the words of one that never began",
    { ...script("await tools.cut({})"), and: "deaf" },
    true,
    [
      ["step-1/1", ABORTED],
      ["step-1", undefined],
    ],
  ],
] as const) {
  await test(`a step that ended with ${what} is told while another one of the reply still runs`, async (t) => {
    begun = new Set();
    const thread = await setUp(t, [reply, { text: "All of it" }], asksFirst);
    const sent = thread.send("Begin");
    await stepBegan("deaf")();
    if ("args" in reply) await stepBegan("cut")();
    const stopped = stops ? thread.stop() : undefined;
    const ended = () =>
      thread.events.flatMap((event) =>
        event.type === "toolFinished" ? [[event.callId, wordsOf(event.output)]] : [],
      );
    try {
      await until(() => ended().length >= ends.length);
      for (const [index, [id, words]] of ends.entries()) {
        assert.equal(ended()[index]?.[0], id);
        if (words) assert.equal(ended()[index]?.[1], words);
      }
      assert.equal(ended().length, ends.length);
    } finally {
      goOn();
      await Promise.all([sent, stopped]);
    }
  });
}

const INSIDE = "It was not run, and the message of the outer step says so.";
/** Puts its words for the steps inside another one that never ran where Mahoraga does. */
const saysInside: ExtensionFactory = async (pi) => {
  const unstarted = new Set<string>();
  await asksFirst(pi);
  pi.on("tool_execution_end", ({ toolCallId, durationMs }) => {
    if (durationMs === undefined) unstarted.add(toolCallId);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "toolResult") return undefined;
    const calls = message.nestedCalls?.calls.filter(
      ({ id, error, status }) =>
        unstarted.has(id) && (error === ABORTED || status === "unfinished"),
    );
    if (!calls?.length) return undefined;
    const said = [{ type: "text" as const, text: INSIDE }];
    const nestedOutputs = Object.fromEntries(
      calls.map(({ id }) => [id.slice(message.toolCallId.length + 1), { content: said }]),
    );
    const [part] = message.content;
    const repeats = part?.type === "text" && part.text === ABORTED;
    return {
      message: {
        ...message,
        ...(repeats ? { content: said } : {}),
        details: { ...(message.details as object | undefined), nestedOutputs },
      },
    };
  });
};
const both = "await Promise.all([tools.quick({}), tools.quick({})])";

for (const [what, reply, begins, inner] of [
  ["in a script", script("await tools.quick({})"), "question", [INSIDE]],
  ["in a script, two together", script(both), "question", [INSIDE, INSIDE]],
  [
    "in a script, after a no",
    script("try { await tools.wrong({}) } catch {} await tools.quick({})"),
    "question",
    ["The person said no", INSIDE],
  ],
  ["in a script, while it ran", script("await tools.waits({})"), "waits", ["The step was stopped"]],
  // Its own words for the step in between are those of a step that ended well.
  ["in a step of a script", script("await tools.outer({})"), "question", [undefined, INSIDE]],
  ["in a step that ends well", { tool: "outer" }, "question", [INSIDE]],
  ["in a step that gave it up itself", { tool: "gives_up" }, "gives_up", [INSIDE]],
] as const) {
  for (const says of [true, false])
    await test(`a step ${what} is told once after a Stop, ${says ? "in the words saved with the outer one" : "as Pi tells it if nobody has better words"}`, async (t) => {
      begun = new Set();
      const extension = says ? saysInside : asksFirst;
      const thread = await setUp(t, [reply, { text: "Another answer" }], extension);
      const sent = thread.send("Begin");
      await stepBegan(begins)();
      await thread.stop();
      await sent;
      // Whatever is told of the stopped run is told before this.
      await thread.send("Go on");
      await has("runCompleted")(thread);
      const told = thread.events.flatMap((event) =>
        event.type === "toolFinished" ? [[event.callId, event.success, wordsOf(event.output)]] : [],
      );
      const saved = (await thread.afterRestart()).flatMap((item) =>
        item.kind === "tool"
          ? [[item.callId, item.status === "success", wordsOf(item.output)]]
          : [],
      );
      const byId = (rows: typeof told) =>
        [...rows].sort(([one], [other]) => String(one).localeCompare(String(other)));
      assert.deepEqual(
        byId(told).map(([id]) => id),
        byId(saved).map(([id]) => id),
      );
      // Its own row comes last, when all that it made are over.
      assert.equal(told.at(-1)?.[0], "step-1");
      for (const [index, words] of inner.entries()) {
        const expected = says || words !== INSIDE ? words : ABORTED;
        const [id, , saying] = byId(told)[index + 1] ?? [];
        assert.equal(id, byId(saved)[index + 1]?.[0]);
        if (words === undefined) continue;
        assert.equal(saying, expected);
        assert.equal(byId(saved)[index + 1]?.[2], expected);
      }
      if (reply.tool !== "codemode") assert.deepEqual(byId(told)[0], byId(saved)[0]);
    });
}

await test("a no in a script is told at once, and so is a step that had begun", async (t) => {
  begun = new Set();
  const code = `try { await tools.wrong({}) } catch {} await tools.fine({}); await tools.deaf({})`;
  const thread = await setUp(t, [script(code), { text: "All of it" }], saysInside);
  const sent = thread.send("Begin");
  await stepBegan("deaf")();
  const ended = () =>
    thread.events.flatMap((event) => (event.type === "toolFinished" ? [event.callId] : []));
  try {
    await until(() => ended().length === 2);
    assert.deepEqual(ended(), ["step-1/1", "step-1/2"]);
  } finally {
    goOn();
    await sent;
  }
});

for (const meanwhile of ["the run ends", "the next one is in a step"] as const)
  await test(`a step that ends after its script, when ${meanwhile}, is told at once, as what it is`, async (t) => {
    begun = new Set();
    let release = () => {};
    const replies = [script("await tools.fine({})"), { tool: "deaf" }, { text: "All of it" }];
    const thread = await setUp(t, replies, async (pi) => {
      await steps(pi);
      // Its script is over and saved before this has let go of the step.
      pi.on("tool_call", async ({ toolName }) => {
        if (toolName !== "fine") return undefined;
        begun.add("question");
        await new Promise<void>((resolve) => (release = resolve));
        return { block: true, reason: INSIDE };
      });
      pi.on("message_end", ({ message }) =>
        message.role === "toolResult" && message.toolName === "codemode"
          ? {
              message: {
                ...message,
                details: { nestedOutputs: { 1: { content: [{ type: "text", text: INSIDE }] } } },
              },
            }
          : undefined,
      );
    });
    const ended = () =>
      thread.events.flatMap((event) => (event.type === "toolFinished" ? [event] : []));
    const sent = thread.send("Begin");
    await stepBegan("question")();
    const stopped = thread.stop();
    await until(() => ended().length === 1);
    let next: Promise<unknown> | undefined;
    if (meanwhile === "the next one is in a step") {
      await Promise.all([sent, stopped]);
      next = thread.send("Go on");
      await stepBegan("deaf")();
    }
    release();
    try {
      await until(() => ended().length === 2);
      const [last] = ended().slice(1);
      assert.deepEqual([last?.callId, wordsOf(last?.output)], ["step-1/1", INSIDE]);
      const began = thread.events.find(
        (event) => event.type === "toolStarted" && event.callId === "step-1/1",
      );
      assert.ok(began?.runId);
      assert.equal(last?.runId, began.runId);
      const rows = await thread.afterRestart();
      const saved = rows.find((item) => item.kind === "tool" && item.callId === "step-1/1");
      assert.equal(saved?.kind === "tool" && wordsOf(saved.output), INSIDE);
    } finally {
      goOn();
      await Promise.all([sent, stopped, next]);
    }
  });

for (const late of [true, false])
  await test(`a script waits for a step two levels down, and the one between them ends ${late ? "after" : "before"} the message of the script`, async (t) => {
    begun = new Set();
    const ofPi: string[] = [];
    // The message of the script comes when no step of the reply runs.
    const reply = { ...script("await tools.lingers({})"), ...(late ? {} : { and: "deaf" }) };
    const thread = await setUp(t, [reply, { text: "Another answer" }], async (pi) => {
      pi.on("tool_execution_end", ({ toolCallId }) => void ofPi.push(toolCallId));
      await saysInside(pi);
    });
    const ended = () =>
      thread.events.flatMap((event) =>
        event.type === "toolFinished" ? [[event.callId, wordsOf(event.output)]] : [],
      );
    const ids = () => ended().map(([id]) => id);
    const sent = thread.send("Begin");
    await stepBegan("lingers")();
    if (!late) await stepBegan("deaf")();
    const stopped = thread.stop();
    try {
      await until(() => ofPi.includes("step-1"));
      assert.deepEqual(ofPi, ["step-1/1/1", "step-1"]);
      if (late) {
        await until(() => ids().includes("step-1"));
        assert.deepEqual(ids(), ["step-1/1/1", "step-1"]);
      } else assert.deepEqual(ids(), []);
      letGo();
      await until(() => ofPi.includes("step-1/1"));
      if (!late) goOn();
      await until(() => ids().includes("step-1/1"));
    } finally {
      letGo();
      goOn();
      await Promise.all([sent, stopped]);
    }
    await thread.send("Go on");
    await has("runCompleted")(thread);
    const order = late
      ? ["step-1/1/1", "step-1", "step-1/1"]
      : ["step-1/1/1", "step-1/1", "step-1"];
    const inScript = ended().filter(([id]) => order.includes(String(id)));
    assert.deepEqual(
      inScript.map(([id]) => id),
      order,
    );
    const words = new Map(ended().map(([id, said]) => [id, said]));
    assert.deepEqual([words.get("step-1/1/1"), words.get("step-1/1")], [INSIDE, "done"]);
  });

await test("a step that had begun is told at once, also if one beside it in the script waits", async (t) => {
  begun = new Set();
  const ofPi: string[] = [];
  // The second step of the reply keeps the message of the script from coming.
  const code = "await Promise.all([tools.quick({}), tools.deaf({})])";
  const reply = { ...script(code), and: "lingers" };
  const thread = await setUp(t, [reply, { text: "Another answer" }], async (pi) => {
    pi.on("tool_execution_end", ({ toolCallId }) => void ofPi.push(toolCallId));
    await saysInside(pi);
  });
  const ended = () =>
    thread.events.flatMap((event) =>
      event.type === "toolFinished" ? [[event.callId, wordsOf(event.output)]] : [],
    );
  const sent = thread.send("Begin");
  for (const name of ["question", "deaf", "lingers"]) await stepBegan(name)();
  const stopped = thread.stop();
  try {
    await until(() => ofPi.includes("step-1/1") && ofPi.includes("step-1"));
    assert.deepEqual(ended(), []);
    goOn();
    await until(() => ended().length > 0);
    assert.deepEqual(ended(), [["step-1/2", "done"]]);
  } finally {
    goOn();
    letGo();
    await Promise.all([sent, stopped]);
  }
  await until(() => ended().length === 5);
  assert.deepEqual(ended()[1], ["step-1/1", INSIDE]);
  assert.deepEqual(
    ended().map(([id]) => id),
    ["step-1/2", "step-1/1", "step-1", "step-1-1/1", "step-1-1"],
  );
});

await test("two steps with one ID, one of them inside another one, are both told", () => {
  // At the list itself, because Mahoraga can give such a step another ID before Pi begins it.
  const ends = new StepEnds();
  const signal = AbortSignal.abort();
  const result = { content: [{ type: "text", text: ABORTED }] };
  const inside = (parentToolCallId?: string) => (parentToolCallId ? { parentToolCallId } : {});
  const start = (toolCallId: string, parent?: string) =>
    ends.start(
      { type: "tool_execution_start", toolCallId, toolName: "a", args: {}, ...inside(parent) },
      "run",
    );
  const end = (toolCallId: string, parent?: string) =>
    ends.end(
      {
        type: "tool_execution_end",
        toolCallId,
        toolName: "a",
        result,
        // The inner ones never began.
        ...(parent ? { isError: true } : { isError: false, durationMs: 1 }),
        ...inside(parent),
      },
      "now",
      signal,
      "run",
    );
  const message = (toolCallId: string) =>
    ends
      .message({
        role: "toolResult",
        toolCallId,
        toolName: "a",
        content: [],
        isError: false,
        timestamp: 0,
      })
      .map((told) => [told.toolCallId, told.isError]);
  start("step-1");
  start("step-1/1");
  start("step-1/1", "step-1");
  start("step-1/1/1", "step-1/1");
  assert.deepEqual(
    [end("step-1/1", "step-1"), end("step-1/1/1", "step-1/1"), end("step-1"), end("step-1/1")],
    [[], [], [], []],
  );
  assert.deepEqual(message("step-1"), [
    ["step-1/1", true],
    ["step-1", false],
  ]);
  assert.deepEqual(message("step-1/1"), [
    ["step-1/1/1", true],
    ["step-1/1", false],
  ]);
  assert.deepEqual(ends.over(), []);
});

await test("every step of a script is told before the script, also those that Pi does not list", async (t) => {
  begun = new Set();
  let asks = 0;
  // Pi lists 256.
  const code = "await Promise.all(Array.from({ length: 258 }, () => tools.quick({})))";
  const thread = await setUp(t, [script(code), { text: "Another answer" }], async (pi) => {
    pi.on("tool_call", ({ toolName }) => void (toolName === "quick" && (asks += 1)));
    await saysInside(pi);
  });
  const sent = thread.send("Begin");
  await until(() => asks === 258);
  await thread.stop();
  await sent;
  await thread.send("Go on");
  await has("runCompleted")(thread);
  const ids = (type: "toolStarted" | "toolFinished") =>
    thread.events.flatMap((event) => (event.type === type ? [event.callId] : []));
  assert.equal(ids("toolStarted").length, 259);
  assert.deepEqual(ids("toolFinished").sort(), ids("toolStarted").sort());
  assert.equal(ids("toolFinished").at(-1), "step-1");
});

await test("an app that is just gone leaves nothing that says it was stopped", async (t) => {
  for (const [replies, begins] of [
    [[{ text: "Half of", ends: false }], has("assistantDelta")],
    [["nothing"], isAsked(1)],
    [
      ["an error"],
      (thread: Thread) => until(async () => (await thread.file()).includes("context_edit")),
    ],
  ] as const) {
    const thread = await setUp(t, replies);
    const sent = thread.send("Begin");
    await begins(thread);
    assert.deepEqual(rowsOf(await thread.afterRestart()), []);
    await thread.stop();
    await sent;
  }
});

await test("a Stop says nothing of the failed answer to an earlier message", async (t) => {
  begun = new Set();
  const thread = await setUp(t, ["a refusal"], steps);
  await thread.send("Begin");
  await has("runFailed")(thread);
  assert.deepEqual(rowsOf(await thread.shown()), ["failure"]);
  holdsIn = "input";
  const sent = thread.send("Again");
  await until(() => begun.has("input"));
  const stopped = thread.stop();
  goOn();
  await Promise.all([sent, stopped]);
  const shows = ["failure", "Again", LINE];
  assert.deepEqual(rowsOf(await thread.shown()), shows);
  assert.deepEqual(rowsOf(await thread.afterRestart()), shows);
});

for (const does of ["goes to another thread", "makes the thread shorter"]) {
  await test(`an answer that ends because an extension ${does} is told as a failed run alone`, async (t) => {
    const thread = await setUp(t, [{ text: "Half of", ends: false }], (pi) =>
      pi.registerCommand("leave", {
        description: "leave",
        handler: async (_args, context) => {
          if (does === "makes the thread shorter") context.compact();
          else await context.newSession();
        },
      }),
    );
    const sent = thread.send("Begin").catch(() => undefined);
    await has("assistantDelta")(thread);
    await thread.send("/leave");
    await has("runFailed")(thread);
    await sent;
    assert.ok(!thread.events.some(({ type }) => type === "transcriptItemAppended"));
    assert.deepEqual(rowsOf(await thread.afterRestart()), ["Half of", LINE]);
  });
}

await test("an answer that ended by itself has no such line", async (t) => {
  const thread = await setUp(t, [{ tool: "quick" }, { text: "All of it" }], steps);
  await thread.send("Begin");
  assert.deepEqual(rowsOf(await thread.shown()), ["quick success", "All of it"]);
  // Stop after the end, as when it was pressed a moment too late.
  await thread.stop();
  assert.deepEqual(rowsOf(await thread.shown()), ["quick success", "All of it"]);
  assert.deepEqual(rowsOf(await thread.afterRestart()), ["quick success", "All of it"]);
});

await test("what a saved step and reply say of a Stop", () => {
  const ABORTED = "This operation was aborted";
  const rows = (
    step: { readonly isError?: boolean; readonly inner?: string; readonly afterStop?: boolean },
    stopReason = "aborted",
  ) => {
    const result = {
      role: "toolResult",
      toolCallId: "outer",
      isError: step.isError ?? false,
      content: [],
      ...(step.inner
        ? {
            nestedCalls: {
              calls: [{ id: "outer/1", name: "inner", arguments: {}, status: step.inner }],
            },
          }
        : {}),
    };
    if (step.afterStop) markEndedAfterStop(result);
    const call = { type: "toolCall", id: "outer", name: "screen_do", arguments: {} };
    return rowsOf(
      transcriptFromMessages([
        { role: "user", content: "Begin" },
        { role: "assistant", content: [call], stopReason: "toolUse" },
        result,
        // Providers say this too when they were already asked.
        { role: "assistant", content: [], stopReason, errorMessage: ABORTED },
      ]),
    );
  };
  assert.deepEqual(rows({ isError: true, afterStop: true }), ["screen_do error"]);
  assert.deepEqual(rows({ isError: true }), ["screen_do error", LINE]);
  assert.deepEqual(rows({ afterStop: true }), ["screen_do success", LINE]);
  // One whose own steps were stopped tells it too.
  const inner = (status: string) => rows({ inner: status, afterStop: true });
  assert.deepEqual(inner("error"), ["screen_do success", "inner error"]);
  assert.deepEqual(inner("ok"), ["screen_do success", "inner success", LINE]);
  // A thread from Pi 1.4 is not said to have failed for a reason that nobody knows.
  assert.deepEqual(rows({ isError: true }, "error"), ["screen_do error", LINE]);
});

for (const [and, ends] of [
  ["quick", ["step-1", "step-1-1"]],
  ["outer", ["step-1", "step-1-1/1", "step-1-1"]],
] as const)
  await test(`a stopped step is told once, also when the result before ${and} cannot be saved`, async (t) => {
    begun = new Set();
    const thread = await setUp(
      t,
      [{ tool: "wrong", and }, { text: "Another answer" }],
      async (pi) => {
        await asksFirst(pi);
        // Pi sends the results in order, and ends the run at one that is no JSON.
        pi.on("message_end", ({ message }) =>
          message.role === "toolResult" && message.toolName === "wrong"
            ? { message: { ...message, details: { bytes: 10n } } }
            : undefined,
        );
      },
    );
    const sent = thread.send("Begin");
    await stepBegan("question")();
    await thread.stop();
    await sent;
    // Whatever is told of the stopped run is told before this.
    await thread.send("Go on");
    await has("runCompleted")(thread);
    assert.deepEqual(
      thread.events.flatMap((event) => (event.type === "toolFinished" ? [event.callId] : [])),
      ends,
    );
  });
