/** Asks a running Freefall over its control socket, as apps/desktop/electron/freefall/host.ts does. */
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

const FIRST_PORT = 8765;
const LAST_PORT = 8775;
const FIND_MS = 5_000;
const MAX_REPLY_BYTES = 32 * 1024 * 1024;

/** Something a person can read and act on; anything else that is thrown is a bug in the lab. */
export class LabError extends Error {}
export class LabTimeout extends LabError {}

const controlFile = (home, port, kind) => join(home, ".freefall", `control-${port}.${kind}`);

/** Releases after 0.3.2 want a token in each request; 0.3.1 has no such file. */
function readToken(home, port) {
  try {
    const token = readFileSync(controlFile(home, port, "token"), "utf8").trim();
    return /^[a-z0-9]{32,}$/i.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

function valueOf(line, operation) {
  let reply;
  try {
    reply = JSON.parse(line);
  } catch {
    reply = undefined;
  }
  if (typeof reply?.error === "string") {
    // Series results are shared. Keep the local operation name, never controller text.
    if (operation) throw new LabError(`Freefall returned an error for "${operation}".`);
    throw new LabError(`Freefall refused: ${reply.error}`);
  }
  if (reply?.offline === true) {
    throw new LabError("Freefall's brain is running, but its app is not connected to it.");
  }
  if (typeof reply !== "object" || reply === null || !("value" in reply)) {
    throw new LabError("Freefall sent an unreadable answer.");
  }
  return reply.value;
}

/** One request on a connection of its own: a line of JSON out, a line of JSON back. */
export function ask(home, port, request, timeoutMs, { redact = false, beforeWrite } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    const socket = createConnection(controlFile(home, port, "sock"));
    let finished = false;
    const finish = (settle) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      try {
        resolve(settle());
      } catch (error) {
        reject(error);
      }
    };
    const fail = (message, Failure = LabError) =>
      finish(() => {
        throw new Failure(message);
      });
    const timer = setTimeout(
      () =>
        fail(`Freefall did not answer "${request.op}" within ${timeoutMs / 1_000} s.`, LabTimeout),
      timeoutMs,
    );
    const answer = () =>
      finish(() =>
        valueOf(Buffer.concat(chunks).toString("utf8"), redact ? request.op : undefined),
      );
    socket.once("connect", () => {
      if (finished) return;
      try {
        const line = `${JSON.stringify({ ...request, token: readToken(home, port) })}\n`;
        // Only a synchronous, positive check can release the pending write.
        if (beforeWrite !== undefined && beforeWrite() !== true) {
          return fail("The page changed before the action could be sent.");
        }
        if (!finished) socket.write(line);
      } catch {
        fail("Freefall's request could not be completed. Do not retry.");
      }
    });
    socket.on("data", (chunk) => {
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes > MAX_REPLY_BYTES) fail("Freefall's answer is too large.");
      else if (chunk.includes(10)) answer();
    });
    socket.on("end", answer);
    socket.on("error", () => fail("Freefall is not running."));
  });
}

/** The port of the Freefall that answers. `tasks` reads no screen. */
export async function findFreefall(home, options) {
  const ports = [];
  for (let port = FIRST_PORT; port <= LAST_PORT; port += 1) {
    if (existsSync(controlFile(home, port, "sock"))) ports.push(port);
  }
  const replies = await Promise.allSettled(
    ports.map((port) => ask(home, port, { op: "tasks" }, FIND_MS, options)),
  );
  const found = replies.findIndex(({ status }) => status === "fulfilled");
  if (found >= 0) return ports[found];
  // One left behind by a Freefall that has quit says least.
  const reasons = replies.map(({ reason }) =>
    options?.redact && !(reason instanceof LabError) ? "Could not reach Freefall." : reason.message,
  );
  const telling = reasons.find((message) => message !== "Freefall is not running.");
  throw new LabError(telling ?? "Freefall is not running. Open it, then run this again.");
}
