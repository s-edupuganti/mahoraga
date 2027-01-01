import fs, { renameSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { runInNewContext } from "node:vm";
import threads from "node:worker_threads";
import { expect, test } from "@playwright/test";
import { FreefallCompanion } from "../../electron/freefall/companion";
import { createFreefallHost, QUIT_SCRIPT } from "../../electron/freefall/host";
import { PICTURE } from "../helpers/picture";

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

async function listen(port: number, reply: (socket: Socket, request: number) => void) {
  const directory = join(home, ".freefall");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const asked: string[] = [];
  const next = createServer((socket) => {
    // A client can close with unread data on a losing or oversized connection.
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET" && error.code !== "EPIPE") throw error;
    });
    socket.once("data", (chunk: Buffer) => {
      asked.push(chunk.toString());
      reply(socket, asked.length);
    });
  });
  servers.push(next);
  await new Promise<void>((done) => next.listen(join(directory, `control-${port}.sock`), done));
  return asked;
}

function answer(reply: string, port = 8765) {
  return listen(port, (socket) => {
    // Two writes, since a frame arrives in many chunks.
    socket.write(reply.slice(0, 5));
    setImmediate(() => socket.end(`${reply.slice(5)}\n`));
  });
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

function socketCompanion() {
  return new FreefallCompanion({
    ...createFreefallHost({ home }),
    findApp: () => home,
    readReadiness: () => ({ screenRecording: true, accessibility: true, microphone: false }),
    launch: async () => {
      throw Error("unexpected launch");
    },
    isRunning: async () => {
      throw Error("unexpected app lookup");
    },
  });
}

async function rotate(token = "b") {
  const path = join(home, ".freefall", "control-8765.token");
  await writeFile(path + ".next", token.repeat(32), { mode: 0o600 });
  await rename(path + ".next", path);
}

for (const port of [8765, 8766]) {
  test(`a different controller cannot prove permission for the tasks reply on ${port}`, async () => {
    const asked = await listen(port, (socket, seq) =>
      socket.end(JSON.stringify({ value: { ...PICTURE, mode: "drive", seq } })),
    );
    await writeToken("a".repeat(32), port);
    const path = join(home, ".freefall", `control-${port}.token`);
    await writeFile(path + ".next", "b".repeat(32), { mode: 0o600 });
    let rotate = true;
    const written = { screenRecording: false, accessibility: true, microphone: false };
    const companion = new FreefallCompanion({
      ...createFreefallHost({ home }),
      findApp: () => home,
      readReadiness: () => {
        if (rotate) renameSync(path + ".next", path);
        rotate = false;
        return written;
      },
    });
    await companion.check();
    expect(companion.state()).toEqual({
      status: "needs-permission",
      missing: ["screen-recording"],
    });
    expect(asked).toHaveLength(1);
    await companion.check();
    await companion.check();
    expect(companion.state().status).toBe("ready");
    expect(asked).toHaveLength(5);
  });
}

test("a replacement after inspection cannot publish Ready", async () => {
  const asked = await answer('{"value":[]}');
  const path = join(home, ".freefall", "control-8765.token");
  await writeFile(path + ".next", "b".repeat(32), { mode: 0o600 });
  let first = true;
  const companion = new FreefallCompanion({
    ...createFreefallHost({ home }),
    findApp: () => home,
    readReadiness: () => {
      if (first) queueMicrotask(() => renameSync(path + ".next", path));
      first = false;
      return { screenRecording: true, accessibility: true, microphone: false };
    },
  });
  await companion.check();
  expect(companion.state()).toEqual({ status: "stopped" });
  expect(asked).toHaveLength(1);
});

for (const stage of ["before frame", "after frame", "at publication"]) {
  test(`retired tasks cannot complete setup ${stage}`, async () => {
    await listen(8765, (peer, n) => peer.end(n === 1 ? '{"value":[]}\n' : '{"offline":true}\n'));
    const host = createFreefallHost({ home });
    const path = join(home, ".freefall", "control-8765.token");
    await writeFile(path + ".next", "b".repeat(32), { mode: 0o600 });
    let changed = false;
    let reads = 0;
    const companion = new FreefallCompanion({
      ...host,
      findApp: () => home,
      choices: {
        ...host.choices,
        made: async () => {
          reads++;
          return false;
        },
      },
      isRunning: async () => false,
      launch: async () => {
        throw Error("unexpected launch");
      },
      readReadiness: () => {
        if (!changed && stage !== "after frame") {
          changed = true;
          const replace = () => renameSync(path + ".next", path);
          if (stage === "before frame") replace();
          else queueMicrotask(replace);
        }
        return {
          screenRecording: stage === "at publication",
          accessibility: true,
          microphone: false,
        };
      },
      ask: async (request) => {
        const reply = await host.ask(request);
        if (request === "observe" && stage === "after frame") await rotate();
        return reply;
      },
    });
    await companion.check();
    expect(companion.state().status).not.toBe("ready");
    await companion.check();
    expect(companion.needsChoice()).toBe(true);
    expect(reads).toBe(1);
  });
}

for (const stage of ["settings", "process", "publication", "launch"]) {
  test(`a failed listener replaced during ${stage} cannot drive startup`, async () => {
    const port = stage === "settings" ? 8766 : 8765;
    await answer(port === 8766 ? '{"offline":true}' : '{"error":"retired"}', port);
    const host = createFreefallHost({ home });
    const path = join(home, ".freefall", `control-${port}.token`);
    await writeFile(path + ".next", "b".repeat(32), { mode: 0o600 });
    const replace = () => renameSync(path + ".next", path);
    const events: string[] = [];
    let first = true;
    const companion = new FreefallCompanion({
      ...host,
      findApp: () => home,
      choices: {
        ...host.choices,
        made: async () => {
          events.push("settings");
          if (stage === "settings") replace();
          return true;
        },
      },
      isRunning: async () => {
        events.push("process");
        if (stage === "process") replace();
        return stage === "publication";
      },
      readReadiness: () => {
        if (stage === "publication" && first) queueMicrotask(replace);
        first = false;
        return { screenRecording: true, accessibility: true, microphone: false };
      },
      launch: async () => {
        events.push("launch");
        if (stage === "launch") replace();
      },
    });
    await companion.check();
    expect(events).toEqual(
      stage === "settings"
        ? ["settings"]
        : stage === "launch"
          ? ["settings", "process", "launch"]
          : ["settings", "process"],
    );
    expect(companion.state().status).toBe(stage === "launch" ? "starting" : "stopped");
  });
}

test("unreadable replies each retain their own endpoint", async () => {
  await answer("not-json");
  const host = createFreefallHost({ home });
  const old = await host.ask("tasks");
  await rotate();
  const fresh = await host.ask("observe");
  expect(old.kind).toBe("error");
  expect(fresh.kind).toBe("error");
  expect(host.replacedSince?.(old)).toBe(true);
  expect(host.replacedSince?.(fresh)).toBe(false);
});

test("a new listener needs its own readiness check and can refresh immediately", async () => {
  const asked = await listen(8765, (peer, n) =>
    peer.end(n === 2 ? '{"value":{"mode":"drive"}}\n' : '{"value":{"mode":"guide"}}\n'),
  );
  const companion = socketCompanion();
  await companion.check();
  await companion.refreshMode();
  expect(companion.mode()).toBe("drive");
  await rotate();
  await companion.refreshMode();
  expect(companion.state().status).toBe("stopped");
  expect(companion.mode()).toBeUndefined();
  expect(asked).toHaveLength(2);
  await companion.check();
  await companion.refreshMode();
  expect(companion.state().status).toBe("ready");
  expect(companion.mode()).toBe("guide");
  expect(asked).toHaveLength(4);
});

for (const reply of ['{"value":{"mode":"drive"}}', '{"error":"busy"}']) {
  test(`a mode reply replaced before the companion resumes cannot keep Ready: ${reply}`, async () => {
    await listen(8765, (peer, n) => peer.end((n === 1 ? '{"value":[]}' : reply) + "\n"));
    await writeReadiness({ version: 1, screen_recording: true, accessibility: true });
    const host = createFreefallHost({ home });
    const companion = new FreefallCompanion({
      ...host,
      findApp: () => home,
      ask: async (request) => {
        const answer = await host.ask(request);
        if (request === "observe") await rotate();
        return answer;
      },
    });
    await companion.check();
    expect(companion.state().status).toBe("ready");
    await companion.refreshMode();
    expect(companion.state().status).toBe("stopped");
  });
}

test("the cached mode cannot survive a replacement between two stable checks", async () => {
  const asked = await listen(8765, (peer, count) =>
    peer.end(count === 2 ? '{"value":{"mode":"drive"}}\n' : '{"value":{"mode":"guide"}}\n'),
  );
  await writeToken("a".repeat(32));
  const companion = socketCompanion();
  await companion.check();
  await companion.refreshMode();
  expect(companion.mode()).toBe("drive");
  await rotate();
  await companion.check();
  expect(companion.state().status).toBe("ready");
  expect(companion.mode()).toBeUndefined();
  await companion.refreshMode();
  expect(companion.mode()).toBe("guide");
  expect(asked).toHaveLength(4);
});

for (const timing of ["pending", "settled", "replaced again"]) {
  test(`late mode replacement after a forced look started before Ready refresh: ${timing}`, async () => {
    const first = holdReply();
    const second = holdReply();
    const asked = await listen(8765, (peer, count) => {
      if (count === 2) first.hold(peer);
      else if (count === 4) second.hold(peer);
      else peer.end('{"value":[]}\n');
    });
    await writeToken("a".repeat(32));
    const companion = socketCompanion();
    await companion.check();
    const old = companion.refreshMode();
    const previous = await first.requested;
    await rotate();
    await companion.check();
    const fresh = companion.refreshMode({ force: true });
    const next = await second.requested;
    const finish = async () => {
      next.end('{"value":{"mode":"guide"}}\n');
      await fresh;
    };
    if (timing !== "pending") await finish();
    await companion.check();
    if (timing === "replaced again") await rotate("c");
    previous.end('{"value":{"mode":"drive"}}\n');
    await old;
    if (timing === "pending") await finish();
    expect(companion.state().status).toBe(timing === "replaced again" ? "stopped" : "ready");
    expect(asked).toHaveLength(5);
    expect(companion.mode()).toBe(timing === "replaced again" ? undefined : "guide");
  });
}

for (const initial of ["Stopped", "Ready"]) {
  for (const changed of ["before", "after"]) {
    test(`${initial} to Ready with token rotation ${changed} a newer mode read`, async () => {
      const first = initial === "Ready" ? 2 : 1;
      const delayed = holdReply();
      const asked = await listen(8765, (peer, count) => {
        if (count === first) delayed.hold(peer);
        else peer.end('{"value":{"mode":"drive"}}\n');
      });
      await writeToken("a".repeat(32));
      const companion = socketCompanion();
      if (initial === "Ready") await companion.check();
      const old = companion.check();
      const peer = await delayed.requested;
      if (changed === "before") await rotate();
      await companion.check();
      await companion.refreshMode();
      await companion.check();
      if (changed === "after") await rotate();
      peer.end('{"value":[]}\n');
      await old;
      expect(asked).toHaveLength(first + 3);
      expect(companion.state().status).toBe(changed === "before" ? "ready" : "stopped");
      expect(companion.mode()).toBe(changed === "before" ? "drive" : undefined);
    });
  }
}

test("what Freefall wrote is the same object until it writes again", async () => {
  const host = createFreefallHost({ home });
  const said = { version: 1, screen_recording: true, accessibility: false };
  await writeReadiness(said);
  const first = host.readReadiness();
  expect(first).toMatchObject({ accessibility: false });
  expect(host.readReadiness()).toBe(first);
  await writeReadiness(said);
  const second = host.readReadiness();
  expect(second).toEqual(first);
  expect(second).not.toBe(first);
  await writeReadiness("half");
  expect(host.readReadiness()).toBeUndefined();
  await writeReadiness(said);
  expect(host.readReadiness()).toEqual(first);
});

/** One call of Node's own fails or does more, and then it works as before. */
function once<Name extends "readFileSync" | "statSync">(name: Name, call: () => void) {
  const real = fs[name] as (...args: unknown[]) => unknown;
  const mocked = mock.method(fs, name, (...args: unknown[]) => {
    mocked.mock.restore();
    call();
    return real(...args);
  });
}
const fail = () => {
  throw new Error("EMFILE: too many open files");
};

test("what Freefall wrote is read again after a read that failed", async () => {
  const host = createFreefallHost({ home });
  await writeReadiness({ version: 1, screen_recording: true, accessibility: false });
  once("readFileSync", fail);
  expect(host.readReadiness()).toBeUndefined();
  // The file did not change in between.
  const said = host.readReadiness();
  expect(said).toMatchObject({ screenRecording: true, accessibility: false });
  // One moment without it does not make it new.
  once("statSync", fail);
  expect(host.readReadiness()).toBeUndefined();
  expect(host.readReadiness()).toBe(said);
});

test("a write during a read does not count as two", async () => {
  const host = createFreefallHost({ home });
  const said = { version: 1, screen_recording: true, accessibility: true };
  await writeReadiness(said);
  const path = join(home, "Library", "Application Support", "Freefall", "readiness.json");
  once("readFileSync", () =>
    writeFileSync(path, JSON.stringify({ ...said, accessibility: false }) + " "),
  );
  const seen = [1, 2, 3].map(() => host.readReadiness()).filter(Boolean);
  expect(seen.at(-1)).toMatchObject({ accessibility: false });
  expect(new Set(seen).size).toBe(1);
});

test("of a look only the mode is kept, and the number of its picture", async () => {
  const look = { ...PICTURE, mode: "drive", label: "private", tasks: [{ text: "private" }] };
  await listen(8765, (socket) => socket.end(`${JSON.stringify({ value: look })}\n`));
  const host = createFreefallHost({ home });
  expect(await host.ask("observe")).toStrictEqual({
    kind: "value",
    port: 8765,
    mode: "drive",
    picture: 1,
  });
  // The same answer to another question is no look at the screen.
  expect(await host.ask("tasks")).toStrictEqual({ kind: "value", port: 8765, mode: "drive" });
});

for (const [name, change, result] of [
  ["takes too long", () => mock.timers.tick(5_000), { kind: "value", port: 8765, mode: "drive" }],
  [
    "is still going on when another Freefall takes its place",
    (token: string) => {
      renameSync(`${token}.next`, token);
      mock.timers.tick(5_000);
    },
    { kind: "replaced" },
  ],
] as const) {
  test(`a picture does not count when decoding it ${name}`, async () => {
    const { Worker } = threads;
    const token = join(home, ".freefall", "control-8765.token");
    await listen(8765, (socket) =>
      socket.end(`${JSON.stringify({ value: { ...PICTURE, mode: "drive" } })}\n`),
    );
    await writeFile(`${token}.next`, "b".repeat(32), { mode: 0o600 });
    // A decoder that never answers.
    const mocked = mock.method(threads, "Worker", function (_code: string, options: object) {
      const thread = new Worker("setInterval(() => {}, 1_000_000);", { ...options, eval: true });
      thread.once("online", () => change(token));
      return thread;
    });
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      expect(await createFreefallHost({ home }).ask("observe")).toStrictEqual(result);
      expect(mocked.mock.callCount()).toBe(1);
    } finally {
      mock.timers.reset();
      mocked.mock.restore();
    }
  });
}

