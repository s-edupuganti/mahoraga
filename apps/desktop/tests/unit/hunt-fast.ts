import { screenOutcomeOf } from "../../contracts/screen-outcome";
import { screenRefusalWords, screenRowWords } from "../../contracts/screen-words";
import { undoMarkOf } from "../../contracts/undo-mark";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Content = readonly { readonly type: string; readonly text?: string }[];
interface Outcome {
  readonly result: { readonly content: Content; readonly details?: unknown };
  readonly isError: boolean;
}
export type Freefall = (
  tool: string,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
) => string | readonly string[] | Error | Promise<string>;

export const PREFIX = "mcp__freefall__freefall_";
export const PICTURE = { type: "image", data: "cGljdHVyZQ==", mimeType: "image/jpeg" };
export const TASK = { task_id: 7, title: "Export", state: "active", notes: [], origin: "model" };

export async function load(level: PermissionLevel, mode: string, freefall: Freefall) {
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, ToolDefinition>();
  let exposure = "direct";
  await createMahoragaExtension({
    stopped: { found: () => undefined, working: () => undefined },
    settings: () => ({ defaultLevel: level, shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
    screen: { subscribe: () => () => undefined },
  })({
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    getAllTools: () => [{ name: `${PREFIX}act`, exposure }, ...tools.values()],
  } as unknown as ExtensionAPI);

  const asked: string[] = [];
  const steps: string[] = [];
  let answer = true;
  const abort = new AbortController();
  const hostCtx = {
    cwd: "/project",
    hasUI: true,
    ui: {
      confirm: (_title: string, message: string) => {
        asked.push(message);
        return Promise.resolve(answer);
      },
    },
  };
  const emit = async (type: string, event: object) =>
    handlers.get(type)?.({ type, ...event }, hostCtx);

  async function pipeline(
    call: { toolCallId: string; toolName: string; input: Record<string, unknown> },
    execute: () => Promise<Outcome>,
  ): Promise<Outcome> {
    const gate = (await emit("tool_call", call)) as { block?: boolean; reason: string } | undefined;
    if (gate?.block) {
      return {
        result: { content: [{ type: "text", text: gate.reason }], details: {} },
        isError: true,
      };
    }
    const { result, isError } = await execute();
    const changed = await emit("tool_result", { ...call, ...result, isError });
    return { result: { ...result, ...(changed as object | undefined) }, isError };
  }

  async function executeTool(
    toolName: string,
    input: Record<string, unknown>,
    options: { signal?: AbortSignal } = {},
  ) {
    const tool = toolName.slice(PREFIX.length);
    steps.push(tool);
    return pipeline(
      { toolCallId: `outer/${steps.length}`, toolName, input, parentToolCallId: "outer" } as never,
      async () => {
        const reply = await freefall(tool, input, options.signal ?? abort.signal);
        const texts =
          reply instanceof Error ? [reply.message] : typeof reply === "string" ? [reply] : reply;
        const content = texts.map((text) => ({ type: "text", text }));
        return {
          result: {
            content: tool === "observe" ? [...content, PICTURE] : content,
            details: { server: "freefall" },
          },
          isError: reply instanceof Error,
        };
      },
    );
  }

  await emit("before_agent_start", { systemPromptOptions: { sections: {} } });
  await emit("tool_result", {
    toolCallId: "look",
    toolName: `${PREFIX}observe`,
    input: {},
    content: [{ type: "text", text: JSON.stringify({ mode }) }],
    isError: false,
  });
  return {
    asked,
    steps,
    tools,
    abort,
    refuse: () => {
      answer = false;
    },
    hide: async () => {
      exposure = "hidden";
      await emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    },
    run: async (name: string, input: Record<string, unknown>) => {
      const { result, isError } = await pipeline(
        { toolCallId: "outer", toolName: name, input },
        async () => ({
          result: (await tools
            .get(name)
            ?.execute("outer", input as never, abort.signal, undefined, {
              ...hostCtx,
              executeTool,
            } as never)) as Outcome["result"],
          isError: false,
        }),
      );
      const row = {
        toolName: name,
        input,
        status: isError ? ("error" as const) : ("success" as const),
        output: result,
      };
      return {
        isError,
        texts: result.content.flatMap(({ text }) => (text === undefined ? [] : [text])),
        pictures: result.content.filter(({ type }) => type === "image").length,
        words: screenRowWords(row),
        outcome: screenOutcomeOf(row),
        mark: undoMarkOf(row),
        refusal: screenRefusalWords(row),
      };
    },
  };
}

const acting =
  (mode: string, replies: readonly string[] | Error): Freefall =>
  (tool) =>
    tool === "act" ? replies : JSON.stringify({ seq: 2, mode, label: "Idle" });

const CLICKS = { lines: ['open "Calculator"', "click 10 20"] };
const CLICKED = ['open "Calculator" (ok)', "click 10 20 (ok)"];
