import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import { inspect } from "node:util";
import { BroadcastChannel, type Worker } from "node:worker_threads";
import { app } from "electron";
import type { ScreenBinding } from "../../../contracts/screen-driver";
import { createDriveObserve } from "../../../electron/freefall/observe";
import {
  createDecodeJpeg,
  decodeInWorker,
  inspectJpeg,
  markStops,
  NoPicture,
  type DecoderHost,
} from "./decoder";

/** Runs in the main process of the packaged app. The spec bundles it with the adapter, which no
 * part of the app loads yet, and leaves it in a folder of its own with the pictures. */
const appPath = app.getAppPath();
const appFile = join(appPath, "package.json");
const fromApp = createRequire(appFile);
const never = new AbortController().signal;
const picture = (name: string) => readFileSync(join(__dirname, `${name}.jpg`));
const host = (extra: Partial<DecoderHost> = {}): DecoderHost => ({
  workerFile: join(__dirname, "worker.js"),
  input: { appFile },
  ...extra,
});

const why = (error: unknown) =>
  error instanceof NoPicture ? error.reason : `failed: ${String(error)}`;

export function packageFacts() {
  let sharp = "resolved";
  try {
    fromApp.resolve("sharp");
  } catch (error) {
    sharp = String((error as NodeJS.ErrnoException).code);
  }
  const library = dirname(fromApp.resolve("@silvia-odwyer/photon-node"));
  const { version } = fromApp(join(library, "package.json")) as { readonly version: string };
  const code = readFileSync(join(library, "photon_rs_bg.wasm"), "latin1");
  return {
    packaged: app.isPackaged,
    asar: appPath.endsWith(`${sep}app.asar`),
    sharp,
    // The last one is there, which shows that this looks in the right place.
    imageFolders: readdirSync(join(appPath, "node_modules")).filter((name) =>
      ["sharp", "@img", "@silvia-odwyer"].includes(name),
    ),
    photon: version,
    jpegDecoder: [...new Set(code.match(/jpeg-decoder-\d+\.\d+\.\d+/g))],
    electron: process.versions.electron,
    node: process.versions.node,
  };
}

const MAKERS = [
  ...["ArrayBuffer", "SharedArrayBuffer"],
  ...["Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array"],
  ...["Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array"],
].map((name) => [globalThis, name] as const);
const BUFFER_MAKERS = [
  "alloc",
  "allocUnsafe",
  "allocUnsafeSlow",
  "from",
  "concat",
  "copyBytesFrom",
];

/** Runs `run` until it first waits, and gives the size of each buffer it asked for meanwhile. It
 * counts the calls, not memory: what is cleaned up or made elsewhere does not matter. */
function buffersFor<T>(run: () => T) {
  const sizes: number[] = [];
  const restore: (() => void)[] = [];
  const count = <R extends { readonly byteLength: number }>(
    maker: { readonly BYTES_PER_ELEMENT?: number },
    args: readonly unknown[],
    make: () => R,
  ) => {
    const [first] = args;
    // Before it is made, so one that is too large to make counts as well.
    if (typeof first === "number") sizes.push(first * (maker.BYTES_PER_ELEMENT ?? 1));
    const made = make();
    const isView = "buffer" in made && made.buffer === first;
    if (typeof first !== "number" && !isView) sizes.push(made.byteLength);
    return made;
  };
  type Maker = (new (...args: unknown[]) => ArrayBuffer) &
    ((...args: unknown[]) => Buffer) & { readonly BYTES_PER_ELEMENT?: number };
  for (const [owner, name] of [
    ...MAKERS,
    ...BUFFER_MAKERS.map((name) => [Buffer, name] as const),
  ]) {
    const makers = owner as unknown as Record<string, Maker>;
    const maker = makers[name]!;
    makers[name] = new Proxy(maker, {
      construct: (target, args, self) =>
        count(target, args, () => Reflect.construct(target, args, self) as ArrayBuffer),
      apply: (target, self, args) =>
        count(target, args, () => Reflect.apply(target, self, args) as Buffer),
    });
    restore.push(() => (makers[name] = maker));
  }
  try {
    return { result: run(), sizes };
  } finally {
    for (const undo of restore) undo();
  }
}

/** A control: whether the count sees a buffer of this size, for each way to make one, also while
 * a larger one from before is given up. */
export function seesBuffers(size: number) {
  const ways = {
    alloc: () => Buffer.alloc(size),
    allocUnsafe: () => Buffer.allocUnsafe(size),
    concat: () => Buffer.concat([Buffer.alloc(1)], size),
    from: () => Buffer.from("a".repeat(size)),
    ArrayBuffer: () => new ArrayBuffer(size),
    Uint8Array: () => new Uint8Array(size),
    Float64Array: () => new Float64Array(size / 8),
  };
  return Object.entries(ways).flatMap(([way, make]) => {
    let earlier: Buffer | undefined = Buffer.alloc(size * 4);
    const { sizes } = buffersFor(() => {
      earlier = undefined;
      return make();
    });
    return sizes.includes(size) && !earlier ? [] : [`${way}: ${sizes.join()}`];
  });
}

