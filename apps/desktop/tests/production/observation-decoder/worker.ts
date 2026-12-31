import { createRequire } from "node:module";
import { BroadcastChannel, parentPort, threadId, workerData } from "node:worker_threads";
import type { WorkerInput, WorkerReply } from "./decoder";

/** The thread that decodes. A test fixture, like decoder.ts. */
const { appFile, bytes, forever, trapsLater } = workerData as WorkerInput;
const { resolve } = createRequire(appFile);
const library = resolve("@silvia-odwyer/photon-node");
const photon = createRequire(appFile)(library) as typeof import("@silvia-odwyer/photon-node") & {
  readonly __wasm: { readonly memory: { readonly buffer: ArrayBuffer } };
};

type Picture = InstanceType<typeof photon.PhotonImage>;

/** This decodes all of it. The library refuses a picture with a trap, which does not say why. */
function take(): Picture | null {
  try {
    return photon.PhotonImage.new_from_byteslice(bytes);
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) return null;
    throw error;
  }
}

/** Any error from here on is a failure, a trap as well: the library had taken the picture. */
function read(picture: Picture) {
  if (trapsLater) throw new WebAssembly.RuntimeError("a trap after the picture was taken");
  const [width, height] = [picture.get_width(), picture.get_height()];
  const rgba = picture.get_raw_pixels();
  picture.free();
  return { width, height, rgba };
}

if (forever) {
  // Decodes without a pause and never answers, so only ending the thread can stop it.
  const channel = new BroadcastChannel("observation-decoder");
  for (;;) {
    read(take()!);
    channel.postMessage(threadId);
  }
}

const picture = take();
const image = picture && read(picture);
const reply: WorkerReply = { library, memoryBytes: photon.__wasm.memory.buffer.byteLength, image };
parentPort?.postMessage(reply, image ? [image.rgba.buffer as ArrayBuffer] : []);