test("the brain is asked over its control socket", async () => {
  const host = createFreefallHost({ home });
  expect(await host.ask("tasks")).toEqual({ kind: "no-brain" });
  const asked = await answer('{"value": []}');
  expect(await host.ask("tasks")).toEqual({ kind: "value", port: 8765 });
  expect(asked).toEqual(['{"op":"tasks"}\n']);
});

test("a fragmented UTF-8 reply finishes at the newline while Freefall keeps its end open", async () => {
  const bytes = Buffer.from('{"value":{"mode":"ガイド"}}\n');
  const split = bytes.indexOf("ガ") + 1;
  await listen(8765, (socket) => {
    socket.write(bytes.subarray(0, split));
    setImmediate(() => socket.write(bytes.subarray(split)));
  });
  expect(await createFreefallHost({ home }).ask("observe")).toEqual({
    kind: "value",
    port: 8765,
    mode: "ガイド",
  });
});

test("the first complete line wins even when the next arrives in the same chunk", async () => {
  await listen(8765, (socket) => socket.end('{"error":"unauthorized"}\n{"value":[]}\n'));
  expect(await createFreefallHost({ home }).ask("tasks")).toEqual({
    kind: "error",
    message: "unauthorized",
  });
});

test("a single reply without a newline still works at EOF", async () => {
  await listen(8765, (socket) => socket.end('{"value":[]}'));
  expect(await createFreefallHost({ home }).ask("tasks")).toEqual({ kind: "value", port: 8765 });
});

