import fs, { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { inspect } from "node:util";
import { expect, test } from "@playwright/test";
import { pinLaunch, type Look, type PinnedLaunch } from "../../electron/freefall/launch";

const PORT = 8765;
let home: string;
let launches: Launch[] = [];

test.beforeEach(async () => {
  // Never the person's own folder. A short name, because a socket's path may not be long.
  home = await mkdtemp(join(tmpdir(), "ff-"));
  await mkdir(join(home, ".freefall"), { mode: 0o700 });
});

test.afterEach(async () => {
  mock.timers.reset();
  mock.restoreAll();
  for (const launch of launches) launch.kill();
  launches = [];
  await rm(home, { recursive: true, force: true });
});

const file = (kind: "sock" | "token") => join(home, ".freefall", `control-${PORT}.${kind}`);
const tick = () => new Promise<void>((done) => setImmediate(done));

interface Request {
  readonly op: string;
  readonly probe?: string;
  readonly token?: string;
}
type Answering = (request: Request, socket: Socket) => void;

let made = 0;

/** One launch of Freefall's brain, in the steps of the public 0.4.0 (server/__init__.py): the secret
 * is in place before the socket is. With `checks: false` it is 0.3.2, which has no secret and
 * ignores any it is sent. Each step is separate, so that a test can put others in between. */
class Launch {
  private readonly name = `${file("sock")}.${++made}`;
  secret = String(made).padStart(8, "0").repeat(8);
  refusal = '{"error": "unauthorized"}\n';
  /** All it was sent, and what it went on to do. */
  readonly heard: Request[] = [];
  readonly did: Request[] = [];
  private readonly open = new Set<Socket>();
  private readonly server = createServer((socket) => {
    this.open.add(socket);
    socket.on("close", () => this.open.delete(socket));
    socket.on("error", () => undefined); // The other end may leave first.
    socket.once("data", (line: Buffer) => this.control(line, socket));
  });

  constructor(
    readonly checks = true,
    private readonly answer: Answering = (request, socket) => socket.end(usual(request)),
  ) {
    launches.push(this);
  }

  private control(line: Buffer, socket: Socket) {
    const request = JSON.parse(line.toString()) as Request;
    this.heard.push(request);
    if (this.checks && request.token !== this.secret) {
      socket.end(this.refusal);
      return;
    }
    this.did.push(request);
    this.answer(request, socket);
  }

  writeSecret(text = `${this.secret}\n`) {
    if (!this.checks) return;
    writeFileSync(`${file("token")}.tmp`, text, { mode: 0o600 });
    renameSync(`${file("token")}.tmp`, file("token"));
  }

  async listen() {
    // Under a name of its own at first, so that closing it leaves the file, as a crash does.
    await new Promise<void>((done) => this.server.listen(this.name, done));
  }

  /** From here on, whoever asks at the port reaches this launch. */
  bind() {
    renameSync(this.name, file("sock"));
  }

  async start() {
    await this.listen();
    this.takePort();
    return this;
  }

  takePort() {
    this.writeSecret();
    this.bind();
    if (this.checks) chmodSync(file("sock"), 0o600);
  }

  quit() {
    if (this.checks) rmSync(file("token"), { force: true });
    rmSync(file("sock"), { force: true });
    this.kill();
  }

  /** Both files stay. */
  kill() {
    this.server.close();
    for (const socket of this.open) socket.destroy();
  }

  /** What it did, apart from the lists of tasks that pinning asks for. */
  get work() {
    return this.did.filter(({ op }) => op !== "tasks").map(({ op, probe }) => probe ?? op);
  }
}

function usual({ op }: Request): string {
  const value =
    op === "tasks" ? [] : op === "stop" ? { stopped: true } : { mode: "drive", seq: 1, jpeg: "" };
  return `${JSON.stringify(op === "status" ? { error: "unknown operation" } : { value })}\n`;
}

async function pinned(): Promise<PinnedLaunch> {
  const pin = await pinLaunch(PORT, { home });
  if (!pin.bound) throw new Error(`not bound: ${pin.why}`);
  return pin.launch;
}

const signal = new AbortController().signal;
const status = (probe: string) => ({ op: "status", probe }) as const;

test("a pinned launch gets each request, with the secret it had when the work began", async () => {
  const launch = await new Launch().start();
  const pin = await pinned();
  expect(pin.port).toBe(PORT);
  expect(await pin.look({ op: "observe" }, signal)).toEqual({
    kind: "answered",
    reply: { value: { mode: "drive", seq: 1, jpeg: "" } },
  });
  // The next launch writes its secret first. Until it listens, this one still answers.
  new Launch().writeSecret();
  expect(await pin.look(status("one"), signal)).toMatchObject({ kind: "answered" });
  expect(launch.work).toEqual(["observe", "one"]);
});

/** Only the questions that show who has the port. One that checks no secret never sees ours. */
function expectOnlyQuestions(next: Launch, old: Launch) {
  expect(next.work).toEqual([]);
  expect(next.heard.every(({ op }) => op === "tasks")).toBe(true);
  if (!next.checks) expect(next.heard.map(({ token }) => token)).not.toContain(old.secret);
}

/** Every socket file looks the same, whoever made it and when. */
function alikeFiles() {
  for (const method of ["statSync", "lstatSync"] as const) {
    const real = fs[method] as (...args: unknown[]) => object | undefined;
    const alike = { dev: 1n, ino: 1n, ctimeNs: 1n, mtimeNs: 1n, birthtimeNs: 1n, size: 0n };
    mock.method(fs, method, (path: string, ...rest: unknown[]) => {
      const stats = real(path, ...rest);
      return stats && path === file("sock") ? Object.assign(stats, alike) : stats;
    });
  }
}

for (const end of ["quit", "kill"] as const) {
  for (const checks of [true, false]) {
    for (const alike of [false, true]) {
      test(`after a ${end}, a new launch ${checks ? "" : "without a check "}gets nothing meant for the old one${alike ? ", though their files look the same" : ""}`, async () => {
        if (alike) alikeFiles();
        const old = await new Launch().start();
        const pin = await pinned();
        old[end]();
        // The usual order: the new one starts once the old one has ended.
        const next = await new Launch(checks).start();
        expect(await pin.look({ op: "observe" }, signal)).toEqual({ kind: "not-sent" });
        expect(await pin.askToStopAll()).toBe("unconfirmed");
        expectOnlyQuestions(next, old);
        expect(old.work).toEqual([]);
      });
    }
  }
}

test("a new launch gets nothing behind the very same file either", async () => {
  const launch = await new Launch().start();
  const pin = await pinned();
  launch.secret = "f".repeat(64); // Another launch behind the same file.
  expect(await pin.look({ op: "observe" }, signal)).toEqual({ kind: "not-sent" });
  expect(await pin.askToStopAll()).toBe("unconfirmed");
  expect(launch.work).toEqual([]);
});

/** Does things at the last moment before connections are made, where only another program could.
 * They are named by the number of the connection, from now on. */
function beforeConnecting(changes: Readonly<Record<number, () => void>>) {
  const connect = Socket.prototype.connect as (this: Socket, ...args: unknown[]) => Socket;
  let made = 0;
  mock.method(Socket.prototype, "connect", function (this: Socket, ...args: unknown[]) {
    made += 1;
    changes[made]?.();
    return connect.apply(this, args);
  });
}

/** A stop while other launches take the port, each just before the connection of its number.
 * `goesOn` says that the one before still answers what it has open. Returns the stops each got. */
async function stopWhile(
  takeovers: readonly { before: number; checks: boolean }[],
  goesOn: boolean,
) {
  const row = [await new Launch().start()];
  const pin = await pinned();
  const changes: Record<number, () => void> = {};
  for (const { before, checks } of takeovers) {
    const [last, next] = [row.at(-1)!, new Launch(checks)];
    await next.listen();
    row.push(next);
    changes[before] = () => {
      if (!goesOn) last.kill();
      next.takePort();
    };
  }
  beforeConnecting(changes);
  const result = await pin.askToStopAll();
  mock.restoreAll();
  const stops = row.map(({ did }) => did.filter(({ op }) => op === "stop").length);
  for (const launch of row) launch.kill();
  return { result, pinned: stops[0]!, others: stops.slice(1).reduce((all, one) => all + one, 0) };
}

test("up to two launches that take the port between the connections get no stop", async () => {
  for (const goesOn of [false, true])
    for (const checks of [false, true])
      for (const before of [1, 2, 3]) {
        const first = { before, checks };
        const seconds = [1, 2, 3]
          .filter((later) => later > before)
          .flatMap((later) => [
            { before: later, checks: false },
            { before: later, checks: true },
          ]);
        for (const takeovers of [[first], ...seconds.map((second) => [first, second])]) {
          const name = JSON.stringify({ goesOn, takeovers });
          const { result, pinned: own, others } = await stopWhile(takeovers, goesOn);
          expect(others, name).toBe(0);
          // It counts as asked only when the pinned launch got it.
          expect(result, name).toBe(own === 1 ? "asked" : "unconfirmed");
        }
      }
});

test("known limit: three launches in a row between three calls that follow each other", async () => {
  const takeovers = [false, true, false].map((checks, index) => ({ before: index + 1, checks }));
  expect((await stopWhile(takeovers, true)).others).toBe(1);
});

test("a launch that takes the port once the proof is complete gets nothing", async () => {
  const next = new Launch(false);
  await next.listen();
  let armed = false;
  const old = await new Launch(true, (request, socket) => {
    socket.end(usual(request), () => {
      if (!armed || request.op !== "tasks") return;
      old.kill();
      next.takePort();
    });
  }).start();
  const pin = await pinned();
  armed = true;
  expect(await pin.askToStopAll()).toBe("unconfirmed");
  expect(next.heard).toEqual([]);
});

test("a launch that still listens elsewhere is not taken for the one that has the port", async () => {
  const old = await new Launch().start();
  const pin = await pinned();
  const next = await new Launch(false).start(); // The old one has not ended.
  expect(await pin.askToStopAll()).toBe("unconfirmed");
  expectOnlyQuestions(next, old);
  expect(old.work).toEqual([]);
});

for (const left of [false, true]) {
  test(`a version that checks no secret is not bound${left ? ", also with a secret left by another" : ""}`, async () => {
    if (left) new Launch().writeSecret();
    const launch = await new Launch(false).start();
    expect(await pinLaunch(PORT, { home })).toEqual({ bound: false, why: "checks-no-secret" });
    // One read. A secret that is not for it is not shown to it.
    expect(launch.heard).toEqual([{ op: "tasks", token: expect.any(String) as unknown }]);
    expect(launch.heard[0]?.token).not.toBe(launches[0]?.secret);
  });
}

test("a version that checks no secret is recognized without its app too", async () => {
  await new Launch(false, (_, socket) => socket.end('{"offline": true}\n')).start();
  expect(await pinLaunch(PORT, { home })).toEqual({ bound: false, why: "checks-no-secret" });
});

for (const [name, text, why] of [
  ["missing", undefined, "no-secret"],
  ["empty", "", "no-secret"],
  ["too short", "a".repeat(31), "no-secret"],
  ["half written", "half", "another-secret"],
  ["of another launch", "b".repeat(64), "another-secret"],
] as const) {
  test(`with a secret that is ${name} there is no pin`, async () => {
    const launch = await new Launch().start();
    if (text === undefined) rmSync(file("token"));
    else launch.writeSecret(text === "half" ? launch.secret.slice(0, 40) : text);
    expect(await pinLaunch(PORT, { home })).toEqual({ bound: false, why });
    expect(launch.did).toEqual([]);
  });
}

for (const [name, answer] of [
  ["without its app", (_, socket) => socket.end('{"offline": true}\n')],
  ["with an error", (_, socket) => socket.end('{"error": "control request failed"}\n')],
  ["with no list of tasks", (_, socket) => socket.end('{"value": {}}\n')],
  ["with something unreadable", (_, socket) => socket.end("not json\n")],
  ["with nothing", (_, socket) => socket.end()],
  ["that it is not offline", (_, socket) => socket.end('{"offline": false}\n')],
  ["with an error that is no text", (_, socket) => socket.end('{"error": 5}\n')],
] as readonly (readonly [string, Answering])[]) {
  test(`a launch that answers ${name} is not bound`, async () => {
    await new Launch(true, answer).start();
    expect(await pinLaunch(PORT, { home })).toEqual({ bound: false, why: "no-answer" });
  });
}

test("a launch that does not clearly refuse a wrong secret is not bound, though ours works", async () => {
  const launch = await new Launch().start();
  for (const refusal of [
    '{"error": "control request failed"}\n',
    '{"offline": false}\n',
    '{"error": 5}\n',
    "not json\n",
    "",
  ]) {
    launch.refusal = refusal;
    expect(await pinLaunch(PORT, { home })).toEqual({ bound: false, why: "no-answer" });
  }
});

test("an answer ends with its line, also in pieces and while Freefall keeps its end open", async () => {
  const pieces = async (request: Request, socket: Socket) => {
    const line = Buffer.from(usual(request).replace("}", ', "label": "é"}'));
    const middle = line.indexOf(0xc3) + 1; // Inside the last letter.
    socket.write(line.subarray(0, middle));
    // Time for the first piece to be read by itself.
    for (let turn = 0; turn < 10; turn += 1) await tick();
    socket.write(Buffer.concat([line.subarray(middle), Buffer.from("{")]));
  };
  await new Launch(true, (request, socket) =>
    request.op === "tasks"
      ? void socket.write(usual(request))
      : void pieces(request, socket).catch(() => socket.destroy()),
  ).start();
  const pin = await pinned();
  expect(await pin.look({ op: "observe" }, signal)).toMatchObject({
    kind: "answered",
    reply: { value: { label: "é" } },
  });
});

test("an answer without an end is given up at 32 MB, before its time is up", async () => {
  mock.timers.enable({ apis: ["setTimeout"] }); // Time stands still, so only the size can end it.
  await new Launch(true, (request, socket) => {
    if (request.op === "tasks") socket.end(usual(request));
    else for (let megabyte = 0; megabyte < 33; megabyte += 1) socket.write("a".repeat(1024 * 1024));
  }).start();
  const pin = await pinned();
  expect(await pin.look({ op: "observe" }, signal)).toEqual({ kind: "no-answer" });
});

test("nobody at the port, or only the file of one that crashed, is not bound", async () => {
  expect(await pinLaunch(PORT, { home })).toEqual({ bound: false, why: "no-answer" });
  (await new Launch().start()).kill();
  expect(await pinLaunch(PORT, { home })).toEqual({ bound: false, why: "no-answer" });
});

/** Waits for a request to arrive that nobody answers. */
function silence(op: string) {
  let heard!: (socket: Socket) => void;
  const arrived = new Promise<Socket>((resolve) => (heard = resolve));
  const answer: Answering = (request, socket) =>
    request.op === op ? heard(socket) : void socket.end(usual(request));
  return { arrived, answer };
}

test("pinning ends after five seconds of silence, both questions together", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { arrived, answer } = silence("tasks");
  await new Launch(true, answer).start();
  const pin = pinLaunch(PORT, { home });
  let ended = false;
  pin.then(() => (ended = true)).catch(() => undefined);
  await arrived;
  mock.timers.tick(4_999);
  await tick();
  expect(ended).toBe(false);
  mock.timers.tick(1);
  expect(await pin).toEqual({ bound: false, why: "no-answer" });
});

