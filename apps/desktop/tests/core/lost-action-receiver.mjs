// Freefall's screen tools for freefall-lost-action.spec.ts. Each connection is a process of its own.
// It writes down every action it takes, with its own ID, before it answers, and waits for the test to
// decide in a file named after the action: `ok` answers it, `gone` ends this connection without an
// answer. The end of a connection is written down too.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const [, , folder, picture] = process.argv;
const connection = process.pid;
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
const text = (words) => ({ type: "text", text: words });
let seq = 0;

const record = (what) =>
  appendFileSync(join(folder, "record.jsonl"), `${JSON.stringify({ connection, ...what })}\n`);
function end() {
  record({ ended: true });
  process.exit();
}

async function act(action) {
  record({ action });
  const file = join(folder, action);
  let decision = "";
  while (!decision) {
    await delay(20);
    // The file can be there a moment before its word is.
    if (existsSync(file)) decision = readFileSync(file, "utf8");
  }
  if (decision === "gone") end();
  return { content: [text(`${action} (ok)`)] };
}

function reply(method, params) {
  if (method === "initialize")
    return {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "lost-action-receiver", version: "1" },
    };
  if (method === "tools/list") return { tools };
  if (method !== "tools/call") return {};
  if (params.name === "freefall_act") return act(params.arguments.lines.join("; "));
  return {
    content: [
      text(JSON.stringify({ seq: ++seq, mode: "drive" })),
      { type: "image", data: picture, mimeType: "image/png" },
    ],
  };
}

createInterface({ input: process.stdin })
  .on("line", async (line) => {
    const { method, params, id } = JSON.parse(line);
    if (id == null) return;
    const result = await reply(method, params);
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  })
  .on("close", end);
