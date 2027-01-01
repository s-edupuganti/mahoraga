import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ConfirmDialogOptions } from "@pi-gui/pi-sdk-driver";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { builtInScreenTool, builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { screenToolName } from "../../contracts/screen-tools";
import { screenRowWords } from "../../contracts/screen-words";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Reply = readonly string[] | string | Error;
type Input = Record<string, unknown>;
type Outcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;
type Run = (toolName: string, input?: Input) => Promise<string>;

export const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;
export const builtIn = builtInScreenToolName;
const PICTURE = { type: "image", data: "cGljdHVyZQ==", mimeType: "image/jpeg" };
const EYES = { provider: "eyes", modelId: "eyes-1" };

const wordsOf = ({ content }: Outcome["result"]) =>
  content.map((part) => ("text" in part ? String(part.text) : "[picture]")).join("\n");

/** One Mahoraga with one inert screen, and as many threads as a test wants. The app shares the
 * extension between its threads in the same way (`main.ts`). */
export function oneScreen(
  tools: (tool: string, input: Input, thread: string) => Reply | Promise<Reply>,
  {
    level = "drive",
    offered = [screen("act")],
    worker,
    lastCheck,
  }: {
    readonly level?: PermissionLevel;
    readonly offered?: readonly string[];
    /** What the other model does once it is handed the screen. */
    readonly worker?: (run: Run) => Promise<void>;
    readonly lastCheck?: Parameters<typeof createMahoragaExtension>[0]["lastCheck"];
  } = {},
) {
  const extension = createMahoragaExtension({
    stopped: { found: () => undefined, working: () => undefined },
    settings: () => ({ defaultLevel: level, shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
    screen: { subscribe: () => () => undefined },
    lastCheck,
    ...(worker
      ? {
          screenModel: {
            choice: () => EYES,
            start: async ({ tools: given }) =>
              ({
                model: { input: ["image"] },
                modelRuntime: { hasConfiguredAuth: () => true },
                agent: { abort: () => undefined },
                messages: [],
                getSessionStats: () => ({ tokens: { total: 0 }, cost: 0 }),
                prompt: () =>
                  worker(async (toolName, input = {}) => {
                    const tool = given.find(({ name }) => name === toolName)!;
                    return wordsOf(
                      await tool.execute("eyes", input as never, undefined, undefined, {} as never),
                    );
                  }),
                abort: async () => undefined,
                dispose: () => undefined,
              }) as never,
          },
        }
      : {}),
  });

  return async function openThread(name: string) {
    const handlers = new Map<string, Handler[]>();
    const own = new Map<string, ToolDefinition>();
    const asked: string[] = [];
    const rows: (string | undefined)[] = [];
    let run = new AbortController();
    let answer: (yes: boolean) => void = () => undefined;
    let calls = 0;
    await extension({
      on: (event: string, handler: Handler) =>
        handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: (tool: ToolDefinition) => own.set(tool.name, tool),
      getAllTools: () => [
        ...offered.map((tool) => ({ name: tool, exposure: "direct" })),
        ...own.values(),
      ],
    } as unknown as ExtensionAPI);
    const ctx = {
      cwd: "/project",
      hasUI: true,
      get signal() {
        return run.signal;
      },
      tools: offered.map((tool) => ({ name: tool, label: tool, description: "", parameters: {} })),
      model: { provider: "chat", id: "chat-1" },
      modelRegistry: {
        find: () => undefined,
        getProviderDisplayName: (provider: string) => provider,
      },
      hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => name, getSessionFile: () => undefined },
      ui: {
        notify: () => undefined,
        confirm: (_title: string, message: string, { signal }: ConfirmDialogOptions = {}) => {
          asked.push(message);
          return new Promise<boolean>((resolve) => {
            answer = resolve;
            signal?.addEventListener("abort", () => resolve(false));
          });
        },
      },
    };
    async function emit(type: string, event: object) {
      let last: unknown;
      for (const handler of handlers.get(type) ?? [])
        last = (await handler({ type, ...event }, ctx)) ?? last;
      return last;
    }

    async function step(
      toolName: string,
      input: Input,
      parentToolCallId?: string,
    ): Promise<Outcome> {
      const toolCallId = parentToolCallId ? `${parentToolCallId}/${++calls}` : `${name}-${++calls}`;
      const call = {
        toolCallId,
        toolName,
        input,
        ...(parentToolCallId ? { parentToolCallId } : {}),
      };
      if (!parentToolCallId)
        await emit("message_end", {
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: input }],
          },
        });
      const gate = (await emit("tool_call", call)) as
        { block?: boolean; reason: string } | undefined;
      const done = gate?.block
        ? { result: { content: [{ type: "text", text: gate.reason }] }, isError: true }
        : await execute(toolCallId, toolName, input);
      // Pi tells nobody about the result of a call that was blocked.
      const changed = gate?.block
        ? undefined
        : await emit("tool_result", { ...call, ...done.result, isError: done.isError });
      const output = { ...done.result, ...(changed as object | undefined) };
      const status = done.isError ? ("error" as const) : ("success" as const);
      if (!parentToolCallId) rows.push(screenRowWords({ toolName, input, output, status }));
      return { ...done, result: output, toolCall: { id: toolCallId, name: toolName } } as Outcome;
    }

    async function execute(
      id: string,
      toolName: string,
      input: Input,
    ): Promise<{ readonly result: object; readonly isError: boolean }> {
      const mine = own.get(toolName);
      if (mine) {
        const executeTool = (child: string, args: Input) => step(child, args, id);
        const result = await mine.execute(id, input as never, run.signal, undefined, {
          ...ctx,
          executeTool,
        } as never);
        return { result, isError: false };
      }
      const tool = screenToolName(toolName) ?? builtInScreenTool(toolName) ?? toolName;
      const reply = await tools(tool, input, name);
      if (reply instanceof Error)
        return { result: { content: [{ type: "text", text: reply.message }] }, isError: true };
      const content: object[] = [reply].flat().map((text) => ({ type: "text", text }));
      return {
        result: { content: tool === "observe" ? [...content, PICTURE] : content },
        isError: false,
      };
    }

    const says = () => {
      run = new AbortController();
      return emit("message_start", { message: { role: "user", content: "Go on." } });
    };
    await emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    await says();
    return {
      asked,
      /** The words of each row, as a person reads them. */
      rows,
      says,
      /** The run is over. */
      ends: () => emit("agent_settled", {}),
      /** The person presses Stop. The run settles later. */
      stops: () => run.abort(),
      closes: () => emit("session_shutdown", {}),
      answer: (yes: boolean) => answer(yes),
      run: (async (toolName, input = {}) => wordsOf((await step(toolName, input)).result)) as Run,
    };
  };
}