/** The library with neither check in front of it. */
export async function decodeUnchecked(name: string) {
  const { library, memoryBytes, image } = await decodeInWorker(host(), picture(name), never);
  return {
    fromPackage: library.startsWith(appPath + sep),
    memoryBytes,
    size: image && `${image.width}x${image.height}`,
  };
}

function pin(maxAgeMs = 5_000): ScreenBinding {
  return Object.freeze({
    driverId: "driver",
    revision: 1,
    threadId: "thread",
    requestId: "request",
    callId: "call",
    route: "direct",
    target: Object.freeze({
      port: 8765,
      build: "build",
      session: "session",
      generation: 2,
      mode: "drive",
      maxAgeMs,
    }),
  });
}

/** Time limits that wait for a test to let them pass. Clearing one ends it, as for any timer. */
const held = new Map<unknown, () => void>();
const { clearTimeout } = globalThis;
globalThis.clearTimeout = (timer) => void (held.delete(timer) || clearTimeout(timer));

type Source = Parameters<typeof createDriveObserve>[0];
/** The real adapter, with one prepared reply in place of a connection to Freefall. */
function adapter(name: string, decodeJpeg: Source["decodeJpeg"], binding = pin()) {
  const { port, build, session, generation, mode } = binding.target;
  const value = { mode, seq: 1, jpeg: picture(name).toString("base64") };
  const state: { binding?: ScreenBinding; time: number } = { binding, time: 0 };
  /** Each request's own time limit. It passes only when a test says so. */
  const limits: { readonly ms?: number; readonly pass: () => void }[] = [];
  const run = createDriveObserve({
    current: () => state,
    now: () => state.time,
    request: () =>
      Promise.resolve({ port: port ?? 0, build, session, generation, reply: { value } }),
    decodeJpeg,
  });
  const observe = (signal: AbortSignal) => {
    // The adapter sets its timer before it first waits, so nothing of the app runs meanwhile.
    const { setTimeout } = globalThis;
    globalThis.setTimeout = ((over: () => void, ms?: number) => {
      const timer = {};
      held.set(timer, over);
      limits.push({ ms, pass: () => held.get(timer)?.() });
      return timer;
    }) as unknown as typeof setTimeout;
    try {
      return run(binding, signal);
    } finally {
      globalThis.setTimeout = setTimeout;
    }
  };
  return { state, limits, observe };
}

/** The largest difference from the same picture decoded by the spec, where it left one. */
function difference(name: string, rgba: Uint8Array) {
  const file = join(__dirname, `${name}.rgba`);
  if (!existsSync(file)) return undefined;
  const expected = readFileSync(file);
  if (expected.length !== rgba.length) return Infinity;
  return expected.reduce((worst, byte, at) => Math.max(worst, Math.abs(byte - rgba[at]!)), 0);
}

interface Outcome {
  /** "adapter" when it never asked for a decode. Otherwise how the decode ended: why there is no
   * picture, "failed" with the error, "decoded", or "shown" once the adapter gave it out. */
  readonly stage: string;
  readonly workers: number;
  /** What the decoder asked for in the main process before it first waited. */
  readonly buffers?: readonly number[];
  /** Whether it was over by then. */
  readonly atOnce?: boolean;
  readonly size?: string;
  readonly difference?: number;
}
/** How far each picture gets through the adapter and the decoder. */
export async function outcomes(names: readonly string[], extra: { trapsLater?: true } = {}) {
  const found: Record<string, Outcome> = {};
  for (const name of names) {
    let outcome: Outcome = { stage: "adapter", workers: 0 };
    let workers = 0;
    const input = { appFile, ...extra };
    const decode = createDecodeJpeg(host({ input, onWorker: () => (workers += 1) }));
    const { observe } = adapter(name, async (...input) => {
      const { result, sizes: buffers } = buffersFor(() => decode(...input));
      const atOnce = !inspect(result).includes("<pending>");
      const end = (stage: string) => (outcome = { stage, workers, buffers, atOnce });
      try {
        const image = await result;
        const size = `${image.width}x${image.height}`;
        outcome = { ...end("decoded"), size, difference: difference(name, image.rgba) };
        return image;
      } catch (error) {
        end(why(error));
        throw error;
      }
    });
    const { observation } = await observe(never);
    if (observation) outcome = { ...outcome, stage: `${outcome.stage}, shown` };
    found[name] = outcome;
  }
  return found;
}

/** The one reason a test gives for stopping. Another rejection is a failure. */
const stopped = new Error("The test stopped the request.");
const request = (observe: ReturnType<typeof adapter>["observe"], signal: AbortSignal) =>
  observe(signal).then(
    ({ observation }) => (observation ? "shown" : "nothing"),
    (error: unknown) => (error === stopped ? "nothing, cancelled" : `failed: ${String(error)}`),
  );

/** The picture decodes in full, but only after the request has ended. With no change it is shown,
 * so it is the change that keeps it back. */
