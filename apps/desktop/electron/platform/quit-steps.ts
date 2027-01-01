/** What the app does while it quits: each step for itself, and the log names what failed or was late. */
import type { WriteLog } from "./run-log";

export interface QuitSteps {
  /** Never rejects: what comes after it has to be done as well. */
  readonly step: (name: string, work: () => unknown) => Promise<void>;
  /** Goes on at the limit, with the work or without it. */
  readonly within: (limitMs: number, work: Promise<unknown>, isLate?: () => void) => Promise<void>;
}

export function createQuitSteps(writeLog: WriteLog): QuitSteps {
  const current = new Set<string>();
  return {
    step: async (name, work) => {
      current.add(name);
      try {
        await work();
      } catch (error) {
        console.error(`[main] quitting: ${name} failed`, error);
        const said = error instanceof Error ? (error.stack ?? error.message) : String(error);
        writeLog("app.error", { from: "quit", step: name, error: said });
      }
      current.delete(name);
    },
    within: async (limitMs, work, isLate) => {
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          writeLog("app.quit-late", { step: [...current].join(",") });
          isLate?.();
          resolve();
        }, limitMs);
      });
      await Promise.race([work, limit]).finally(() => clearTimeout(timer));
    },
  };
}
