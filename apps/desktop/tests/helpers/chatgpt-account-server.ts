import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface ChatGptAccountServer {
  readonly baseUrl: string;
  readonly asked: readonly { readonly model: string; readonly prompt: string }[];
  readonly close: () => Promise<void>;
}

export async function startChatGptAccountServer(options: {
  readonly listed: readonly string[];
  readonly refused: readonly string[];
}): Promise<ChatGptAccountServer> {
  const asked: { model: string; prompt: string }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      if (request.url === "/v1/models") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            models: options.listed.map((slug) => ({ slug, visibility: "list" })),
          }),
        );
        return;
      }
      const payload = JSON.parse(body) as { model: string; input: unknown };
      asked.push({ model: payload.model, prompt: JSON.stringify(payload.input) });
      if (options.refused.includes(payload.model)) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "model_not_found",
              message: `The '${payload.model}' model is not supported when using Codex with a ChatGPT account.`,
              subreason: "model_not_in_accessible_catalog",
            },
          }),
        );
        return;
      }
      const text = `Answer from ${payload.model}`;
      const item = {
        id: "message",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id: "response" } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...item, status: "in_progress", content: [] },
        },
        {
          type: "response.content_part.added",
          output_index: 0,
          content_index: 0,
          item_id: "message",
          part: { type: "output_text", text: "", annotations: [] },
        },
        {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          item_id: "message",
          delta: text,
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: "response",
            status: "completed",
            output: [item],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ]) {
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    asked,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