for (const [name, bytes] of [
  ["early EOF", ""],
  ["truncated JSON", '{"value": ['],
  ["truncated line", '{"value": [\n{"value":[]}\n'],
  [
    "invalid UTF-8 in otherwise valid JSON",
    Buffer.concat([Buffer.from('{"error":"'), Buffer.from([0xff]), Buffer.from('"}\n')]),
  ],
  ["empty line", '\n{"value":[]}\n'],
  ["null instead of a value", '{"value":null}\n'],
] as const) {
  test(`Freefall's unreadable reply is rejected: ${name}`, async () => {
    await listen(8765, (socket) => socket.end(bytes));
    expect(await createFreefallHost({ home }).ask("tasks")).toEqual({
      kind: "error",
      message: "Freefall sent an unreadable answer",
    });
  });
}

test("an oversized reply is rejected even if it would be valid at EOF", async () => {
  await listen(8765, (socket) => {
    socket.write(Buffer.alloc(32 * 1024 * 1024, 32));
    socket.end('{"value":[]}');
  });
  expect(await createFreefallHost({ home }).ask("observe")).toEqual({
    kind: "error",
    message: "Freefall sent an unreadable answer",
  });
});

test("a trickle of data cannot reset the deadline", async () => {
  await listen(8765, (socket) => {
    // Advance one second between fragments without racing real I/O against a timer.
    const send = (left: number) => {
      socket.write(" ");
      setImmediate(() => {
        if (socket.destroyed) return;
        mock.timers.tick(1000);
        if (left > 1) send(left - 1);
        else socket.end('{"value":[]}\n');
      });
    };
    send(5);
  });
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    expect(await createFreefallHost({ home }).ask("tasks")).toEqual({
      kind: "error",
      message: "Freefall did not answer in time",
    });
  } finally {
    mock.timers.reset();
  }
});

