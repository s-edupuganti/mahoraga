import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ConfirmDialogOptions } from "@pi-gui/pi-sdk-driver";
import { heldStepOf } from "../../contracts/held-step";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { undoMarkOf } from "../../contracts/undo-mark";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";
import { unstartedSteps } from "../../electron/mahoraga/unstarted-steps";

interface Call {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly id?: string;
}

const AT_QUESTION = "the run ended before the question was answered.";
const BEFORE_IT = "the run ended before this step began.";
const NOT_RUN_CLICK = `This screen step was not run, because ${AT_QUESTION}`;
const ABORTED = "Operation aborted";
const ACT = "mcp__freefall__freefall_act";
const CLICK = builtInScreenToolName("click");

const bash = (command: string): Call => ({ tool: "bash", args: { command } });
const script = (code: string): Call => ({ tool: "codemode", args: { code } });
const inScript = (command: string) => `tools.bash(${JSON.stringify({ command })})`;
const click: Call = { tool: "screen_do", args: { lines: ["click 1 2"] } };
const handOver: Call = { tool: "screen_work", args: { task: "Open the calculator" } };

/** The installed Pi, its scripts and its session file. Only the models and the screen are scripted. */
async function startPi(options: {
  /** The steps of the one reply that has any. */
  readonly calls: readonly Call[];
  /** What the screen's own model does, if another model than the chat's works it. */
  readonly eyes?: Call;
  readonly level?: PermissionLevel;
  /** Mahoraga's own driver in place of Freefall. */
  readonly driver?: boolean;
  /** Questions with any of these in them are answered with a yes; the others stay open. */
  readonly yesTo?: readonly string[];
}) {
  const pi = await import("@earendil-works/pi-coding-agent");
  const { startSideSession } = await import("../../../../packages/pi-sdk-driver/dist/index.js");
  const root = await mkdtemp(join(tmpdir(), "stopped-inner-step-"));
  const [cwd, agentDir] = [join(root, "project"), join(root, "agent")];
  await Promise.all([mkdir(cwd), mkdir(agentDir)]);
  const provider = (id: string) => ({
    baseUrl: "http://127.0.0.1:9/never-contacted",
    api: "openai-completions",
    apiKey: "unused",
    models: [{ id, input: ["text", "image"] }],
  });
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({ providers: { chat: provider("chat"), eyes: provider("eyes") } }),
  );

  const script = (session: AgentSession, calls: readonly Call[]) => {
    let replies = 0;
    session.agent.streamFunction = ((
      model: { api: string; provider: string; id: string },
      _context: unknown,
      stream?: { readonly signal?: AbortSignal },
    ) => {
      const given = replies++ === 0 ? calls : [];
      const stopReason = stream?.signal?.aborted ? "aborted" : given.length ? "toolUse" : "stop";
      const message = {
        role: "assistant",
        content:
          stopReason === "stop"
            ? [{ type: "text", text: "Done." }]
            : given.map(({ tool, args, id }, index) => ({
                type: "toolCall",
                id: id ?? `${model.id}-${index + 1}`,
                name: tool,
                arguments: args,
              })),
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
        stopReason,
        timestamp: Date.now(),
      };
      return {
        result: () => Promise.resolve(message),
        [Symbol.asyncIterator]: async function* () {
          yield stopReason === "aborted"
            ? { type: "error", reason: stopReason, error: message }
            : { type: "done", reason: stopReason, message };
        },
      };
    }) as never;
  };

  const begun: string[] = [];
  const screen: ExtensionFactory = (api) => {
    const register = (name: string, reply?: string) =>
      api.registerTool({
        name,
        label: name,
        description: name,
        parameters: { type: "object", properties: {} } as never,
        execute: async (_id, _input, signal) => {
          begun.push(name);
          if (reply === undefined) {
            // As an MCP step that Stop interrupts: it may have acted, in the words of one that never ran.
            await new Promise<void>((done) => signal?.addEventListener("abort", () => done()));
            throw new Error(ABORTED);
          }
          return { content: [{ type: "text", text: reply }], details: {} };
        },
      });
    if (options.driver) return register(CLICK);
    register(ACT);
    register("mcp__freefall__freefall_observe", '{"mode":"drive","seq":1}');
  };
  const settingsManager = pi.SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [
      pi.createCodemodeExtension(),
      screen,
      createMahoragaExtension({
        stopped: { found: () => undefined, working: () => undefined },
        settings: () => ({ defaultLevel: options.level ?? "look", shellFirst: true }),
        ownFolders: { app: join(root, "app"), agent: agentDir },
        screen: { subscribe: () => () => undefined },
        screenModel: {
          choice: () => (options.eyes ? { provider: "eyes", modelId: "eyes" } : undefined),
          start: async (side) => {
            const session = await startSideSession(side);
            if (session && options.eyes) script(session, [options.eyes]);
            return session;
          },
        },
      }),
    ],
  });
  await resourceLoader.reload();
  const { session } = await pi.createAgentSession({
    cwd,
    agentDir,
    tools: ["+codemode"],
    settingsManager,
    resourceLoader,
    modelRuntime: await pi.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
    }),
    sessionManager: pi.SessionManager.create(cwd, join(root, "sessions")),
  });
  const asked: string[] = [];
  await session.bindExtensions({
    mode: "rpc",
    uiContext: {
      notify: () => undefined,
      confirm: async (_title: string, message: string, dialog?: ConfirmDialogOptions) => {
        const question = `${message} ${dialog?.step}`;
        // As the app does it: a run that is stopped already is not asked about.
        if (dialog?.signal?.aborted) return false;
        if (options.yesTo?.some((words) => question.includes(words))) return true;
        asked.push(question);
        await new Promise<void>((done) =>
          dialog?.signal?.addEventListener("abort", () => done(), { once: true }),
        );
        return false;
      },
    } as never,
  });
  const model = session.modelRuntime.getModel("chat", "chat");
  if (!model) throw new Error("The chat's model is missing");
  await session.setModel(model);
  script(session, options.calls);

  return {
    asked,
    begun,
    made: (name: string) => existsSync(join(cwd, name)),
    /** Sends a message, and presses Stop as soon as this is so. */
    stopOnce: async (isSo: () => boolean) => {
      const running = session.prompt("Work.");
      await expect.poll(isSo, { timeout: 20_000 }).toBe(true);
      await session.abort();
      await running;
    },
    /** Each step as the app shows it after the thread is opened again from its file. */
    reopened: async () => {
      const { transcriptFromSession } =
        await import("../../../../packages/pi-sdk-driver/dist/session-supervisor-utils.js");
      const saved = pi.SessionManager.open(session.sessionFile ?? "");
      return transcriptFromSession(saved).flatMap((item) => {
        if (item.kind !== "tool") return [];
        const { content } = (item.output ?? {}) as { content?: { text?: string }[] };
        const held = heldStepOf(item.output);
        return [
          {
            id: item.callId,
            status: item.status,
            says: held?.kind === "not-run" ? held.because : content?.[0]?.text,
            notRun: held?.kind === "not-run",
            undo: undoMarkOf(item),
          },
        ];
      });
    },
    nestedOutputs: () =>
      pi.SessionManager.open(session.sessionFile ?? "")
        .buildSessionContext()
        .messages.flatMap((message) =>
          message.role === "toolResult"
            ? [(message.details as { nestedOutputs?: unknown } | undefined)?.nestedOutputs]
            : [],
        )[0],
    close: () => session.dispose(),
  };
}

