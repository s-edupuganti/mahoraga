/**
 * Offline measurement for issue #383, run by hand. Not a regression test: it times the dormant
 * status and picture reads with injected replies and generated pictures, and prints numbers only.
 *
 *   pnpm exec playwright test -c apps/desktop/playwright.config.ts \
 *     apps/desktop/tests/perf/screen-reads-profile.spec.ts
 *
 * "adapterMs" is what is left of a read after the injected request and the decoder. The decoder
 * is sharp, a development dependency. The app has no decoder for this path yet, so "decodeMs"
 * is the cost of sharp and not of the app.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { availableParallelism, cpus, loadavg } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import sharp from "sharp";
import type { ScreenBinding } from "../../contracts/screen-driver";
import { createDriveObserve } from "../../electron/freefall/observe";
import { createDriveStatus } from "../../electron/freefall/status";

test.skip(Boolean(process.env.CI), "Timings from a shared runner say nothing.");

const WARMUP = 20;
const SAMPLES = 200;
/** Reads that are made to end in each other way, to show that they are counted apart. */
const PLANNED = 10;
/** Stands in for the controller. It must not end up in the adapter's time. */
const REQUEST_MS = 2;
/** The adapters' own ceiling, so that a slow sample is counted and not dropped. */
const LIMIT_MS = 5_000;

