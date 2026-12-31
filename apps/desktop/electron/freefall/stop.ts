import { randomUUID } from "node:crypto";
import type { ScreenBinding, ScreenDriver, ScreenStopReceipt } from "../../contracts/screen-driver";

type StopState = ScreenStopReceipt["state"];
type Reason = Parameters<ScreenDriver<unknown>["stopInput"]>[1];

/** How long a stop may stay on its way, whatever its caller waits for. */
const CEILING_MS = 5_000;

interface StopReport {
  readonly stopId: string;
  readonly acknowledged: boolean;
  /** Every key and button the stopped work pressed, read after this stop from a source other than
   * the one that pressed them. `complete` says that none is left out. */
  readonly complete?: boolean;
  readonly inputs?: readonly {
    readonly input: string;
    readonly state: "up" | "down" | "unknown";
  }[];
}

type Answer = Pick<ScreenBinding["target"], "build" | "session" | "generation"> & {
  readonly port: number;
  readonly reply: StopReport;
};

interface StopSource {
  current(): { readonly binding?: ScreenBinding };
  /** Retires the call at once, so that nothing more of it is sent. */
  invalidate(binding: ScreenBinding, reason: Reason): void;
  /** One stop on the selected connection. Identity must come from that connection, independently
   * of the binding and the reply. */
  request(
    port: number,
    request: { readonly op: "stop"; readonly stopId: string },
    signal: AbortSignal,
  ): Promise<Answer>;
  now?: () => number;
}

function allUp({ complete, inputs }: StopReport): boolean {
  if (complete !== true || !Array.isArray(inputs)) return false;
  // `Array.from` also visits empty places, which `every` alone would pass over.
  return Array.from<unknown>(inputs).every(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      "input" in entry &&
      typeof entry.input === "string" &&
      entry.input.trim() !== "" &&
      "state" in entry &&
      entry.state === "up",
  );
}

function judge(target: ScreenBinding["target"], stopId: string, answer: Answer): StopState {
  const { port, build, session, generation, reply } = answer;
  if (
    port !== target.port ||
    build !== target.build ||
    session !== target.session ||
    generation !== target.generation ||
    reply.stopId !== stopId ||
    reply.acknowledged !== true
  )
    return "unknown";
  return allUp(reply) ? "released" : "requested";
}

/** The clock for one wait. After a reading that fails, is no number or goes back it gives only NaN,
 * which is never in time for anything. */
function steady(now: () => number): () => number {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    try {
      const reading = now();
      last = Number.isFinite(reading) && reading >= last ? reading : Number.NaN;
    } catch {
      last = Number.NaN;
    }
    return last;
  };
}

/** Dormant, like `status.ts` and `observe.ts`. It says "released" only when shown, and never
 * settles whether the stopped action took effect. */
export function createDriveStop(source: StopSource): ScreenDriver<unknown>["stopInput"] {
  const now = source.now ?? (() => performance.now());
  const onItsWay = new WeakMap<ScreenBinding, Promise<StopState>>();
  /** Another app may have their port by now. */
  const disconnected = new WeakSet<ScreenBinding>();

  /** Not withdrawn when a caller stops waiting: a late stop is better than none. */
  async function exchange(binding: ScreenBinding, port: number): Promise<StopState> {
    const { target } = binding;
    const clock = steady(now);
    const started = clock();
    const controller = new AbortController();
    const stopId = randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ceiling = new Promise<StopState>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("unknown");
      }, CEILING_MS);
    });
    try {
      const request = Object.freeze({ op: "stop", stopId } as const);
      const answered = new Promise<Answer>((resolve) =>
        resolve(source.request(port, request, controller.signal)),
      );
      return await Promise.race([
        ceiling,
        // The timer can be late too, so the clock has the last word.
        answered.then((answer) =>
          clock() - started < CEILING_MS ? judge(target, stopId, answer) : "unknown",
        ),
      ]);
    } catch {
      // What the connection said can hold local paths, so it goes no further.
      return "unknown";
    } finally {
      clearTimeout(timer);
      onItsWay.delete(binding);
    }
  }

  function send(binding: ScreenBinding, port: number): Promise<StopState> {
    let settle: (state: StopState) => void = () => undefined;
    // Kept before anything is sent, because the connection can ask for the same stop again at once.
    const sent = new Promise<StopState>((resolve) => (settle = resolve));
    onItsWay.set(binding, sent);
    exchange(binding, port).then(settle, () => settle("unknown"));
    return sent;
  }

  /** Whether another call has the screen. Not knowing is no reason to let input go on. */
  function isTaken(binding: ScreenBinding): boolean {
    try {
      const active = source.current().binding;
      return active !== undefined && active !== binding;
    } catch {
      return false;
    }
  }

  /** Whether the stop may still go out once the call is retired. */
  function retire(binding: ScreenBinding, reason: Reason): boolean {
    if (reason === "disconnected") disconnected.add(binding);
    if (isTaken(binding)) return false;
    try {
      source.invalidate(binding, reason);
    } catch {
      // A listener that failed is no reason either.
    }
    // Those listeners can begin the next call at once, and this stop would hit that one.
    return !disconnected.has(binding) && !isTaken(binding);
  }

  return async (binding, reason, deadlineMs) => {
    const receipt = (state: StopState) => Object.freeze({ binding, state });
    if (!retire(binding, reason)) return receipt("unknown");
    const { port } = binding.target;
    if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65_535)
      return receipt("unknown");

    const sent = onItsWay.get(binding) ?? send(binding, port);
    const clock = steady(now);
    const left = deadlineMs - clock();
    if (!(left > 0)) return receipt("unknown");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<StopState>((resolve) => {
      timer = setTimeout(() => resolve("unknown"), Math.min(left, CEILING_MS));
    });
    const state = await Promise.race([sent, late]);
    clearTimeout(timer);
    return receipt(clock() < deadlineMs ? state : "unknown");
  };
}
