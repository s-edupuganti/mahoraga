import { renameSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import threads from "node:worker_threads";
import { expect, test } from "@playwright/test";
import { FreefallCompanion, type FreefallState } from "../../electron/freefall/companion";
import {
  createFreefallHost,
  freefallPython,
  type BrainReply,
  type FreefallHost,
  type FreefallReadiness,
} from "../../electron/freefall/host";
import { createFreefallLifecycle } from "../../electron/freefall/lifecycle";
import { createScreenSetup } from "../../electron/freefall/setup";
import { PICTURE } from "../helpers/picture";

// What Mahoraga knows of Freefall's two screen permissions. Freefall writes about them when it opens
// and when it asks for one. What it wrote can be missing, unreadable or older than a picture.

/** A connected Freefall about whose permissions nothing is known. */
const UNKNOWN = { status: "needs-permission", missing: [] } as const;
/** One that wrote no to Accessibility. */
const MISSING = { status: "needs-permission", missing: ["accessibility"] } as const;
const NONE = { "screen-recording": false, accessibility: false, microphone: false };
const BOTH = { "screen-recording": true, accessibility: true, microphone: false };
const allows = (accessibility: boolean): FreefallReadiness => ({
  screenRecording: true,
  accessibility,
  microphone: false,
});

const setupOf = (companion: FreefallCompanion) =>
  createScreenSetup({
    companion,
    installer: { percent: () => undefined, install: () => Promise.resolve() },
    offered: true,
    openUrl: () => Promise.resolve(),
  });

let ends: (() => void)[] = [];
test.afterEach(() => {
  for (const end of ends) end();
  ends = [];
});

const wrote = (accessibility: boolean) =>
  JSON.stringify({ version: 1, screen_recording: true, accessibility });

const pictured = (seq: number) => ({ ...PICTURE, mode: "drive", seq });

/** The real host on a throwaway home, and a Freefall that connects and at first refuses every look. */
async function connected(readiness: string | undefined) {
  const home = await mkdtemp(join(tmpdir(), "fp-"));
  const appPath = join(home, "Freefall.app");
  const support = join(home, "Library", "Application Support", "Freefall");
  const python = freefallPython(appPath);
  for (const path of [join(python, ".."), support, join(home, ".freefall")])
    await mkdir(path, { recursive: true });
  await writeFile(python, "");
  const write = (text: string) => writeFile(join(support, "readiness.json"), text);
  if (readiness !== undefined) await write(readiness);
  const mac = {
    sees: false,
    looks: 0,
    now: 0,
    /** The number of its newest picture. It takes a new one for each look, unless it stands still. */
    frame: 0,
    still: false,
    /** What it answers in place of a picture with that number. */
    look: undefined as ((seq: number) => unknown) | undefined,
    /** Set to hold back the answers to looks that begin from then on. */
    held: undefined as Promise<void> | undefined,
    /** Runs once, right after the companion found the Freefall that answered a look still there. */
    afterLook: undefined as (() => void) | undefined,
  };
  const server = createServer((socket) => {
    socket.once("data", (line: Buffer) => {
      const { op } = JSON.parse(line.toString()) as { op: string };
      if (op === "tasks") return void socket.end('{"value":[]}\n');
      mac.looks += 1;
      if (mac.sees && !mac.still) mac.frame += 1;
      const value = (mac.look ?? pictured)(mac.frame);
      const reply = `${JSON.stringify(mac.sees ? { value } : { error: "held" })}\n`;
      Promise.resolve(mac.held).then(
        () => socket.end(reply),
        () => socket.destroy(),
      );
    });
  });
  await new Promise<void>((done) =>
    server.listen(join(home, ".freefall", "control-8765.sock"), done),
  );
  ends.push(() => server.close());
  const refuse = () => Promise.reject(new Error("Nothing here opens or closes Freefall"));
  const host = createFreefallHost({ home, appPath });
  const looks = new WeakSet<BrainReply>();
  const companion = new FreefallCompanion({
    ...host,
    ask: async (request, options) => {
      const reply = await host.ask(request, options);
      if (request === "observe") looks.add(reply);
      return reply;
    },
    replacedSince: (reply) => {
      const gone = host.replacedSince?.(reply) === true;
      if (!gone && looks.has(reply) && mac.afterLook) {
        queueMicrotask(mac.afterLook);
        mac.afterLook = undefined;
      }
      return gone;
    },
    isRunning: () => Promise.resolve(true),
    launch: refuse,
    quit: refuse,
    now: () => mac.now,
    choices: { ...host.choices, made: () => Promise.resolve(true) },
  });
  const seen: FreefallState["status"][] = [];
  companion.subscribe(({ status }) => seen.push(status));
  /** The next regular check, two seconds after the last. */
  const check = async () => {
    await companion.check();
    mac.now += 2_000;
    return companion.state();
  };
  return { home, mac, companion, seen, check, write };
}

const { jpeg } = PICTURE;
const base64 = (bytes: Buffer) => bytes.toString("base64");
const whole = Buffer.from(jpeg, "base64");
const data = whole.lastIndexOf(Buffer.from([0xff, 0xda])) + 14;
const wide = Buffer.from(whole);
wide.writeUInt16BE(8193, whole.indexOf(Buffer.from([0xff, 0xc0])) + 7);
for (const [name, look] of [
  ["an empty object", () => ({})],
  ["an empty list", () => []],
  ["a mode only", () => ({ mode: "drive" })],
  ["a picture without its number", () => ({ mode: "drive", jpeg })],
  ["a number without a picture", (seq) => ({ mode: "drive", seq })],
  ["an empty picture", (seq) => ({ mode: "drive", seq, jpeg: "" })],
  ["text in place of a picture", (seq) => ({ mode: "drive", seq, jpeg: btoa("no picture") })],
  ["half a picture", (seq) => ({ mode: "drive", seq, jpeg: base64(whole.subarray(0, -2)) })],
  ["a list with a picture in it", (seq) => [{ ...PICTURE, seq }]],
  // From here on, each is one JPEG from its start marker to its end marker.
  [
    "a frame with no picture in it",
    (seq) => ({ mode: "drive", seq, jpeg: base64(Buffer.from("ffd8ffda0002ffd9", "hex")) }),
  ],
  [
    "a picture without its data",
    (seq) => ({
      mode: "drive",
      seq,
      jpeg: base64(Buffer.concat([whole.subarray(0, data), whole.subarray(-2)])),
    }),
  ],
  ["a picture that is too wide", (seq) => ({ mode: "drive", seq, jpeg: base64(wide) })],
] as const satisfies readonly (readonly [string, (seq: number) => unknown])[]) {
  test(`an answer to a look proves nothing with ${name}`, async () => {
    const denied = await connected(wrote(false));
    Object.assign(denied.mac, { sees: true, look });
    for (let turn = 0; turn < 3; turn += 1) expect(await denied.check()).toEqual(MISSING);
    expect(denied.companion.allowed()).toEqual({ ...NONE, "screen-recording": true });

    const unknown = await connected("");
    Object.assign(unknown.mac, { sees: true, look });
    expect(await unknown.check()).toEqual({ status: "starting" });
    expect(await unknown.check()).toEqual(UNKNOWN);
    expect(await unknown.check()).toEqual(UNKNOWN);

    // The same Freefall with pictures, so it was the answer that did not count.
    for (const [{ mac, check }, before] of [
      [denied, MISSING],
      [unknown, UNKNOWN],
    ] as const) {
      mac.look = undefined;
      expect(await check()).toEqual(before);
      expect(await check()).toMatchObject({ status: "ready" });
    }
  });
}

for (const [name, text, before] of [
  ["says no", wrote(false), [MISSING, MISSING, MISSING]],
  ["cannot be read", "", [{ status: "starting" }, UNKNOWN, UNKNOWN]],
] as const) {
  test(`when its file ${name}, a picture that Freefall keeps repeating shows nothing`, async () => {
    const { mac, check } = await connected(text);
    Object.assign(mac, { sees: true, still: true, frame: 7 });
    for (const state of before) expect(await check()).toEqual(state);
    mac.still = false;
    expect(await check()).toMatchObject({ status: "ready" });
  });
}

for (const [name, looks] of [
  ["came before it", 1],
  ["was already proof", 2],
] as const) {
  test(`a new no counts when the picture that ${name} is shown again`, async () => {
    const { mac, companion, check, write } = await connected(wrote(true));
    mac.sees = true;
    expect(await check()).toMatchObject({ status: "ready" });
    for (let turn = 0; turn < looks; turn += 1) await lookForMode({ mac, companion });
    mac.still = true;
    await write(wrote(false));
    for (let turn = 0; turn < 3; turn += 1) expect(await check()).toEqual(MISSING);
    // One from after the no is enough.
    mac.still = false;
    expect(await check()).toMatchObject({ status: "ready" });
  });
}

/** Looks for the mode, as Setup does every 15 seconds while it is open. */
async function lookForMode({
  mac,
  companion,
}: {
  readonly mac: { now: number };
  readonly companion: FreefallCompanion;
}) {
  mac.now += 15_000;
  await companion.refreshMode();
}

/** Holds back the answer to one look that begins now, and gives what lets it go. */
async function holdLook(mac: Awaited<ReturnType<typeof connected>>["mac"], begin: () => unknown) {
  let answer = () => {};
  const { looks } = mac;
  mac.held = new Promise((done) => (answer = done));
  const look = begin();
  await expect.poll(() => mac.looks).toBe(looks + 1);
  mac.held = undefined;
  return async () => {
    answer();
    await look;
  };
}

for (const [name, late] of [
  ["one older look ends", 1],
  ["two older looks end", 2],
] as const) {
  test(`a no that a picture made old stays old when ${name} after it`, async () => {
    const { mac, companion, check, write } = await connected(wrote(false));
    mac.sees = true;
    await check();
    expect(await check()).toMatchObject({ status: "ready" });
    const first = companion.state();
    const older: (() => Promise<void>)[] = [];
    for (let turn = 0; turn < late; turn += 1)
      older.push(await holdLook(mac, () => lookForMode({ mac, companion })));
    // It writes no again, and two newer pictures show that this one is old too.
    await write(wrote(false));
    for (let turn = 0; turn < 2; turn += 1) await lookForMode({ mac, companion });
    for (const end of older) await end();
    expect(companion.state()).toBe(first);
    mac.sees = false;
    for (let turn = 0; turn < 3; turn += 1) expect(await check()).toBe(first);
  });
}

test("a click that needs the mode does not wait until its picture is decoded", async () => {
  const { mac, companion, check } = await connected(wrote(true));
  mac.sees = true;
  expect(await check()).toMatchObject({ status: "ready" });
  const started = mock.method(threads, "Worker");
  try {
    await companion.refreshMode({ force: true });
    expect(companion.mode()).toBe("drive");
    expect(started.mock.callCount()).toBe(0);
    await lookForMode({ mac, companion });
    expect(started.mock.callCount()).toBe(1);
  } finally {
    started.mock.restore();
  }
});

for (const [name, says, result] of [
  ["no", false, MISSING],
  ["yes", true, { status: "ready" }],
] as const) {
  test(`a ${name} that Freefall writes during a look counts, and its picture does not`, async () => {
    const { mac, companion, check, write } = await connected("");
    mac.sees = true;
    expect(await check()).toEqual({ status: "starting" });
    const end = await holdLook(mac, check);
    await write(wrote(says));
    await end();
    expect(companion.state()).toMatchObject(result);
  });
}

for (const [name, notice] of [
  ["a look for the mode", (companion) => companion.refreshMode()],
  ["the next check", (companion) => companion.check()],
] as const satisfies readonly (readonly [
  string,
  (companion: FreefallCompanion) => Promise<void>,
])[]) {
  test(`another Freefall that ${name} finds is not told the old no of the one before`, async () => {
    const { home, mac, companion, seen, check } = await connected(wrote(false));
    mac.sees = true;
    await check();
    expect(await check()).toMatchObject({ status: "ready" });
    seen.length = 0;
    mac.sees = false;
    await writeFile(join(home, ".freefall", "control-8765.token"), "b".repeat(32), { mode: 0o600 });
    await notice(companion);
    expect(companion.state()).not.toMatchObject({ missing: ["accessibility"] });
    expect(companion.state()).not.toMatchObject({ status: "ready" });
    for (let turn = 0; turn < 3; turn += 1)
      expect(await check()).not.toMatchObject({ missing: ["accessibility"] });
    expect(companion.state()).toEqual(UNKNOWN);
    expect(seen).not.toContain("ready");
    // Its own first picture can be old, though its number is higher than any the other one had.
    mac.sees = true;
    expect(await check()).toEqual(UNKNOWN);
    expect(await check()).toMatchObject({ status: "ready" });
  });
}

for (const [name, change] of [
  ["another Freefall took its place", (at: string) => renameSync(`${at}.next`, `${at}.token`)],
  ["it was gone", (at: string) => rmSync(`${at}.sock`)],
] as const) {
  test(`a picture does not make a no old when ${name} before it was accepted`, async () => {
    const { home, mac, companion, seen, check } = await connected(wrote(false));
    const at = join(home, ".freefall", "control-8765");
    await writeFile(`${at}.next`, "b".repeat(32), { mode: 0o600 });
    mac.sees = true;
    expect(await check()).toEqual(MISSING);
    // The next picture would be proof.
    mac.afterLook = () => {
      change(at);
      mac.sees = false;
    };
    for (let turn = 0; turn < 3; turn += 1) expect(await check()).toEqual(MISSING);
    expect(mac.afterLook).toBeUndefined();
    expect(seen).toEqual(["needs-permission"]);
    expect(companion.allowed()).toEqual({ ...NONE, "screen-recording": true });
  });
}

for (const [name, text] of [
  ["missing", undefined],
  ["empty", ""],
  ["half written", wrote(true).slice(0, 40)],
  ["of a newer version", wrote(true).replace('"version":1', '"version":2')],
] as const) {
  test(`when what Freefall wrote is ${name}, only a new picture makes it ready`, async () => {
    const { mac, companion, seen, check } = await connected(text);
    expect(await check()).toEqual({ status: "starting" });
    expect(await check()).toEqual(UNKNOWN);
    expect(await check()).toEqual(UNKNOWN);
    expect(seen).toEqual(["starting", "needs-permission"]);
    expect(companion.allowed()).toEqual(NONE);
    expect(setupOf(companion).read()).toEqual({
      status: "needs-permission",
      message: expect.any(String),
      allowed: NONE,
      needsChoice: false,
    });

    mac.sees = true;
    expect(await check()).toEqual(UNKNOWN);
    expect(await check()).toMatchObject({ status: "ready" });
    expect(companion.allowed()).toEqual(BOTH);
    // The picture settled it for this connection, so no more are taken.
    const { looks } = mac;
    mac.sees = false;
    expect(await check()).toMatchObject({ status: "ready" });
    expect(await check()).toMatchObject({ status: "ready" });
    expect(mac.looks).toBe(looks);
  });
}

for (const allowed of [true, false]) {
  test(`one unreadable moment between two that say ${allowed ? "yes" : "no"} changes nothing`, async () => {
    const { seen, check, write } = await connected(wrote(allowed));
    const first = await check();
    expect(first).toMatchObject(
      allowed ? { status: "ready" } : { status: "needs-permission", missing: ["accessibility"] },
    );
    await write(wrote(allowed).slice(0, 40));
    expect(await check()).toBe(first);
    await write(wrote(allowed));
    expect(await check()).toBe(first);
    // A later moment counts anew.
    await write("");
    expect(await check()).toBe(first);
    expect(seen).toHaveLength(1);
  });
}

test("an old yes does not stand in for longer than that, a new picture does", async () => {
  const refused = await connected(wrote(true));
  await refused.check();
  await refused.write("");
  expect(await refused.check()).toMatchObject({ status: "ready" });
  expect(await refused.check()).toEqual(UNKNOWN);

  const pictured = await connected(wrote(true));
  await pictured.check();
  await pictured.write("");
  pictured.mac.sees = true;
  await pictured.check();
  await pictured.check();
  pictured.mac.sees = false;
  await pictured.check();
  expect(await pictured.check()).toMatchObject({ status: "ready" });
  expect(pictured.seen).toEqual(["ready"]);
});

/** A Freefall that wrote no to Accessibility, and that another one can replace. */
function standIn() {
  const mac = {
    written: allows(false) as FreefallReadiness | undefined,
    port: 8765,
    answers: true,
    sees: true,
    generation: 0,
    /** Each look that works brings a new picture with this number. */
    looks: 0,
    now: 0,
    /** Set to hold back the answers to looks that begin from then on. */
    held: undefined as Promise<void> | undefined,
    /** Runs once, right after the companion found this Freefall still there. */
    afterCheck: undefined as (() => void) | undefined,
  };
  const from = new WeakMap<BrainReply, number>();
  const host: FreefallHost = {
    findApp: () => "/Applications/Freefall.app",
    version: () => "0.4.0",
    readReadiness: () => mac.written,
    isRunning: () => Promise.resolve(true),
    launch: () => Promise.resolve(),
    quit: () => Promise.resolve(),
    choices: {
      made: () => Promise.resolve(true),
      save: () => Promise.resolve(),
      runsTasks: () => Promise.resolve(true),
    },
    ask: async (request) => {
      const isLook = request === "observe";
      if (isLook) mac.looks += 1;
      const good = mac.answers && (!isLook || mac.sees);
      const reply: BrainReply = good
        ? { kind: "value", port: mac.port, ...(isLook ? { picture: mac.looks } : {}) }
        : { kind: "error", message: "busy" };
      from.set(reply, mac.generation);
      if (isLook) await mac.held;
      return reply;
    },
    replacedSince: (reply) => {
      if (mac.afterCheck && reply.kind === "error") {
        queueMicrotask(mac.afterCheck);
        mac.afterCheck = undefined;
      }
      return from.get(reply) !== mac.generation;
    },
    now: () => mac.now,
  };
  const companion = new FreefallCompanion(host);
  const seen: FreefallState["status"][] = [];
  companion.subscribe(({ status }) => seen.push(status));
  const check = async (changes: Partial<typeof mac> = {}) => {
    Object.assign(mac, changes);
    await companion.check();
    mac.now += 2_000;
    return companion.state();
  };
  return { mac, companion, seen, check };
}

test("a picture makes an older no old, and a refused look afterwards takes nothing back", async () => {
  const { mac, companion, seen, check } = standIn();
  expect(await check({ sees: false })).toEqual(MISSING);
  expect(await check({ sees: true })).toEqual(MISSING);
  expect(await check()).toMatchObject({ status: "ready" });
  const { looks } = mac;
  for (let turn = 0; turn < 5; turn += 1) await check({ sees: false });
  expect(seen).toEqual(["needs-permission", "ready"]);
  expect(mac.looks).toBe(looks);
  expect(companion.allowed()).toEqual(BOTH);
});

test("a no that is newer than the picture counts, even when it says the same", async () => {
  const { check, companion } = standIn();
  await check();
  expect(await check()).toMatchObject({ status: "ready" });
  expect(await check({ written: allows(false), sees: false })).toEqual(MISSING);
  expect(companion.allowed()).toEqual({ ...NONE, "screen-recording": true });
  // And a picture that is new since then makes it old again.
  expect(await check({ sees: true })).toEqual(MISSING);
  expect(await check()).toMatchObject({ status: "ready" });
  expect(await check({ sees: false })).toMatchObject({ status: "ready" });
});

for (const [name, changes] of [
  ["on another port", { port: 8766 }],
  ["in its place on the same port", { generation: 1 }],
] as const) {
  test(`neither a picture nor a yes speaks for another Freefall ${name}`, async () => {
    const pictured = standIn();
    await pictured.check();
    expect(await pictured.check()).toMatchObject({ status: "ready" });
    // What the first one wrote is as old as before, so all that is known is that nothing is.
    expect(await pictured.check({ ...changes, sees: false })).toEqual({ status: "starting" });
    expect(await pictured.check()).toEqual(UNKNOWN);
    expect(await pictured.check({ written: allows(false) })).toEqual(MISSING);

    // Its first picture can be old, though its number is higher than any the first one had.
    const seen = standIn();
    await seen.check();
    expect(await seen.check()).toMatchObject({ status: "ready" });
    expect(await seen.check(changes)).toEqual({ status: "starting" });
    expect(await seen.check()).toMatchObject({ status: "ready" });

    // The second one is still writing, and until then the first one's yes says nothing.
    const allowed = standIn();
    expect(await allowed.check({ written: allows(true) })).toMatchObject({ status: "ready" });
    expect(await allowed.check({ ...changes, written: undefined, sees: false })).toEqual({
      status: "starting",
    });
    expect(await allowed.check()).toEqual(UNKNOWN);
  });
}

test("a lost connection needs a new picture, and does not make an old no new again", async () => {
  const { companion, check } = standIn();
  await check();
  expect(await check()).toMatchObject({ status: "ready" });
  // Freefall does not answer, which is what Setup says, and not that a permission is missing.
  for (let turn = 0; turn < 3; turn += 1)
    expect(await check({ answers: false })).toEqual({ status: "starting" });
  expect(await check({ answers: true, sees: false })).toEqual({ status: "starting" });
  expect(await check()).toEqual(UNKNOWN);
  expect(companion.allowed()).toEqual({ ...NONE, "screen-recording": true });
  expect(await check({ sees: true })).toMatchObject({ status: "ready" });
});

/** Ready by what it wrote, and then seen by two looks for its mode. */
async function seenForItsMode() {
  const freefall = standIn();
  expect(await freefall.check({ written: allows(true) })).toMatchObject({ status: "ready" });
  for (let turn = 0; turn < 2; turn += 1) await lookForMode(freefall);
  expect(freefall.mac.looks).toBe(2);
  return freefall;
}

test("one picture taken for the mode is not enough", async () => {
  const freefall = standIn();
  const { mac, check } = freefall;
  await check({ written: allows(true) });
  await lookForMode(freefall);
  expect(mac.looks).toBe(1);
  // It can be from before what Freefall wrote, and that is lost now.
  await check({ written: undefined, sees: false });
  expect(await check()).toEqual(UNKNOWN);
});

test("pictures taken for the mode count for the connection too", async () => {
  const { mac, seen, check } = await seenForItsMode();
  for (let turn = 0; turn < 4; turn += 1)
    expect(await check({ written: undefined, sees: false })).toMatchObject({ status: "ready" });
  expect(seen).toEqual(["ready"]);
  expect(mac.looks).toBe(2);
});

for (const [name, changes] of [
  ["a Freefall on another port", { port: 8766 }],
  ["one in its place on the same port", { generation: 1 }],
] as const) {
  test(`a picture taken for the mode does not speak for ${name}`, async () => {
    const { check } = await seenForItsMode();
    expect(await check({ ...changes, written: undefined, sees: false })).toEqual({
      status: "starting",
    });
    expect(await check()).toEqual(UNKNOWN);
  });
}

test("a new no ends what a picture taken for the mode has shown", async () => {
  const { companion, check } = await seenForItsMode();
  expect(await check({ written: allows(false), sees: false })).toEqual(MISSING);
  // What it wrote is lost, and what counted before does not come back.
  await check({ written: undefined });
  expect(await check()).toEqual(UNKNOWN);
  expect(companion.allowed()).toEqual(NONE);
  // Nor with a new yes, once that is lost too.
  expect(await check({ written: allows(true) })).toMatchObject({ status: "ready" });
  await check({ written: undefined });
  expect(await check()).toEqual(UNKNOWN);
});

for (const [name, late] of [
  ["before the look", false],
  ["during the look", true],
] as const) {
  test(`a no written ${name} for the mode is ${late ? "newer than its picture" : "old"}`, async () => {
    const freefall = standIn();
    const { mac, companion, check } = freefall;
    await check({ written: allows(true) });
    if (!late) mac.written = allows(false);
    await lookForMode(freefall);
    mac.now += 15_000;
    let answer = () => {};
    mac.held = new Promise((done) => (answer = done));
    const look = companion.refreshMode();
    mac.held = undefined;
    if (late) mac.written = allows(false);
    answer();
    await look;
    const after = await check({ sees: false });
    if (late) expect(after).toEqual(MISSING);
    else expect(after).toMatchObject({ status: "ready" });
  });
}

for (const [name, changes, counts] of [
  ["the same Freefall", {}, true],
  ["one that is no longer there", { generation: 1 }, false],
] as const) {
  test(`a picture that a newer look for the mode overtook counts for ${name}: ${counts}`, async () => {
    const freefall = standIn();
    const { mac, companion, check } = freefall;
    await check({ written: allows(true) });
    await lookForMode(freefall);
    mac.now += 15_000;
    let answer = () => {};
    mac.held = new Promise((done) => (answer = done));
    const overtaken = companion.refreshMode();
    Object.assign(mac, { held: undefined, sees: false });
    await companion.refreshMode({ force: true });
    Object.assign(mac, changes);
    answer();
    await overtaken;
    mac.written = undefined;
    await check();
    const after = await check();
    if (counts) expect(after).toMatchObject({ status: "ready" });
    else expect(after).toEqual(UNKNOWN);
  });
}

test("a late picture taken for the mode does not count for the Freefall that is ready since", async () => {
  const freefall = standIn();
  const { mac, companion, check } = freefall;
  await check({ written: allows(true) });
  await lookForMode(freefall);
  mac.now += 15_000;
  let answer = () => {};
  mac.held = new Promise((done) => (answer = done));
  const late = companion.refreshMode();
  mac.held = undefined;
  expect(await check({ port: 8766 })).toMatchObject({ status: "ready", port: 8766 });
  answer();
  await late;
  await check({ written: undefined, sees: false });
  expect(await check()).toEqual(UNKNOWN);
});

for (const [name, written] of [
  ["says no", allows(false)],
  ["cannot be read", undefined],
] as const) {
  test(`when its file ${name}, a refused look does not outweigh a picture that came meanwhile`, async () => {
    const freefall = standIn();
    const { mac, companion, seen, check } = freefall;
    await check({ written: allows(true) });
    // Two seconds without a word have passed, so a refused look alone would end it.
    await check({ written: undefined, sees: false });
    let refuse = () => {};
    mac.written = written;
    mac.held = new Promise((done) => (refuse = done));
    const refused = companion.check();
    await expect.poll(() => mac.looks).toBe(2);
    Object.assign(mac, { held: undefined, sees: true });
    for (let turn = 0; turn < 2; turn += 1) await lookForMode(freefall);
    refuse();
    await refused;
    expect(companion.state()).toMatchObject({ status: "ready" });
    expect(seen).toEqual(["ready"]);
  });
}

for (const [name, changes] of [
  ["on another port", { port: 8766 }],
  ["in its place on the same port", { generation: 1 }],
] as const) {
  test(`the silence of one Freefall does not count for the next one ${name}`, async () => {
    const { check } = standIn();
    expect(await check({ written: undefined, sees: false })).toEqual({ status: "starting" });
    expect(await check(changes)).toEqual({ status: "starting" });
    expect(await check()).toEqual(UNKNOWN);
  });
}

for (const [name, restart] of [
  ["opened again", (companion) => companion.open()],
  ["restarted in another mode", (companion) => companion.use("drive")],
] as const satisfies readonly (readonly [string, (companion: FreefallCompanion) => unknown])[]) {
  test(`a Freefall that is ${name} gets its two seconds anew`, async () => {
    const { mac, companion, check } = standIn();
    await check({ written: undefined, sees: false });
    expect(await check()).toEqual(UNKNOWN);
    mac.now += 3_000;
    await restart(companion);
    mac.now += 125;
    expect(await check()).toEqual({ status: "starting" });
    expect(await check()).toEqual(UNKNOWN);
  });
}

test("the silence of a Freefall that was replaced before it was accepted does not count", async () => {
  const { mac, check } = standIn();
  mac.afterCheck = () => (mac.generation += 1);
  expect(await check({ written: undefined, sees: false })).toEqual({ status: "stopped" });
  expect(await check()).toEqual({ status: "starting" });
  expect(await check()).toEqual(UNKNOWN);
});

test("a clock that is set back does not keep an old yes", async () => {
  const { mac, check } = standIn();
  await check({ written: allows(true) });
  expect(await check({ written: undefined, sees: false })).toMatchObject({ status: "ready" });
  mac.now -= 3_600_000;
  expect(await check()).toEqual(UNKNOWN);
});

test("no permission is named when none is known to be missing", async () => {
  const { companion, check } = standIn();
  await check({ written: undefined, sees: false });
  await check();
  expect(createFreefallLifecycle(companion).state()).toStrictEqual(UNKNOWN);
  expect(setupOf(companion).read()?.message).toBeDefined();
  await check({ written: allows(false) });
  expect(createFreefallLifecycle(companion).state()).toStrictEqual(MISSING);
  expect(setupOf(companion).read()?.message).toBeUndefined();
});
