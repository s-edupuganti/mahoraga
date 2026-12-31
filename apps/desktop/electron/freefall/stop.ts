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

type Target = ScreenBinding["target"];

/** One open connection to a controller. */
export interface StopConnection {
  /** Who answered when it was opened, never copied from the binding. */
  readonly controller: Required<Pick<Target, "port" | "build" | "session" | "generation">>;
  /** Writes once, on this connection and before it returns: a moment later the next call can have
   * begun. It never opens another one or finds one by its port, where another controller may listen
   * by now. Once this one has closed, it fails. */
  request(
    request: { readonly op: "stop"; readonly stopId: string },
    signal: AbortSignal,
  ): Promise<StopReport>;
}

interface StopSource {
  current(): { readonly binding?: ScreenBinding };
  /** Retires the call at once, so that nothing more of it is sent. */
  invalidate(binding: ScreenBinding, reason: Reason): void;
  /** The connection this call was made on, kept for it also once it is retired. */
  connection(binding: ScreenBinding): StopConnection | undefined;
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

function isTheirs({ target }: ScreenBinding, { controller }: StopConnection): boolean {
  const { port, build, session, generation } = controller;
  return (
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65_535 &&
    Number.isSafeInteger(generation) &&
    generation >= 1 &&
    build.trim() !== "" &&
    session.trim() !== "" &&
    port === target.port &&
    build === target.build &&
    session === target.session &&
    generation === target.generation
  );
}

function judge(stopId: string, reply: StopReport): StopState {
  if (reply.stopId !== stopId || reply.acknowledged !== true) return "unknown";
  return allUp(reply) ? "released" : "requested";
}

/** The clock for one stop and everyone who waits for it. After a reading that fails, is no number or
 * goes back, for whichever of them, it gives only NaN, which is never in time for anything. */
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

/** A stop that is out. Whoever waits for it reads the same clock, so all see it fail. */
interface Sent {
  readonly clock: () => number;
  readonly state: Promise<StopState>;
}

/** Dormant, like `status.ts` and `observe.ts`. It says "released" only when shown, and never
 * settles whether the stopped action took effect. */
export function createDriveStop(source: StopSource): ScreenDriver<unknown>["stopInput"] {
  const now = source.now ?? (() => performance.now());
  const onItsWay = new WeakMap<ScreenBinding, Sent>();
  /** Another app may have their port by now. */
  const disconnected = new WeakSet<ScreenBinding>();

  /** Not withdrawn when a caller stops waiting: a late stop is better than none. */
  async function exchange(binding: ScreenBinding, clock: () => number): Promise<StopState> {
    const controller = new AbortController();
    const stopId = randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const started = clock();
      const connection = source.connection(binding);
      if (!connection || !isTheirs(binding, connection)) return "unknown";
      // What the lookup took is gone. With no time left the stop still goes out, but nobody waits.
      const left = CEILING_MS - (clock() - started);
      const ceiling = new Promise<StopState>((resolve) => {
        const end = () => {
          controller.abort();
          resolve("unknown");
        };
        timer = setTimeout(end, Number.isNaN(left) ? CEILING_MS : Math.max(0, left));
      });
      // One last look decides whether the stop goes out and what it can prove. Nothing comes between
      // it and the stop: what was asked before can begin another call.
      const before = holder(binding);
      if (before === "another" || disconnected.has(binding)) return "unknown";
      const request = Object.freeze({ op: "stop", stopId } as const);
      const answered = new Promise<StopReport>((resolve) =>
        resolve(connection.request(request, controller.signal)),
      );
      return await Promise.race([
        ceiling,
        // The timer can be late too, so the clock has the last word.
        answered.then((reply) =>
          // Without knowing that nothing more of the call can be sent, a release proves nothing.
          before === "nobody" &&
          ["nobody", "another"].includes(holder(binding)) &&
          clock() - started < CEILING_MS &&
          isTheirs(binding, connection)
            ? judge(stopId, reply)
            : "unknown",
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

  function send(binding: ScreenBinding): Sent {
    let settle: (state: StopState) => void = () => undefined;
    const clock = steady(now);
    // Kept before anything is sent, because the connection can ask for the same stop again at once.
    const sent = { clock, state: new Promise<StopState>((resolve) => (settle = resolve)) };
    onItsWay.set(binding, sent);
    exchange(binding, clock).then(settle, () => settle("unknown"));
    return sent;
  }

  /** Who has the screen, in one look. */
  function holder(binding: ScreenBinding): "the call" | "another" | "nobody" | "not known" {
    try {
      const active = source.current().binding;
      if (active === undefined) return "nobody";
      return active === binding ? "the call" : "another";
    } catch {
      return "not known";
    }
  }

  /** Whether a stop may still go out. Right before it does, `exchange` looks once more. */
  function retire(binding: ScreenBinding, reason: Reason): boolean {
    if (reason === "disconnected") disconnected.add(binding);
    // Not knowing is no reason to let input go on.
    if (holder(binding) === "another") return false;
    try {
      source.invalidate(binding, reason);
    } catch {
      // A listener that failed is no reason either. Whether the call is retired is looked up.
    }
    return !disconnected.has(binding);
  }

  return async (binding, reason, deadlineMs) => {
    const receipt = (state: StopState) => Object.freeze({ binding, state });
    if (!retire(binding, reason)) return receipt("unknown");
    const { clock, state: sent } = onItsWay.get(binding) ?? send(binding);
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