test("a preferred alternate beats a faster one and closes a stalled one before observing", async () => {
  const host = createFreefallHost({ home });
  let preferred: Socket | undefined;
  let faster = false;
  let stalled = false;
  function ready() {
    if (preferred && faster && stalled) preferred.end('{"value":[]}\n');
  }
  const first = await listen(8766, (socket) => {
    if (preferred) socket.end('{"value":{"mode":"drive"}}\n');
    else {
      preferred = socket;
      ready();
    }
  });
  const second = await listen(8767, (socket) => {
    socket.end('{"value":[]}\n');
    faster = true;
    ready();
  });
  const third = await listen(8768, (socket) => {
    socket.write('{"value":');
    stalled = true;
    ready();
  });
  // With no clock ticks the unfinished alternate cannot time out. It must be cancelled.
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    expect(await host.ask("tasks")).toEqual({ kind: "value", port: 8766 });
    await close(servers[2]!);
    expect(await host.ask("observe")).toEqual({ kind: "value", port: 8766, mode: "drive" });
    expect(first).toEqual(['{"op":"tasks"}\n', '{"op":"observe"}\n']);
    expect(second).toEqual(['{"op":"tasks"}\n']);
    expect(third).toEqual(['{"op":"tasks"}\n']);
  } finally {
    mock.timers.reset();
  }
});

