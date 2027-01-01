import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { ScreenBinding } from "../../contracts/screen-driver";
import { createDriveObserve } from "../../electron/freefall/observe";
import { createDriveStatus } from "../../electron/freefall/status";

// What each read costs: its requests and its decodes. The decoder is simulated. It counts calls
// and decodes nothing. tests/perf/screen-reads-profile.spec.ts measures the time.

/** The adapters' own ceiling. The binding allows more, so only the adapters can stop a late one. */
const LIMIT = 5_000;
const endpoint = { port: 8765, build: "build", session: "session", generation: 2 };
/** The least the adapter takes for one JPEG: a start, image data and an end. */
const frame = { seq: 1, jpeg: Buffer.from("ffd8ffda000201ffd9", "hex").toString("base64") };
const ready = {
  protocol: 1,
  capabilities: ["status"],
  build: endpoint.build,
  session: endpoint.session,
  generation: endpoint.generation,
  mode: "drive",
  inputReady: true,
  takeoverReady: true,
  capture: "running",
  frameAgeMs: 0,
  activeJob: null,
  pendingConfirmation: false,
  blockedReason: null,
};

function pin(): ScreenBinding {
  return Object.freeze({
    driverId: "driver",
    revision: 1,
    route: "direct",
    threadId: "thread",
    requestId: "request",
    callId: "call",
    target: Object.freeze({ ...endpoint, mode: "drive", maxAgeMs: 2 * LIMIT }),
  });
}

test.beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
test.afterEach(() => mock.timers.reset());

type Request = { readonly op: string; readonly probe?: string };
type Answer = typeof endpoint & { readonly reply: unknown };
type Raster = Awaited<ReturnType<Parameters<typeof createDriveObserve>[0]["decodeJpeg"]>>;

function fixture() {
  const binding = pin();
  const state = { binding };
  let time = 0;
  const requests: {
    readonly request: Request;
    reply(reply: unknown): void;
    healthy(): void;
    fail(): void;
  }[] = [];
  const decodes: { readonly signal: AbortSignal; finish(): void; fail(): void }[] = [];
  const source = {
    current: () => state,
    now: () => time,
    request: (_port: number, request: Request) =>
      new Promise<Answer>((resolve, reject) => {
        const reply = (reply: unknown) => resolve({ ...endpoint, reply });
        const value =
          request.op === "status"
            ? { ...ready, probe: request.probe }
            : { ...frame, mode: "drive", label: "", tasks: [] };
        requests.push({
          request,
          reply,
          healthy: () => reply({ value }),
          fail: () => reject(new Error("private")),
        });
      }),
    decodeJpeg: (_bytes: Uint8Array, _limit: number, signal: AbortSignal) =>
      new Promise<Raster>((resolve, reject) =>
        decodes.push({
          signal,
          finish: () => resolve({ format: "jpeg", width: 1, height: 1, rgba: new Uint8Array(4) }),
          fail: () => reject(new Error("private")),
        }),
      ),
  };
  const adapters = { status: createDriveStatus(source), observe: createDriveObserve(source) };
  return {
    requests,
    decodes,
    /** A cancelled read ends with the caller's reason. */
    read: (op: keyof typeof adapters, signal = new AbortController().signal): Promise<unknown> =>
      adapters[op](binding, signal).catch((reason: unknown) => reason),
    clock: (ms: number) => (time = ms),
    retire: () => (state.binding = pin()),
    checked: (decision: unknown) => ({ binding, decision }),
    seen: (observation?: typeof frame) => ({
      binding,
      capture: { freshness: "unknown" },
      ...(observation && { observation }),
    }),
  };
}

/** Lets every reply at hand be taken in. The time limit of the test runner is held too, so a
 * read that never ends has to show up as "waiting" and not be awaited. */
function outcome(read?: Promise<unknown>) {
  const waiting = new Promise((resolve) => setImmediate(resolve, "waiting"));
  return Promise.race([waiting, ...(read ? [read] : [])]);
}

test("a status check and a look send one request each, and only the look decodes", async () => {
  const { read, requests, decodes, checked, seen } = fixture();
  const check = read("status");
  requests[0]!.healthy();
  expect(await outcome(check)).toEqual(checked("check_permission"));
  expect(decodes).toHaveLength(0);

  const look = read("observe");
  requests[1]!.healthy();
  expect(await outcome(look)).toBe("waiting");
  decodes[0]!.finish();
  expect(await outcome(look)).toEqual(seen(frame));
  expect(decodes).toHaveLength(1);
  expect(requests.map(({ request }) => request)).toEqual([
    { op: "status", probe: expect.any(String) },
    { op: "observe" },
  ]);
});

const refusals = [
  null,
  { offline: true },
  { error: "unknown operation" },
  { error: "unauthorized" },
  { value: {} },
];

