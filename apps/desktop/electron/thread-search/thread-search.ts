import type { ThreadSearchAnswer } from "../../contracts/ipc";
import type { ThreadFile } from "./thread-texts";

export interface SearchRequest {
  readonly id: number;
  readonly threads: readonly ThreadFile[];
  readonly words: string;
}

export interface SearchReply {
  readonly id: number;
  readonly answer: ThreadSearchAnswer;
}

/** What is used of Electron's utility process. */
export interface SearchProcess {
  postMessage(request: SearchRequest): void;
  kill(): boolean;
  on(event: "message", listener: (reply: SearchReply) => void): unknown;
  on(event: "exit", listener: () => void): unknown;
}

interface Waiting {
  readonly resolve: (answer: ThreadSearchAnswer) => void;
  readonly reject: (error: Error) => void;
}

interface Running {
  readonly process: SearchProcess;
  readonly waiting: Map<number, Waiting>;
}

/**
 * Searches the threads in a process that starts with the first search. It keeps what it read in
 * memory for the next one, and ends when nobody searched for a while.
 */
export function createThreadSearch({
  threads,
  start,
  endAfterMs = 5 * 60_000,
}: {
  /** In the order in which they are searched. */
  readonly threads: () => Promise<readonly ThreadFile[]>;
  readonly start: () => SearchProcess;
  readonly endAfterMs?: number;
}): (words: string) => Promise<ThreadSearchAnswer> {
  let running: Running | undefined;
  let end: NodeJS.Timeout | undefined;
  let lastId = 0;

  const startProcess = (): Running => {
    const own: Running = { process: start(), waiting: new Map() };
    own.process.on("message", ({ id, answer }) => {
      own.waiting.get(id)?.resolve(answer);
      own.waiting.delete(id);
    });
    own.process.on("exit", () => {
      if (running === own) running = undefined;
      for (const { reject } of own.waiting.values()) reject(new Error("The search ended early."));
    });
    return own;
  };

  return async (words) => {
    const request = { id: (lastId += 1), threads: await threads(), words };
    clearTimeout(end);
    running ??= startProcess();
    const { process, waiting } = running;
    try {
      return await new Promise((resolve, reject) => {
        waiting.set(request.id, { resolve, reject });
        process.postMessage(request);
      });
    } finally {
      clearTimeout(end);
      end = setTimeout(() => {
        if (waiting.size > 0) return;
        if (running?.process === process) running = undefined;
        process.kill();
      }, endAfterMs);
      end.unref();
    }
  };
}