for (const silent of [false, true]) {
  test(`a ${silent ? "silent" : "slow"} preferred listener shares one deadline with fallbacks`, async () => {
    let preferred: Socket;
    await listen(8765, (socket) => {
      preferred = socket;
      mock.timers.tick(3000);
    });
    await listen(8766, (socket) => {
      // The alternate's answer is in; the preferred listener still has two seconds.
      socket.once("close", () => {
        if (silent) mock.timers.tick(2000);
        else preferred.end('{"value":[]}\n');
      });
      socket.end('{"value":[]}\n');
    });
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      expect(await createFreefallHost({ home }).ask("tasks")).toEqual({
        kind: "value",
        port: silent ? 8766 : 8765,
      });
    } finally {
      mock.timers.reset();
    }
  });
}

test("a failed observe never tries a second controller", async () => {
  const host = createFreefallHost({ home });
  const chosen = await answer('{"value":[]}', 8766);
  expect(await host.ask("tasks")).toEqual({ kind: "value", port: 8766 });
  await close(servers[0]!);
  const alternate = await answer('{"value":[]}', 8765);
  expect(await host.ask("observe")).toEqual({ kind: "no-brain" });
  expect(chosen).toEqual(['{"op":"tasks"}\n']);
  expect(alternate).toEqual([]);
});

/** Give the test the connected peer once its request arrives. */
function holdReply() {
  let hold!: (socket: Socket) => void;
  const requested = new Promise<Socket>((resolve) => (hold = resolve));
  return { hold, requested };
}

for (const rotate of [false, true]) {
  test(`an earlier fallback failure is ${rotate ? "retired" : "kept"} while another listener answers`, async () => {
    const host = createFreefallHost({ home });
    const delayed = holdReply();
    let finished!: () => void;
    const closed = new Promise<void>((resolve) => (finished = resolve));
    await listen(8766, (socket) => {
      socket.once("close", finished);
      socket.end('{"offline":true}\n');
    });
    await listen(8767, delayed.hold);
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const pending = host.ask("tasks");
      const peer = await delayed.requested;
      await closed;
      if (rotate) await writeToken("a".repeat(32), 8766);
      peer.end('{"error":"unavailable"}\n');
      expect(await pending).toEqual({ kind: rotate ? "replaced" : "offline" });
    } finally {
      mock.timers.reset();
    }
  });
}

