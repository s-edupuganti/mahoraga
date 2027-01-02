import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

export interface Asked {
  readonly betas: string;
  readonly body: {
    readonly system: unknown;
    readonly tools: unknown;
    readonly messages: readonly { readonly role: string; readonly content: unknown }[];
    readonly thinking: unknown;
  };
}
export interface Step {
  readonly id: string;
  readonly command: string;
}

/** Answers as the Messages API does, each time with some reasoning and the next of these steps. */
export async function startMessagesApi(t: TestContext, steps: (Step | undefined)[]) {
  const asked: Asked[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      asked.push({
        betas: String(request.headers["anthropic-beta"]),
        body: JSON.parse(body) as Asked["body"],
      });
      const step = steps.shift();
      const number = asked.length;
      const block = (index: number, start: object, delta: object) => [
        { type: "content_block_start", index, content_block: start },
        { type: "content_block_delta", index, delta },
        { type: "content_block_stop", index },
      ];
      const usage = { input_tokens: 1, output_tokens: 1 };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const event of [
        {
          type: "message_start",
          message: { id: `m${number}`, type: "message", role: "assistant", content: [], usage },
        },
        ...block(
          0,
          { type: "thinking", thinking: "", signature: "" },
          { type: "signature_delta", signature: `signed ${number}` },
        ),
        ...(step
          ? block(
              1,
              { type: "tool_use", id: step.id, name: "bash", input: {} },
              { type: "input_json_delta", partial_json: JSON.stringify({ command: step.command }) },
            )
          : block(1, { type: "text", text: "" }, { type: "text_delta", text: `Answer ${number}` })),
        { type: "message_delta", delta: { stop_reason: step ? "tool_use" : "end_turn" }, usage },
        { type: "message_stop" },
      ])
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { asked, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