test("a refused status check sends nothing more and gives no go-ahead", async () => {
  for (const refusal of ["dropped", "with a picture", ...refusals]) {
    const { read, requests, decodes, checked } = fixture();
    const good = read("status");
    requests[0]!.healthy();
    expect(await outcome(good)).toEqual(checked("check_permission"));

    const bad = read("status");
    const { request, reply, fail } = requests[1]!;
    if (refusal === "dropped") fail();
    else if (refusal === "with a picture")
      reply({ value: { ...ready, probe: request.probe, jpeg: frame.jpeg } });
    else reply(refusal);
    expect(await outcome(bad)).toEqual(
      checked(expect.stringMatching(/^(disconnected|offline|legacy|un\w+)$/)),
    );
    expect(requests.map(({ request }) => request.op)).toEqual(["status", "status"]);
    expect(decodes).toHaveLength(0);
  }
});

test("a refused look sends nothing more and does not show the picture before it", async () => {
  for (const refusal of ["dropped", "undecodable", ...refusals]) {
    const { read, requests, decodes, seen } = fixture();
    const good = read("observe");
    requests[0]!.healthy();
    await outcome();
    decodes[0]!.finish();
    expect(await outcome(good)).toEqual(seen(frame));

    const bad = read("observe");
    if (refusal === "dropped") requests[1]!.fail();
    else if (refusal === "undecodable") requests[1]!.healthy();
    else requests[1]!.reply(refusal);
    await outcome();
    decodes[1]?.fail();
    expect(await outcome(bad)).toEqual(seen());
    expect(requests.map(({ request }) => request.op)).toEqual(["observe", "observe"]);
    expect(decodes).toHaveLength(refusal === "undecodable" ? 2 : 1);
  }
});

type Fixture = ReturnType<typeof fixture>;
// The adapter tells the decoder to stop when it can. It learns of the other two only at the end.
const stale: [string, boolean, (read: Fixture, caller: AbortController) => void][] = [
  // The clock has passed the limit, but its timer has not run yet.
  ["expired", false, ({ clock }) => clock(LIMIT + 1)],
  ["timed out", true, () => mock.timers.tick(LIMIT)],
  ["retired", false, ({ retire }) => retire()],
  ["cancelled", true, (_, caller) => caller.abort("Stop")],
];
for (const [why, told, spoil] of stale) {
  test(`a status check that is ${why} gives no go-ahead`, async () => {
    const all = fixture();
    const caller = new AbortController();
    const check = all.read("status", caller.signal);
    spoil(all, caller);
    all.requests[0]!.healthy();
    expect(await outcome(check)).toEqual(why === "cancelled" ? "Stop" : all.checked("stale"));
    expect(all.requests).toHaveLength(1);
  });

  for (const decoding of [false, true]) {
    test(`a look ${why} ${decoding ? "while" : "before"} decoding shows nothing and costs ${decoding ? "one decode" : "no decode"}`, async () => {
      const all = fixture();
      const { requests, decodes } = all;
      const caller = new AbortController();
      const look = all.read("observe", caller.signal);
      if (decoding) requests[0]!.healthy();
      await outcome();
      spoil(all, caller);
      if (!decoding) requests[0]!.healthy();
      await outcome();
      expect(decodes.map(({ signal }) => signal.aborted)).toEqual(decoding ? [told] : []);
      decodes[0]?.finish();
      expect(await outcome(look)).toEqual(why === "cancelled" ? "Stop" : all.seen());
      expect(requests).toHaveLength(1);
    });
  }
}

test("of two status checks only the newer gives a go-ahead", async () => {
  const { read, requests, checked } = fixture();
  const [older, newer] = [read("status"), read("status")];
  requests[1]!.healthy();
  expect(await outcome(newer)).toEqual(checked("check_permission"));
  requests[0]!.healthy();
  expect(await outcome(older)).toEqual(checked("stale"));
  expect(requests).toHaveLength(2);
});

for (const decoding of [false, true]) {
  test(`of two looks only the newer is shown, and the older costs ${decoding ? "a decode it had begun" : "no decode"}`, async () => {
    const { read, requests, decodes, seen } = fixture();
    const older = read("observe");
    if (decoding) requests[0]!.healthy();
    await outcome();
    const newer = read("observe");
    requests[1]!.healthy();
    await outcome();
    decodes.at(-1)!.finish();
    expect(await outcome(newer)).toEqual(seen(frame));
    if (!decoding) requests[0]!.healthy();
    await outcome();
    expect(decodes.map(({ signal }) => signal.aborted)).toEqual(decoding ? [true, false] : [false]);
    decodes[0]!.finish();
    expect(await outcome(older)).toEqual(seen());
    expect(requests).toHaveLength(2);
  });
}
