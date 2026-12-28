import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  captureLine,
  capturePath,
  isScreenCapture,
  olderCaptures,
  type Message,
  type Picture,
  type ScreenCapture,
} from "../../electron/mahoraga/captures";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

type Handler = (event: unknown, ctx: unknown) => unknown;

const OBSERVE = "mcp__freefall__freefall_observe";
const TAKEN_AT = Date.UTC(2026, 11, 25, 10, 30, 0);
const SESSION_FILE = join("/sessions", "--work--", "2026-12-25_abc.jsonl");

const picture = (bytes: string, mimeType = "image/jpeg"): Picture => ({
  type: "image",
  data: Buffer.from(bytes).toString("base64"),
  mimeType,
});

function look(bytes: string, minute = 0): ScreenCapture {
  return {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: OBSERVE,
    content: [{ type: "text", text: `{"seq": ${minute}}` }, picture(bytes)],
    isError: false,
    timestamp: TAKEN_AT + minute * 60_000,
  };
}

const user = (text: string): Message => ({ role: "user", content: text, timestamp: TAKEN_AT });

async function load(sessionFile: string | undefined) {
  const handlers = new Map<string, Handler>();
  await createMahoragaExtension({
    settings: () => ({ defaultLevel: "look", shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
    screen: { subscribe: () => () => undefined },
  })({
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => undefined;
    },
  } as unknown as ExtensionAPI);
  const ctx = { sessionManager: { getSessionFile: () => sessionFile } };
  return {
    end: async (message: Message) =>
      handlers.get("message_end")?.({ type: "message_end", message }, ctx),
    sent: async (messages: Message[]) => {
      const result = (await handlers.get("context")?.({ type: "context", messages }, ctx)) as
        { messages: Message[] } | undefined;
      return result?.messages ?? messages;
    },
  };
}

async function makeSession() {
  const folder = await mkdtemp(join(tmpdir(), "mahoraga-captures-"));
  return {
    folder,
    file: join(folder, "session.jsonl"),
    captures: join(folder, "session.captures"),
  };
}

test("only a screen look that carries a picture is a screen capture", () => {
  expect(isScreenCapture(look("a"))).toBe(true);
  for (const toolName of ["screen_do", "screen_task"]) {
    expect(isScreenCapture({ ...look("a"), toolName })).toBe(true);
  }
  expect(isScreenCapture({ ...look("a"), toolName: "read" })).toBe(false);
  expect(isScreenCapture({ ...look("a"), toolName: "mcp__freefall__freefall_act" })).toBe(false);
  expect(isScreenCapture({ ...look("a"), content: [{ type: "text", text: "busy" }] })).toBe(false);
  expect(isScreenCapture(user("look"))).toBe(false);
});

test("every capture but the last is older, even when a later look brought no picture", () => {
  const [first, second, third] = [look("a"), look("b", 1), look("c", 2)];
  const failed = { ...look("d", 3), content: [{ type: "text" as const, text: "busy" }] };
  expect(olderCaptures([user("go"), first, second, third, failed])).toEqual([first, second]);
  expect(olderCaptures([first, user("go")])).toEqual([]);
  const did = { ...second, toolName: "screen_do" };
  expect(olderCaptures([first, did, third])).toEqual([first, did]);
});

test("a capture sits beside its session file, named by its time and its picture", () => {
  const path = capturePath(SESSION_FILE, TAKEN_AT, picture("a"));
  const folder = join("/sessions", "--work--", "2026-12-25_abc.captures");
  expect(path.startsWith(join(folder, "2026-12-25T10-30-00-000Z-"))).toBe(true);
  expect(path).toMatch(/-[0-9a-f]{12}\.jpg$/);
  expect(capturePath(SESSION_FILE, TAKEN_AT, picture("a"))).toBe(path);
  expect(capturePath(SESSION_FILE, TAKEN_AT, picture("b"))).not.toBe(path);
});

test("the file type follows the picture and never adds a folder to the path", () => {
  const extension = (mimeType: string) =>
    capturePath(SESSION_FILE, TAKEN_AT, picture("a", mimeType)).split(/-[0-9a-f]{12}\./)[1];
  expect(extension("image/png")).toBe("png");
  expect(extension("image/../../evil")).toBe("jpg");
});

test("the line says a capture was taken, when, and where the file is", () => {
  const line = captureLine(TAKEN_AT, "/sessions/a.jpg");
  expect(line).toContain("Screen capture taken at 2026-12-25T10:30:00.000Z");
  expect(line).toContain("/sessions/a.jpg");
  expect(line).not.toContain("\n");
});

test("a finished look is written to disk as its picture", async () => {
  const session = await makeSession();
  const harness = await load(session.file);
  await harness.end(look("first"));
  await harness.end({ ...look("not a look"), toolName: "read" });
  const files = await readdir(session.captures);
  expect(files).toHaveLength(1);
  expect(await readFile(join(session.captures, files[0] ?? ""), "utf8")).toBe("first");
});

test("the model is sent the last picture and a line for each older one", async () => {
  const session = await makeSession();
  const harness = await load(session.file);
  const messages = [user("go"), look("first"), look("second", 1), look("third", 2)];
  const before = structuredClone(messages);
  const sent = await harness.sent(messages);
  const firstPath = capturePath(session.file, TAKEN_AT, picture("first"));
  expect(sent[0]).toEqual(messages[0]);
  expect(sent[1]).toEqual({
    ...look("first"),
    content: [
      { type: "text", text: '{"seq": 0}' },
      { type: "text", text: captureLine(TAKEN_AT, firstPath) },
    ],
  });
  expect(JSON.stringify(sent[2])).not.toContain(picture("second").data);
  expect(sent[3]).toEqual(messages[3]);
  expect(messages).toEqual(before);
});

test("an older picture that was never saved is saved before it is left out", async () => {
  const session = await makeSession();
  const harness = await load(session.file);
  await harness.sent([look("first"), look("second", 1)]);
  const path = capturePath(session.file, TAKEN_AT, picture("first"));
  expect(await readFile(path, "utf8")).toBe("first");
});

test("a saved capture is left alone", async () => {
  const session = await makeSession();
  const harness = await load(session.file);
  await harness.end(look("first"));
  const path = capturePath(session.file, TAKEN_AT, picture("first"));
  await writeFile(path, "edited");
  await harness.sent([look("first"), look("second", 1)]);
  expect(await readFile(path, "utf8")).toBe("edited");
  expect(await readdir(session.captures)).toHaveLength(1);
});

test("a picture that cannot be saved is still sent", async () => {
  const messages = [look("first"), look("second", 1)];
  expect(await (await load(undefined)).sent(messages)).toEqual(messages);

  const session = await makeSession();
  await writeFile(session.captures, "a file where the folder should be");
  expect(await (await load(session.file)).sent(messages)).toEqual(messages);
});
