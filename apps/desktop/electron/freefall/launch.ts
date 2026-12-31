/** Sends requests to one launch of Freefall, and never to the next one on the same port. */
import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { controlFile, readToken, stamp } from "./host";

/** For pinning as a whole, and for each request after it. */
const LIMIT_MS = 5_000;
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;

/** Reads only. Input goes through Pi's tools, where the person's level is checked. */
export type Look =
  { readonly op: "tasks" | "observe" } | { readonly op: "status"; readonly probe: string };

/** Freefall says exactly one of these. */
type Reply = { readonly value: unknown } | { readonly offline: true } | { readonly error: string };

export type LaunchAnswer =
  /** All of what Freefall said, which can hold the person's own words. Not for a log. */
  | { readonly kind: "answered"; readonly reply: Reply }
  /** Another launch has the port. It did nothing. */
  | { readonly kind: "refused" }
  /** This launch is over or cannot be reached, so nothing was written. */
  | { readonly kind: "not-sent" }
  /** It may have arrived. */
  | { readonly kind: "no-answer" };

export interface PinnedLaunch {
  readonly port: number;
  look(request: Look, signal: AbortSignal): Promise<LaunchAnswer>;
  /**
   * Asks this launch to stop, once: calling it again gives the first result. "asked" means that
   * Freefall cancelled its work, not that every key and button is up.
   *
   * Freefall has no stop for one piece of work. This also ends a task that the person started in
   * Freefall, and whatever else this launch does by the time it hears it.
   */
  askToStopAll(): Promise<"asked" | "unconfirmed">;
}

export type LaunchPin =
  | { readonly bound: true; readonly launch: PinnedLaunch }
  | {
      readonly bound: false;
      readonly why:
        /** Up to 0.3.2. It would do what was meant for another. */
        | "checks-no-secret"
        /** It checks one, but the file with it is missing or damaged. */
        | "no-secret"
        /** The file holds the secret of another launch: one of the two is starting or gone. */
        | "another-secret"
        /** Nobody is there, or no usable answer came, for example without Freefall's app. */
        | "no-answer";
    };

/**
 * Pins the launch of Freefall that answers now, for one piece of work. Two things then keep a
 * request from the next launch.
 *
 * - Freefall makes a secret at each launch and refuses any other before it looks at the request.
 *   Ours is read once, here, and lives only in this call: it is in no result, error or log.
 * - Each launch makes a new socket file, and an old one never comes back. So if it is still the
 *   same once connected, the connection is to this launch, and only then is anything written. This
 *   covers a next launch that checks no secret, such as an older version.
 *
 * A reconnect of Freefall's app within one launch does not show from here.
 */
export async function pinLaunch(
  port: number,
  { home = homedir() }: { readonly home?: string } = {},
): Promise<LaunchPin> {
  if (!Number.isInteger(port)) return { bound: false, why: "no-answer" };
  const socketPath = controlFile(home, port, "sock");
  const secretPath = controlFile(home, port, "token");
  const socketFile = stamp(socketPath);
  if (!socketFile) return { bound: false, why: "no-answer" };
  const ask = (token: string, request: Look | { readonly op: "stop" }, signal: AbortSignal) =>
    exchange(socketPath, socketFile, token, request, signal);

  return withLimit(async (signal): Promise<LaunchPin> => {
    // Whether it checks is found out by asking, with a secret that nobody has. That is safe: one
    // that checks turns it down unread, and for one that does not, it is the same read that it gets
    // from us every few seconds.
    const stranger = await ask(randomBytes(32).toString("hex"), { op: "tasks" }, signal);
    if (stranger.kind === "answered" && !("error" in stranger.reply))
      return { bound: false, why: "checks-no-secret" };
    if (stranger.kind !== "refused") return { bound: false, why: "no-answer" };

    const secret = readToken(secretPath);
    if (!secret) return { bound: false, why: "no-secret" };
    const known = await ask(secret, { op: "tasks" }, signal);
    if (known.kind === "refused") return { bound: false, why: "another-secret" };
    if (known.kind !== "answered" || !("value" in known.reply && Array.isArray(known.reply.value)))
      return { bound: false, why: "no-answer" };

    let stop: Promise<"asked" | "unconfirmed"> | undefined;
    const launch: PinnedLaunch = Object.freeze({
      port,
      look: async (request: Look, caller: AbortSignal): Promise<LaunchAnswer> => {
        const look = copyLook(request);
        if (!look) return { kind: "not-sent" };
        return withLimit((limit) => ask(secret, look, AbortSignal.any([caller, limit])));
      },
      askToStopAll: () =>
        (stop ??= withLimit(async (limit) => {
          const answer = await ask(secret, { op: "stop" }, limit);
          return answer.kind === "answered" && isStopped(answer.reply) ? "asked" : "unconfirmed";
        })),
    });
    return { bound: true, launch };
  });
}