for (const how of ["caller", "limit"]) {
  test(`a look nobody answers ends at the ${how}'s word, and may have arrived`, async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const { arrived, answer } = silence("observe");
    const launch = await new Launch(true, answer).start();
    const pin = await pinned();
    const caller = new AbortController();
    const look = pin.look({ op: "observe" }, caller.signal);
    const socket = await arrived;
    if (how === "caller") caller.abort();
    else mock.timers.tick(5_000);
    expect(await look).toEqual({ kind: "no-answer" });
    socket.end(usual({ op: "observe" })); // Too late for anyone.
    // One that ended before it began is not sent at all.
    caller.abort();
    expect(await pin.look({ op: "observe" }, caller.signal)).toEqual({ kind: "not-sent" });
    expect(launch.work).toEqual(["observe"]);
  });
}

test("a stop is only ever asked for, once", async () => {
  const launch = await new Launch().start();
  const pin = await pinned();
  expect(await Promise.all([pin.askToStopAll(), pin.askToStopAll()])).toEqual(["asked", "asked"]);
  expect(await pin.askToStopAll()).toBe("asked");
  expect(launch.did.at(-1)).toEqual({ op: "stop", token: launch.secret });
  expect(launch.work).toEqual(["stop"]);
});

for (const [name, reply] of [
  ["an app that left", '{"offline": true}\n'],
  ["a failure", '{"error": "control request failed"}\n'],
  ["another word", '{"value": {"stopped": "yes"}}\n'],
  ["no word", '{"value": null}\n'],
  ["a stop that failed", '{"value": {"stopped": true, "error": "busy"}}\n'],
  ["a stop without an app", '{"value": {"stopped": true, "offline": true}}\n'],
  ["yes and no", '{"value": {"stopped": false, "stopped": true}}\n'],
  ["half an answer", '{"value": {"stopped": tr'],
  ["no answer", ""],
] as const) {
  test(`a stop that meets ${name} is not confirmed, and not sent again`, async () => {
    const launch = await new Launch(true, (request, socket) =>
      socket.end(request.op === "stop" ? reply : usual(request)),
    ).start();
    const pin = await pinned();
    expect(await pin.askToStopAll()).toBe("unconfirmed");
    expect(await pin.askToStopAll()).toBe("unconfirmed");
    expect(launch.work).toEqual(["stop"]);
  });
}

