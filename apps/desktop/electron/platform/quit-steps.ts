/** What the app does while it quits: each step for itself, and the log names what failed or was late. */
import { redact, type WriteLog } from "./run-log";

export interface QuitSteps {
  /**
   * Never rejects: what comes after it has to be done as well. At its limit the next one begins,
   * with this one or without it.
   */
  readonly step: (name: string, work: () => unknown, limitMs?: number) => Promise<void>;
  /** The same for what is over at once. Never throws. */
  readonly attempt: (name: string, work: () => void) => void;
  /** Goes on at the limit, with the work or without it. Answers whether the work was done. */
  readonly within: (limitMs: number, work: Promise<unknown>) => Promise<boolean>;
  /** Of these steps, those not known to have done their work: they failed, were late, or still run. */
  readonly notDone: (names: readonly string[]) => readonly string[];
}

export function createQuitSteps(writeLog: WriteLog): QuitSteps {
  const current = new Set<string>();
  const done = new Set<string>();
  const tellFailed = (name: string, error: unknown) => {
    const said = error instanceof Error ? (error.stack ?? error.message) : String(error);
    console.error(`[main] quitting: ${name} failed`, redact(said));
    writeLog("app.error", { from: "quit", step: name, error: said });
  };
  const within: QuitSteps["within"] = async (limitMs, work) => {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        writeLog("app.quit-late", { step: [...current].join(",") });
        resolve(false);
      }, limitMs);
    });
    return Promise.race([work.then(() => true), limit]).finally(() => clearTimeout(timer));
  };
  return {
    within,
    step: async (name, work, limitMs) => {
      current.add(name);
      try {
        const working = Promise.resolve(work());
        if (limitMs === undefined) await working;
        if (limitMs === undefined || (await within(limitMs, working))) done.add(name);
      } catch (error) {
        tellFailed(name, error);
      }
      current.delete(name);
    },
    attempt: (name, work) => {
      try {
        work();
      } catch (error) {
        tellFailed(name, error);
      }
    },
    notDone: (names) => names.filter((name) => !done.has(name)),
  };
}