export async function decodeLate(
  name: string,
  change: "cancelled" | "expired" | "retired" | "left alone",
) {
  const controller = new AbortController();
  const decode = createDecodeJpeg(host());
  let release = () => {};
  const changed = new Promise<void>((resolve) => (release = resolve));
  let decoded = (_size: string) => {};
  const late = new Promise<string>((resolve) => (decoded = resolve));
  const { state, observe } = adapter(name, async (bytes, limit) => {
    // Without the signal, as if the decoder had not heard of the change.
    const image = await decode(bytes, limit, never);
    decoded(`${image.width}x${image.height}`);
    await changed;
    return image;
  });
  const result = request(observe, controller.signal);
  // The result comes first when the picture was not decoded.
  const size = await Promise.race([late, result]);
  if (change === "cancelled") controller.abort(stopped);
  if (change === "expired") state.time = 5_000;
  if (change === "retired") state.binding = pin();
  release();
  return { result: await result, decoded: size };
}

/** The library is busy when the request ends, and would never finish by itself. */
export async function stopBusy(name: string, change: "cancelled" | "expired" | "superseded") {
  const controller = new AbortController();
  const started: {
    readonly signal: AbortSignal;
    readonly thread: number;
    readonly end: Promise<string>;
    readonly exit: Promise<string>;
  }[] = [];

  // Each thread names itself after each decode. After the second it has gone on by itself.
  const heard = new Map<number, number>();
  const checks: (() => void)[] = [];
  const channel = new BroadcastChannel("observation-decoder");
  channel.onmessage = ({ data }: { readonly data: unknown }) => {
    heard.set(Number(data), (heard.get(Number(data)) ?? 0) + 1);
    for (const check of checks) check();
  };
  const busy = (index: number) =>
    new Promise<true>((resolve) => {
      const check = () => {
        const thread = started[index]?.thread;
        if (thread !== undefined && (heard.get(thread) ?? 0) >= 2) resolve(true);
      };
      checks.push(check);
      check();
    });

  const { limits, observe } = adapter(
    name,
    (bytes, limit, signal) => {
      const onWorker = (worker: Worker) => {
        const exit = new Promise<string>((resolve) => {
          worker.once("error", (error) => resolve(why(error)));
          worker.once("exit", () => resolve("ended"));
        });
        // Its number is gone once it has ended.
        started.push({ signal, thread: worker.threadId, end, exit });
      };
      let settle = (_end: string) => {};
      const end = new Promise<string>((resolve) => (settle = resolve));
      const input = { appFile, forever: true };
      const image = createDecodeJpeg(host({ input, onWorker }))(bytes, limit, signal);
      image.then(() => settle("decoded")).catch((error: unknown) => settle(why(error)));
      return image;
    },
    pin(3_000),
  );

  const first = request(observe, controller.signal);
  const wasBusy = await Promise.race([busy(0), first.then(() => false)]);
  const runningBefore = started[0]?.signal.aborted === false;
  const second = change === "superseded" ? request(observe, controller.signal) : undefined;
  if (change === "cancelled") controller.abort(stopped);
  if (change === "expired") limits[0]?.pass();
  // Before anything is awaited, so nothing else can have done it.
  const stoppedAtOnce = started[0]?.signal.aborted === true;
  // Without it nothing would end this. The test fails on the line above.
  if (!wasBusy || !stoppedAtOnce) controller.abort(stopped);
  const result = await first;
  const secondGoesOn =
    second &&
    (await Promise.race([busy(1), second.then(() => false)])) &&
    started[1]?.signal.aborted === false;
  const byCaller = controller.signal.aborted;
  controller.abort(stopped);
  await second;
  channel.close();
  return {
    busy: wasBusy && runningBefore,
    stoppedAtOnce,
    byCaller,
    limits: limits.map(({ ms }) => ms),
    limitsLeft: held.size,
    result,
    ...(second ? { secondGoesOn } : {}),
    decodes: await Promise.all(started.map(({ end }) => end)),
    threads: await Promise.all(started.map(({ exit }) => exit)),
  };
}

/** For each number of pairs before a restart marker: whether a good picture still decodes to the
 * same pixels, and whether every picture with a piece missing is refused. */
export async function readAhead(good: string, cut: readonly string[], numbers: readonly number[]) {
  const plain = (await decodeInWorker(host(), picture(good), never)).image;
  const works = { good: [] as number[], cut: [] as number[] };
  for (const pairs of numbers) {
    const decode = async (name: string) => {
      const jpeg = picture(name);
      const marked = markStops(jpeg, inspectJpeg(jpeg), pairs);
      return (await decodeInWorker(host(), marked, never)).image;
    };
    const image = await decode(good);
    if (plain && image && Buffer.compare(plain.rgba, image.rgba) === 0) works.good.push(pairs);
    const shown = await Promise.all(cut.map(decode));
    if (shown.every((image) => !image)) works.cut.push(pairs);
  }
  return works;
}