type Thread = Awaited<ReturnType<typeof startPi>>;
const withPi = async (
  options: Parameters<typeof startPi>[0],
  check: (thread: Thread) => Promise<void>,
) => {
  const thread = await startPi(options);
  try {
    await check(thread);
  } finally {
    thread.close();
  }
};
const notRun = (id: string, says: string) => ({
  id,
  status: "error",
  says,
  notRun: true,
  undo: undefined,
});

test("a step of a script that waited for a yes is saved as not run, and the one before it as it was", async () => {
  const code = `await ${inScript("touch a")}; await ${inScript("rm a")}`;
  await withPi({ calls: [script(code)], yesTo: ["touch a"] }, async (pi) => {
    await pi.stopOnce(() => pi.asked.length === 1);
    expect(pi.made("a")).toBe(true);
    const [outer, ...inner] = await pi.reopened();
    expect(outer).toMatchObject({ id: "chat-1", status: "error", notRun: false });
    expect(inner).toEqual([
      { id: "chat-1/1", status: "success", says: undefined, notRun: false, undo: undefined },
      notRun("chat-1/2", AT_QUESTION),
    ]);
  });
});

test("what a finished step of a script left in the thread stays beside the one that was not run", async () => {
  const code = `await ${inScript("rm -f first")}; await ${inScript("rm a")}`;
  await withPi({ calls: [script(code)], yesTo: ["rm -f first"] }, async (pi) => {
    await pi.stopOnce(() => pi.asked.length === 1);
    expect((await pi.reopened()).slice(1)).toMatchObject([
      { id: "chat-1/1", status: "success", undo: "Deletes files" },
      notRun("chat-1/2", AT_QUESTION),
    ]);
    expect(await pi.nestedOutputs()).toMatchObject({
      1: { details: { shellUndoMark: "Deletes files" } },
      2: {},
    });
  });
});

