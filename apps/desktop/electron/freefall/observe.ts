import type { ScreenBinding, ScreenDriver } from "../../contracts/screen-driver";

type Observation = { readonly seq: number; readonly jpeg: string };
export const MAX_PIXELS = 32 * 1024 * 1024;
type Decoded = {
  readonly format: "jpeg";
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
};
type Answer = Pick<ScreenBinding["target"], "build" | "session" | "generation"> & {
  readonly port: number;
  readonly reply: unknown;
};

interface ObservationSource {
  current(): { readonly binding?: ScreenBinding; readonly unresolvedAction?: unknown };
  /** One authenticated read on the selected connection. Identity must come
   * from that connection independently of the requested binding and reply. */
  request(port: number, request: { readonly op: "observe" }, signal: AbortSignal): Promise<Answer>;
  /** Trusted strict decoder. Apply the limit before allocating, reject malformed
   * or non-JPEG input and decode these bytes fully, without resizing or caching. */
  decodeJpeg(bytes: Uint8Array, limitInputPixels: number, signal: AbortSignal): Promise<Decoded>;
  now?: () => number;
}

function eligible(binding: ScreenBinding) {
  if (!record(binding) || !Object.isFrozen(binding)) return false;
  const { target, revision, route, driverId, threadId, requestId, callId } = binding;
  if (!record(target) || !Object.isFrozen(target)) return false;
  const { session, build, generation, mode, maxAgeMs } = target;
  return (
    mode === "drive" &&
    ["direct", "delegated", "raw"].includes(route) &&
    [driverId, threadId, requestId, callId, session, build].every(
      (id) => typeof id === "string" && id.trim(),
    ) &&
    [generation, revision, maxAgeMs].every((n) => Number.isSafeInteger(n) && n > 0)
  );
}

function record(value: unknown): value is Record<string, unknown> {
  // Frozen accessors could still change identity between checks.
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.values(Object.getOwnPropertyDescriptors(value)).every(
      (field) => field.enumerable && "value" in field,
    )
  );
}

/** Whether the bytes are one JPEG from its start marker to its end marker, and nothing else.
 * A decoder stops at the first picture, so it cannot tell that more data follows. Reads forward
 * only, and skips metadata by its length, so a thumbnail in there is not a second picture. */
function singleJpeg(bytes: Buffer) {
  if (bytes.length < 4 || bytes.readUInt16BE() !== 0xffd8) return false;
  let at = 2;
  let scanned = false;
  while (bytes[at] === 0xff) {
    while (bytes[at] === 0xff) at += 1;
    const marker = bytes[at++];
    if (marker === 0xd9) return scanned && at === bytes.length;
    // The rest start with their length. A restart or a second start marker is out of place here.
    if (marker === undefined || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8)) return false;
    if (at + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(at);
    if (length < 2) return false;
    at += length;
    if (marker !== 0xda) continue;
    scanned = true;
    // Image data runs to the next marker that is not a restart (0xd0 to 0xd7). 0xff00 is a plain
    // 0xff. The loop above reads that marker again, from its last 0xff.
    for (;;) {
      at = bytes.indexOf(0xff, at);
      if (at < 0) return false;
      while (bytes[at + 1] === 0xff) at += 1;
      const next = bytes[at + 1];
      if (next === undefined) return false;
      if (next !== 0 && (next < 0xd0 || next > 0xd7)) break;
      at += 2;
    }
  }
  return false;
}

/** The bytes of the picture in an answer to a look: its number, and one whole JPEG in Base64. */
export function pictureBytes({ seq, jpeg }: Readonly<Record<string, unknown>>) {
  if (
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    typeof jpeg !== "string" ||
    jpeg.length > 32 * 1024 * 1024 ||
    jpeg.length % 4 !== 0
  )
    return;
  // Decoding passes over what is not Base64, so the bytes must write back to this exact text.
  const bytes = Buffer.from(jpeg, "base64");
  if (!singleJpeg(bytes) || bytes.toString("base64") !== jpeg) return;
  return { bytes, observation: { seq, jpeg } };
}

function picture(target: ScreenBinding["target"], answer?: Answer) {
  if (
    !record(answer) ||
    Object.keys(answer).length !== 5 ||
    answer.port !== target.port ||
    answer.build !== target.build ||
    answer.session !== target.session ||
    answer.generation !== target.generation
  )
    return;
  const { reply } = answer;
  if (!record(reply) || Object.keys(reply).length !== 1 || !Object.hasOwn(reply, "value")) return;
  const { value } = reply;
  if (
    !record(value) ||
    Object.keys(value).some((key) => !["mode", "seq", "jpeg", "label", "tasks"].includes(key))
  )
    return;
  return value.mode === target.mode ? pictureBytes(value) : undefined;
}

function complete(image?: Decoded) {
  if (image?.format !== "jpeg") return false;
  const { width, height, rgba } = image;
  return (
    [width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 8192) &&
    width * height <= MAX_PIXELS &&
    rgba instanceof Uint8Array &&
    rgba.byteLength === width * height * 4
  );
}

/** Dormant. A sequence number and a bounded read say nothing about capture time. */
export function createDriveObserve(
  source: ObservationSource,
): ScreenDriver<Observation>["observe"] {
  const now = source.now ?? (() => performance.now());
  const latest = new WeakMap<ScreenBinding, AbortController>();
  return async (binding, signal) => {
    signal.throwIfAborted();
    const empty = { binding, capture: { freshness: "unknown" } } as const;
    if (!eligible(binding)) return empty;
    const { port } = binding.target;
    if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) return empty;

    const controller = new AbortController();
    const cancel = () => controller.abort(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    const previous = latest.get(binding);
    latest.set(binding, controller);
    previous?.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let interrupt: (() => void) | undefined;
    let observation: Observation | undefined;
    try {
      const start = now();
      const limit = Math.min(binding.target.maxAgeMs, 5_000);
      const current = () => {
        const { binding: active, unresolvedAction } = source.current();
        const elapsed = now() - start;
        return (
          active === binding &&
          unresolvedAction === undefined &&
          latest.get(binding) === controller &&
          !controller.signal.aborted &&
          Number.isFinite(start) &&
          start >= 0 &&
          elapsed >= 0 &&
          elapsed < limit
        );
      };
      timer = setTimeout(() => controller.abort(), limit);
      if (typeof source.decodeJpeg === "function" && current()) {
        const interrupted = new Promise<undefined>((resolve) => {
          interrupt = () => resolve(undefined);
          controller.signal.addEventListener("abort", interrupt, { once: true });
        });
        const answer = await Promise.race([
          interrupted,
          source.request(port, Object.freeze({ op: "observe" }), controller.signal),
        ]);
        // Avoid even the Base64 work for a reply that has already expired.
        const frame = current() ? picture(binding.target, answer) : undefined;
        if (frame && current()) {
          const image = await Promise.race([
            interrupted,
            source.decodeJpeg(frame.bytes, MAX_PIXELS, controller.signal),
          ]);
          if (complete(image) && current()) observation = frame.observation;
        }
      }
    } catch {
      // Do not return transport diagnostics or raw replies.
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (interrupt) controller.signal.removeEventListener("abort", interrupt);
      if (latest.get(binding) === controller) latest.delete(binding);
    }
    signal.throwIfAborted();
    return observation ? { ...empty, observation } : empty;
  };
}