test("a stop without an answer ends after five seconds, and a late answer changes nothing", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { arrived, answer } = silence("stop");
  const launch = await new Launch(true, answer).start();
  const pin = await pinned();
  const stop = pin.askToStopAll();
  const socket = await arrived;
  mock.timers.tick(5_000);
  expect(await stop).toBe("unconfirmed");
  socket.end(usual({ op: "stop" }));
  await tick();
  expect(await pin.askToStopAll()).toBe("unconfirmed");
  expect(launch.work).toEqual(["stop"]);
});

test("a stop does not wait for a look that is still out", async () => {
  const { arrived, answer } = silence("observe");
  await new Launch(true, answer).start();
  const pin = await pinned();
  const look = pin.look({ op: "observe" }, signal);
  const socket = await arrived;
  expect(await pin.askToStopAll()).toBe("asked");
  socket.end(usual({ op: "observe" }));
  expect(await look).toMatchObject({ kind: "answered" });
});

test("a look is what it was when it was asked for, and carries nothing else", async () => {
  const launch = await new Launch().start();
  const pin = await pinned();
  const asked = { op: "status", probe: "first", token: "mine", lines: ["click 1 1"] };
  const look = pin.look(asked as unknown as Look, signal);
  // All of this comes before the connection is there.
  Object.assign(asked, { op: "stop", probe: "second", toJSON: () => ({ op: "stop" }) });
  expect(await look).toMatchObject({ kind: "answered" });
  let reads = 0;
  const shifty = {
    get op() {
      reads += 1;
      return reads === 1 ? "observe" : "stop";
    },
    toJSON: () => ({ op: "stop" }),
  };
  expect(await pin.look(shifty as unknown as Look, signal)).toMatchObject({ kind: "answered" });
  expect(launch.did.filter(({ op }) => op !== "tasks")).toEqual([
    { op: "status", probe: "first", token: launch.secret },
    { op: "observe", token: launch.secret },
  ]);
});

