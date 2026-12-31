import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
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
/** Buffers count here. In Electron `arrayBuffers` is always 0. */
const memory = () => process.memoryUsage().external;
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

/** A control for `bytes` below: how much of a buffer of this size the count sees. */
export function seenOfBuffer(size: number) {
  const before = memory();
  const buffer = Buffer.alloc(size);
  return buffer.length && memory() - before;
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

type Source = Parameters<typeof createDriveObserve>[0];
/** The real adapter, with one prepared reply in place of a connection to Freefall. */
function adapter(name: string, decodeJpeg: Source["decodeJpeg"], binding = pin()) {
  const { port, build, session, generation, mode } = binding.target;
  const value = { mode, seq: 1, jpeg: picture(name).toString("base64") };
  const state: { binding?: ScreenBinding; time: number } = { binding, time: 0 };
  const observe = createDriveObserve({
    current: () => state,
    now: () => state.time,
    request: () =>
      Promise.resolve({ port: port ?? 0, build, session, generation, reply: { value } }),
    decodeJpeg,
  });
  return { state, observe: (signal: AbortSignal) => observe(binding, signal) };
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
  /** Bytes set aside in the main process while the decoder was asked. */
  readonly bytes?: number;
  readonly size?: string;
  readonly difference?: number;
}
/** How far each picture gets through the adapter and the decoder. */
export async function outcomes(names: readonly string[]) {
  const found: Record<string, Outcome> = {};
  for (const name of names) {
    let outcome: Outcome = { stage: "adapter", workers: 0 };
    let workers = 0;
    const decode = createDecodeJpeg(host({ onWorker: () => (workers += 1) }));
    const { observe } = adapter(name, async (...input) => {
      const before = memory();
      const end = (stage: string) => (outcome = { stage, workers, bytes: memory() - before });
      try {
        const image = await decode(...input);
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
  // The result comes first when the picture was not decoded, or the adapter's own time was up.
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

  // Each thread names itself once it has decoded a first time.
  const heard = new Set<number>();
  const checks: (() => void)[] = [];
  const channel = new BroadcastChannel("observation-decoder");
  channel.onmessage = ({ data }: { readonly data: unknown }) => {
    heard.add(Number(data));
    for (const check of checks) check();
  };
  const busy = (index: number) =>
    new Promise<true>((resolve) => {
      const check = () => {
        const thread = started[index]?.thread;
        if (thread !== undefined && heard.has(thread)) resolve(true);
      };
      checks.push(check);
      check();
    });

  const { observe } = adapter(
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
    // Its own timer ends this one. The simulated clock stands still. A thread that needs longer
    // than this to start fails the test.
    pin(change === "expired" ? 3_000 : 5_000),
  );

  const first = request(observe, controller.signal);
  const wasBusy = await Promise.race([busy(0), first.then(() => false)]);
  const runningBefore = started[0]?.signal.aborted === false;
  const second = change === "superseded" ? request(observe, controller.signal) : undefined;
  if (change === "cancelled") controller.abort(stopped);
  // Before anything is awaited, so no timer can have done it.
  const stoppedAtOnce = started[0]?.signal.aborted === true;
  // Without it only a timer would end this, which proves nothing. The test fails on the line above.
  if (!wasBusy || (change !== "expired" && !stoppedAtOnce)) controller.abort(stopped);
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
