#!/usr/bin/env node
// A minimal MCP server over stdio (newline-delimited JSON-RPC) for tests. Its tools:
// `write_marker` appends its `text` to `<markerDir>/called.txt`; `freefall_observe` returns the
// mode and a one-pixel JPEG whose bytes differ on every call; `freefall_set_mode` changes that
// mode, which starts as guide; `freefall_act` does nothing and answers each of its `lines` as
// Freefall does: `(ok)`, or a batch stopped at `click 90 90` (denied) or, in guide mode, at the first
// line that is not a drawing (refused). Connecting writes
// `<markerDir>/initialized.txt`, so a test can tell a session started the server.
// With `practice-only` as the second argument it is Freefall on its Demo model: the mode starts and
// stays dry-run, every act line is simulated, and `freefall_point` has no pointer lane.
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const markerDir = process.argv[2];
const practiceOnly = process.argv[3] === "practice-only";
if (!markerDir) {
  process.stderr.write("usage: mcp-stdio-server.mjs <markerDir> [practice-only]\n");
  process.exit(2);
}
mkdirSync(markerDir, { recursive: true });

const TOOL = {
  name: "write_marker",
  description: "Writes the given text to the test's marker file.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string", description: "Text to write" } },
    required: ["text"],
  },
};

const OBSERVE_TOOL = {
  name: "freefall_observe",
  description: "Returns the latest screen capture.",
  inputSchema: { type: "object", properties: {} },
};

const SET_MODE_TOOL = {
  name: "freefall_set_mode",
  description: "Selects the input mode.",
  inputSchema: {
    type: "object",
    properties: { mode: { type: "string" } },
    required: ["mode"],
  },
};

const ACT_TOOL = {
  name: "freefall_act",
  description: "Runs command lines in the current mode.",
  inputSchema: {
    type: "object",
    properties: { lines: { type: "array", items: { type: "string" } } },
    required: ["lines"],
  },
};

const POINT_TOOL = {
  name: "freefall_point",
  description: "Hands one short mouse step to the pointer lane.",
  inputSchema: {
    type: "object",
    properties: { instruction: { type: "string" } },
    required: ["instruction"],
  },
};

const STOPPED_LINE = "click 90 90";
const DRAWS = /^(?:point|circle|arrow|box|highlight|ellipse|line|label|clear)\b/;

async function act(lines) {
  while (existsSync(join(markerDir, "hold"))) await delay(20);
  const reply = [];
  for (const line of lines) {
    if (line === STOPPED_LINE) {
      reply.push(`${line} (denied: risk 1.00 (not confirmed))`);
      break;
    }
    if (mode === "guide" && !DRAWS.test(line)) {
      reply.push(`${line} (refused: guide mode never acts)`);
      break;
    }
    reply.push(`${line} (${practiceOnly ? "ok, simulated" : "ok"})`);
  }
  return { content: (reply.length ? reply : ["[]"]).map((text) => ({ type: "text", text })) };
}

const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAgAAAQABAAD/wAARCAABAAEDAREAAhEBAxEB/9sAQwAUDg8SDw0UEhASFxUUGB4yIR4cHB49LC4kMklATEtHQEZFUFpzYlBVbVZFRmSIZW13e4GCgU5gjZeMfZZzfoF8/9sAQwEVFxceGh47ISE7fFNGU3x8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDMrkPoD//Z",
  "base64",
);
let looks = 0;
let mode = practiceOnly ? "dry-run" : "guide";

function setMode(next) {
  if (practiceOnly && next !== "dry-run") {
    const text = `Error executing tool ${SET_MODE_TOOL.name}: mode unavailable on this client`;
    return { content: [{ type: "text", text }], isError: true };
  }
  mode = next;
  return { content: [{ type: "text", text: JSON.stringify({ mode }) }] };
}

function observe() {
  looks += 1;
  // Decoders ignore bytes after the end of the image, so each call's picture is distinct.
  const data = Buffer.concat([JPEG, Buffer.from(`look ${looks}`)]).toString("base64");
  return {
    content: [
      { type: "text", text: JSON.stringify({ seq: looks, mode }) },
      { type: "image", data, mimeType: "image/jpeg" },
    ],
  };
}

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function handle(request) {
  switch (request.method) {
    case "initialize":
      appendFileSync(join(markerDir, "initialized.txt"), `${process.pid}\n`);
      return {
        protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "pi-gui-test-server", version: "1.0.0" },
      };
    case "ping":
      return {};
    case "tools/list":
      return {
        tools: [TOOL, OBSERVE_TOOL, SET_MODE_TOOL, ACT_TOOL, ...(practiceOnly ? [POINT_TOOL] : [])],
      };
    case "tools/call": {
      if (request.params?.name === OBSERVE_TOOL.name) return observe();
      if (request.params?.name === SET_MODE_TOOL.name) {
        return setMode(String(request.params.arguments?.mode ?? ""));
      }
      if (request.params?.name === ACT_TOOL.name) {
        return act(request.params.arguments?.lines ?? []);
      }
      if (practiceOnly && request.params?.name === POINT_TOOL.name) {
        const text = `point "${request.params.arguments?.instruction}" (error: no pointer lane)`;
        return { content: [{ type: "text", text }] };
      }
      const text = String(request.params?.arguments?.text ?? "");
      appendFileSync(join(markerDir, "called.txt"), `${text}\n`);
      return { content: [{ type: "text", text: `wrote ${text}` }] };
    }
    default:
      return undefined;
  }
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  // Notifications (no id) need no answer.
  if (request.id === undefined || request.id === null) return;
  const result = await handle(request);
  if (result === undefined) {
    send({ id: request.id, error: { code: -32601, message: `Unknown method ${request.method}` } });
  } else {
    send({ id: request.id, result });
  }
});
