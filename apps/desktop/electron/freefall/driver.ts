import type { ScreenBinding, ScreenDriver, ScreenStepReceipt } from "../../contracts/screen-driver";
import { createFreefallLifecycle } from "./lifecycle";
import { createDriveObserve } from "./observe";
import { createDriveStatus } from "./status";
import { createDriveStop } from "./stop";

type Observation = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createDriveObserve>>>["observation"]
>;
type Ended = "disconnected" | "replaced" | "mode-changed";

/** What the pieces ask for, with one owner of calls and one connection for each call, which closes
 * with its controller. Freefall offers none yet (#424), and the driver cannot tell by itself. */
type DriverSource = Parameters<typeof createFreefallLifecycle>[0] &
  Parameters<typeof createDriveStatus>[0] &
  Parameters<typeof createDriveObserve>[0] &
  Omit<Parameters<typeof createDriveStop>[0], "invalidate"> & {
    /** Ends whichever call is current. With `current`, the only say in which one that is. */
    retire(reason: Ended | "stop" | "superseded"): void;
    /** Tells at once when the connection is lost, when another controller has it, also on the same
     * port, and when its mode changes. `state()` can stay ready through all of these. */
    watch(ended: (reason: Ended) => void): () => void;
  };

const ROUTES: ReadonlySet<ScreenBinding["route"]> = new Set(["direct", "delegated"]);

/** Dormant, like its pieces. Core supplies the step, with its approval and its only dispatch. */
export function createFreefallDriver(
  source: DriverSource,
  actAndObserve: ScreenDriver<Observation>["actAndObserve"],
): ScreenDriver<Observation> & { close(): void } {
  let closed = false;
  /** Aborted for the reads that are out when their connection or its mode ends. */
  let reads = new AbortController();
  /** Of the one subscription to the source that all listeners share. */
  let release: (() => void) | undefined;

  function end(reason: Ended): void {
    const ended = reads;
    reads = new AbortController();
    // Before anything else, because those who hear of it can begin and use the next call at once.
    // Also without a current call: one that is about to begin was meant for this connection.
    source.retire(reason);
    ended.abort();
  }

  /** A read ends with its connection, even if nobody answers it. */
  async function read<T>(
    binding: ScreenBinding,
    signal: AbortSignal,
    run: (binding: ScreenBinding, signal: AbortSignal) => Promise<T>,
    over: T,
  ): Promise<T> {
    signal.throwIfAborted();
    if (closed || !ROUTES.has(binding.route)) return over;
    const ended = reads.signal;
    let result = over;
    try {
      result = await run(binding, AbortSignal.any([signal, ended]));
    } catch (error) {
      if (!signal.aborted && !ended.aborted) throw error;
    }
    signal.throwIfAborted();
    return source.current().binding === binding ? result : over;
  }

  const lifecycle = createFreefallLifecycle({
    state: () => source.state(),
    subscribe(changed) {
      if (closed) return () => undefined;
      release = source.subscribe(changed);
      return () => {
        release?.();
        release = undefined;
      };
    },
  });
  const status = createDriveStatus(source);
  const observe = createDriveObserve(source);
  const stopInput = createDriveStop({
    current: () => source.current(),
    invalidate(binding, reason) {
      // Without a call to retire, the owner would cancel the one that is about to begin.
      if (source.current().binding !== binding) return;
      source.retire(reason === "cancelled" ? "stop" : reason);
    },
    connection: (binding) => source.connection(binding),
    now: source.now,
  });
  const unwatch = source.watch((reason) => {
    if (!closed) end(reason);
  });

  return {
    routes: ROUTES,
    state: lifecycle.state,
    subscribe: (listener) =>
      lifecycle.subscribe((state) => {
        if (!closed) listener(state);
      }),
    status: (binding, signal) =>
      read(binding, signal, status, {
        binding,
        decision: ROUTES.has(binding.route) ? "stale" : "unsupported",
      }),
    observe: (binding, signal) =>
      read(binding, signal, observe, { binding, capture: { freshness: "unknown" } }),
    async actAndObserve(step, signal) {
      signal.throwIfAborted();
      const { binding, lines } = step;
      const supported = ROUTES.has(binding.route);
      if (supported && !closed) return actAndObserve(step, signal);
      const receipt: ScreenStepReceipt = {
        binding,
        dispatch: "not-sent",
        lines: lines.map(() => "not-sent"),
        lastCompletedIndex: null,
        capture: { freshness: "unknown" },
        effect: "unverified",
        reason: supported ? "stale" : "unsupported",
      };
      return { receipt };
    },
    stopInput,
    /** Ends the current call as a lost connection does. Only a stop can still go out, on the
     * connection its call was made on. */
    close() {
      if (closed) return;
      closed = true;
      unwatch();
      release?.();
      release = undefined;
      end("disconnected");
    },
  };
}
