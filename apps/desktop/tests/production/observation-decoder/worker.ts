import { createRequire } from "node:module";
import { BroadcastChannel, parentPort, threadId, workerData } from "node:worker_threads";
import type { WorkerInput, WorkerReply } from "./decoder";

/** The thread that decodes. A test fixture, like decoder.ts. */
const { appFile, bytes, forever } = workerData as WorkerInput;
const { resolve } = createRequire(appFile);
const library = resolve("@silvia-odwyer/photon-node");
const photon = createRequire(appFile)(library) as typeof import("@silvia-odwyer/photon-node") & {
  readonly __wasm: { readonly memory: { readonly buffer: ArrayBuffer } };
};

function decode() {
  const picture = photon.PhotonImage.new_from_byteslice(bytes);
  const [width, height] = [picture.get_width(), picture.get_height()];
  const rgba = picture.get_raw_pixels();
  picture.free();
  return { width, height, rgba };
}

if (forever) {
  // Decodes without a pause and never answers, so only ending the thread can stop it.
  const channel = new BroadcastChannel("observation-decoder");
  for (;;) {
    decode();
    channel.postMessage(threadId);
  }
}

let image: WorkerReply["image"] = null;
try {
  image = decode();
} catch (error) {
  // How the library refuses a picture: a trap, which does not say why. Anything else is a failure.
  if (!(error instanceof WebAssembly.RuntimeError)) throw error;
}
const reply: WorkerReply = { library, memoryBytes: photon.__wasm.memory.buffer.byteLength, image };
parentPort?.postMessage(reply, image ? [image.rgba.buffer as ArrayBuffer] : []);
