// Inert MCP receiver. Record the actual commands, even if the transport drops
// before replying. Another process started after a disconnect appends to the same log.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [, , record, scenario, data] = process.argv;
const tools = [
  { name: "freefall_observe", inputSchema: { type: "object", properties: {} } },
  {
    name: "freefall_act",
    inputSchema: {
      type: "object",
      properties: { lines: { type: "array", items: { type: "string" } } },
      required: ["lines"],
    },
  },
];
const text = (text) => ({ type: "text", text });
let seq = 0;

function reply(method, params) {
  if (method === "initialize")
    return {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "folder-receiver", version: "1" },
    };
  if (method === "tools/list") return { tools };
  if (method !== "tools/call") return {};
  if (params.name === "freefall_observe")
    return {
      content: [
        text(JSON.stringify({ seq: ++seq, mode: "drive" })),
        { type: "image", data, mimeType: "image/png" },
      ],
    };
  if (params.name !== "freefall_act") throw Error("Unexpected tool");
  const { lines } = params.arguments;
  appendFileSync(record, JSON.stringify(lines) + "\n");
  const content = lines.map((line) => {
    if (line === "press return") {
      if (scenario === "lost") process.exit(0);
      if (scenario === "contradiction") return text("press tab (ok)");
      if (scenario === "refusal")
        return text(
          line +
            ' (denied: the focused element is textfield "save", where Return may send (not confirmed))',
        );
    }
    return text(line + " (ok)");
  });
  return { content };
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, params, id } = JSON.parse(line);
  if (id == null) return;
  const result = reply(method, params);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
});
