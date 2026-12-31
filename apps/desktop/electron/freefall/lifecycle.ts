import { isDeepStrictEqual } from "node:util";
import type { ScreenDriver, ScreenDriverState } from "../../contracts/screen-driver";

interface StateSource {
  /** What is true now. */
  state(): ScreenDriverState;
  /** Says only that something changed. A late notification may carry a state that is over. */
  subscribe(changed: () => void): () => void;
}

/** How the companion's failures begin. What follows can be a system error with local paths. */
const FAILURES = [
  "Freefall is open but not answering",
  "Freefall is open but not connected. Restart it to use the screen",
  "Freefall could not be opened",
  "Freefall did not open. Try to start it again",
];

/** A frozen copy of the public fields, each named here, so a field added later stays private. */
function snapshot(state: ScreenDriverState): ScreenDriverState {
  const { status } = state;
  if (status === "needs-permission")
    return Object.freeze({ status, missing: Object.freeze([...state.missing]) });
  if (status === "failed") {
    const known = FAILURES.find((failure) => state.message.startsWith(failure));
    return Object.freeze({ status, message: `${known ?? "Freefall is not working"}.` });
  }
  return Object.freeze({ status });
}

/** Dormant, like `status.ts` and `observe.ts`. Ready here never means that a step may run. */
export function createFreefallLifecycle(
  source: StateSource,
): Pick<ScreenDriver<unknown>, "state" | "subscribe"> {
  const subscriptions = new Set<{
    readonly listener: (state: ScreenDriverState) => void;
    told: ScreenDriverState;
  }>();
  let release: (() => void) | undefined;
  const state = () => snapshot(source.state());

  function changed(): void {
    for (const subscription of subscriptions) {
      // Read again for each: the listener before this one may have changed it.
      const now = state();
      if (isDeepStrictEqual(now, subscription.told)) continue;
      subscription.told = now;
      try {
        subscription.listener(now);
      } catch (error) {
        console.error("[freefall] a listener to the screen's state failed", error);
      }
    }
  }

  return {
    state,
    subscribe(listener) {
      release ??= source.subscribe(changed);
      const subscription = { listener, told: state() };
      subscriptions.add(subscription);
      return () => {
        if (!subscriptions.delete(subscription) || subscriptions.size > 0) return;
        release?.();
        release = undefined;
      };
    },
  };
}