for (const op of ["tasks", "observe"] as const) {
  test(`a late ${op} reply cannot speak for another legacy socket at the same path`, async () => {
    const host = createFreefallHost({ home });
    const delayed = holdReply();
    const first = await listen(8765, delayed.hold);
    const other = await answer('{"value":[]}', 8766);
    const old = host.ask(op);
    const peer = await delayed.requested;
    const path = join(home, ".freefall", "control-8765.sock");
    await rename(path, path + ".retired");
    const next = await answer('{"value":{"mode":"background"}}');
    peer.end('{"value":{"mode":"drive"}}' + (op === "tasks" ? "\n" : ""));
    expect(await old).toEqual({ kind: "replaced" });
    expect(first).toEqual([JSON.stringify({ op }) + "\n"]);
    expect(other).toHaveLength(0);
    expect(next).toHaveLength(0);
    expect(await host.ask(op)).toEqual({ kind: "value", port: 8765, mode: "background" });
    expect(next).toEqual([JSON.stringify({ op }) + "\n"]);
  });

  test(`a fresh authenticated ${op} wins over the earlier reply after token rotation`, async () => {
    const host = createFreefallHost({ home });
    const delayed = holdReply();
    const asked = await listen(8765, (socket, count) => {
      if (count === 1) delayed.hold(socket);
      else socket.end('{"value":{"mode":"background"}}\n');
    });
    const other = await answer('{"value":[]}', 8766);
    const previous = "a".repeat(32);
    const fresh = "b".repeat(32);
    await writeToken(previous);
    const old = host.ask(op);
    const peer = await delayed.requested;
    const path = join(home, ".freefall", "control-8765.token");
    await writeFile(path + ".next", fresh, { mode: 0o600 });
    await rename(path + ".next", path);
    const current = host.ask(op);
    peer.end('{"value":{"mode":"drive"}}' + (op === "observe" ? "\n" : ""));
    expect(await current).toEqual({ kind: "value", port: 8765, mode: "background" });
    expect(await old).toEqual({ kind: "replaced" });
    expect(other).toHaveLength(0);
    expect(asked).toEqual([previous, fresh].map((token) => JSON.stringify({ op, token }) + "\n"));
  });
}

for (const change of ["sock", "token", "rewrite"] as const) {
  test(`a missing endpoint or changed token retires a pending probe: ${change}`, async () => {
    const host = createFreefallHost({ home });
    const delayed = holdReply();
    await listen(8765, delayed.hold);
    await writeToken("a".repeat(32));
    const other = await answer('{"value":[]}', 8766);
    const old = host.ask("tasks");
    const peer = await delayed.requested;
    // A different length makes the metadata change visible even on coarse file clocks.
    if (change === "rewrite") await writeToken("b".repeat(64));
    else await rm(join(home, ".freefall", `control-8765.${change}`));
    peer.end('{"value":[]}\n');
    expect(await old).toEqual({ kind: "replaced" });
    expect(other).toHaveLength(0);
  });
}

test("a client cannot send a replacement token to the previous listener", async () => {
  const host = createFreefallHost({ home });
  const first = await answer('{"value":[]}');
  const path = join(home, ".freefall", "control-8765.token");
  await writeToken("a".repeat(32));
  await writeFile(path + ".next", "b".repeat(32), { mode: 0o600 });
  const old = host.ask("observe");
  // Change identity before Node can deliver the pending connect event.
  renameSync(path + ".next", path);
  expect(await old).toEqual({ kind: "replaced" });
  await close(servers[0]!);
  expect(first).toHaveLength(0);
});

for (const port of [8765, 8766]) {
  test(`an already answered fallback cannot win after port ${port} disappears`, async () => {
    const host = createFreefallHost({ home });
    const delayed = holdReply();
    await listen(8765, delayed.hold);
    let consumed!: () => void;
    const done = new Promise<void>((resolve) => (consumed = resolve));
    await listen(8766, (socket) => {
      socket.once("close", consumed);
      socket.end('{"value":[]}\n');
    });
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const old = host.ask("tasks");
      const peer = await delayed.requested;
      mock.timers.tick(3000);
      await done;
      await rm(join(home, ".freefall", `control-${port}.sock`));
      peer.end('{"offline":true}\n');
      expect(await old).toEqual({ kind: "replaced" });
    } finally {
      mock.timers.reset();
    }
  });
}

test("a changed fallback stays disqualified if its old metadata returns before selection", async () => {
  const host = createFreefallHost({ home });
  const preferred = holdReply();
  const other = holdReply();
  await listen(8765, preferred.hold);
  await listen(8766, other.hold);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const old = host.ask("tasks");
    const first = await preferred.requested;
    mock.timers.tick(3000);
    const second = await other.requested;
    await writeToken("a".repeat(32), 8766);
    const done = new Promise<void>((resolve) => second.once("close", () => resolve()));
    second.end('{"value":[]}\n');
    await done;
    await rm(join(home, ".freefall", "control-8766.token"));
    first.end('{"offline":true}\n');
    expect(await old).toEqual({ kind: "replaced" });
  } finally {
    mock.timers.reset();
  }
});

