import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface ScriptedClaudeRequest {
  readonly model: string;
  /** All messages as they were sent. */
  readonly messages: string;
  readonly toolNames: readonly string[];
  /** What a reply builds on, in its order: the instructions with the tools, then each message. Without
   * the marks for the cache, and with plain text written as it is beside other parts. */
  readonly parts: readonly string[];
}

/** One reply: plain text, a step that Pi runs before it asks again, or a refusal. */
export type ScriptedClaudeReply =
  | { readonly text: string }
  | { readonly tool: string; readonly args: Readonly<Record<string, unknown>> }
  | { readonly refusal: string };

const asPart = (part: unknown) =>
  JSON.stringify(part, (key, value: unknown) =>
    key === "cache_control"
      ? undefined
      : key === "content" && typeof value === "string"
        ? [{ type: "text", text: value }]
        : value,
  );

/** Speaks Anthropic's Messages API on this Mac, and reasons a little before each reply. */
export async function startScriptedAnthropicServer(
  reply: (request: ScriptedClaudeRequest) => ScriptedClaudeReply,
) {
  const requests: ScriptedClaudeRequest[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      const sent = JSON.parse(body) as {
        model: string;
        system?: unknown;
        messages: unknown[];
        tools?: { name: string }[];
      };
      const asked = {
        model: sent.model,
        messages: JSON.stringify(sent.messages),
        toolNames: (sent.tools ?? []).map(({ name }) => name),
        parts: [{ system: sent.system, tools: sent.tools }, ...sent.messages].map(asPart),
      };
      requests.push(asked);
      const next = reply(asked);
      if ("refusal" in next) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: next.refusal },
          }),
        );
        return;
      }
      const block = (index: number, start: object, delta: object) => [
        { type: "content_block_start", index, content_block: start },
        { type: "content_block_delta", index, delta },
        { type: "content_block_stop", index },
      ];
      const usage = { input_tokens: 1, output_tokens: 1 };
      const id = `reply-${requests.length}`;
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const event of [
        {
          type: "message_start",
          message: { id, type: "message", role: "assistant", content: [], usage },
        },
        ...block(
          0,
          { type: "thinking", thinking: "", signature: "" },
          { type: "signature_delta", signature: `signed ${id}` },
        ),
        ...("tool" in next
          ? block(
              1,
              { type: "tool_use", id: `step-${requests.length}`, name: next.tool, input: {} },
              { type: "input_json_delta", partial_json: JSON.stringify(next.args) },
            )
          : block(1, { type: "text", text: "" }, { type: "text_delta", text: next.text })),
        {
          type: "message_delta",
          delta: { stop_reason: "tool" in next ? "tool_use" : "end_turn" },
          usage,
        },
        { type: "message_stop" },
      ])
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests: requests as readonly ScriptedClaudeRequest[],
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
