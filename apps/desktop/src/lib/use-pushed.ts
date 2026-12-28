import { useEffect, useState } from "react";
import type { PiDesktopApi } from "../../contracts/ipc";

/** A value the main process keeps: read once, then as it is pushed. Pass functions that stay the same. */
export function usePushed<T>(
  read: (api: PiDesktopApi) => Promise<T | null>,
  subscribe: (api: PiDesktopApi, listener: (value: T | null) => void) => () => void,
): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    const api = window.piApp;
    if (!api) return;
    let pushed = false;
    const unsubscribe = subscribe(api, (next) => {
      pushed = true;
      setValue(next);
    });
    read(api).then(
      (current) => {
        if (!pushed) setValue(current);
      },
      (error: unknown) => console.error("[renderer] reading a pushed value failed", error),
    );
    return unsubscribe;
  }, [read, subscribe]);
  return value;
}