test("steps that a script asked for together are all saved as not run", async () => {
  // Pi tells of the second one only after the script's own result.
  const code = `await Promise.all([${inScript("rm a")}, ${inScript("rm b")}])`;
  await withPi({ calls: [script(code)] }, async (pi) => {
    await pi.stopOnce(() => pi.asked.length === 1);
    expect((await pi.reopened()).slice(1)).toEqual([
      notRun("chat-1/1", AT_QUESTION),
      notRun("chat-1/2", AT_QUESTION),
    ]);
  });
});

test("the click of screen_do that waited for a yes is saved as not run, and so is screen_do", async () => {
  await withPi({ calls: [click] }, async (pi) => {
    await pi.stopOnce(() => pi.asked.length === 1);
    expect(pi.begun).toEqual([]);
    const [outer, ...inner] = await pi.reopened();
    expect(outer).toMatchObject({ id: "chat-1", says: NOT_RUN_CLICK, undo: undefined });
    expect(inner).toEqual([notRun("chat-1/1", AT_QUESTION)]);
  });
});

for (const [who, eyes] of [
  ["Freefall", click],
  ["Mahoraga's own driver", { tool: CLICK, args: { pid: 7 } }],
] as const) {
  test(`the click of screen_work that waited for a yes is saved as not run with ${who}`, async () => {
    await withPi({ calls: [handOver], eyes, driver: eyes !== click }, async (pi) => {
      await pi.stopOnce(() => pi.asked.length === 1);
      expect(pi.begun).toEqual([]);
      const [outer, ...inner] = await pi.reopened();
      expect(outer?.says).toContain("not done");
      expect(inner).toEqual([notRun("chat-1/1", AT_QUESTION)]);
    });
  });
}

test("the steps around the one with the open question are saved as not run too", async () => {
  const calls = [bash("touch a"), bash("rm b"), click, bash("rm c")];
  await withPi({ calls, level: "drive" }, async (pi) => {
    await pi.stopOnce(() => pi.asked.length === 1);
    expect(pi.made("a")).toBe(false);
    expect(await pi.reopened()).toEqual([
      // It needed no yes, but Pi begins no step before it has asked about all of them.
      notRun("chat-1", BEFORE_IT),
      notRun("chat-2", AT_QUESTION),
      notRun("chat-3", BEFORE_IT),
      notRun("chat-4", BEFORE_IT),
    ]);
  });
});

