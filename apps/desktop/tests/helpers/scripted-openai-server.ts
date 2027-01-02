import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface ScriptedChatMessage {
  readonly role: string;
  readonly content: string;
  /** Data URLs of the pictures in the message. */
  readonly images: readonly string[];
}

export interface ScriptedChatRequest {
  readonly messages: readonly ScriptedChatMessage[];
  readonly toolNames: readonly string[];
}

/**
 * One model reply: plain text, tool calls that pi runs before asking again, an error as the
 * provider tells it, or a connection that breaks off.
 */
export type ScriptedReply =
  | { readonly status: number; readonly error: Readonly<Record<string, unknown>> }
  | { readonly breaksOff: true }
  | {
      readonly text: string;
      /** The answer stays unfinished, as while a model is still writing it. */
      readonly goesOn?: boolean;
    }
  | {
      readonly tool: string;
      readonly args: Readonly<Record<string, unknown>>;
      /** `scripted-call-<number>` when omitted. */
      readonly id?: string;
      /** More calls in the same reply, in order. */
      readonly further?: readonly {
        readonly tool: string;
        readonly args: Readonly<Record<string, unknown>>;
        readonly id: string;
      }[];
    };

export interface ScriptedOpenAiServer {
  readonly baseUrl: string;
  readonly requests: readonly ScriptedChatRequest[];
  readonly close: () => Promise<void>;
}

/**
 * An OpenAI-compatible chat endpoint whose replies a test scripts from the request, so a
 * real pi agent loop runs real tools without a provider login.
 */
export async function startScriptedOpenAiServer(
  reply: (request: ScriptedChatRequest) => ScriptedReply | Promise<ScriptedReply>,
  options: { /** The only key accepted; any key is when omitted. */ readonly apiKey?: string } = {},
): Promise<ScriptedOpenAiServer> {
  const requests: ScriptedChatRequest[] = [];
  let calls = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    const send = async () => {
      if (
        options.apiKey &&
        (request.headers["x-api-key"] ?? request.headers.authorization?.replace(/^Bearer /, "")) !==
          options.apiKey
      ) {
        response.writeHead(401, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "No auth credentials found" } }));
        return;
      }
      const payload = JSON.parse(body) as {
        messages?: { role: string; content: unknown }[];
        tools?: { function?: { name?: string } }[];
      };
      const scripted: ScriptedChatRequest = {
        messages: (payload.messages ?? []).map((message) => ({
          role: message.role,
          content: contentText(message.content),
          images: contentImages(message.content),
        })),
        toolNames: (payload.tools ?? []).flatMap((tool) =>
          tool.function?.name ? [tool.function.name] : [],
        ),
      };
      requests.push(scripted);
      const next = await reply(scripted);
      if (response.destroyed) return;
      if ("breaksOff" in next) {
        request.socket.destroy();
        return;
      }
      if ("status" in next) {
        response.writeHead(next.status, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: next.error }));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: unknown, finishReason: string | null) =>
        response.write(
          `data: ${JSON.stringify({
            id: "scripted",
            object: "chat.completion.chunk",
            model: "scripted",
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      if ("tool" in next) {
        calls += 1;
        chunk(
          {
            role: "assistant",
            tool_calls: [next, ...(next.further ?? [])].map(({ id, tool, args }, index) => ({
              index,
              id: id ?? `scripted-call-${calls}`,
              type: "function",
              function: { name: tool, arguments: JSON.stringify(args) },
            })),
          },
          null,
        );
        chunk({}, "tool_calls");
      } else {
        chunk({ role: "assistant", content: next.text }, null);
        if (next.goesOn) return;
        chunk({}, "stop");
      }
      response.end("data: [DONE]\n\n");
    };
    request.on("end", () => {
      void send().catch((error: unknown) => {
        response.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => {
        const text = typeof part === "object" && part ? (part as { text?: unknown }).text : "";
        return typeof text === "string" ? text : "";
      })
      .join("");
  }
  return "";
}

function contentImages(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: unknown) => {
    const image = (part as { image_url?: { url?: unknown } } | null)?.image_url;
    return typeof image?.url === "string" ? [image.url] : [];
  });
}