const endpoint = { port: 8765, build: "build", session: "session", generation: 2 };
const ready = {
  protocol: 1,
  capabilities: ["status"],
  // As long as a real one.
  probe: "00000000-0000-0000-0000-000000000000",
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

/** A flat picture, or one covered in small marks like a page of text. The same on every run. */
async function picture(width: number, height: number, marks: boolean) {
  const pixels = Buffer.alloc(width * height * 3, 0xf0);
  let seed = 1;
  for (let y = 0; marks && y < height; y += 1) {
    if (y % 16 > 10) continue;
    for (let x = 0; x < width; x += 2) {
      seed = (seed * 48_271) % 0x7fffffff;
      const at = (y * width + x) * 3;
      if (seed % 3 === 0) pixels.fill(0x20, at, at + 6);
    }
  }
  const jpeg = await sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg()
    .toBuffer();
  return {
    size: { picture: `${width}x${height}`, jpegBytes: jpeg.length },
    value: { mode: "drive", seq: 1, jpeg: jpeg.toString("base64"), label: "", tasks: [] },
  };
}

const endings = ["accepted", "refused", "late", "cancelled"] as const;
type Ending = (typeof endings)[number];
interface Operation {
  readonly name: string;
  readonly size?: object;
  readonly value: object;
}

/** The read under way. There is only ever one. */
let read: {
  readonly binding: ScreenBinding;
  readonly value: object;
  readonly plan: Ending;
  readonly caller: AbortController;
  readonly spent: { request: number; decode: number };
  readonly work: Promise<unknown>[];
  decodes: number;
  signal?: AbortSignal;
};

function timed<T>(part: "request" | "decode", run: () => Promise<T>): Promise<T> {
  const { spent, work } = read;
  const start = performance.now();
  const done = run().finally(() => (spent[part] = performance.now() - start));
  work.push(done);
  return done;
}

const source = {
  current: () => ({ binding: read.binding }),
  request: (_port: number, request: { op: string; probe?: string }, signal: AbortSignal) =>
    timed("request", async () => {
      const { plan, value, caller } = read;
      read.signal = signal;
      if (plan === "cancelled") caller.abort();
      await sleep(REQUEST_MS);
      const { probe } = request;
      const reply =
        plan === "refused" ? { offline: true } : { value: { ...value, ...(probe && { probe }) } };
      return { ...endpoint, reply };
    }),
  decodeJpeg: (bytes: Uint8Array, limitInputPixels: number) =>
    timed("decode", async () => {
      read.decodes += 1;
      const { data, info } = await sharp(bytes, { limitInputPixels, failOn: "warning" })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      return { format: "jpeg" as const, width: info.width, height: info.height, rgba: data };
    }),
};
const status = createDriveStatus(source);
const observe = createDriveObserve(source);

async function sample({ value, size }: Operation, plan: Ending = "accepted") {
  const maxAgeMs = plan === "late" ? 1 : LIMIT_MS;
  const binding: ScreenBinding = Object.freeze({
    driverId: "driver",
    revision: 1,
    route: "direct",
    threadId: "thread",
    requestId: "request",
    callId: "call",
    target: Object.freeze({ ...endpoint, mode: "drive", maxAgeMs }),
  });
  const caller = new AbortController();
  read = { binding, value, plan, caller, spent: { request: 0, decode: 0 }, work: [], decodes: 0 };
  const start = performance.now();
  let accepted = false;
  try {
    if (size) accepted = (await observe(binding, caller.signal)).observation !== undefined;
    else accepted = (await status(binding, caller.signal)).decision === "check_permission";
  } catch (error) {
    if (!caller.signal.aborted) throw error;
  }
  const total = performance.now() - start;
  // What a read leaves behind must not run into the next one.
  await Promise.allSettled(read.work);
  const { spent, decodes, signal } = read;
  let ending: Ending = accepted ? "accepted" : "refused";
  if (caller.signal.aborted) ending = "cancelled";
  else if (!accepted && (signal?.aborted || total >= maxAgeMs)) ending = "late";
  return { ending, decodes, ...spent, adapter: total - spent.request - spent.decode };
}
type Sample = Awaited<ReturnType<typeof sample>>;

function count(samples: readonly Sample[]) {
  const of = (ending: Ending) => samples.filter((one) => one.ending === ending).length;
  return Object.fromEntries(endings.map((ending) => [ending, of(ending)]));
}

function stats(values: readonly number[]) {
  const sorted = [...values].sort((one, other) => one - other);
  const at = (share: number) => Number(sorted[Math.ceil(share * sorted.length) - 1]?.toFixed(3));
  return { median: at(0.5), p95: at(0.95) };
}

const block = Buffer.alloc(1024 * 1024);
const hash = () => createHash("sha256").update(block).digest();
/** The same work every time, so when it takes longer something else had the processor. The first
 * run is not timed: it still feels the read before it. */
function control() {
  hash();
  const start = performance.now();
  hash();
  return performance.now() - start;
}

test("times status checks and picture reads apart", async () => {
  const load = loadavg()[0]! / availableParallelism();
  const operations: Operation[] = [
    { name: "status", value: ready },
    { name: "observe, small picture", ...(await picture(640, 400, false)) },
    { name: "observe, dense picture", ...(await picture(1920, 1200, true)) },
  ];

  const measured = [];
  const planned = [];
  for (const operation of operations) {
    const samples: Sample[] = [];
    const controls: number[] = [];
    for (let index = -WARMUP; index < SAMPLES; index += 1) {
      const one = await sample(operation);
      const other = control();
      if (index < 0) continue;
      samples.push(one);
      controls.push(other);
    }
    measured.push({ operation, samples, controls });
    for (const plan of ["refused", "late", "cancelled"] as const) {
      const ended: Sample[] = [];
      for (let index = 0; index < PLANNED; index += 1) ended.push(await sample(operation, plan));
      const decodes = ended.reduce((sum, one) => sum + one.decodes, 0);
      planned.push({ planned: `${operation.name}, ${plan}`, ...count(ended), decodes });
      expect(count(ended)[plan]).toBe(PLANNED);
    }
  }

  const fastest = Math.min(...measured.flatMap(({ controls }) => controls));
  const rows = measured.map(({ operation, samples, controls }) => {
    const { name, size, value } = operation;
    const accepted = samples.filter(({ ending }) => ending === "accepted");
    expect(accepted.length).toBeGreaterThan(0);
    const slowdown = Number((stats(controls).p95 / fastest).toFixed(2));
    const adapterMs = stats(accepted.map(({ adapter }) => adapter));
    const decodeMs = stats(accepted.map(({ decode }) => decode));
    // More work waiting than processors, or a control that was often half as slow again.
    const disturbed = load > 1 || slowdown > 1.5;
    const largest = decodeMs.median > adapterMs.median ? "decode, by the test's sharp" : "adapter";
    return {
      operation: name,
      ...size,
      replyBytes: Buffer.byteLength(JSON.stringify({ value })),
      count: samples.length,
      ...count(samples),
      injectedRequestMs: stats(accepted.map(({ request }) => request)),
      adapterMs,
      ...(size && { decodeMs }),
      controlSlowdown: slowdown,
      largest: disturbed ? "inconclusive, the Mac was busy" : largest,
    };
  });
  const { sharp: version, vips, mozjpeg } = sharp.versions;
  const about = {
    scope: "offline: no controller, model or click",
    revision: execFileSync("git", ["describe", "--always", "--dirty", "--abbrev=40", "--exclude=*"])
      .toString()
      .trim(),
    decoder: `sharp ${version} (libvips ${vips}, mozjpeg ${mozjpeg}), the test's own, not in the app`,
    host: `${cpus()[0]?.model}, Node ${process.version}`,
    loadPerCpu: Number(load.toFixed(2)),
  };
  console.log([about, ...rows, ...planned].map((row) => JSON.stringify(row)).join("\n"));
});