const stoppedResult = (toolCallId: string) => ({
  role: "toolResult" as const,
  toolCallId,
  toolName: "bash",
  content: [{ type: "text" as const, text: ABORTED }],
  isError: true,
  timestamp: 1,
});

test("a step that ran is not called unstarted for another one of the reply with its ID", () => {
  const end = { type: "tool_execution_end", toolCallId: "same", toolName: "bash" } as const;
  const ran = { ...end, result: undefined, isError: true, durationMs: 5 };
  const unstarted = { ...end, result: undefined, isError: true };
  for (const ends of [
    [ran, unstarted],
    [unstarted, ran],
  ]) {
    const steps = unstartedSteps();
    ends.forEach(steps.ended);
    const message = stoppedResult("same");
    expect([steps.reworded(message), steps.reworded(message)]).toEqual([undefined, undefined]);
  }
});

for (const second of ["shared-1", "shared/1"]) {
  test(`a step with the ID ${second} is saved as not run beside one with the ID shared`, async () => {
    const calls = [
      { ...bash("rm a"), id: "shared" },
      { ...bash("touch b"), id: second },
    ];
    await withPi({ calls }, async (pi) => {
      await pi.stopOnce(() => pi.asked.length === 1);
      expect(pi.made("b")).toBe(false);
      expect(await pi.reopened()).toEqual([
        notRun("shared", AT_QUESTION),
        notRun(second, BEFORE_IT),
      ]);
    });
  });
}

test("a closed question does not speak for a step that ran with the same ID", () => {
  const steps = unstartedSteps();
  const end = { type: "tool_execution_end", toolName: "bash", result: undefined } as const;
  steps.ended({ ...end, toolCallId: "shared/1", isError: true, durationMs: 5 });
  steps.questionEnded("shared/1", NOT_RUN_CLICK);
  expect(steps.reworded(stoppedResult("shared/1"))).toBeUndefined();
});

test("the saved outputs stay within their limit, and a large reply makes room for why a step was not run", () => {
  const large = (length: number) => ({
    content: [{ type: "text", text: "x".repeat(length) }],
    details: { screenMode: "drive" },
  });
  const mark = { details: { shellUndoMark: "Deletes files" } };
  const nestedOutputs = { 1: large(16_000), 2: mark, 3: large(16_500) };
  const size = (outputs: unknown) => Buffer.byteLength(JSON.stringify(outputs));
  expect(size(nestedOutputs)).toBeLessThanOrEqual(32 * 1024);
  const steps = unstartedSteps();
  steps.questionEnded("outer/4", NOT_RUN_CLICK);
  const sentence = { content: [{ type: "text", text: NOT_RUN_CLICK }] };
  expect(size({ ...nestedOutputs, 4: sentence })).toBeGreaterThan(32 * 1024);
  const saved = steps.reworded({
    ...stoppedResult("outer"),
    details: { calls: [], nestedOutputs },
    nestedCalls: {
      calls: [{ id: "outer/4", name: ACT, status: "error", error: ABORTED }],
      complete: true,
    },
  })?.details;
  expect(saved).toEqual({
    calls: [],
    nestedOutputs: { 1: nestedOutputs[1], 2: mark, 4: sentence },
  });
  expect(size((saved as { nestedOutputs: unknown }).nestedOutputs)).toBeLessThanOrEqual(32 * 1024);
});

for (const [what, call, clicked] of [
  ["a step", { tool: ACT, args: click.args }, 0],
  ["a step of a script", script(`await tools.${ACT}({ lines: ["click 1 2"] })`), 1],
  ["the click of screen_do", click, 1],
] as const) {
  test(`${what} that had begun when Stop came keeps its own words`, async () => {
    await withPi({ calls: [call], level: "drive" }, async (pi) => {
      await pi.stopOnce(() => pi.begun.length === 1);
      const rows = await pi.reopened();
      expect(rows.filter((row) => row.notRun)).toEqual([]);
      expect(rows[clicked]).toMatchObject({
        status: "error",
        says: ABORTED,
        undo: "May have acted in a live app",
      });
    });
  });
}
