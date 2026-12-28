import { useSyncExternalStore } from "react";
import type { PiDesktopApi } from "../../contracts/ipc";

export interface PushedValue<T> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly current: () => T | null;
}

/**
 * A value the main process keeps: read once, then as it is pushed. However many components use it,
 * it is asked for and listened to once, from the first of them until the last is gone.
 */
export function pushedValue<T>(
  read: (api: PiDesktopApi) => Promise<T | null>,
  listen: (api: PiDesktopApi, listener: (value: T | null) => void) => () => void,
): PushedValue<T> {
  const listeners = new Set<() => void>();
  let value: T | null = null;
  let stop: (() => void) | undefined;

  const start = (api: PiDesktopApi) => {
    let waiting = true;
    const set = (next: T | null) => {
      waiting = false;
      value = next;
      for (const listener of [...listeners]) listener();
    };
    const unlisten = listen(api, set);
    read(api).then(
      (current) => {
        if (waiting) set(current);
      },
      (error: unknown) => console.error("[renderer] reading a pushed value failed", error),
    );
    return () => {
      waiting = false;
      value = null;
      unlisten();
    };
  };

  return {
    current: () => value,
    subscribe: (listener) => {
      listeners.add(listener);
      if (!stop && window.piApp) stop = start(window.piApp);
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stop?.();
        stop = undefined;
      };
    },
  };
}

export function usePushed<T>({ subscribe, current }: PushedValue<T>): T | null {
  return useSyncExternalStore(subscribe, current);
}
