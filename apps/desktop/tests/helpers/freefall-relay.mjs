#!/usr/bin/env node
// A stand-in for `freefall mcp` that works as Freefall's own does. It knows nothing itself. At each
// call it reads the token and asks whoever has the control socket then. When nobody takes the
// request, it answers from a session of its own, where every Stop "stopped" and no task is known.
import { appendFileSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [folder, markers] = process.argv.slice(2);
appendFileSync(join(markers, "initialized.txt"), `${process.pid}\n`);
const at = join(folder, `control-${process.env.FREEFALL_PORT}`);
const TOOLS = {
  observe: {},
  act: { lines: { type: "array", items: { type: "string" } } },
  run_task: { text: { type: "string" } },
  task_status: { id: { type: "integer" } },
  tasks: {},
  stop: {},
};
const OWN = {
  stop: { value: { stopped: true } },
  tasks: { value: [] },
  run_task: { value: { task_id: 1, state: "active" } },
};

const ask = (request) =>
  new Promise((answer) => {
    let text = "";
    const socket = createConnection(`${at}.sock`);
    socket.on("connect", () => {
      const token = readFileSync(`${at}.token`, "utf8").trim();
      socket.write(`${JSON.stringify({ ...request, token })}\n`);
    });
    socket.on("data", (data) => (text += data));
    socket.on("end", () => answer(JSON.parse(text)));
    socket.on("error", () => answer({}));
  });

async function call(name, args) {
  const op = name.replace("freefall_", "");
  let reply = await ask({ ...args, op });
  if (reply.error === "unauthorized" || Object.keys(reply).length === 0)
    reply = OWN[op] ?? { error: "unknown task: not started in this app session" };
  const text = reply.error ?? JSON.stringify(reply.value);
  return { content: [{ type: "text", text }], isError: reply.error !== undefined };
}

async function handle({ method, params }) {
  if (method === "initialize")
    return {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "freefall-relay", version: "1.0.0" },
    };
  if (method === "tools/list")
    return {
      tools: Object.entries(TOOLS).map(([name, properties]) => ({
        name: `freefall_${name}`,
        description: name,
        inputSchema: { type: "object", properties },
      })),
    };
  return method === "tools/call" ? call(params.name, params.arguments) : {};
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = await handle(request);
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
});
