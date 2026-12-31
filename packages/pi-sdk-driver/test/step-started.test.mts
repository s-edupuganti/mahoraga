import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import type { SessionDriverEvent, SessionTranscriptItem } from "@pi-gui/session-driver";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { transcriptFromMessages } from "../dist/session-supervisor-utils.js";

type StreamFunction = AgentSessionRuntime["session"]["agent"]["streamFunction"];
type Call = readonly [id: string, name: string, args: Readonly<Record<string, unknown>>];

function reply(model: Parameters<StreamFunction>[0], calls: readonly Call[], aborted: boolean) {
  const stream = createAssistantMessageEventStream();
  const reason = aborted ? "aborted" : calls.length ? "toolUse" : "stop";
  const message: AssistantMessage = {
    role: "assistant",
    content: calls.length
      ? calls.map(([id, name, args]) => ({ type: "toolCall", id, name, arguments: { ...args } }))
      : [{ type: "text", text: "Done" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: reason,
    timestamp: Date.now(),
  };
  stream.push({ type: "start", partial: { ...message, content: [] } });
  if (reason === "aborted") stream.push({ type: "error", reason, error: message });
  else stream.push({ type: "done", reason, message });
  return stream;
}

/** What each row says about its failed step: [call, Pi's words, whether its tool was started]. */
function failed(items: readonly SessionTranscriptItem[]) {
  return items.flatMap((item) => {
    if (item.kind !== "tool" || item.status !== "error") return [];
    const { content, started } = (item.output ?? {}) as {
      readonly content?: readonly { readonly text: string }[];
      readonly started?: boolean;
    };
    return [[item.callId, content?.[0]?.text, started]];
  });
}

const STOPPED = "Operation aborted";

/** Fails when it takes longer than ten seconds or the test ends, so no timer outlives the test. */
async function until(check: () => boolean, what: string, test: AbortSignal): Promise<void> {
  const signal = AbortSignal.any([test, AbortSignal.timeout(10_000)]);
  while (!check()) {
    if (signal.aborted) throw new Error(`Never came: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

await test(
  "a failed step says whether Pi started its tool, live and from the saved thread",
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-gui-step-started-"));
    const [agentDir, cwd] = [join(root, "agent"), join(root, "workspace")];
    await mkdir(agentDir);
    await mkdir(cwd);
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    t.after(() => {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    });
    await writeFile(join(agentDir, "auth.json"), "{}");
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: [], cacheWarming: "off", defaultTools: ["+codemode"] }),
    );
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "started-test": {
            baseUrl: "http://127.0.0.1:9/never-contact",
            apiKey: "unused",
            api: "openai-completions",
            models: [{ id: "scripted" }],
          },
        },
      }),
    );
    let next: readonly Call[] = [];
    let waiting!: () => void;
    const begun: string[] = [];
    const untilStopped = (signal: AbortSignal | undefined) =>
      new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => resolve(), { once: true });
        waiting();
      });
    const driver = new PiSdkDriver({
      agentDir,
      catalogFilePath: join(root, "catalogs.json"),
      builtinExtensions: [
        {
          name: "steps",
          displayName: "Steps",
          factory: (pi) => {
            pi.registerTool({
              name: "slow",
              label: "Slow",
              description: "Works until it is stopped.",
              parameters: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
              } as never,
              execute: async (_id, input, signal) => {
                begun.push((input as { readonly id: string }).id);
                await untilStopped(signal);
                // The same words as Pi uses for a step it never started.
                throw new Error(STOPPED);
              },
            });
            pi.on("tool_call", async ({ input }, ctx) => {
              const { ask } = input as { readonly ask?: string };
              if (ask === "refuse") return { block: true, reason: "Not allowed" };
              if (ask === "wait") await untilStopped(ctx.signal);
              return undefined;
            });
          },
        },
      ],
      createAgentSessionRuntimeImpl: async (options) => {
        const runtime = await createAgentSessionRuntimeWithNpmFallback(options);
        runtime.session.agent.streamFunction = (model, _context, options) => {
          const calls = next;
          next = [];
          return reply(model, calls, options?.signal?.aborted === true);
        };
        return runtime;
      },
    });
    const { ref } = await driver.createSession(
      { workspaceId: "started-workspace", path: cwd },
      { initialModel: { provider: "started-test", modelId: "scripted" } },
    );
    let open = true;
    t.after(async () => {
      if (open) await driver.closeSession(ref);
    });
    const live = new Map<string, unknown>();
    t.after(
      driver.subscribe(ref, (event: SessionDriverEvent) => {
        if (event.type === "toolFinished" && !event.success)
          live.set(event.callId, (event.output as { readonly started?: boolean }).started);
      }),
    );
    const run = async (calls: readonly Call[], stop = false) => {
      next = calls;
      const reached = new Promise<void>((resolve) => {
        waiting = resolve;
      });
      const sent = driver.sendUserMessage(ref, { text: "Go on" });
      if (stop) {
        await reached;
        await driver.cancelCurrentRun(ref);
      }
      await sent;
      await until(
        () => calls.every(([id]) => live.has(id) || id === "fine" || id === "after"),
        `the end of ${calls.map(([id]) => id).join(", ")}`,
        t.signal,
      );
    };
    const push = { command: "echo pushed", ask: "wait" };
    await run([["question", "bash", push]], true);
    await run([["running", "slow", { id: "running" }]], true);
    // The first needs no yes, but Pi starts none of them before the question is answered.
    await run(
      [
        ["ahead", "slow", { id: "ahead" }],
        ["second", "bash", push],
      ],
      true,
    );
    // Pi never comes to the second of these, so it has no result at all.
    await run(
      [
        ["first", "bash", push],
        ["after", "bash", push],
      ],
      true,
    );
    await run([
      ["refused", "bash", { command: "echo pushed", ask: "refuse" }],
      ["invalid", "slow", {}],
      ["missing", "no_such_tool", {}],
      ["broken", "bash", { command: "exit 3" }],
      ["fine", "bash", { command: "echo fine" }],
    ]);
    const script = `await tools.bash(${JSON.stringify(push)});`;
    await run([["script", "codemode", { code: script }]], true);

    assert.deepEqual(begun, ["running"]);
    assert.deepEqual(Object.fromEntries(live), {
      question: false,
      running: true,
      ahead: false,
      second: false,
      first: false,
      refused: false,
      invalid: false,
      missing: false,
      broken: true,
      "script/1": false,
      script: true,
    });
    await driver.closeSession(ref);
    open = false;

    const saved = await driver.getTranscript(ref);
    const words = new Map(failed(saved).map(([id, text, started]) => [id, { text, started }]));
    for (const [id, started] of live) {
      // Pi saves of a nested call only its words and a time that includes the question.
      assert.equal(words.get(id)?.started, id === "script/1" ? undefined : started, id);
    }
    assert.ok(words.has("after"));
    assert.equal(words.get("after")?.started, undefined);
    for (const id of ["question", "running", "ahead", "second", "first", "script/1"])
      assert.equal(words.get(id)?.text, STOPPED, id);
    assert.equal(
      saved.some(
        (item) =>
          item.kind === "tool" && item.status === "success" && "started" in Object(item.output),
      ),
      false,
    );

    // The same thread as Pi before 1.1 saved it: it timed neither its replies nor its tools.
    const file = await driver.getSessionFilePath(ref);
    const entries = (await readFile(file!, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { readonly message?: Record<string, unknown> });
    const messages = entries.flatMap(({ message }) => (message ? [message] : []));
    assert.deepEqual(failed(transcriptFromMessages(messages)), failed(saved));
    const old = messages.map(({ durationMs: _time, ...message }) => message);
    assert.deepEqual(
      failed(transcriptFromMessages(old)),
      failed(saved).map(([id, text]) => [id, text, undefined]),
    );
  },
);

await test("a result that Pi did not make itself never says that the step was not started", () => {
  const started = (reply: object, result: object) =>
    failed(
      transcriptFromMessages([
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "a", name: "bash", arguments: {} }],
          ...reply,
        },
        {
          role: "toolResult",
          toolCallId: "a",
          toolName: "bash",
          content: [{ type: "text", text: STOPPED }],
          details: {},
          isError: true,
          ...result,
        },
      ]),
    )[0]?.[2];
  const timed = { durationMs: 40 };
  assert.equal(started(timed, {}), false);
  assert.equal(started(timed, { durationMs: 0 }), true);
  // Written later for a step whose end nobody saw, or by something that rebuilt the result.
  assert.equal(started(timed, { details: { unreported: true } }), undefined);
  assert.equal(started(timed, { details: undefined }), undefined);
  // From before Pi timed anything, or a reply that was fetched later.
  assert.equal(started({}, {}), undefined);
  assert.equal(started({}, { durationMs: 7 }), true);
});

await test("only a result that belongs to one call of a timed reply can say it was not started", () => {
  const call = { type: "toolCall", id: "a", name: "bash", arguments: {} };
  const result = {
    role: "toolResult",
    toolCallId: "a",
    toolName: "bash",
    content: [{ type: "text", text: STOPPED }],
    details: {},
    isError: true,
  };
  const states = (messages: readonly object[]) =>
    failed(transcriptFromMessages(messages)).map(([, , started]) => started);
  const timed = { role: "assistant", content: [call], durationMs: 40 };
  // Pi can use an id again. The second reply here was not timed.
  assert.deepEqual(states([timed, result, { ...timed, durationMs: undefined }, result]), [
    false,
    undefined,
  ]);
  // A second result for one call, and one that could belong to either of two calls.
  assert.deepEqual(states([timed, result, result]), [false, undefined]);
  assert.equal(states([{ ...timed, content: [call, call] }, result]).at(-1), undefined);
});
