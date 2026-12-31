import { createRequire } from "node:module";
import { BroadcastChannel, parentPort, workerData } from "node:worker_threads";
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
  decode();
  new BroadcastChannel("observation-decoder").postMessage("decoding");
  for (;;) decode();
}

let image: WorkerReply["image"];
try {
  image = decode();
} catch {
  // The library stops with a WebAssembly trap that says nothing about the picture.
}
const reply: WorkerReply = { library, memoryBytes: photon.__wasm.memory.buffer.byteLength, image };
parentPort?.postMessage(reply, image ? [image.rgba.buffer as ArrayBuffer] : []);
