import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// What Mahoraga knows of Freefall's two screen permissions. Freefall writes about them when it opens
// and when it asks for one. What it wrote can be missing, unreadable or older than a picture.

/** A connected Freefall about whose permissions nothing is known. */
const UNKNOWN = { status: "needs-permission", missing: [] } as const;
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
  const mac = { sees: false, looks: 0, now: 0 };
  const server = createServer((socket) => {
    socket.once("data", (line: Buffer) => {
      const { op } = JSON.parse(line.toString()) as { op: string };
      if (op === "observe") mac.looks += 1;
      const look = mac.sees ? { value: { mode: "drive" } } : { error: "held" };
      socket.end(`${JSON.stringify(op === "tasks" ? { value: [] } : look)}\n`);
    });
  });
  await new Promise<void>((done) =>
    server.listen(join(home, ".freefall", "control-8765.sock"), done),
  );
  ends.push(() => server.close());
  const refuse = () => Promise.reject(new Error("Nothing here opens or closes Freefall"));
  const companion = new FreefallCompanion({
    ...createFreefallHost({ home, appPath }),
    isRunning: () => Promise.resolve(true),
    launch: refuse,
    quit: refuse,
    now: () => mac.now,
  });
  const seen: FreefallState["status"][] = [];
  companion.subscribe(({ status }) => seen.push(status));
  /** The next regular check, two seconds after the last. */
  const check = async () => {
    await companion.check();
    mac.now += 2_000;
    return companion.state();
  };
  return { mac, companion, seen, check, write };
}

for (const [name, text] of [
  ["missing", undefined],
  ["empty", ""],
  ["half written", wrote(true).slice(0, 40)],
  ["of a newer version", wrote(true).replace('"version":1', '"version":2')],
] as const) {
  test(`when what Freefall wrote is ${name}, only a picture makes it ready`, async () => {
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

test("an old yes does not stand in for longer than that, a picture does", async () => {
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
    looks: 0,
    now: 0,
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
    ask: (request) => {
      if (request === "observe") mac.looks += 1;
      const good = mac.answers && (request === "tasks" || mac.sees);
      const reply: BrainReply = good
        ? { kind: "value", port: mac.port }
        : { kind: "error", message: "busy" };
      from.set(reply, mac.generation);
      return Promise.resolve(reply);
    },
    replacedSince: (reply) => from.get(reply) !== mac.generation,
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

const MISSING = { status: "needs-permission", missing: ["accessibility"] } as const;

test("a picture makes an older no old, and a refused look afterwards takes nothing back", async () => {
  const { mac, companion, seen, check } = standIn();
  expect(await check({ sees: false })).toEqual(MISSING);
  expect(await check({ sees: true })).toMatchObject({ status: "ready" });
  const { looks } = mac;
  for (let turn = 0; turn < 5; turn += 1) await check({ sees: false });
  expect(seen).toEqual(["needs-permission", "ready"]);
  expect(mac.looks).toBe(looks);
  expect(companion.allowed()).toEqual(BOTH);
});

test("a no that is newer than the picture counts, even when it says the same", async () => {
  const { check, companion } = standIn();
  await check();
  expect(await check({ written: allows(false), sees: false })).toEqual(MISSING);
  expect(companion.allowed()).toEqual({ ...NONE, "screen-recording": true });
  // And a picture after that makes it old again.
  expect(await check({ sees: true })).toMatchObject({ status: "ready" });
  expect(await check({ sees: false })).toMatchObject({ status: "ready" });
});

for (const [name, changes] of [
  ["on another port", { port: 8766 }],
  ["in its place on the same port", { generation: 1 }],
] as const) {
  test(`neither a picture nor a yes speaks for another Freefall ${name}`, async () => {
    const pictured = standIn();
    await pictured.check();
    // What the first one wrote is as old as before, so all that is known is that nothing is.
    expect(await pictured.check({ ...changes, sees: false })).toEqual({ status: "starting" });
    expect(await pictured.check()).toEqual(UNKNOWN);
    expect(await pictured.check({ written: allows(false) })).toEqual(MISSING);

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
  // Freefall does not answer, which is what Setup says, and not that a permission is missing.
  for (let turn = 0; turn < 3; turn += 1)
    expect(await check({ answers: false })).toEqual({ status: "starting" });
  expect(await check({ answers: true, sees: false })).toEqual({ status: "starting" });
  expect(await check()).toEqual(UNKNOWN);
  expect(companion.allowed()).toEqual({ ...NONE, "screen-recording": true });
  expect(await check({ sees: true })).toMatchObject({ status: "ready" });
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
