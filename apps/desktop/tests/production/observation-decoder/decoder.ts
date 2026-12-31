import { Worker } from "node:worker_threads";
import type { createDriveObserve } from "../../../electron/freefall/observe";

/** A test fixture. The app has none of this yet, and whether it gets it is still open (#385).
 *
 * observe.ts asks for a decoder that is strict and keeps to a limit. The image library in the
 * package (photon, which Pi brings) is neither: it takes any size, and it fills in whatever is
 * missing from a picture that was cut short. So two checks run first, and then the library runs in
 * a thread of its own, because it cannot be interrupted and would hold up the app. */

type DecodeJpeg = Parameters<typeof createDriveObserve>[0]["decodeJpeg"];
export interface WorkerInput {
  /** A file in the app, so that the library is looked up there. */
  readonly appFile: string;
  readonly bytes: Uint8Array;
  /** Only for the tests: decodes without end, or traps after the library took the picture. */
  readonly forever?: boolean;
  readonly trapsLater?: boolean;
}
export interface WorkerReply {
  readonly library: string;
  readonly memoryBytes: number;
  /** `null` says that the library refused to take the picture. */
  readonly image: {
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
  } | null;
}

/** Why there is no picture. Any other error is a failure, which says nothing about the picture. */
export class NoPicture extends Error {
  constructor(readonly reason: "size" | "library" | "cancelled") {
    super(`No picture: ${reason}.`);
  }
}
export interface DecoderHost {
  readonly workerFile: string;
  readonly input: Omit<WorkerInput, "bytes">;
  onWorker?(worker: Worker): void;
}

/** Reads the markers of a JPEG that observe.ts has found to be complete, without decoding it.
 * Returns every size it states, and where its image data stops. */
export function inspectJpeg(jpeg: Buffer) {
  const sizes: { readonly width: number; readonly height: number }[] = [];
  const stops: { readonly at: number; readonly restart: boolean }[] = [];
  let at = 2;
  while (jpeg.readUInt8(at) === 0xff) {
    while (jpeg.readUInt8(at) === 0xff) at += 1;
    const marker = jpeg.readUInt8(at++);
    if (marker === 0xd9) break;
    // 0xc0 to 0xcf state the size, except for these three.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      sizes.push({ height: jpeg.readUInt16BE(at + 3), width: jpeg.readUInt16BE(at + 5) });
    at += jpeg.readUInt16BE(at);
    while (marker === 0xda) {
      const stop = jpeg.indexOf(0xff, at);
      if (stop < 0) throw new Error("The image data has no end.");
      at = stop + 1;
      while (jpeg.readUInt8(at) === 0xff) at += 1;
      const next = jpeg.readUInt8(at++);
      if (next === 0) continue; // A plain 0xff in the image data.
      const restart = next >= 0xd0 && next <= 0xd7;
      stops.push({ at: stop, restart });
      if (restart) continue;
      at = stop;
      break;
    }
  }
  return { sizes, stops };
}

/** Puts ones where image data stops. No JPEG code is all ones, so the library fails when it reads
 * them. It only does so when data is missing: a complete picture never needs them. Not every cut
 * is found: of 249 cut progressive pictures, 2 still came through (#385).
 *
 * Before a restart marker the number is tied to the library's own decoder, jpeg-decoder 0.3.1. It
 * reads a few bytes ahead and must still find the marker. 3 to 6 pairs work. With fewer it can
 * miss a cut, with more it refuses good pictures. The spec checks both ends. */
export function markStops(
  jpeg: Buffer,
  { stops }: Pick<ReturnType<typeof inspectJpeg>, "stops">,
  pairsBeforeRestart = 4,
) {
  let from = 0;
  const parts = stops.flatMap(({ at, restart }) => {
    const data = jpeg.subarray(from, at);
    from = at;
    return [data, Buffer.from("ff00".repeat(restart ? pairsBeforeRestart : 64), "hex")];
  });
  return Buffer.concat([...parts, jpeg.subarray(from)]);
}

/** One thread for one picture. It has ended by the time this settles, whatever the outcome. */
export async function decodeInWorker(host: DecoderHost, bytes: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted();
  const workerData: WorkerInput = { ...host.input, bytes };
  const worker = new Worker(host.workerFile, { workerData });
  host.onWorker?.(worker);
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<WorkerReply>((resolve, reject) => {
      cancel = () => reject(new NoPicture("cancelled"));
      signal.addEventListener("abort", cancel, { once: true });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("The decoder ended without an answer.")));
    });
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
    await worker.terminate();
  }
}

export function createDecodeJpeg(host: DecoderHost): DecodeJpeg {
  return async (bytes, limitInputPixels, signal) => {
    const jpeg = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const found = inspectJpeg(jpeg);
    const [size, ...others] = found.sizes;
    if (
      !size ||
      others.length > 0 ||
      Math.min(size.width, size.height) < 1 ||
      Math.max(size.width, size.height) > 8192 ||
      size.width * size.height > limitInputPixels
    )
      throw new NoPicture("size");
    const { image } = await decodeInWorker(host, markStops(jpeg, found), signal);
    if (!image) throw new NoPicture("library");
    if (image.width !== size.width || image.height !== size.height)
      throw new Error("The picture has another size than it states.");
    return { format: "jpeg", ...image };
  };
}
