import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Reply = readonly string[] | string | Error;
interface Outcome {
  readonly result: { readonly content: readonly object[]; readonly details?: unknown };
  readonly isError: boolean;
}
export const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;
const PICTURE = { type: "image", data: "cGljdHVyZQ==", mimeType: "image/jpeg" };

/** One Mahoraga with one inert Freefall, and as many threads as a test wants. The app shares the
 * extension between its threads in the same way (`main.ts`). */
export function oneScreen(
  freefall: (tool: string, input: Record<string, unknown>, thread: string) => Reply,
  level: PermissionLevel = "drive",
) {
  const extension = createMahoragaExtension({
    stopped: { found: () => undefined, working: () => undefined },
    settings: () => ({ defaultLevel: level, shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
    screen: { subscribe: () => () => undefined },
  });

  return async function openThread(name: string) {
    const handlers = new Map<string, Handler[]>();
    const tools = new Map<string, ToolDefinition>();
    const asked: string[] = [];
    const { signal } = new AbortController();
    let answer: (yes: boolean) => void = () => undefined;
    let calls = 0;
    await extension({
      on: (event: string, handler: Handler) =>
        handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
      getAllTools: () => [{ name: screen("act"), exposure: "direct" }, ...tools.values()],
    } as unknown as ExtensionAPI);
    const ctx = {
      cwd: "/project",
      hasUI: true,
      signal,
      hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => name, getSessionFile: () => undefined },
      ui: {
        notify: () => undefined,
        confirm: (_title: string, message: string) => {
          asked.push(message);
          return new Promise<boolean>((resolve) => (answer = resolve));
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
      input: Record<string, unknown>,
      parentToolCallId?: string,
    ) {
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
      if (gate?.block)
        return { result: { content: [{ type: "text", text: gate.reason }] }, isError: true };
      const done = await execute(toolCallId, toolName, input);
      const changed = await emit("tool_result", { ...call, ...done.result, isError: done.isError });
      return { ...done, result: { ...done.result, ...(changed as object | undefined) } };
    }

    async function execute(
      id: string,
      toolName: string,
      input: Record<string, unknown>,
    ): Promise<Outcome> {
      const own = tools.get(toolName);
      if (own) {
        const executeTool = (child: string, args: Record<string, unknown>) => step(child, args, id);
        const result = await own.execute(id, input as never, signal, undefined, {
          ...ctx,
          executeTool,
        } as never);
        return { result: result as Outcome["result"], isError: false };
      }
      const tool = toolName.slice(screen("").length);
      const reply = freefall(tool, input, name);
      if (reply instanceof Error)
        return { result: { content: [{ type: "text", text: reply.message }] }, isError: true };
      const content: object[] = [reply].flat().map((text) => ({ type: "text", text }));
      return {
        result: { content: tool === "observe" ? [...content, PICTURE] : content },
        isError: false,
      };
    }

    const says = () => emit("message_start", { message: { role: "user", content: "Go on." } });
    await emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    await says();
    return {
      asked,
      says,
      /** The run is over. */
      ends: () => emit("agent_settled", {}),
      answer: (yes: boolean) => answer(yes),
      run: async (toolName: string, input: Record<string, unknown> = {}) => {
        const { result } = await step(toolName, input);
        return result.content
          .map((part) => ("text" in part ? String(part.text) : "[picture]"))
          .join("\n");
      },
    };
  };
}