test("a request that does more than read is not sent, whatever its type says", async () => {
  const launch = await new Launch().start();
  const pin = await pinned();
  const before = launch.heard.length;
  for (const request of [
    { op: "stop" },
    { op: "act", lines: ["click 1 1"] },
    { op: ["observe"] },
    { op: Object("observe") as unknown },
    { op: "status" },
    { op: "status", probe: { toJSON: () => "x" } },
    {},
  ])
    expect(await pin.look(request as unknown as Look, signal)).toEqual({ kind: "not-sent" });
  expect(launch.heard).toHaveLength(before);
});

/** The same text with each character written as an escape. */
const escaped = (text: string) =>
  text.replace(/./g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`);

for (const [where, answer] of [
  ["a value", (secret: string) => `{"value": {"tasks": [{"text": "a ${secret} b"}]}}`],
  ["a name", (secret: string) => `{"value": {"tasks": [{"a ${secret} b": 1}]}}`],
  ["an error", (secret: string) => `{"error": "bad ${secret}"}`],
] as const) {
  for (const hidden of [false, true]) {
    test(`an answer with the secret in ${where} is dropped${hidden ? ", also behind an escape" : ""}`, async () => {
      const launch = await new Launch(true, (request, socket) => {
        const secret = hidden ? escaped(launch.secret) : launch.secret;
        socket.end(request.op === "observe" ? `${answer(secret)}\n` : usual(request));
      }).start();
      const pin = await pinned();
      expect(answer(escaped(launch.secret))).not.toContain(launch.secret);
      expect(await pin.look({ op: "observe" }, signal)).toEqual({ kind: "no-answer" });
    });
  }
}

test("an answer with escapes and anything but the secret comes through", async () => {
  const text = `{"value": {"${escaped("name")}": "${escaped('a "b": c')}"}}`;
  await new Launch(true, (request, socket) =>
    socket.end(request.op === "observe" ? `${text}\n` : usual(request)),
  ).start();
  const pin = await pinned();
  expect(await pin.look({ op: "observe" }, signal)).toEqual({
    kind: "answered",
    reply: { value: { name: 'a "b": c' } },
  });
});

test("an answer with a secret of digits as a number is dropped", async () => {
  const launch = new Launch(true, (request, socket) =>
    socket.end(request.op === "observe" ? `{"value": {"n": ${launch.secret}}}\n` : usual(request)),
  );
  launch.secret = "7".repeat(64);
  await launch.start();
  const pin = await pinned();
  expect(await pin.look({ op: "observe" }, signal)).toEqual({ kind: "no-answer" });
});

const TWO_THINGS = {
  "a value and offline": '{"value": GOOD, "offline": true}',
  "offline and a value": '{"offline": true, "value": GOOD}',
  "a value and an error": '{"value": GOOD, "error": "busy"}',
  "a value and a refusal": '{"error": "unauthorized", "value": GOOD}',
  "a value and something new": '{"value": GOOD, "warning": "x"}',
  "two values": '{"value": {}, "value": GOOD}',
  "an error under the value's name": '{"error": "busy", "\\u0065rror": "unauthorized"}',
};
for (const [name, answer] of Object.entries(TWO_THINGS)) {
  test(`an answer with ${name} makes no pin and confirms no stop`, async () => {
    const says = (good: string) => `${answer.replace("GOOD", good)}\n`;
    let stage = "none";
    const launch = await new Launch(true, (request, socket) =>
      socket.end(
        stage === request.op
          ? says(request.op === "stop" ? '{"stopped": true}' : "[]")
          : usual(request),
      ),
    ).start();
    const pin = await pinned();
    // To the wrong secret, to the right one, to a stop and to a look.
    launch.refusal = says("[]");
    expect(await pinLaunch(PORT, { home })).toEqual({ bound: false, why: "no-answer" });
    launch.refusal = '{"error": "unauthorized"}\n';
    stage = "tasks";
    expect(await pinLaunch(PORT, { home })).toEqual({ bound: false, why: "no-answer" });
    // Such an answer does not show either that a request would reach this launch.
    expect(await pin.look({ op: "observe" }, signal)).toEqual({ kind: "not-sent" });
    stage = "observe";
    expect(await pin.look({ op: "observe" }, signal)).toEqual({ kind: "no-answer" });
    stage = "stop";
    expect(await pin.askToStopAll()).toBe("unconfirmed");
    expect(launch.work).toEqual(["observe", "stop"]);
  });
}

/** Lets the time limit pass at one reading of the clock, while no timer gets to run, as when
 * something holds up the app. Notes what is written after that. */
function timeUpAtReading(which: number) {
  mock.timers.enable({ apis: ["setTimeout"] });
  const now = performance.now.bind(performance);
  const seen = { readings: 0, writtenLate: 0 };
  const isUp = () => which <= seen.readings;
  mock.method(performance, "now", () => {
    seen.readings += 1;
    return now() + (isUp() ? 5_000 : 0);
  });
  const write = Socket.prototype.write as (this: Socket, ...args: unknown[]) => boolean;
  mock.method(Socket.prototype, "write", function (this: Socket, ...args: unknown[]) {
    if (isUp() && String(args[0]).includes('"op"')) seen.writtenLate += 1;
    return write.apply(this, args);
  });
  return seen;
}

test("once the time is up nothing is written and no answer counts, though no timer has run", async () => {
  // One round for each time the clock is read: at the start, then before writing and before an
  // answer counts, for the two questions and for the stop. The last round is within the limit.
  const run = async (use: (which: number) => Promise<boolean>) => {
    for (let which = 2; !(await use(which)); which += 1);
  };
  await run(async (which) => {
    const launch = await new Launch().start();
    const seen = timeUpAtReading(which);
    const { bound } = await pinLaunch(PORT, { home });
    mock.restoreAll();
    mock.timers.reset();
    expect(seen.writtenLate).toBe(0);
    expect(bound).toBe(which > 5);
    launch.quit();
    return bound;
  });
  await run(async (which) => {
    const launch = await new Launch().start();
    const pin = await pinned();
    const seen = timeUpAtReading(which);
    const stop = await pin.askToStopAll();
    mock.restoreAll();
    mock.timers.reset();
    expect(await pin.askToStopAll()).toBe(stop);
    expect(seen.writtenLate).toBe(0);
    // The sixth reading comes just before the stop is written, the seventh once it is answered.
    expect(launch.work).toEqual(which > 6 ? ["stop"] : []);
    expect(stop).toBe(which > 7 ? "asked" : "unconfirmed");
    launch.quit();
    return stop === "asked";
  });
});

test("the time also runs while the secret is read", async () => {
  const launch = await new Launch().start();
  const now = performance.now.bind(performance);
  let ahead = 0;
  mock.method(performance, "now", () => now() + ahead);
  const read = fs.readFileSync;
  mock.method(fs, "readFileSync", ((...args: Parameters<typeof read>) => {
    if (args[0] === file("token")) ahead = 5_000;
    return read(...args);
  }) as typeof read);
  expect(await pinLaunch(PORT, { home })).toEqual({ bound: false, why: "no-answer" });
  expect(launch.heard).toEqual([]);
});

test("the secret shows nowhere: not in the pin, an answer, an error or the output", async () => {
  const written: unknown[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const)
    mock.method(console, method, (...words: unknown[]) => written.push(words));
  for (const stream of [process.stdout, process.stderr])
    mock.method(stream, "write", (text: unknown) => (written.push(text), true));

  let repeats = false;
  const launch = await new Launch(true, (request, socket) => {
    if (repeats && request.op !== "tasks")
      socket.end(`${JSON.stringify({ error: `bad ${request.token}` })}\n`);
    else socket.end(usual(request));
  }).start();
  const seen: unknown[] = [];
  const pin = await pinLaunch(PORT, { home });
  if (!pin.bound) throw new Error(pin.why);
  seen.push(pin, await pin.launch.look({ op: "observe" }, signal));
  repeats = true;
  const echoed = await pin.launch.look({ op: "observe" }, signal);
  expect(echoed).toEqual({ kind: "no-answer" });
  seen.push(echoed, await pin.launch.askToStopAll());
  launch.quit();
  seen.push(await pin.launch.look({ op: "observe" }, signal), await pinLaunch(PORT, { home }));
  mock.restoreAll();

  const text = [
    JSON.stringify([seen, written]),
    inspect([seen, written], { depth: Infinity, showHidden: true, getters: true }),
    ...Object.values(pin.launch).map(String),
  ].join("\n");
  expect(text).toContain("port");
  expect(text).not.toContain(launch.secret);
  expect(Object.isFrozen(pin.launch)).toBe(true);
});

/** Today's way, for comparison: read the secret, then ask whoever has the port. */
async function unpinned(probe: string) {
  let token: string | undefined;
  try {
    token = readFileSync(file("token"), "utf8").trim();
  } catch {
    // 0.3.2 has none.
  }
  await new Promise<void>((done) => {
    const socket = createConnection(file("sock"));
    socket.once("connect", () => socket.write(`${JSON.stringify({ ...status(probe), token })}\n`));
    socket.on("data", () => undefined);
    for (const end of ["error", "close"]) socket.once(end, () => done());
  });
}

test("in any order of starts, stops and requests, a pinned request reaches its launch or nobody", async () => {
  test.setTimeout(60_000);
  let seed = 1;
  const random = (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  const counts = { bound: 0, answered: 0, turnedAway: 0, stops: 0, astray: 0 };
  for (let round = 0; round < 500; round += 1) {
    const slow: Answering = (request, socket) => {
      let left = random(4);
      const wait = () => (left-- > 0 ? void setImmediate(wait) : void socket.end(usual(request)));
      wait();
    };
    const row = [0, 1, 2].map(() => new Launch(random(3) > 0, slow));
    for (const launch of row) await launch.listen();
    // The steps of each launch in their order. Now and then the next one starts before the last has
    // ended, which the port should not allow.
    const steps = row.flatMap((launch, index) => {
      const start = [
        () => launch.writeSecret(),
        () => rmSync(file("sock"), { force: true }),
        () => launch.bind(),
        () => (launch.checks ? chmodIfThere() : undefined),
      ];
      const end = random(2)
        ? [
            () => rmSync(file("token"), { force: true }),
            () => rmSync(file("sock"), { force: true }),
            () => launch.kill(),
          ]
        : [() => launch.kill()];
      return index === 2 ? start : [...start, ...end];
    });
    if (random(4) === 0) {
      const at = random(steps.length - 1);
      steps.splice(at, 2, steps[at + 1]!, steps[at]!);
    }
    const step = () => steps.shift()?.();
    // Usually one is up already. Some rounds change much meanwhile, others little.
    for (let before = 2 + random(4); before > 0; before -= 1) step();
    const pace = 2 + random(60);

    let over = false;
    const chaos = (async () => {
      while (!over) {
        if (random(pace) === 0) step();
        await tick();
      }
    })();
    const maybeAtTheLastMoment = () => {
      if (random(6) === 0) beforeConnecting({ [1 + random(3)]: () => step() });
    };

    maybeAtTheLastMoment();
    const pin = await pinLaunch(PORT, { home });
    const others = () => row.filter((launch) => launch !== pinnedTo);
    // Its secret was accepted, so this is the launch that must get everything else.
    const pinnedTo = row.find(({ did, secret, checks }) =>
      did.some(({ token }) => checks && token === secret),
    );
    if (pin.bound) {
      counts.bound += 1;
      expect(pinnedTo).toBeDefined();
      for (let look = 0; look < 3; look += 1) {
        const probe = `${round}-${look}`;
        if (random(4) === 0) for (let many = random(9); many > 0; many -= 1) step();
        maybeAtTheLastMoment();
        const { kind } = await pin.launch.look(status(probe), signal);
        const ran = pinnedTo!.work.includes(probe);
        if (kind === "answered") expect(ran).toBe(true);
        if (kind === "refused" || kind === "not-sent") expect(ran).toBe(false);
        counts[kind === "answered" ? "answered" : "turnedAway"] += 1;
        await unpinned(`astray-${probe}`);
      }
      maybeAtTheLastMoment();
      if ((await pin.launch.askToStopAll()) === "asked") {
        counts.stops += 1;
        expect(pinnedTo!.work.filter((op) => op === "stop")).toHaveLength(1);
      }
    }
    over = true;
    await chaos;
    mock.restoreAll();
    for (const launch of others()) {
      expect(launch.work.filter((probe) => !probe.startsWith("astray"))).toEqual([]);
      counts.astray += launch.work.length;
    }
    for (const launch of row) launch.kill();
    launches = [];
    for (const kind of ["sock", "token"] as const) rmSync(file(kind), { force: true });
  }
  // All of it happened, and the same orders do send today's requests to another launch.
  for (const [name, count] of Object.entries(counts)) expect(count, name).toBeGreaterThan(10);
});

function chmodIfThere() {
  try {
    chmodSync(file("sock"), 0o600);
  } catch {
    // The steps were out of order.
  }
}
