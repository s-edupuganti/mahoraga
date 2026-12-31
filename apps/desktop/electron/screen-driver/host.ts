import { existsSync } from "node:fs";
import path from "node:path";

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

export function builtInScreenHelperPath(options: {
  readonly packaged: boolean;
  readonly automated: boolean;
  readonly resourcesPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): string | undefined {
  const { packaged, automated, resourcesPath, env } = options;
  const named = env.MAHORAGA_SCREEN_HELPER_PATH?.trim() || undefined;
  if (!packaged) return named;
  const own = path.join(
    resourcesPath,
    "..",
    "Helpers",
    "Mahoraga Screen.app",
    "Contents",
    "MacOS",
    "mahoraga-screen",
  );
  if (!automated) return own;
  return named !== undefined && path.resolve(named) === own ? own : undefined;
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
