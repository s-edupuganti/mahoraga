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
    const started = now();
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
      // Sent before the first wait. In here even a throw counts as an answer that comes later, so
      // this cannot be over before `send` has registered it.
      const answered = new Promise<Answer>((resolve) =>
        resolve(source.request(port, request, controller.signal)),
      );
      return await Promise.race([
        ceiling,
        // The timer can be late too, so the clock has the last word.
        answered.then((answer) =>
          now() - started < CEILING_MS ? judge(target, stopId, answer) : "unknown",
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
    const sent = exchange(binding, port);
    onItsWay.set(binding, sent);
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
    if (isTaken(binding)) return false;
    if (reason === "disconnected") disconnected.add(binding);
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
    const left = deadlineMs - now();
    if (!(left > 0)) return receipt("unknown");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<StopState>((resolve) => {
      timer = setTimeout(() => resolve("unknown"), Math.min(left, CEILING_MS));
    });
    const state = await Promise.race([sent, late]);
    clearTimeout(timer);
    return receipt(now() < deadlineMs ? state : "unknown");
  };
}
