/** Finds out whether a picture really is one, by decoding all of it. */
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { MAX_PIXELS } from "./observe";

/** Pi brings this image library. It takes a picture of any size, and fills in what is missing from
 * one that was cut short. So both are checked here first (#385). It cannot be interrupted, so it
 * gets a thread of its own. The pixels never leave that thread. */
const LIBRARY = "@silvia-odwyer/photon-node";
const THREAD = `
const { parentPort, workerData } = require("node:worker_threads");
const { PhotonImage } = require(workerData.library);
let image;
try {
  image = PhotonImage.new_from_byteslice(workerData.jpeg);
} catch (error) {
  // How the library refuses a picture. Anything else is a failure, not an answer.
  if (!(error instanceof WebAssembly.RuntimeError)) throw error;
}
parentPort.postMessage(image !== undefined);
`;

interface Size {
  readonly width: number;
  readonly height: number;
}
interface Stop {
  readonly at: number;
  readonly restart: boolean;
}

/** Whether all of these bytes decode to a picture. pictureBytes has to have found them to be one
 * whole JPEG. False too when `signal` ends first. No thread is left afterwards. */
export async function decodes(jpeg: Buffer, signal: AbortSignal): Promise<boolean> {
  const { sizes, stops } = inspectJpeg(jpeg);
  const [size, ...others] = sizes;
  if (
    signal.aborted ||
    !size ||
    others.length > 0 ||
    Math.min(size.width, size.height) < 1 ||
    Math.max(size.width, size.height) > 8192 ||
    size.width * size.height > MAX_PIXELS
  )
    return false;
  let worker: Worker | undefined;
  let stop: (() => void) | undefined;
  try {
    const library = createRequire(__filename).resolve(LIBRARY);
    const thread = new Worker(THREAD, {
      eval: true,
      workerData: { library, jpeg: markStops(jpeg, stops) },
    });
    worker = thread;
    return await new Promise<boolean>((resolve, reject) => {
      stop = () => resolve(false);
      signal.addEventListener("abort", stop, { once: true });
      thread.once("message", resolve);
      thread.once("error", reject);
      thread.once("exit", () => reject(new Error("The decoder ended without an answer")));
    });
  } catch (error) {
    console.error("[freefall] checking a picture failed", error);
    return false;
  } finally {
    if (stop) signal.removeEventListener("abort", stop);
    await worker?.terminate();
  }
}

/** Every size that a whole JPEG states, and where its image data stops. */
function inspectJpeg(jpeg: Buffer) {
  const sizes: Size[] = [];
  const stops: Stop[] = [];
  let at = 2;
  while (jpeg[at] === 0xff) {
    while (jpeg[at] === 0xff) at += 1;
    const marker = jpeg.readUInt8(at++);
    if (marker === 0xd9) break;
    const length = jpeg.readUInt16BE(at);
    // 0xc0 to 0xcf state the size, except for these three.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      sizes.push(
        length < 8
          ? { width: 0, height: 0 }
          : { height: jpeg.readUInt16BE(at + 3), width: jpeg.readUInt16BE(at + 5) },
      );
    at += length;
    while (marker === 0xda) {
      const stop = jpeg.indexOf(0xff, at);
      at = stop + 1;
      while (jpeg[at] === 0xff) at += 1;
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
 * them, which it does only when data is missing. A few cut progressive pictures still pass.
 *
 * Before a restart marker the number is tied to the library's own decoder, jpeg-decoder 0.3.1. It
 * reads a few bytes ahead and must still find the marker. With fewer pairs it can miss a cut, with
 * more it refuses good pictures. */
function markStops(jpeg: Buffer, stops: readonly Stop[]) {
  let from = 0;
  const parts = stops.flatMap(({ at, restart }) => {
    const data = jpeg.subarray(from, at);
    from = at;
    return [data, Buffer.from("ff00".repeat(restart ? 4 : 64), "hex")];
  });
  return Buffer.concat([...parts, jpeg.subarray(from)]);
}
