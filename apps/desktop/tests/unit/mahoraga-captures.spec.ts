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
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";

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

const looks = (count: number) => Array.from({ length: count }, (_, i) => look(`p${i}`, i));

/** A script's result: the steps it made, and the pictures it showed. */
function script(steps: readonly [string, object?][], pictures: readonly string[], minute = 0) {
  return {
    ...look("", minute),
    toolName: "codemode",
    content: [{ type: "text", text: "done" }, ...pictures.map((bytes) => picture(bytes))],
    nestedCalls: {
      calls: steps.map(([name, input = {}], id) => ({
        id: `${id}`,
        name,
        arguments: input,
        status: "ok",
      })),
      complete: true,
    },
  } as ScreenCapture;
}

test("up to four captures stay, then the oldest three go at once", () => {
  const dropped = Array.from({ length: 12 }, (_, i) => olderCaptures(looks(i + 1)).length);
  expect(dropped).toEqual([0, 0, 0, 0, 3, 3, 3, 6, 6, 6, 9, 9]);
  const failed = { ...look("x", 9), content: [{ type: "text" as const, text: "busy" }] };
  const mixed = looks(5).map((shot, i) => (i % 2 ? { ...shot, toolName: "screen_do" } : shot));
  expect(olderCaptures([user("go"), ...mixed, failed])).toEqual(mixed.slice(0, 3));
});

test("the built-in driver's pictures leave like Freefall's, alone or from a script", () => {
  const tools = ["get_window_state", "get_desktop_state", "run_steps"].map(builtInScreenToolName);
  const shots = Array.from({ length: 5 }, (_, i) => ({
    ...look(`b${i}`, i),
    toolName: tools[i % tools.length]!,
  }));
  expect(olderCaptures(shots)).toEqual(shots.slice(0, 3));
  expect(isScreenCapture({ ...shots[0]!, content: [{ type: "text", text: "tree" }] })).toBe(false);
  expect(isScreenCapture(script([[tools[0]!], ["bash"]], ["a"]))).toBe(true);
  expect(isScreenCapture(script([[tools[0]!], ["mcp__maps__draw"]], ["a"]))).toBe(false);
});

test("a script's pictures count one by one, and leave together, never before they were seen", () => {
  const six = script([[OBSERVE]], ["a", "b", "c", "d", "e", "f"], 2);
  expect(olderCaptures([six])).toEqual([]);
  expect(olderCaptures([...looks(2), six])).toEqual(looks(2));
  expect(olderCaptures([...looks(2), six, look("g", 3)])).toEqual([...looks(2), six]);
  const two = script([[OBSERVE], [OBSERVE]], ["a", "b"]);
  expect(olderCaptures([two, look("c", 1), look("d", 2)])).toEqual([]);
  expect(olderCaptures([two, look("c", 1), look("d", 2), look("e", 3)])).toEqual([
    two,
    look("c", 1),
  ]);
});

const reply = (): Message => ({ role: "assistant", content: [] }) as unknown as Message;

test("pictures the model has not seen yet stay, however many one reply brings", () => {
  const all = looks(8);
  const [a, b] = all;
  const two = [reply(), a!, reply(), b!];
  expect(olderCaptures([...two, reply(), ...all.slice(2, 5)])).toEqual([a, b]);
  expect(olderCaptures([reply(), ...all.slice(0, 5)])).toEqual([]);
  expect(olderCaptures([reply(), ...all.slice(0, 5), reply()])).toEqual([]);
  expect(olderCaptures([reply(), ...all.slice(0, 5), reply(), all[5]!])).toEqual(all.slice(0, 4));
});

test("a growing conversation never brings back a picture that left", () => {
  for (const perReply of [[1], [3], [5], [2, 3, 1], [1, 1, 4, 0, 6, 1]]) {
    const shots = looks(24);
    const messages: Message[] = [user("go")];
    let before: readonly ScreenCapture[] = [];
    for (let turn = 0; shots.length > 0; turn += 1) {
      const unseen = shots.splice(0, perReply[turn % perReply.length]);
      for (const message of [reply(), ...unseen]) {
        messages.push(message);
        const now = olderCaptures(messages);
        expect(now.slice(0, before.length)).toEqual(before);
        expect(now.filter((shot) => unseen.includes(shot))).toEqual([]);
        before = now;
      }
    }
    expect(before.length).toBeGreaterThan(12);
  }
});

