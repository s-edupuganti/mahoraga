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
    sharpFolders: readdirSync(join(appPath, "node_modules")).filter((name) =>
      ["sharp", "@img"].includes(name),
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
  /** What refused the picture: the adapter, the check of its size or the library. Or "shown". */
  readonly stage: string;
  /** Bytes set aside in the main process while the decoder was asked. */
  readonly bytes?: number;
  readonly size?: string;
  readonly difference?: number;
}
/** How far each picture gets through the adapter and the decoder. */
export async function outcomes(names: readonly string[]) {
  const found: Record<string, Outcome> = {};
  for (const name of names) {
    let stage = "adapter";
    let details: Omit<Outcome, "stage"> = {};
    const decode = createDecodeJpeg(host({ onWorker: () => (stage = "library") }));
    const { observe } = adapter(name, async (...input) => {
      stage = "check";
      const before = memory();
      try {
        const image = await decode(...input);
        const size = `${image.width}x${image.height}`;
        details = { size, difference: difference(name, image.rgba) };
        return image;
      } finally {
        details = { ...details, bytes: memory() - before };
      }
    });
    if ((await observe(never)).observation) stage = "shown";
    found[name] = { stage, ...details };
  }
  return found;
}

/** The picture decodes in full, but only after the request has ended. */
export async function decodeLate(name: string, change: "cancelled" | "expired" | "retired") {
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
  const result = observe(controller.signal).then(
    ({ observation }) => (observation ? "shown" : "nothing"),
    () => "nothing, cancelled",
  );
  // Or its result, when the picture could not be decoded at all.
  const size = await Promise.race([late, result]);
  if (change === "cancelled") controller.abort();
  if (change === "expired") state.time = 5_000;
  if (change === "retired") state.binding = pin();
  release();
  return { result: await result, decoded: size };
}

/** The library is busy when the request ends, and would never finish by itself. */
export async function stopBusy(name: string, change: "cancelled" | "expired" | "superseded") {
  const controller = new AbortController();
  const ended: Promise<unknown>[] = [];
  const input = { appFile, forever: true };
  const onWorker = (worker: Worker) =>
    ended.push(new Promise((resolve) => worker.once("exit", resolve)));
  const decodes: Promise<unknown>[] = [];
  const decode = createDecodeJpeg(host({ input, onWorker }));
  const channel = new BroadcastChannel("observation-decoder");
  const busy = new Promise((resolve) => (channel.onmessage = resolve));
  const { observe } = adapter(
    name,
    (...input) => {
      const image = decode(...input);
      decodes.push(image.catch(() => "refused"));
      return image;
    },
    // Its own timer ends this one. The simulated clock stands still.
    pin(change === "expired" ? 1_000 : 5_000),
  );
  const result = observe(controller.signal).then(
    ({ observation }) => (observation ? "shown" : "nothing"),
    () => "nothing, cancelled",
  );
  if (change !== "expired") await Promise.race([busy, result]);
  let second: Promise<unknown> | undefined;
  if (change === "superseded") second = observe(controller.signal).catch(() => undefined);
  if (change === "cancelled") controller.abort();
  const first = await result;
  controller.abort();
  await second;
  channel.close();
  return {
    result: first,
    decodes: await Promise.all(decodes),
    ended: (await Promise.all(ended)).length,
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
