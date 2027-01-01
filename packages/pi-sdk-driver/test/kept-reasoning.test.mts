import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";

/**
 * Claude Opus 5.6 uses its earlier reasoning only while everything before it is sent as it was then.
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
 */
interface Asked {
  readonly betas: string;
  readonly body: {
    readonly system: unknown;
    readonly tools: unknown;
    readonly messages: readonly { readonly role: string; readonly content: unknown }[];
    readonly thinking: unknown;
  };
}
interface Step {
  readonly id: string;
  readonly command: string;
}

/** Answers as the Messages API does, each time with some reasoning and the next of these steps. */
async function startService(t: TestContext, steps: (Step | undefined)[]) {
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

/** What counts as the same: not where the service keeps its cache, nor how plain text is written. */
const sent = ({ body: { system, tools, messages } }: Asked) =>
  [{ system, tools }, ...messages].map((part) =>
    JSON.stringify(part, (key, value: unknown) =>
      key === "cache_control"
        ? undefined
        : key === "content" && typeof value === "string"
          ? [{ type: "text", text: value }]
          : value,
    ),
  );

/** With `isOlder`, the thread is from before a step got an ID of its own when it is saved. */
async function goOnAfterCrash(t: TestContext, isOlder: boolean) {
  const { asked, baseUrl } = await startService(t, [
    { id: "again", command: "echo one" },
    { id: "again", command: "echo two" },
    undefined,
    { id: "last", command: "echo three" },
    undefined,
    { id: "again", command: "echo four" },
    undefined,
    undefined,
  ]);
  const root = await mkdtemp(join(tmpdir(), "pi-gui-kept-reasoning-"));
  const [agentDir, path] = [join(root, "agent"), join(root, "workspace")];
  await Promise.all([mkdir(agentDir), mkdir(path)]);
  const write = (name: string, value: object) =>
    writeFile(join(agentDir, name), JSON.stringify(value));
  await write("auth.json", { anthropic: { type: "api_key", key: "sk-test" } });
  await write("models.json", { providers: { anthropic: { baseUrl } } });
  await write("settings.json", { packages: [], cacheWarming: "off" });
  const start = () => new PiSdkDriver({ agentDir, catalogFilePath: join(root, "catalogs.json") });

  const before = start();
  const { ref } = await before.createSession(
    { workspaceId: "w", path },
    { initialModel: { provider: "anthropic", modelId: "claude-opus-5-6" } },
  );
  await before.sendUserMessage(ref, { text: "One" });
  await before.sendUserMessage(ref, { text: "Two" });
  const file = (await before.getSessionFilePath(ref))!;
  await before.closeSession(ref);

  // As if the app had gone while the last step ran.
  const lines = (await readFile(file, "utf8")).split("\n");
  const lastStep = lines.findIndex((line) => line.includes("echo three"));
  const own = /"id":"([^"]+)","name":"bash","arguments":{"command":"echo two"/.exec(
    lines.join("\n"),
  );
  assert.ok(own?.[1] && own[1] !== "again");
  const saved = `${lines.slice(0, lastStep + 1).join("\n")}\n`;
  await writeFile(file, isOlder ? saved.replaceAll(`"${own[1]}"`, '"again"') : saved);

  const after = start();
  t.after(() => after.closeSession(ref));
  await after.openSession(ref);
  await after.sendUserMessage(ref, { text: "Three" });
  await after.sendUserMessage(ref, { text: "Four" });

  const requests = [...(isOlder ? [] : asked.slice(0, 4)), ...asked.slice(5)];
  for (const [index, request] of requests.entries()) {
    const earlier = requests[index - 1];
    if (earlier) assert.deepEqual(sent(request).slice(0, sent(earlier).length), sent(earlier));
  }
  const all = JSON.stringify(requests.at(-1)?.body.messages);
  for (const number of [1, 2, 3, 4]) assert.ok(all.includes(`signed ${number}`));
  assert.match(all, /it is not known whether it ran/);
  return requests;
}

await test("Opus 5.6 is sent what it was sent before, also after a repeated step ID and a crash", async (t) => {
  const requests = await goOnAfterCrash(t, false);
  assert.equal(requests.length, 7);
  // For what does change, such as older pictures of the screen that leave: without this the service
  // refuses the whole request.
  for (const { body, betas } of requests) {
    assert.partialDeepStrictEqual(body.thinking, {
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    });
    assert.match(betas, /thinking-binding-controls-2026-08-01/);
  }
});

await test("nor does a request change one of before in an older thread whose steps share an ID", async (t) => {
  assert.equal((await goOnAfterCrash(t, true)).length, 3);
});
