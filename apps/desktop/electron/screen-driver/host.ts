import { existsSync } from "node:fs";

export interface BuiltInScreenMcp {
  readonly command: string;
  readonly args: readonly string[];
}

export type BuiltInScreenState =
  | { readonly status: "not-installed" }
  | { readonly status: "stopped" }
  | { readonly status: "ready"; readonly generation: number; readonly mcp: BuiltInScreenMcp };

export interface BuiltInScreenDriver {
  state(): BuiltInScreenState;
  subscribe(listener: (state: BuiltInScreenState) => void): () => void;
  start(): void;
  stop(): void;
}

export function createBuiltInScreenDriver(options: {
  readonly helperPath: string | undefined;
}): BuiltInScreenDriver {
  const listeners = new Set<(state: BuiltInScreenState) => void>();
  let current: BuiltInScreenState = { status: "stopped" };
  let generation = 0;

  const set = (next: BuiltInScreenState) => {
    current = next;
    for (const listener of listeners) listener(next);
  };

  return {
    state: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      const { helperPath } = options;
      if (!helperPath || !existsSync(helperPath)) {
        set({ status: "not-installed" });
        return;
      }
      generation += 1;
      set({ status: "ready", generation, mcp: { command: helperPath, args: ["mcp"] } });
    },
    stop() {
      set({ status: "stopped" });
    },
  };
}
