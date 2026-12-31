import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";

const request = "Create a plain text document containing Hello World!";
const routes = ["prompt", "extension", "followUp", "steer", "removed"] as const;

// Exercise SessionSupervisor's SDK calls directly. The driver may label
// background requests interactive too. A source tag is never authorization.
for (const route of routes) {
  test(`Pi request evidence when identical words arrive again via ${route}`, async () => {
    const home = await mkdtemp(join(tmpdir(), "pi-request-"));
    const agentDir = join(home, "agent");
    const cwd = join(home, "project");
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await Promise.all([mkdir(agentDir), mkdir(cwd)]);
      await traceRequests(route, agentDir, cwd);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await rm(home, { recursive: true, force: true });
    }
  });
}

async function traceRequests(route: (typeof routes)[number], agentDir: string, cwd: string) {
  const pi = await import("@earendil-works/pi-coding-agent");
  const { Type, createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } =
    await import("@earendil-works/pi-ai");
  const settingsManager = pi.SettingsManager.inMemory({
    defaultProvider: "scripted",
    defaultModel: "local",
    packages: [],
    cacheWarming: "off",
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const manager = pi.SessionManager.inMemory(cwd);
  const hooks: string[] = [];
  const sessions = new Set<string>();
  const signals: (AbortSignal | undefined)[] = [];
  const started = new Set<object>();
  const ended = new Set<object>();
  const inputs: string[] = [];
  const failures: string[] = [];
  const calls: string[] = [];
  const entries = new Set<string>();
  function observe(ctx: ExtensionContext, name: string) {
    sessions.add(ctx.sessionManager.getSessionId());
    // The suffix counts started objects already present on this session branch.
    // Text, timestamps and branch positions can't link an input to a delivery.
    const visible = ctx.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "message" && started.has(entry.message));
    hooks.push(`${name}:${visible.length}`);
    if (name !== "tool_call") return;
    for (const entry of visible) {
      if (entry.type !== "message") continue;
      inspect("entry", entry, entry.message);
      entries.add(entry.id);
    }
  }

  // Only inspect the candidate provenance fields. Revisit the boundary if Pi
  // starts passing any of them through to the consumer.
  const provenance: string[] = [];
  function inspect(stage: string, ...values: object[]) {
    for (const value of values) {
      for (const key of [
        "source",
        "streamingBehavior",
        "requestId",
        "submissionId",
        "inputId",
        "messageId",
        "origin",
      ]) {
        if (key in value && Reflect.get(value, key) !== undefined) {
          provenance.push(`${stage}.${key}`);
        }
      }
      if (stage !== "entry" && "id" in value) provenance.push(`${stage}.id`);
    }
  }

  let session: AgentSession;
  let sendFromExtension: (() => void) | undefined;
  const immediate = route === "prompt" || route === "extension";
  const removed = route === "removed";
  // Steering interrupts before the provider would finish the first request.
  const replies =
    route === "steer"
      ? ["tool", "tool", "done"]
      : removed
        ? ["tool", "done"]
        : ["tool", "done", "tool", "done"];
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
      (api) => {
        sendFromExtension = () => api.sendUserMessage(request);
        api.on("input", (event, ctx) => {
          inputs.push(event.text);
          inspect("input", event, ctx);
          observe(ctx, `${event.source}/${event.streamingBehavior ?? "idle"}`);
        });
        api.on("before_agent_start", (event, ctx) => {
          inspect(event.type, event, ctx);
          observe(ctx, event.type);
        });
        api.on("message_start", (event, ctx) => {
          if (event.message.role !== "user") return;
          started.add(event.message);
          signals.push(ctx.signal);
          inspect(event.type, event, event.message, ctx);
          observe(ctx, event.type);
        });
        api.on("message_end", (event, ctx) => {
          if (event.message.role !== "user") return;
          ended.add(event.message);
          inspect(event.type, event, event.message, ctx);
          observe(ctx, event.type);
        });
        api.on("tool_call", (event, ctx) => {
          signals.push(ctx.signal);
          inspect(event.type, event, event.input, ctx);
          observe(ctx, event.type);
          if (event.toolName !== "marker" || event.toolCallId !== "reused") {
            failures.push(event.type);
          }
        });
        api.on("tool_result", (event, ctx) => {
          observe(ctx, event.type);
          if (event.isError || event.toolCallId !== "reused") failures.push(event.type);
        });
        api.registerTool({
          name: "marker",
          label: "Marker",
          description: "Record the call.",
          parameters: Type.Object({}),
          async execute(id) {
            calls.push(id);
            // Hold the first tool on the stack until queue insertion finishes.
            if (calls.length === 1 && !immediate) {
              const result =
                route === "steer" ? await session.steer(request) : await session.followUp(request);
              if (result !== "queued" || session.pendingMessageCount !== 1) failures.push("queue");
              if (removed && session.clearQueue().followUp.length !== 1) failures.push("removal");
            }
            return { content: [{ type: "text", text: "Recorded" }], details: {} };
          },
        });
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
              contextWindow: 128000,
              maxTokens: 4096,
            },
          ],
          streamSimple(model, _context, options) {
            if (options?.sessionId !== manager.getSessionId()) failures.push("provider session");
            const step = replies.shift();
            if (!step) failures.push("unexpected provider turn");
            const reason = step === "tool" ? "toolUse" : "stop";
            // The same tool ID is deliberately reused across the two requests.
            const content = step === "tool" ? fauxToolCall("marker", {}, { id: "reused" }) : "Done";
            const message = {
              ...fauxAssistantMessage(content, { stopReason: reason }),
              api: model.api,
              provider: model.provider,
              model: model.id,
            };
            const stream = createAssistantMessageEventStream();
            stream.push({ type: "start", partial: { ...message, content: [] } });
            stream.push({ type: "done", reason, message });
            return stream;
          },
        });
      },
    ],
  });
  await resourceLoader.reload();
  ({ session } = await pi.createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    tools: ["marker"],
    sessionManager: manager,
    modelRuntime: await pi.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
      refreshOnCreate: false,
    }),
  }));
  try {
    await session.bindExtensions({ mode: "rpc", onError: (error) => failures.push(error.event) });
    const model = session.modelRuntime.getModel("scripted", "local");
    if (!model || !sendFromExtension) throw new Error("Missing scripted extension");
    await session.setModel(model);
    expect(session.getActiveToolNames()).toEqual(["marker"]);
    await session.prompt(request, { source: "interactive" });
    if (route === "prompt") await session.prompt(request, { source: "interactive" });
    if (route === "extension") {
      // ExtensionAPI.sendUserMessage returns void. Observe real settlement.
      const settled = new Promise<void>((resolve) => {
        session.subscribe(({ type }) => {
          if (type === "agent_settled") resolve();
        });
      });
      sendFromExtension();
      await settled;
      await session.waitForIdle();
    }
    expect(failures).toEqual([]);
    expect(replies).toEqual([]);
    expect(session.pendingMessageCount).toBe(0);
    expect(inputs).toEqual([request, request]);
    expect(sessions).toEqual(new Set([session.sessionId]));
    const first = [
      "interactive/idle:0",
      "before_agent_start:0",
      "message_start:0",
      "message_end:0",
      "tool_call:1",
    ];
    const second = ["message_start:1", "message_end:1", "tool_call:2", "tool_result:2"];
    expect(hooks).toEqual(
      immediate
        ? [
            ...first,
            "tool_result:1",
            route === "prompt" ? "interactive/idle:1" : "extension/idle:1",
            "before_agent_start:1",
            ...second,
          ]
        : [
            ...first,
            route === "steer" ? "interactive/steer:1" : "interactive/followUp:1",
            "tool_result:1",
            ...(removed ? [] : second),
          ],
    );
    expect(provenance).toEqual(
      immediate
        ? ["input.source", "input.source"]
        : ["input.source", "input.source", "input.streamingBehavior"],
    );
    expect(calls).toEqual(removed ? ["reused"] : ["reused", "reused"]);
    // A run signal spans queued deliveries. It cannot identify each request.
    expect(signals).not.toContain(undefined);
    expect(new Set(signals).size).toBe(immediate ? 2 : 1);
    expect(signals[0]).toBe(signals[1]);
    if (!removed) expect(signals[2]).toBe(signals[3]);
    expect(entries.size).toBe(removed ? 1 : 2);
    expect(started.size).toBe(entries.size);
    expect(ended.size).toBe(entries.size);
    for (const message of started) {
      expect(ended.has(message)).toBe(true);
      expect(message).toMatchObject({ content: [{ type: "text", text: request }] });
    }
  } finally {
    await session.dispose();
  }
}