/** Only the fields we know, each read once and now: the caller's object can change while this waits
 * for the connection. Nothing for a request that does more than read. */
function copyLook(request: Look): Look | undefined {
  const { op, probe } = request as { readonly op: unknown; readonly probe?: unknown };
  if (op === "tasks" || op === "observe") return { op };
  return op === "status" && typeof probe === "string" ? { op, probe } : undefined;
}

function isStopped(reply: Reply): boolean {
  const value = "value" in reply ? reply.value : undefined;
  return isRecord(value) && value.stopped === true && !("error" in value) && !("offline" in value);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function withLimit<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), LIMIT_MS);
  try {
    return await run(limit.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** One request on a connection of its own: Freefall reads one line from each. */
function exchange(
  socketPath: string,
  socketFile: string,
  token: string,
  request: Look | { readonly op: "stop" },
  signal: AbortSignal,
): Promise<LaunchAnswer> {
  const line = `${JSON.stringify({ ...request, token })}\n`;
  return new Promise((resolve) => {
    if (signal.aborted) return resolve({ kind: "not-sent" });
    let written = false;
    const socket = createConnection(socketPath);
    const finish = (answer: LaunchAnswer) => {
      signal.removeEventListener("abort", fail);
      socket.destroy();
      resolve(answer);
    };
    const fail = () => finish({ kind: written ? "no-answer" : "not-sent" });
    signal.addEventListener("abort", fail);
    socket.once("connect", () => {
      if (stamp(socketPath) !== socketFile) return fail();
      written = true;
      socket.write(line);
    });
    // The reason can hold a local path, so it goes no further.
    socket.on("error", fail);
    const chunks: Buffer[] = [];
    let size = 0;
    const answer = () => {
      const reply = parse(Buffer.concat(chunks, size), token);
      if (!reply) return fail();
      const isRefused = "error" in reply && reply.error === "unauthorized";
      finish(isRefused ? { kind: "refused" } : { kind: "answered", reply });
    };
    socket.on("data", (chunk: Buffer) => {
      const end = chunk.indexOf(10);
      const part = end < 0 ? chunk : chunk.subarray(0, end);
      size += part.length;
      if (size > MAX_ANSWER_BYTES) return fail();
      chunks.push(part);
      if (end >= 0) answer();
    });
    socket.once("end", answer);
  });
}

/** Nothing for an answer that says more than one thing or nothing we know, or that repeats the
 * secret, whether plain or with escapes. */
function parse(bytes: Buffer, token: string): Reply | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const reply: unknown = JSON.parse(text);
    if (text.includes(token) || !isRecord(reply) || Object.keys(reply).length !== 1) return;

    let names = 0;
    const repeatsSecret = (value: unknown): boolean => {
      if (typeof value === "string") return value.includes(token);
      if (typeof value !== "object" || value === null) return false;
      if (Array.isArray(value)) return value.some(repeatsSecret);
      const entries = Object.entries(value);
      names += entries.length;
      return entries.some(([name, inner]) => name.includes(token) || repeatsSecret(inner));
    };
    if (repeatsSecret(reply)) return;
    // JSON.parse keeps only the last of two equal names, so the text then has more of them.
    const written = text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/g);
    for (const [, colon] of written) if (colon) names -= 1;
    if (names !== 0) return;

    if ("value" in reply) return { value: reply.value };
    if (reply.offline === true) return { offline: true };
    return typeof reply.error === "string" ? { error: reply.error } : undefined;
  } catch {
    return undefined;
  }
}
