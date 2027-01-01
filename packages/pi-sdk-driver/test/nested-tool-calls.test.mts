import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import { transcriptFromMessages } from "../dist/session-supervisor-utils.js";
import { UNREPORTED_OUTPUT } from "../dist/unreported-steps.js";

type StreamFunction = AgentSessionRuntime["session"]["agent"]["streamFunction"];

const SCRIPT = `
await tools.bash({ command: "echo one" });
try { await tools.read({ path: "missing.txt" }); } catch {}
return "script done";
`;

function reply(model: Parameters<StreamFunction>[0], content: AssistantMessage["content"]) {
  const stream = createAssistantMessageEventStream();
  const reason = content.some((part) => part.type === "toolCall") ? "toolUse" : "stop";
  const message: AssistantMessage = {
    role: "assistant",
    content,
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
  stream.push({ type: "done", reason, message });
  return stream;
}

await test(
  "the calls a codemode script makes are reported live and read back from the saved session",
  { timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-gui-nested-calls-"));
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
    await writeFile(join(agentDir, "auth.json"), "{}");
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: [], cacheWarming: "off", defaultTools: ["+codemode"] }),
    );
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "nested-test": {
            baseUrl: "http://127.0.0.1:9/never-contact",
            apiKey: "unused",
            api: "openai-completions",
            models: [{ id: "scripted" }],
          },
        },
      }),
    );
    let requests = 0;
    const driver = new PiSdkDriver({
      agentDir,
      catalogFilePath: join(root, "catalogs.json"),
      createAgentSessionRuntimeImpl: async (options) => {
        const runtime = await createAgentSessionRuntimeWithNpmFallback(options);
        runtime.session.agent.streamFunction = (model) => {
          requests += 1;
          return requests === 1
            ? reply(model, [
                { type: "toolCall", id: "script", name: "codemode", arguments: { code: SCRIPT } },
              ])
            : reply(model, [{ type: "text", text: "Done" }]);
        };
        return runtime;
      },
    });
    const { ref } = await driver.createSession(
      { workspaceId: "nested-workspace", path: cwd },
      { initialModel: { provider: "nested-test", modelId: "scripted" } },
    );
    const events: SessionDriverEvent[] = [];
    let unsubscribe = () => {};
    const completed = new Promise<void>((resolve) => {
      unsubscribe = driver.subscribe(ref, (event) => {
        events.push(event);
        if (event.type === "runCompleted") resolve();
      });
    });
    let open = true;
    t.after(async () => {
      if (open) await driver.closeSession(ref);
    });
    await driver.sendUserMessage(ref, { text: "Run the script" });
    await completed;
    unsubscribe();

    assert.deepEqual(
      events.flatMap((event) =>
        event.type === "toolStarted"
          ? [[event.callId, event.toolName, event.parentCallId]]
          : event.type === "toolFinished"
            ? [[event.callId, event.success]]
            : [],
      ),
      [
        ["script", "codemode", undefined],
        ["script/1", "bash", "script"],
        ["script/1", true],
        ["script/2", "read", "script"],
        ["script/2", false],
        ["script", true],
      ],
    );

    const rows = async () =>
      (await driver.getTranscript(ref)).flatMap((item) =>
        item.kind === "tool" ? [[item.callId, item.toolName, item.status, item.parentCallId]] : [],
      );
    const expected = [
      ["script", "codemode", "success", undefined],
      ["script/1", "bash", "success", "script"],
      ["script/2", "read", "error", "script"],
    ];
    assert.deepEqual(await rows(), expected);
    await driver.closeSession(ref);
    open = false;
    assert.deepEqual(await rows(), expected, "read from the session file alone");
  },
);

await test("saved nested calls follow the call that made them, with what Pi kept of each", () => {
  const call = (id: string) => ({ type: "toolCall", id, name: "codemode", arguments: {} });
  const result = (toolCallId: string, calls: unknown) => ({
    role: "toolResult",
    toolCallId,
    toolName: "codemode",
    content: [],
    isError: false,
    nestedCalls: { calls, complete: false },
    timestamp: Date.parse("2026-09-30T00:00:05.000Z"),
  });
  const transcript = transcriptFromMessages([
    {
      role: "assistant",
      id: "reply",
      content: [call("a"), call("b")],
      timestamp: Date.parse("2026-09-30T00:00:00.000Z"),
    },
    result("a", [
      { id: "a/1", name: "bash", arguments: { command: "ls" }, status: "ok", durationMs: 3 },
      { id: "a/2", name: "bash", argumentsBytes: 9000, status: "unfinished" },
      { id: "a/1/1", name: "read", arguments: {}, status: "error", error: "No such file" },
      { name: "no id" },
    ]),
    result("b", undefined),
  ]);
  const createdAt = "2026-09-30T00:00:00.000Z";
  assert.deepEqual(
    transcript.filter((item) => item.kind === "tool" && item.parentCallId !== undefined),
    [
      {
        kind: "tool",
        id: "a/1",
        callId: "a/1",
        parentCallId: "a",
        toolName: "bash",
        status: "success",
        input: { command: "ls" },
        createdAt,
      },
      {
        kind: "tool",
        id: "a/2",
        callId: "a/2",
        parentCallId: "a",
        toolName: "bash",
        status: "error",
        // Pi never heard how it ended, so nothing is claimed.
        output: UNREPORTED_OUTPUT,
        createdAt,
      },
      {
        kind: "tool",
        id: "a/1/1",
        callId: "a/1/1",
        parentCallId: "a/1",
        toolName: "read",
        status: "error",
        input: {},
        output: { content: [{ type: "text", text: "No such file" }] },
        createdAt,
      },
    ],
  );
  assert.deepEqual(
    transcript.map((item) => item.id),
    ["a", "a/1", "a/2", "a/1/1", "b"],
  );
});

await test("an output an extension kept for a nested call is read back onto that call's row", () => {
  const details = { screenMode: "guide" };
  const content = [{ type: "text", text: "point 1 2 (ok)" }];
  const transcript = transcriptFromMessages([
    {
      role: "assistant",
      id: "reply",
      content: [{ type: "toolCall", id: "a", name: "codemode", arguments: {} }],
    },
    {
      role: "toolResult",
      toolCallId: "a",
      toolName: "codemode",
      content: [],
      details: {
        nestedOutputs: { "1": { content, details }, "2": { details }, "3/1": { details }, "4": 7 },
      },
      isError: false,
      nestedCalls: {
        calls: [
          { id: "a/1", name: "act", status: "ok" },
          { id: "a/2", name: "act", status: "error", error: "Lost" },
          { id: "a/3/1", name: "act", status: "ok" },
          { id: "a/4", name: "act", status: "ok" },
          { id: "a/5", name: "act", status: "ok" },
        ],
        complete: true,
      },
    },
  ]);
  assert.deepEqual(
    transcript.flatMap((item) =>
      item.kind === "tool" && item.parentCallId !== undefined ? [[item.callId, item.output]] : [],
    ),
    [
      ["a/1", { content, details }],
      ["a/2", { content: [{ type: "text", text: "Lost" }], details }],
      ["a/3/1", { details }],
      ["a/4", undefined],
      ["a/5", undefined],
    ],
  );
});
