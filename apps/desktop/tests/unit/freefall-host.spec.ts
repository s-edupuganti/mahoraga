import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, test } from "@playwright/test";
import { createFreefallHost, QUIT_SCRIPT } from "../../electron/freefall/host";

let home: string;
let servers: Server[] = [];

test.beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ff-"));
});

test.afterEach(async () => {
  await Promise.all(servers.map(close));
  servers = [];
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

const close = (server: Server) => new Promise<void>((done) => server.close(() => done()));

async function answer(reply: string, port = 8765) {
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
  servers.push(next);
  await new Promise<void>((done) => next.listen(join(directory, `control-${port}.sock`), done));
  return asked;
}

async function writeToken(text: string, port = 8765) {
  await writeFile(join(home, ".freefall", `control-${port}.token`), text, { mode: 0o600 });
}

/** Leaves a socket file nobody listens on, as a program that was killed does. */
async function leaveStale(port: number) {
  const directory = join(home, ".freefall");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const server = createServer();
  await new Promise<void>((done) => server.listen(join(directory, "gone.sock"), done));
  await rename(join(directory, "gone.sock"), join(directory, `control-${port}.sock`));
  await close(server);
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
  expect(await host.ask("tasks")).toEqual({ kind: "value", port: 8765 });
  expect(asked).toEqual(['{"op":"tasks"}\n']);
});

test("each request carries the token Freefall wrote when it last started", async () => {
  const host = createFreefallHost({ home });
  const asked = await answer('{"value": []}');
  for (const token of ["a1".repeat(32), "b2".repeat(32)]) {
    await writeToken(`${token}\n`);
    expect(await host.ask("tasks")).toEqual({ kind: "value", port: 8765 });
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
  expect(await host.ask("observe")).toEqual({ kind: "value", port: 8765, mode: "dry-run" });
});

test("a Freefall that moved to another port is found there, with that port's token", async () => {
  const host = createFreefallHost({ home });
  const asked = await answer('{"value": []}', 8766);
  await writeToken(`${"a1".repeat(32)}\n`, 8765);
  await writeToken(`${"b2".repeat(32)}\n`, 8766);
  expect(await host.ask("tasks")).toEqual({ kind: "value", port: 8766 });
  expect(asked.map((line) => JSON.parse(line) as unknown)).toEqual([
    { op: "tasks", token: "b2".repeat(32) },
  ]);
  expect(await host.ask("observe")).toEqual({ kind: "value", port: 8766 });
});

test("a socket file nobody listens on is passed over", async () => {
  await leaveStale(8765);
  const host = createFreefallHost({ home });
  expect(await host.ask("tasks")).toEqual({ kind: "no-brain" });
  await answer('{"value": []}', 8767);
  expect(await host.ask("tasks")).toEqual({ kind: "value", port: 8767 });
});

test("only the ports Freefall can use are tried", async () => {
  const asked = [await answer('{"value": []}', 8764), await answer('{"value": []}', 8776)];
  expect(await createFreefallHost({ home }).ask("tasks")).toEqual({ kind: "no-brain" });
  expect(asked).toEqual([[], []]);
  await answer('{"value": []}', 8775);
  expect(await createFreefallHost({ home }).ask("tasks")).toEqual({ kind: "value", port: 8775 });
});

test("with two that answer it stays with the one it has, and asks no other", async () => {
  const host = createFreefallHost({ home });
  await answer('{"value": []}', 8767);
  expect(await host.ask("tasks")).toEqual({ kind: "value", port: 8767 });
  const other = await answer('{"value": []}', 8765);
  expect(await host.ask("tasks")).toEqual({ kind: "value", port: 8767 });
  expect(other).toEqual([]);
  await close(servers[0]!);
  expect(await host.ask("tasks")).toEqual({ kind: "value", port: 8765 });
});

test("an old helper without its app does not hide the new one", async () => {
  await answer('{"offline": true}', 8765);
  const host = createFreefallHost({ home });
  expect(await host.ask("tasks")).toEqual({ kind: "offline" });
  await answer('{"value": []}', 8766);
  expect(await host.ask("tasks")).toEqual({ kind: "value", port: 8766 });
});

test("when none can be used, what one of them said is the answer", async () => {
  await leaveStale(8765);
  await answer('{"error": "unauthorized"}', 8766);
  expect(await createFreefallHost({ home }).ask("tasks")).toEqual({
    kind: "error",
    message: "unauthorized",
  });
});

function runningApp(bundlePath: string | undefined, quits: string[]) {
  return {
    bundleURL: {
      isNil: () => bundlePath === undefined,
      path: bundlePath === undefined ? undefined : { js: bundlePath },
    },
    get terminate() {
      quits.push(bundlePath ?? "no bundle");
      return true;
    },
  };
}

test("the quit script passes over a running program that has no bundle", () => {
  const quits: string[] = [];
  const apps = [
    runningApp("/Applications/Notes.app", quits),
    runningApp(undefined, quits),
    runningApp("/Applications/Freefall.app", quits),
  ];
  const run = runInNewContext(`${QUIT_SCRIPT}; run`, {
    ObjC: { import: () => undefined },
    $: {
      NSWorkspace: {
        sharedWorkspace: {
          runningApplications: {
            count: apps.length,
            objectAtIndex: (index: number) => apps[index],
          },
        },
      },
    },
  }) as (args: string[]) => void;
  run(["/Applications/Freefall.app"]);
  expect(quits).toEqual(["/Applications/Freefall.app"]);
});

test("quitting an app that is not open ends without an error on a real Mac", async () => {
  test.skip(process.platform !== "darwin", "asks macOS for its running programs");
  const appPath = join(home, "Freefall.app");
  await createFreefallHost({ home, appPath }).quit(appPath);
});