test("a transient token at the fallback deadline retires the preferred reply", async () => {
  const host = createFreefallHost({ home });
  const delayed = holdReply();
  await listen(8765, delayed.hold);
  const other = await answer('{"value":[]}', 8766);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const old = host.ask("tasks");
    const peer = await delayed.requested;
    await writeToken("a".repeat(32));
    mock.timers.tick(2_500);
    await rm(join(home, ".freefall", "control-8765.token"));
    peer.end('{"value":[]}\n');
    expect(await old).toEqual({ kind: "replaced" });
    expect(other).toHaveLength(0);
  } finally {
    mock.timers.reset();
  }
});

for (const op of ["observe", "tasks"] as const) {
  test(`turnover after timeout but before ${op} resumes disqualifies the failure`, async () => {
    const host = createFreefallHost({ home });
    const delayed = holdReply();
    await listen(8765, delayed.hold);
    const path = join(home, ".freefall", "control-8765.token");
    await writeFile(path + ".next", "b".repeat(32), { mode: 0o600 });
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const old = host.ask(op);
      await delayed.requested;
      mock.timers.tick(5_000);
      // The socket promise settled, but its caller has not resumed.
      renameSync(path + ".next", path);
      expect(await old).toEqual({ kind: "replaced" });
    } finally {
      mock.timers.reset();
    }
  });
}

for (const timing of ["observe", "preferred", "publish", "alternate"] as const) {
  test(`turnover before publishing a successful ${timing} reply`, async () => {
    const host = createFreefallHost({ home });
    const delayed = holdReply();
    const port = timing === "alternate" ? 8766 : 8765;
    await listen(port, delayed.hold);
    const path = join(home, ".freefall", `control-${port}.token`);
    await writeFile(path + ".next", "b".repeat(32), { mode: 0o600 });
    const connect = mock.method(Socket.prototype, "connect");
    try {
      const old = host.ask(timing === "observe" ? "observe" : "tasks");
      const peer = await delayed.requested;
      const client = connect.mock.calls.at(-1)?.result;
      if (!(client instanceof Socket)) throw new Error("missing fixture socket");
      // The host's listener resolves the socket promise first. A microtask
      // rotates after discovery's own continuation, before its caller resumes.
      client.once("data", () => {
        const replace = () => renameSync(path + ".next", path);
        if (timing === "publish" || timing === "alternate") queueMicrotask(replace);
        else replace();
      });
      peer.end('{"value":{"mode":"drive"}}\n');
      expect(await old).toEqual({ kind: "replaced" });
      if (timing === "alternate") expect(await host.ask("observe")).toEqual({ kind: "no-brain" });
    } finally {
      connect.mock.restore();
    }
  });
}

test("a vanished preferred listener cannot trigger a timed fallback", async () => {
  const host = createFreefallHost({ home });
  const delayed = holdReply();
  await listen(8765, delayed.hold);
  const other = await answer('{"value":[]}', 8766);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const old = host.ask("tasks");
    await delayed.requested;
    await rm(join(home, ".freefall", "control-8765.sock"));
    mock.timers.tick(5000);
    expect(await old).toEqual({ kind: "replaced" });
    await close(servers[1]!);
    expect(other).toHaveLength(0);
  } finally {
    mock.timers.reset();
  }
});

for (const timeout of [false, true]) {
  test(`a late fallback ${timeout ? "timeout" : "success"} cannot redirect a newer selection`, async () => {
    const host = createFreefallHost({ home });
    const delayed = holdReply();
    const other = await listen(8766, (socket, request) => {
      if (request === 1) delayed.hold(socket);
      else socket.end('{"offline":true}\n');
    });
    await writeToken("a".repeat(32), 8766);
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const old = host.ask("tasks");
      const peer = await delayed.requested;
      const chosen = await answer('{"value":[]}', 8767);
      const token = "b".repeat(32);
      await writeToken(token, 8767);
      const current = { kind: "value", port: 8767 };
      expect(await host.ask("tasks")).toEqual(current);
      if (timeout) mock.timers.tick(5000);
      else peer.end('{"value":[]}\n');
      expect(await old).toEqual(
        timeout
          ? { kind: "error", message: "Freefall did not answer in time" }
          : { kind: "value", port: 8766 },
      );
      expect(await host.ask("observe")).toEqual(current);
      expect(await host.ask("tasks")).toEqual(current);
      expect(other).toHaveLength(2);
      expect(chosen).toEqual(
        ["tasks", "observe", "tasks"].map((op) => JSON.stringify({ op, token }) + "\n"),
      );
    } finally {
      mock.timers.reset();
    }
  });
}

