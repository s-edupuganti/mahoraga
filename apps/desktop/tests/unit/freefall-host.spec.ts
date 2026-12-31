import { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { mock } from "node:test";
import { runInNewContext } from "node:vm";
import { expect, test } from "@playwright/test";
import { runHelper } from "../../electron/freefall/choices";
import { FreefallCompanion } from "../../electron/freefall/companion";
import {
  createFreefallHost,
  freefallPython,
  QUIT_SCRIPT,
  type FreefallHost,
} from "../../electron/freefall/host";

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
    const asked = await answer('{"value":{"mode":"drive"}}', port);
    await writeToken("a".repeat(32), port);
    const path = join(home, ".freefall", `control-${port}.token`);
    await writeFile(path + ".next", "b".repeat(32), { mode: 0o600 });
    let rotate = true;
    const companion = new FreefallCompanion({
      ...createFreefallHost({ home }),
      findApp: () => home,
      readReadiness: () => {
        if (rotate) renameSync(path + ".next", path);
        rotate = false;
        return { screenRecording: false, accessibility: true, microphone: false };
      },
    });
    await companion.check();
    expect(companion.state()).toEqual({
      status: "needs-permission",
      missing: ["screen-recording"],
    });
    expect(asked).toHaveLength(1);
    await companion.check();
    expect(companion.state().status).toBe("ready");
    expect(asked).toHaveLength(3);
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

test.describe("macOS's own programs", () => {
  // Small scripts stand in for them, so the real Freefall and its settings are never touched. The
  // clock is the test's own. The scripts are real programs, and those that hang end with the
  // test's folder.
  // The runner's own time limit runs on that clock too, so it has to be longer than ours.
  test.describe.configure({ timeout: 600_000 });
  test.beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  test.afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  const YES = "echo 1";
  const NO = "exit 1";
  const HANGS = 'while [ -d "$HERE" ]; do sleep 0.05; done; exit 9';
  const IGNORES_THE_END = `trap '' TERM; ${HANGS}`;
  const later = (answer: string) => `while [ ! -e "$HERE/go" ]; do sleep 0.02; done; ${answer}`;
  const go = () => writeFile(join(home, "go"), "");
  /** What was started, in order. The file is there a moment before its first line. */
  function ran() {
    const file = join(home, "ran");
    const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
    return lines.filter(Boolean).map((line) => {
      const [name = "", pid, what = "", , key = ""] = line.split(" ");
      return { name, pid: Number(pid), what: name === "defaults" ? `${what} ${key}` : name };
    });
  }
  const names = () => ran().map(({ name }) => name);
  function isAlive(pid: number) {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  }
  /** `setTimeout` is held, that of the test runner too, so this keeps its own time. */
  async function until(done: () => boolean) {
    const end = Date.now() + 20_000;
    while (!done()) {
      if (Date.now() > end) throw new Error(`Still waiting after ${names().join(", ")}`);
      await new Promise((next) => setImmediate(next));
    }
  }
  async function program(name: string, does: string) {
    const file = join(home, `${name}.new`);
    const log = `echo "${name} $$ $1 $2 $3" >> "$HERE/ran"`;
    await writeFile(file, `#!/bin/sh\nHERE='${home}'\n${log}\n${does}\n`, { mode: 0o755 });
    await rename(file, join(home, name));
  }
  const run: typeof runHelper = (file, args, limitMs) =>
    runHelper(join(home, basename(file)), args, limitMs);
  /** Freefall is open, closes when asked, and has settings, unless a program is given. */
  async function mac(programs: Record<string, string> = {}) {
    const all = {
      pgrep: '[ ! -e "$HERE/closed" ]',
      osascript: 'touch "$HERE/closed"',
      open: 'rm -f "$HERE/closed"',
      defaults: YES,
      ...programs,
    };
    for (const [name, does] of Object.entries(all)) await program(name, does);
    const appPath = join(home, "Freefall.app");
    await mkdir(join(freefallPython(appPath), ".."), { recursive: true });
    await writeFile(freefallPython(appPath), "");
    return { host: createFreefallHost({ home, appPath, run }), appPath };
  }
  /** Follows a call without waiting for it. */
  function follow(call: Promise<unknown>) {
    const followed: { ended: boolean; value?: unknown; error?: Error } = { ended: false };
    call.then(
      (value) => Object.assign(followed, { ended: true, value }),
      (error: Error) => Object.assign(followed, { ended: true, error }),
    );
    return followed;
  }

  type Call = (host: FreefallHost, appPath: string) => Promise<unknown>;
  const calls: {
    readonly call: string;
    readonly program: string;
    readonly limit: number;
    readonly run: Call;
    readonly onTime: unknown;
    /** What the caller is told, or nothing when the call just ends. */
    readonly refuses?: RegExp;
  }[] = [
    {
      call: "isRunning",
      program: "pgrep",
      limit: 10_000,
      run: (host, appPath) => host.isRunning(appPath),
      onTime: true,
      refuses: /did not say whether Freefall is open/,
    },
    {
      call: "launch",
      program: "open",
      limit: 60_000,
      run: (host, appPath) => host.launch(appPath),
      onTime: undefined,
    },
    {
      call: "quit",
      program: "osascript",
      limit: 30_000,
      run: (host, appPath) => host.quit(appPath),
      onTime: undefined,
      refuses: /did not answer in time/,
    },
    {
      call: "made",
      program: "defaults",
      limit: 10_000,
      run: (host) => host.choices.made(),
      onTime: true,
      refuses: /did not answer in time/,
    },
    {
      call: "save",
      program: "defaults",
      limit: 10_000,
      run: (host) => host.choices.save("background"),
      onTime: undefined,
      refuses: /did not answer in time/,
    },
  ];
  for (const { call, program, limit, run, onTime, refuses } of calls) {
    test(`${call}: a slow ${program} is waited for until just before its limit`, async () => {
      const answer = program === "osascript" ? 'touch "$HERE/closed"' : YES;
      const { host, appPath } = await mac({ [program]: later(answer) });
      const followed = follow(run(host, appPath));
      await until(() => names().includes(program));
      mock.timers.tick(limit - 1);
      await go();
      await until(() => followed.ended);
      expect(followed).toEqual({ ended: true, value: onTime });
    });

    test(`${call}: ${program} is ended at its limit, even one that ignores a polite end`, async () => {
      const { host, appPath } = await mac({ [program]: IGNORES_THE_END });
      const followed = follow(run(host, appPath));
      await until(() => names().includes(program));
      const { pid } = ran().at(-1)!;
      mock.timers.tick(limit - 1);
      await new Promise((next) => setImmediate(next));
      expect([followed.ended, isAlive(pid)]).toEqual([false, true]);
      mock.timers.tick(1);
      await until(() => followed.ended && !isAlive(pid));
      if (refuses) expect(followed.error?.message).toMatch(refuses);
      else expect(followed).toEqual({ ended: true, value: undefined });
      expect(ran().at(-1)).toMatchObject({ pid });
    });
  }

  test("only pgrep's own no means that Freefall is not open", async () => {
    const answers: Record<string, boolean> = { [YES]: true, [NO]: false };
    const odd = ["exit 3", "kill -KILL $$", "exec yes"];
    for (const does of [...Object.keys(answers), ...odd]) {
      const { host, appPath } = await mac({ pgrep: does });
      const followed = follow(host.isRunning(appPath));
      await until(() => followed.ended);
      expect(followed.value, does).toBe(answers[does]);
      expect(followed.error !== undefined, does).toBe(odd.includes(does));
    }
  });

  test("a quit is not confirmed while macOS does not say that Freefall closed", async () => {
    const { host, appPath } = await mac({ pgrep: HANGS });
    const followed = follow(host.quit(appPath));
    await until(() => names().includes("pgrep"));
    mock.timers.tick(10_000);
    await until(() => followed.ended);
    expect(followed.error?.message).toMatch(/did not say/);
  });

  test("settings that could not be read are not taken for none and written over", async () => {
    for (const does of [HANGS, "kill -KILL $$", "exec yes"]) {
      const { host } = await mac({ defaults: does });
      const before = ran().length;
      const followed = follow(host.choices.save("drive"));
      await until(() => ran().length > before);
      mock.timers.tick(10_000);
      await until(() => followed.ended);
      expect(followed.error, does).toBeDefined();
      expect(ran().slice(before)).toMatchObject([{ what: "read onboarded" }]);
    }
  });

  test("nothing more is saved after a part that macOS did not confirm", async () => {
    const { host } = await mac({
      defaults: `if [ "$1 $3" = "write mode" ]; then ${HANGS}; fi; ${YES}`,
    });
    const followed = follow(host.choices.save("drive"));
    await until(() => ran().at(-1)?.what === "write mode");
    mock.timers.tick(10_000);
    await until(() => followed.ended);
    expect(followed.error?.message).toMatch(/did not answer in time/);
    expect(ran().at(-1)?.what).toBe("write mode");
  });

  test("whole tasks are not offered while macOS does not say which model there is", async () => {
    const { host } = await mac({ defaults: HANGS });
    const followed = follow(host.choices.runsTasks());
    await until(() => names().includes("defaults"));
    mock.timers.tick(10_000);
    await until(() => followed.ended);
    expect(followed).toEqual({ ended: true, value: false });
  });

  test("a program that macOS refuses at once is still an error", async () => {
    const { host, appPath } = await mac({ open: NO });
    const followed = follow(host.launch(appPath));
    await until(() => followed.ended);
    expect(followed.error).toBeDefined();
  });

  test("only one of a kind runs at a time, and each gets its own answer", async () => {
    const { host, appPath } = await mac({ pgrep: later(YES) });
    const first = follow(host.isRunning(appPath));
    const second = follow(host.isRunning(appPath));
    await until(() => names().length === 1);
    const { pid } = ran()[0]!;
    await program("pgrep", NO);
    expect(names()).toEqual(["pgrep"]);
    await go();
    await until(() => first.ended && second.ended);
    expect([first.value, second.value]).toEqual([true, false]);
    expect(ran()[1]!.pid).not.toBe(pid);
  });

  test("one that cannot be killed is not joined by more, and what it says later does not count", async () => {
    const { host, appPath } = await mac({ pgrep: later(YES), open: later(YES) });
    mock.method(ChildProcess.prototype, "kill", () => true);
    for (const [name, limit] of [
      ["pgrep", 10_000],
      ["open", 60_000],
    ] as const) {
      const ask = () => (name === "open" ? host.launch(appPath) : host.isRunning(appPath));
      const started = () => names().filter((each) => each === name).length;
      const stuck = follow(ask());
      await until(() => started() === 1);
      mock.timers.tick(limit);
      await until(() => stuck.ended);
      const told = { ...stuck };
      const next = follow(ask());
      await new Promise((after) => setImmediate(after));
      mock.timers.tick(limit);
      await until(() => next.ended);
      // This one was never asked, so even `launch` says so.
      expect(next.error, name).toBeDefined();
      expect(started()).toBe(1);

      await go();
      const { pid } = ran().find((each) => each.name === name)!;
      await until(() => !isAlive(pid));
      const free = follow(ask());
      await until(() => free.ended);
      expect(free.error).toBeUndefined();
      expect(stuck).toEqual(told);
      expect(started()).toBe(2);
      await rm(join(home, "go"));
    }
  });

  test("a program that cannot even be started does not block the next", async () => {
    const { host, appPath } = await mac();
    const failed = follow(run("/usr/bin/pgrep", ["\0"], 10_000));
    await until(() => failed.ended);
    expect(failed.error).toBeDefined();
    const next = follow(host.isRunning(appPath));
    await until(() => next.ended);
    expect(next.value).toBe(true);
  });

  for (const stuck of ["pgrep", "defaults"]) {
    test(`the watch goes on after ${stuck} did not answer`, async () => {
      const logged = mock.method(console, "error", () => {});
      const { host } = await mac({ [stuck]: HANGS });
      const companion = new FreefallCompanion(host);
      companion.start();
      await until(() => names().includes(stuck));
      await program(stuck, YES);
      await answer('{"value": []}');
      mock.timers.tick(10_000);
      const { pid } = ran().find(({ name }) => name === stuck)!;
      await until(() => !isAlive(pid) && logged.mock.callCount() === 1);
      mock.timers.tick(2_000);
      await until(() => companion.state().status === "ready");
      companion.stop();
      // Not knowing opened no second Freefall and asked for no first choice.
      expect(names()).not.toContain("open");
      expect(companion.needsChoice()).toBe(false);
    });
  }

  test("a Freefall that answers is found again although open did not end", async () => {
    const { host } = await mac({ open: HANGS });
    await answer('{"value": []}');
    const companion = new FreefallCompanion(host);
    await companion.check();
    companion.start();
    const used = follow(companion.use("background"));
    await until(() => names().includes("open"));
    expect(companion.state().status).toBe("starting");
    mock.timers.tick(60_000);
    await until(() => used.ended);
    expect(used.error).toBeUndefined();
    mock.timers.tick(125);
    await until(() => companion.state().status === "ready");
    companion.stop();
  });

  test("a change of mode stops at the step that got no answer", async () => {
    for (const [stuck, limit, never] of [
      ["pgrep", 10_000, ["osascript", "defaults", "open"]],
      ["osascript", 30_000, ["defaults", "open"]],
      ["defaults", 10_000, ["open"]],
    ] as const) {
      await rm(join(home, "ran"), { force: true });
      await rm(join(home, "closed"), { force: true });
      const { host } = await mac({ [stuck]: HANGS });
      const used = follow(new FreefallCompanion(host).use("background"));
      await until(() => names().includes(stuck));
      mock.timers.tick(limit);
      await until(() => used.ended);
      expect(used.error, stuck).toBeDefined();
      for (const name of never) expect(names(), stuck).not.toContain(name);
    }
  });
});
