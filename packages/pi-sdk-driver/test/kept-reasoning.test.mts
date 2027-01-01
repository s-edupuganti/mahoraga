import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { startMessagesApi, type Asked } from "./fixtures/messages-api.mts";

/**
 * Claude Opus 5.6 uses its earlier reasoning only while everything before it is sent as it was then.
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
 *
 * What counts as the same: not where the service keeps its cache, nor how plain text is written.
 */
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
  const { asked, baseUrl } = await startMessagesApi(t, [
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