for (const first of ["older", "newer"]) {
  test(`a newer discovery keeps its preferred port when the ${first} answer comes first`, async () => {
    const host = createFreefallHost({ home });
    const preferred = holdReply();
    const fallback = holdReply();
    await listen(8765, (socket, request) => {
      if (request === 1) socket.end('{"offline":true}\n');
      else if (request === 2) preferred.hold(socket);
      else socket.end('{"value":[]}\n');
    });
    await listen(8766, (socket, request) => {
      if (request === 1) fallback.hold(socket);
      else socket.end('{"value":[]}\n');
    });
    const old = host.ask("tasks");
    const alternate = await fallback.requested;
    const later = host.ask("tasks");
    const original = await preferred.requested;
    if (first === "older") {
      alternate.end('{"value":[]}\n');
      await old;
      // A slow newer scan must not prevent a completed one from making progress.
      expect(await host.ask("observe")).toEqual({ kind: "value", port: 8766 });
    }
    original.end('{"value":[]}\n');
    expect(await later).toEqual({ kind: "value", port: 8765 });
    if (first === "newer") alternate.end('{"value":[]}\n');
    expect(await old).toEqual({ kind: "value", port: 8766 });
    expect(await host.ask("observe")).toEqual({ kind: "value", port: 8765 });
  });
}

test("a newer failure keeps the last working port and rules out a delayed switch", async () => {
  const host = createFreefallHost({ home });
  const delayed = holdReply();
  await listen(8765, (socket, request) =>
    socket.end(request === 2 || request === 3 ? '{"offline":true}\n' : '{"value":[]}\n'),
  );
  const current = { kind: "value", port: 8765 };
  expect(await host.ask("tasks")).toEqual(current);
  await listen(8766, (socket, request) => {
    if (request === 1) delayed.hold(socket);
    else socket.end('{"error":"unauthorized"}\n');
  });
  const old = host.ask("tasks");
  const peer = await delayed.requested;
  expect(await host.ask("tasks")).toEqual({ kind: "offline" });
  peer.end('{"value":[]}\n');
  await old;
  expect(await host.ask("observe")).toEqual(current);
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

for (const [name, bytes, missedAt] of [
  ["nothing", "", 8765],
  ["half a line", '{"value": [', 8765],
  ["something unreadable", "not json at all\n", 8765],
  ["an answer of no known kind", '{"value":5}\n', 8765],
  ["a refusal", '{"error":"unauthorized"}\n', undefined],
  ["that no app is connected", '{"offline":true}\n', undefined],
  ["a whole answer", '{"value":[]}\n', undefined],
] as const) {
  test(`a listener that sends ${name} ${missedAt ? "missed" : "did not miss"} the question`, async () => {
    await listen(8765, (socket) => socket.end(bytes));
    const host = createFreefallHost({ home });
    for (const request of ["tasks", "observe"] as const)
      expect(host.missedAt?.(await host.ask(request))).toBe(missedAt);
  });
}

test("five silent seconds count as missed only from a listener that took the connection", async () => {
  const asked = await listen(8765, () => undefined);
  const host = createFreefallHost({ home });
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const request of ["tasks", "observe"] as const) {
      const before = asked.length;
      const early = host.ask(request);
      // Nothing has connected yet: that needs a turn of the event loop.
      mock.timers.tick(5_000);
      expect(await early).toEqual({ kind: "error", message: "Freefall did not answer in time" });
      expect(host.missedAt?.(await early)).toBeUndefined();
      expect(asked).toHaveLength(before);

      const late = host.ask(request);
      while (asked.length === before) await new Promise((done) => setImmediate(done));
      mock.timers.tick(5_000);
      expect(await late).toEqual({ kind: "error", message: "Freefall did not answer in time" });
      expect(host.missedAt?.(await late)).toBe(8765);
    }
  } finally {
    mock.timers.reset();
  }
});

test("nobody missed a question that nobody took, and another port misses it as itself", async () => {
  await leaveStale(8765);
  const host = createFreefallHost({ home });
  expect(host.missedAt?.(await host.ask("tasks"))).toBeUndefined();
  await listen(8766, (socket) => socket.end());
  expect(host.missedAt?.(await host.ask("tasks"))).toBe(8766);
});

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
