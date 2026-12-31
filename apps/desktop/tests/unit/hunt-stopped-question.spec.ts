import { expect, test } from "@playwright/test";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createActivityLog } from "../../electron/application/activity-log";
import { act, EYES, handOver, look, screen, startPi, until, type Call } from "./hunt-pi";

const inert =
  (ran: string[]): ExtensionFactory =>
  (api) =>
    api.registerTool({
      name: "bash",
      label: "bash",
      description: "bash",
      parameters: { type: "object", properties: {} } as never,
      execute: async (_id, input) => {
        ran.push(JSON.stringify(input));
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    });

const CASES: readonly (readonly [string, Call, boolean?])[] = [
  ["a delete", { tool: "bash", args: { command: "rm -rf build" } }],
  ["a push", { tool: "bash", args: { command: "git push" } }],
  ["a raw click", { tool: screen("act"), args: { lines: ["click 1 2"] } }],
  ["a click", act("click 1 2")],
  ["a delegated click", act("click 1 2"), true],
];

for (const [what, step, delegated] of CASES) {
  test(`Stop while ${what} waits for its yes leaves no mark that it cannot be undone`, async () => {
    const ran: string[] = [];
    const pi = await startPi({
      level: "look",
      extra: [inert(ran)],
      ...(delegated ? { choice: EYES, chat: [handOver], eyes: [look, step] } : { chat: [step] }),
      answer: (_message, signal) =>
        new Promise<boolean>((done) => signal?.addEventListener("abort", () => done(false))),
    });
    const lines: string[] = [];
    const log = createActivityLog((event, fields = {}) =>
      lines.push(`${event} ${JSON.stringify(fields)}`),
    );
    pi.session.subscribe((event) => {
      const base = {
        sessionRef: { workspaceId: "w", sessionId: "s" },
        timestamp: new Date().toISOString(),
      };
      if (event.type === "tool_execution_start")
        log.sessionEvent({
          ...base,
          type: "toolStarted",
          callId: event.toolCallId,
          toolName: event.toolName,
          input: event.args as unknown,
          ...(event.parentToolCallId ? { parentCallId: event.parentToolCallId } : {}),
        } as SessionDriverEvent);
      if (event.type === "tool_execution_end")
        log.sessionEvent({
          ...base,
          type: "toolFinished",
          callId: event.toolCallId,
          success: !event.isError,
          output: event.result as unknown,
        } as SessionDriverEvent);
    });
    const running = pi.session.prompt("Go on.");
    await until(() => pi.asked.length === 1);
    await pi.session.abort();
    await running;
    const rows = pi.rows();
    await pi.session.dispose();
    console.log(
      JSON.stringify(rows),
      lines.filter((line) => line.startsWith("step.finished")).join("\n"),
    );
    expect(ran).toEqual([]);
    expect(pi.steps.filter((done) => done !== "look")).toEqual([]);
    expect.soft(rows.map(([, , mark]) => mark).filter(Boolean)).toEqual([]);
    const acted = lines.filter((line) =>
      /"tool":"(?:bash|mcp__freefall__freefall_act)"/.test(line),
    );
    expect(
      acted.filter((line) => line.startsWith("step.finished") && line.includes('"allowed"')),
    ).toEqual([]);
  });
}
