import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionRuntime, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { SessionRef } from "@pi-gui/session-driver";
import { createAgentSessionRuntimeWithNpmFallback } from "../../dist/npm-package-fallback.js";
import { PiSdkDriver } from "../../dist/pi-sdk-driver.js";

type StreamFunction = AgentSessionRuntime["session"]["agent"]["streamFunction"];
type Reply = AssistantMessage["content"] | "cut";

const run = (id: string, command: string) => ({
  type: "toolCall" as const,
  id,
  name: "bash",
  arguments: { command },
});

/** Until the test lets it go on, whether its app is still there or not. For a minute at most. */
const WAIT = "for i in $(seq 600); do [ -e go.txt ] && break; sleep 0.1; done";

/** What the model answers in each thread, by the first words of the person. */
const THREADS: Readonly<Record<string, readonly Reply[]>> = {
  command: [[run("command", `echo sent >> command.txt; ${WAIT}; echo finished >> command.txt`)]],
  "a file edit": [
    [
      {
        type: "toolCall",
        id: "edit",
        name: "write",
        arguments: { path: "edit.txt", content: "x" },
      },
    ],
  ],
  script: [
    [
      {
        type: "toolCall",
        id: "script",
        name: "codemode",
        arguments: {
          code:
            'await tools.bash({ command: "true" }); await tools.bash({ command: "touch script.txt; ' +
            WAIT +
            '" });',
        },
      },
    ],
  ],
  several: [
    [run("quick", "true"), run("wrong", "exit 3"), run("slow", `touch several.txt; ${WAIT}`)],
  ],
  question: [[run("question", "touch never.txt")]],
  failed: [[run("failed", "echo no; exit 3")], "cut"],
  answer: ["cut"],
  finished: [[{ type: "text", text: "All done." }]],
};
export const threadNames = Object.keys(THREADS);

/** Runs to their end. */
const MORE: typeof THREADS = {
  // With a step that a person allows late and one that is refused.
  "whole run": [
    ["first", "allowed", "refused"].map((id) => run(id, `echo ${id} >> begun.txt`)),
    [run("next", "echo next >> begun.txt")],
  ],
  "two steps": [["one", "two"].map((id) => run(id, "echo x >> both.txt"))],
};

