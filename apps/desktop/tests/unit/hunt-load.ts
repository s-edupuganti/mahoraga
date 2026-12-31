import { expect, test } from "@playwright/test";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { wasHeldBack } from "../../contracts/held-step";
import {
  PERMISSION_LEVELS,
  type PermissionLevel,
  type ScreenCompanionState,
} from "../../contracts/mahoraga";
import { FREEFALL_STOPPED_NOTE } from "../../contracts/screen-outcome";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Mahoraga itself, which every thread shares. */
export function startApp(firstLevel: PermissionLevel, answerLimitMs?: () => number | undefined) {
  let level = firstLevel;
  let screenIs: (state: ScreenCompanionState) => void = () => undefined;
  const stops: string[] = [];
  const extension = createMahoragaExtension({
    stopped: {
      found: (callId) => stops.push(callId),
      working: () => stops.push("working"),
    },
    settings: () => ({ defaultLevel: level, shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
    answerLimitMs,
    screen: {
      subscribe: (listener) => {
        screenIs = listener;
        return () => undefined;
      },
    },
  });
  return {
    extension,
    stops,
    screenIs: (state: ScreenCompanionState) => screenIs(state),
    setLevel: (next: PermissionLevel) => {
      level = next;
    },
  };
}

export async function load(
  level: PermissionLevel,
  tools: readonly Partial<ToolInfo>[] = [],
  app = startApp(level),
) {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    getAllTools: () => tools,
  } as unknown as ExtensionAPI;
  await app.extension(pi);
  const notices: string[] = [];
  const asked: string[] = [];
  let answer: boolean | Promise<boolean> = true;
  let runSignal: AbortSignal | undefined;
  const ctx = (hasUI: boolean) => ({
    cwd: "/project",
    hasUI,
    hasPendingMessages: () => false,
    // As Pi does it: a stopped run's signal is gone once the run is over.
    get signal() {
      return runSignal;
    },
    sessionManager: { getSessionId: () => "thread-1", getSessionFile: () => undefined },
    ui: {
      notify: (message: string) => notices.push(message),
      // As the app does it: a stopped run answers its question with a no.
      confirm: (title: string, message: string, { signal }: { signal?: AbortSignal } = {}) => {
        if (signal?.aborted) return Promise.resolve(false);
        asked.push(`${title}: ${message}`);
        const stopped = new Promise<boolean>((resolve) => {
          signal?.addEventListener("abort", () => resolve(false));
        });
        return Promise.race([answer, stopped]);
      },
    },
  });
  return {
    asked,
    notices,
    screenIs: app.screenIs,
    setLevel: app.setLevel,
    stops: app.stops,
    otherThread: () => load(level, tools, app),
    setAnswer: (next: boolean | Promise<boolean>) => {
      answer = next;
    },
    stopWith: (signal: AbortSignal | undefined) => {
      runSignal = signal;
    },
    steer: () => handlers.get("input")?.({ type: "input", streamingBehavior: "steer" }, ctx(true)),
    reply: (...calls: (readonly [string, Record<string, unknown>])[]) => {
      const content = calls.map(([name, args]) => ({ type: "toolCall", name, arguments: args }));
      return handlers.get("message_end")?.(
        { type: "message_end", message: { role: "assistant", content } },
        ctx(true),
      );
    },
    /** A new message from the person, as Pi reports it when the agent takes it up. */
    say: () =>
      handlers.get("message_start")?.(
        { type: "message_start", message: { role: "user", content: "Next." } },
        ctx(true),
      ),
    call: (
      toolName: string,
      input: Record<string, unknown>,
      hasUI = true,
      toolCallId = "t1",
      parentToolCallId?: string,
    ) =>
      handlers.get("tool_call")?.(
        { type: "tool_call", toolCallId, toolName, input, parentToolCallId },
        ctx(hasUI),
      ),
    result: (
      toolName: string,
      input: Record<string, unknown>,
      text: string | readonly string[],
      isError = false,
      toolCallId = "t1",
    ) =>
      handlers.get("tool_result")?.(
        {
          type: "tool_result",
          toolCallId,
          toolName,
          input,
          content: (typeof text === "string" ? [text] : text).map((reply) => ({
            type: "text",
            text: reply,
          })),
          details: { server: "freefall" },
          isError,
        },
        ctx(true),
      ),
  };
}
