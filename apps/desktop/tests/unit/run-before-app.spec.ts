import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { freePort, launchWithPreload, runBeforeApp } from "../helpers/run-before-app";

/** A held program never goes on by itself, so whatever a test does, none outlives it. */
const held = new Set<ChildProcess>();
test.afterEach(async () => {
  for (const child of held) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const ended = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await ended;
  }
  held.clear();
});

/** Node holds a program at its first line in the same way as Electron holds a packaged app. */
async function startHeld(preload: string) {
  const folder = await mkdtemp(join(tmpdir(), "run-before-app-"));
  const [program, file] = [join(folder, "program.cjs"), join(folder, "preload.cjs")];
  await writeFile(program, `console.log("saw " + globalThis.before);`);
  await writeFile(file, preload);
  const port = await freePort();
  const child = spawn(process.execPath, [`--inspect-brk=${port}`, program], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  held.add(child);
  let output = "";
  child.stdout.on("data", (data: Buffer) => (output += data.toString()));
  const ended = new Promise((resolve) => child.once("close", resolve));
  return { port, file, child, ended, output: () => output };
}

test("the file runs before the first line of the program, which then goes on", async () => {
  const { port, file, ended, output } = await startHeld(`globalThis.before = "the file";`);
  await runBeforeApp(port, file);
  await ended;
  expect(output()).toBe("saw the file\n");
});

test("a file that fails is an error", async () => {
  const { port, file } = await startHeld(`throw new Error("broken file");`);
  await expect(runBeforeApp(port, file)).rejects.toThrow(/broken file/);
});

test("without anybody listening it gives up at the limit", async () => {
  const port = await freePort();
  await expect(runBeforeApp(port, "/none.cjs", 300)).rejects.toThrow(/within 300 ms/);
});

test("an app that does not start fails at once, with its own reason", async () => {
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", note);
  try {
    const launch = () => Promise.reject(new Error("no such app"));
    // With a limit of a day, waiting for it would run into the test's own.
    const day = 24 * 60 * 60 * 1_000;
    await expect(launchWithPreload(launch, "/some.cjs", day)).rejects.toThrow("no such app");
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", note);
  }
});

test("when the file cannot be run, the error comes only once the app has really ended", async () => {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: () => {
      setTimeout(() => {
        child.signalCode = "SIGKILL";
        child.emit("exit", null, "SIGKILL");
      }, 300);
      return true;
    },
  });
  const app = { process: () => child as unknown as ChildProcess };
  // It is there, but nobody listens on its port.
  await expect(launchWithPreload(() => Promise.resolve(app), "/some.cjs", 200)).rejects.toThrow(
    /within 200 ms/,
  );
  expect(child.signalCode, "it has ended").toBe("SIGKILL");
});

test("an app that ended by itself is not waited for", async () => {
  const child = Object.assign(new EventEmitter(), { exitCode: 1, signalCode: null });
  const app = { process: () => child as unknown as ChildProcess };
  await expect(launchWithPreload(() => Promise.resolve(app), "/some.cjs", 200)).rejects.toThrow(
    /within 200 ms/,
  );
});

test("a program that was held is given back running, and has ended when its file fails", async () => {
  const good = await startHeld(`globalThis.before = "the file";`);
  const app = await launchWithPreload(
    () => Promise.resolve({ process: () => good.child }),
    good.file,
    undefined,
    good.port,
  );
  await good.ended;
  expect(app.process()).toBe(good.child);
  expect(good.output()).toBe("saw the file\n");
  const bad = await startHeld(`throw new Error("broken file");`);
  await expect(
    launchWithPreload(
      () => Promise.resolve({ process: () => bad.child }),
      bad.file,
      undefined,
      bad.port,
    ),
  ).rejects.toThrow(/broken file/);
  expect(bad.child.signalCode ?? bad.child.exitCode).not.toBeNull();
});

/** A debugger that takes connections, and answers each message with what `answer` gives. */
async function debuggerThat(
  answer: ((message: { id: number; method: string }) => object) | "waits",
) {
  const server = createServer((_, response) => {
    const { port } = server.address() as AddressInfo;
    response.end(JSON.stringify([{ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/one` }]));
  });
  server.on("upgrade", (request, socket) => {
    if (answer === "waits") return;
    const key = `${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`;
    const accept = createHash("sha1").update(key).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on("data", (frame: Buffer) => {
      // Small masked text frames only, one at a time. Anything else is the end of the connection.
      if (frame[0] !== 0x81) return socket.destroy();
      const long = (frame[1]! & 0x7f) === 126;
      const start = long ? 4 : 2;
      const mask = frame.subarray(start, start + 4);
      const text = Buffer.from(frame.subarray(start + 4).map((byte, at) => byte ^ mask[at % 4]!));
      const message = JSON.parse(text.toString()) as { id: number; method: string };
      const send = (value: object) => {
        const data = Buffer.from(JSON.stringify(value));
        socket.write(Buffer.concat([Buffer.from([0x81, data.length]), data]));
      };
      send({ id: message.id, ...answer(message) });
      if (message.method === "Runtime.runIfWaitingForDebugger") send({ method: "Debugger.paused" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

// Only the first runs into its limit. The others keep the usual one, which a busy computer can meet.
for (const [what, answer, error, limitMs] of [
  ["never opens its connection", "waits", /within 500 ms/, 500],
  [
    "refuses a request",
    () => ({ error: { message: "not now" } }),
    /Debugger\.enable failed: not now/,
  ],
  [
    "gives no result for the file",
    ({ method }: { method: string }) =>
      method === "Runtime.evaluate" ? { result: { result: {} } } : { result: {} },
    /failed: "no result"/,
  ],
  [
    "answers without a result",
    ({ method }: { method: string }) => (method === "Runtime.evaluate" ? {} : { result: {} }),
    /Runtime\.evaluate failed: no result/,
  ],
] as const) {
  test(`a debugger that ${what} is an error in time`, async () => {
    const { port, close } = await debuggerThat(answer);
    try {
      await expect(runBeforeApp(port, "/some.cjs", limitMs)).rejects.toThrow(error);
    } finally {
      close();
    }
  });
}