/** The app's driver on the folders of one test, with a model that follows THREADS. */
export function openDriver(root: string) {
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  if (!existsSync(agentDir)) {
    mkdirSync(agentDir);
    mkdirSync(cwd);
    const save = (name: string, value: unknown) =>
      writeFileSync(join(agentDir, name), JSON.stringify(value));
    save("auth.json", {});
    save("settings.json", {
      packages: [],
      cacheWarming: "off",
      compaction: { enabled: false },
      defaultTools: ["+codemode"],
    });
    save("models.json", {
      providers: {
        "lost-test": {
          baseUrl: "http://127.0.0.1:9/never-contact",
          apiKey: "unused",
          api: "openai-completions",
          models: [{ id: "scripted" }],
        },
      },
    });
  }
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const reached = new Set<string>();
  /** The last history each thread's model was given. */
  const histories = new Map<string, Parameters<StreamFunction>[1]["messages"]>();
  const never = () => new Promise<undefined>(() => {});
  // An edit that was made but not reported, and a question nobody has answered yet.
  const holds: ExtensionFactory = (pi) => {
    pi.registerCommand("fresh", {
      description: "Goes on in a new thread",
      handler: async (_text, ctx) => {
        await ctx.newSession();
      },
    });
    pi.on("tool_result", ({ toolCallId }) => {
      if (toolCallId !== "edit") return;
      reached.add("a file edit");
      return never();
    });
    pi.on("tool_call", async ({ toolCallId }) => {
      if (toolCallId === "refused") return { block: true, reason: "No" };
      if (toolCallId === "allowed") await delay(400);
      if (toolCallId !== "question") return;
      reached.add("question");
      return never();
    });
  };
  const streamFunction: StreamFunction = (model, { messages }) => {
    const first = messages.find(({ role }) => role === "user")?.content;
    const name =
      typeof first === "string"
        ? first
        : first?.map((part) => ("text" in part ? part.text : "")).join("");
    histories.set(name!, messages);
    const answers = messages.filter(({ role }) => role === "assistant").length;
    const goesOn = messages.filter(({ role }) => role === "user").length > 1;
    const asked = JSON.stringify(messages.at(-1)).includes("Take your time");
    const next: Reply = asked
      ? [run("long", "echo ours > long.txt; sleep 60")]
      : goesOn
        ? [{ type: "text", text: "Going on." }]
        : ((MORE[name!] ?? THREADS[name!])?.[answers] ?? [{ type: "text", text: "Done." }]);
    const stream = createAssistantMessageEventStream();
    const content = next === "cut" ? [{ type: "text" as const, text: "The first half" }] : next;
    const reason = content.some(({ type }) => type === "toolCall") ? "toolUse" : "stop";
    const message: AssistantMessage = {
      role: "assistant",
      content,
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        ...{ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: reason,
      timestamp: Date.now(),
    };
    stream.push({ type: "start", partial: message });
    if (next === "cut") reached.add(name!);
    else stream.push({ type: "done", reason, message });
    return stream;
  };
  let runtimes = 0;
  let failsNext = false;
  let last: AgentSessionRuntime | undefined;
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    readMachineId: async () => "this-mac",
    createAgentSessionRuntimeImpl: async (options) => {
      runtimes += 1;
      if (failsNext) {
        failsNext = false;
        throw new Error("No runtime for once");
      }
      const runtime = await createAgentSessionRuntimeWithNpmFallback({
        ...options,
        resourceLoaderOptions: {
          ...options.resourceLoaderOptions,
          // First, as the app's own questions come before the driver's last look at a step.
          extensionFactories: [holds, ...(options.resourceLoaderOptions?.extensionFactories ?? [])],
        },
      });
      runtime.session.agent.streamFunction = streamFunction;
      last = runtime;
      return runtime;
    },
  });
  const file = (name: string) => join(cwd, name);
  const create = async (name: string): Promise<SessionRef> => {
    const { ref } = await driver.createSession(
      { workspaceId: "lost-workspace", path: cwd },
      { title: name, initialModel: { provider: "lost-test", modelId: "scripted" } },
    );
    return ref;
  };
  return {
    driver,
    histories,
    file,
    runtimes: () => runtimes,
    failNextRuntime: () => {
      failsNext = true;
    },
    /** The thread that was opened last, as it is in memory. */
    opened: () => last!.session.sessionManager,
    create,
    start: async (name: string): Promise<SessionRef> => {
      const ref = await create(name);
      driver.sendUserMessage(ref, { text: name }).then(
        () => reached.add(name),
        () => undefined,
      );
      return ref;
    },
    /** Each thread is in the middle of its work, or done with it. */
    ready: () =>
      reached.has("a file edit") &&
      ["question", "failed", "answer", "finished"].every((name) => reached.has(name)) &&
      ["command.txt", "script.txt", "several.txt"].every((name) => existsSync(file(name))),
  };
}

if (process.argv[1] === import.meta.filename) {
  const root = process.argv[2]!;
  const app = openDriver(root);
  const refs: Record<string, SessionRef> = {};
  const only = process.argv[3];
  for (const name of only ? [only] : threadNames) refs[name] = await app.start(name);
  while (!(only ? existsSync(app.file(`${only}.txt`)) : app.ready())) await delay(20);
  const leave = () => process.exit();
  process.once("SIGTERM", () => {
    Promise.all(Object.values(refs).map((ref) => app.driver.closeSession(ref))).then(leave, leave);
  });
  writeFileSync(join(root, "refs.json"), JSON.stringify(refs));
  process.stdout.write("ready\n");
  setInterval(() => undefined, 1_000);
}
