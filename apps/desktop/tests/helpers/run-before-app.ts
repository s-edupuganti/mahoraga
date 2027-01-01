import type { ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Says which app was started and has been ended because the file could not be run in it. */
export class PreloadError extends Error {
  constructor(
    cause: unknown,
    readonly child: ChildProcess,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/**
 * Starts an app with `--inspect-brk=<port>` and runs a file in it before its own code. Whatever goes
 * wrong, the app has ended by the time this rejects.
 */
export async function launchWithPreload<App extends { process(): ChildProcess }>(
  launch: (port: number) => Promise<App>,
  file: string,
  limitMs?: number,
  port?: number,
): Promise<App> {
  port ??= await freePort();
  const gone = new AbortController();
  const launched = launch(port);
  // An app that did not start has nothing to run a file in.
  launched.catch(() => gone.abort());
  try {
    await runBeforeApp(port, file, limitMs, gone.signal);
  } catch (error) {
    const app = await launched;
    const child = app.process();
    if (child.exitCode === null && child.signalCode === null) {
      const ended = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await ended;
    }
    throw new PreloadError(error, child);
  }
  return launched;
}

/**
 * Runs a CommonJS file in the main process of a packaged app before the app's own code. Such an app
 * takes no `-r`, so it is started with `--inspect-brk=<port>`, which holds it at its first line. The
 * app itself holds nothing for this. Rejects unless the file ran to its end, all within the limit.
 * After that the app can go on without the file, so whoever started it has to end it.
 */
export async function runBeforeApp(
  port: number,
  file: string,
  limitMs = 20_000,
  gone?: AbortSignal,
): Promise<void> {
  const timeout = AbortSignal.timeout(limitMs);
  const limit = gone ? AbortSignal.any([timeout, gone]) : timeout;
  /** Rejects at the limit, so that nothing here can wait for longer. */
  const over = new Promise<never>((_, reject) => {
    const end = () =>
      reject(
        new Error(
          gone?.aborted
            ? "The app ended before anything could be run in it"
            : `Nothing could be run before the app within ${limitMs} ms`,
        ),
      );
    if (limit.aborted) end();
    else limit.addEventListener("abort", end);
  });
  over.catch(() => undefined);
  const socket = new WebSocket(await debuggerUrl(port, limit, over));
  const waiting = new Map<number, (message: Message) => void>();
  let stopped: () => void = () => undefined;
  const atFirstLine = new Promise<void>((resolve) => (stopped = resolve));
  const closed = new Promise<never>((_, reject) => {
    for (const event of ["error", "close"])
      socket.addEventListener(event, () => reject(new Error("The app's debugger hung up")));
  });
  closed.catch(() => undefined);
  const within = <T>(work: Promise<T>) => Promise.race([work, over, closed]);
  let last = 0;
  const send = async (method: string, params: object = {}) => {
    const id = ++last;
    const answer = new Promise<Message>((resolve) => waiting.set(id, resolve));
    socket.send(JSON.stringify({ id, method, params }));
    const { result, error } = await within(answer);
    if (error || !result) throw new Error(`${method} failed: ${error?.message ?? "no result"}`);
    return result;
  };
  try {
    await within(new Promise((resolve) => socket.addEventListener("open", resolve)));
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as Message;
      if (message.id !== undefined) waiting.get(message.id)?.(message);
      else if (message.method === "Debugger.paused") stopped();
    });
    await send("Debugger.enable");
    await send("Runtime.runIfWaitingForDebugger");
    await within(atFirstLine);
    const path = JSON.stringify(file);
    const ran = await send("Runtime.evaluate", {
      expression: `process.getBuiltinModule("module").createRequire(${path})(${path}); "ran"`,
    });
    if (ran.result?.value !== "ran")
      throw new Error(`${file} failed: ${JSON.stringify(ran.exceptionDetails ?? "no result")}`);
    await send("Debugger.resume");
  } finally {
    socket.close();
  }
}

interface Message {
  readonly id?: number;
  readonly method?: string;
  readonly error?: { readonly message?: string };
  readonly result?: {
    readonly result?: { readonly value?: unknown };
    readonly exceptionDetails?: unknown;
  };
}

async function debuggerUrl(
  port: number,
  signal: AbortSignal,
  over: Promise<never>,
): Promise<string> {
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal });
      const [target] = (await response.json()) as { readonly webSocketDebuggerUrl: string }[];
      if (target) return target.webSocketDebuggerUrl;
    } catch {
      // The app has not started to listen yet.
    }
    await Promise.race([delay(50), over]);
  }
}
