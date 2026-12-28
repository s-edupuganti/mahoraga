import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createFreefallHost } from "../../electron/freefall/host";

let home: string;
let server: Server | undefined;

test.beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ff-"));
});

test.afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
  await rm(home, { recursive: true, force: true });
});

async function writeReadiness(value: unknown) {
  const directory = join(home, "Library", "Application Support", "Freefall");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "readiness.json"),
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

async function answer(reply: string) {
  const directory = join(home, ".freefall");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const asked: string[] = [];
  const next = createServer((socket) => {
    socket.once("data", (chunk: Buffer) => {
      asked.push(chunk.toString());
      // Two writes, since a frame arrives in many chunks.
      socket.write(reply.slice(0, 5));
      setImmediate(() => socket.end(`${reply.slice(5)}\n`));
    });
  });
  server = next;
  await new Promise<void>((done) => next.listen(join(directory, "control-8765.sock"), done));
  return asked;
}

async function writeToken(text: string) {
  await writeFile(join(home, ".freefall", "control-8765.token"), text, { mode: 0o600 });
}

test("an app path that does not hold Freefall's brain is not Freefall", async () => {
  const appPath = join(home, "Freefall.app");
  const host = createFreefallHost({ home, appPath });
  expect(host.findApp()).toBeUndefined();
  const bin = join(appPath, "Contents", "Resources", "brain", "python", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "python3"), "");
  expect(host.findApp()).toBe(appPath);
});

test("readiness is read from Freefall's file, and a frame proves screen recording", async () => {
  const host = createFreefallHost({ home });
  expect(host.readReadiness()).toBeUndefined();
  await writeReadiness({
    version: 1,
    screen_recording: false,
    accessibility: true,
    microphone: "not-asked",
  });
  expect(host.readReadiness()).toEqual({
    screenRecording: false,
    accessibility: true,
    microphone: false,
  });
  await writeReadiness({
    version: 1,
    screen_recording: false,
    screen_frames_seen: true,
    accessibility: true,
    microphone: "allowed",
  });
  expect(host.readReadiness()).toEqual({
    screenRecording: true,
    accessibility: true,
    microphone: true,
  });
});

test("a readiness file that is damaged or from another version is no answer", async () => {
  const host = createFreefallHost({ home });
  await writeReadiness("{");
  expect(host.readReadiness()).toBeUndefined();
  await writeReadiness({ version: 2, screen_recording: true, accessibility: true });
  expect(host.readReadiness()).toBeUndefined();
});

test("the brain is asked over its control socket", async () => {
  const host = createFreefallHost({ home });
  expect(await host.ask("tasks")).toEqual({ kind: "no-brain" });
  const asked = await answer('{"value": []}');
  expect(await host.ask("tasks")).toEqual({ kind: "value" });
  expect(asked).toEqual(['{"op":"tasks"}\n']);
});

test("each request carries the token Freefall wrote when it last started", async () => {
  const host = createFreefallHost({ home });
  const asked = await answer('{"value": []}');
  for (const token of ["a1".repeat(32), "b2".repeat(32)]) {
    await writeToken(`${token}\n`);
    expect(await host.ask("tasks")).toEqual({ kind: "value" });
    expect(JSON.parse(asked.pop() ?? "")).toEqual({ op: "tasks", token });
  }
});

for (const [name, text] of [
  ["is empty", ""],
  ["is too short", "a".repeat(31)],
  ["has other characters", `${"a".repeat(32)}-`],
  ["has letters outside ASCII", "é".repeat(32)],
  ["has two lines", `${"a".repeat(32)}\n${"b".repeat(32)}\n`],
] as const) {
  test(`a token file that ${name} is left out of the request`, async () => {
    const asked = await answer('{"value": []}');
    await writeToken(text);
    await createFreefallHost({ home }).ask("tasks");
    expect(asked).toEqual(['{"op":"tasks"}\n']);
  });
}

for (const [reply, expected] of [
  ['{"offline": true}', { kind: "offline" }],
  ['{"error": "no screen frame"}', { kind: "error", message: "no screen frame" }],
  ["not json at all", { kind: "error", message: "Freefall sent an unreadable answer" }],
] as const) {
  test(`the brain answering ${reply} is ${expected.kind}`, async () => {
    await answer(reply);
    expect(await createFreefallHost({ home }).ask("tasks")).toEqual(expected);
  });
}

test("an answer keeps Freefall's mode and drops the picture", async () => {
  const host = createFreefallHost({ home });
  await answer(JSON.stringify({ value: { jpeg: "abc", mode: "dry-run", tasks: [] } }));
  expect(await host.ask("observe")).toEqual({ kind: "value", mode: "dry-run" });
});
