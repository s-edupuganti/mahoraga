import { createServer, type AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const LIMIT_MS = 20_000;

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Runs a CommonJS file in the main process of a packaged app before the app's own code. Such an app
 * takes no `-r`, so it is started with `--inspect-brk=<port>`, which holds it at its first line. The
 * app itself holds nothing for this.
 */
export async function runBeforeApp(port: number, file: string): Promise<void> {
  const signal = AbortSignal.timeout(LIMIT_MS);
  const socket = new WebSocket(await debuggerUrl(port, signal));
  const waiting = new Map<number | "Debugger.paused", (message: Message) => void>();
  const answer = (key: number | "Debugger.paused") =>
    new Promise<Message>((resolve, reject) => {
      waiting.set(key, resolve);
      signal.addEventListener("abort", () =>
        reject(new Error(`The app did not reach its first line: no answer to ${key}`)),
      );
    });
  let last = 0;
  const send = (method: string, params: object = {}) => {
    const id = ++last;
    socket.send(JSON.stringify({ id, method, params }));
    return answer(id);
  };
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve);
      socket.addEventListener("error", () => reject(new Error("The debugger refused to connect")));
    });
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as Message;
      const key = message.id ?? message.method;
      if (typeof key === "number" || key === "Debugger.paused") waiting.get(key)?.(message);
    });
    const paused = answer("Debugger.paused");
    await send("Debugger.enable");
    await send("Runtime.runIfWaitingForDebugger");
    await paused;
    const path = JSON.stringify(file);
    const { result } = await send("Runtime.evaluate", {
      expression: `void process.getBuiltinModule("module").createRequire(${path})(${path})`,
    });
    if (result?.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    await send("Debugger.resume");
  } finally {
    socket.close();
  }
}

interface Message {
  readonly id?: number;
  readonly method?: string;
  readonly result?: { readonly exceptionDetails?: unknown };
}

async function debuggerUrl(port: number, signal: AbortSignal): Promise<string> {
  for (;;) {
    signal.throwIfAborted();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal });
      const [target] = (await response.json()) as { readonly webSocketDebuggerUrl: string }[];
      if (target) return target.webSocketDebuggerUrl;
    } catch {
      // The app has not started to listen yet.
    }
    await delay(50);
  }
}