test("a script counts as a capture only when its pictures can only be of the screen", () => {
  const act = "mcp__freefall__freefall_act";
  const saved = { path: "/s/thread.captures/a.jpg" };
  expect(isScreenCapture(script([[OBSERVE], [act], ["bash"], ["read", saved]], ["a"]))).toBe(true);
  for (const tool of ["screen_do", "screen_task"]) {
    expect(isScreenCapture(script([[tool]], ["a"]))).toBe(true);
    expect(isScreenCapture(script([[tool], ["mcp__maps__draw"]], ["a"]))).toBe(false);
    const failed = script([[tool]], ["a"]);
    const calls = failed.nestedCalls?.calls.map((call) => ({ ...call, status: "error" as const }));
    expect(
      isScreenCapture({ ...failed, nestedCalls: { calls: calls ?? [], complete: true } }),
    ).toBe(false);
  }
  expect(isScreenCapture(script([[OBSERVE]], []))).toBe(false);
  expect(isScreenCapture(script([[act]], ["a"]))).toBe(false);
  expect(isScreenCapture(script([["bash"]], ["a"]))).toBe(false);
  expect(isScreenCapture(script([[OBSERVE], ["read", { path: "/w/photo.png" }]], ["a"]))).toBe(
    false,
  );
  expect(isScreenCapture(script([[OBSERVE], ["mcp__maps__draw"]], ["a"]))).toBe(false);
  const gap = script([[OBSERVE]], ["a"]);
  expect(isScreenCapture({ ...gap, nestedCalls: { calls: [], complete: false } })).toBe(false);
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

test("what was already sent stays the same until the next batch of pictures goes", async () => {
  const session = await makeSession();
  const harness = await load(session.file);
  const all = [user("go"), ...looks(9)];
  const before = structuredClone(all);
  const sent = [];
  for (let turn = 1; turn <= 9; turn += 1) sent.push(await harness.sent(all.slice(0, turn + 1)));
  const keepsPrefix = sent
    .slice(1)
    .map((now, i) => JSON.stringify(now).startsWith(JSON.stringify(sent[i]).slice(0, -1)));
  // From turn 2 on; a batch leaves at the 5th and the 8th picture.
  expect(keepsPrefix).toEqual([true, true, true, false, true, true, false, true]);
  expect(sent[3]).toEqual(all.slice(0, 5));

  const firstPath = capturePath(session.file, TAKEN_AT, picture("p0"));
  expect(sent[4]?.[1]).toEqual({
    ...look("p0"),
    content: [
      { type: "text", text: '{"seq": 0}' },
      { type: "text", text: captureLine(TAKEN_AT, firstPath) },
    ],
  });
  expect(sent[4]?.slice(4)).toEqual(all.slice(4, 6));
  expect(JSON.stringify(sent[4]?.slice(0, 4))).not.toContain('"image"');
  expect(all).toEqual(before);
});

test("the screen pictures of a script are saved, and leave with the others", async () => {
  const session = await makeSession();
  const harness = await load(session.file);
  const shots = script([[OBSERVE], [OBSERVE]], ["s1", "s2"]);
  await harness.end(shots);
  expect(await readdir(session.captures)).toHaveLength(2);
  const photo = script([["read", { path: "/w/photo.png" }]], ["photo"], 1);
  await harness.end(photo);
  expect(await readdir(session.captures)).toHaveLength(2);
  const sent = await harness.sent([shots, photo, look("a", 2), look("b", 3), look("c", 4)]);
  const line = (bytes: string) => ({
    type: "text",
    text: captureLine(TAKEN_AT, capturePath(session.file, TAKEN_AT, picture(bytes))),
  });
  expect(sent[0]).toEqual({
    ...shots,
    content: [{ type: "text", text: "done" }, line("s1"), line("s2")],
  });
  expect(sent[1]).toEqual(photo);
});

test("four turns of scripts leave every earlier byte alone, and the fifth clears the oldest three", async () => {
  const session = await makeSession();
  const harness = await load(session.file);
  const tools = ["screen_do", "screen_task", OBSERVE, "screen_do", "screen_do"];
  const all = tools.map((tool, i) => script([[tool]], [`s${i}`], i));
  const sent: Message[][] = [];
  for (const [i, result] of all.entries()) {
    await harness.end(result);
    expect(await readdir(session.captures)).toHaveLength(i + 1);
    sent.push(await harness.sent(all.slice(0, i + 1)));
  }
  const bytes = (messages: readonly Message[] | undefined) =>
    messages?.map((message) => JSON.stringify(message));
  for (const turn of [1, 2, 3]) {
    expect(bytes(sent[turn]?.slice(0, turn))).toEqual(bytes(sent[turn - 1]));
  }
  const withPicture = (messages: readonly Message[] | undefined) =>
    bytes(messages)?.map((text) => text.includes('"type":"image"'));
  expect(withPicture(sent[3])).toEqual([true, true, true, true]);
  expect(withPicture(sent[4])).toEqual([false, false, false, true, true]);
  expect(bytes(sent[4]?.slice(3))).toEqual(bytes(all.slice(3)));
});

test("an older picture that was never saved is saved before it is left out", async () => {
  const session = await makeSession();
  const harness = await load(session.file);
  await harness.sent(looks(5));
  const path = capturePath(session.file, TAKEN_AT, picture("p0"));
  expect(await readFile(path, "utf8")).toBe("p0");
});

test("a saved capture is left alone", async () => {
  const session = await makeSession();
  const harness = await load(session.file);
  await harness.end(look("p0"));
  const path = capturePath(session.file, TAKEN_AT, picture("p0"));
  await writeFile(path, "edited");
  await harness.sent(looks(5));
  expect(await readFile(path, "utf8")).toBe("edited");
  expect(await readdir(session.captures)).toHaveLength(3);
});

test("a picture that cannot be saved is still sent", async () => {
  const messages = looks(5);
  expect(await (await load(undefined)).sent(messages)).toEqual(messages);

  const session = await makeSession();
  await writeFile(session.captures, "a file where the folder should be");
  expect(await (await load(session.file)).sent(messages)).toEqual(messages);
});
