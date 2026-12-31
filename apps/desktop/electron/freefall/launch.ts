/** Sends requests to one launch of Freefall, and never to the next one on the same port. */
import { randomBytes } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { controlFile, readToken } from "./host";

/** For pinning as a whole, and for each request after it with its proof. */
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
  /** Nothing was written: this launch is over, or could not be shown to be the one at the port. */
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

/** Lists the tasks. A version without the check gets the same read from us every few seconds. */
const QUESTION = { op: "tasks" } as const;

/**
 * Pins the launch of Freefall that answers now, for one piece of work.
 *
 * Freefall makes a secret at each launch, and from 0.4.0 it refuses any other before it looks at a
 * request. Ours is read once, here, and lives only in this call: it is in no result, error or log.
 * That alone keeps a request from a next launch which checks too, but not from an older version,
 * which would take any secret. So each request also needs a proof, see `throughLaunch`.
 *
 * A reconnect of Freefall's app within one launch does not show from here.
 */
export async function pinLaunch(
  port: number,
  { home = homedir() }: { readonly home?: string } = {},
): Promise<LaunchPin> {
  const limit = startLimit();
  if (!Number.isInteger(port)) return { bound: false, why: "no-answer" };
  const socketPath = controlFile(home, port, "sock");
  const secret = readToken(controlFile(home, port, "token"));

  const stranger = connect(socketPath, limit);
  const known = connect(socketPath, limit);
  try {
    const refusal = await stranger.ask(QUESTION, noSecret());
    if (refusal.kind === "answered" && !("error" in refusal.reply))
      return { bound: false, why: "checks-no-secret" };
    if (refusal.kind !== "refused") return { bound: false, why: "no-answer" };
    if (!secret) return { bound: false, why: "no-secret" };
    const answer = await known.ask(QUESTION, secret);
    if (answer.kind === "refused") return { bound: false, why: "another-secret" };
    if (!isList(answer)) return { bound: false, why: "no-answer" };
  } finally {
    stranger.close();
    known.close();
    limit.end();
  }

  let stop: Promise<"asked" | "unconfirmed"> | undefined;
  const launch: PinnedLaunch = Object.freeze({
    port,
    look: async (request: Look, caller: AbortSignal): Promise<LaunchAnswer> => {
      const look = copyLook(request);
      return look ? throughLaunch(socketPath, secret, look, caller) : { kind: "not-sent" };
    },
    askToStopAll: () =>
      (stop ??= throughLaunch(socketPath, secret, { op: "stop" }).then((answer) =>
        answer.kind === "answered" && isStopped(answer.reply) ? "asked" : "unconfirmed",
      )),
  });
  return { bound: true, launch };
}

/**
 * Sends one request to the launch that made this secret, or to nobody.
 *
 * Freefall reads one line from each connection, so nothing can be asked on the one that carries the
 * request. Two more are therefore made right after it, before anything else can happen here. On
 * them a wrong secret must be refused, and then ours accepted. Together only the pinned launch does
 * both, so it still had the port after the request's own connection was made. It had it before, and
 * a launch that has ended does not come back: the request's connection is to it. If it ends from
 * here on, the request ends with it and reaches nobody else.
 *
 * Only if three launches took the port in turn between these three calls could they pass for it.
 */
async function throughLaunch(
  socketPath: string,
  secret: string,
  request: Look | { readonly op: "stop" },
  caller?: AbortSignal,
): Promise<LaunchAnswer> {
  const limit = startLimit(caller);
  const own = connect(socketPath, limit);
  const stranger = connect(socketPath, limit);
  const known = connect(socketPath, limit);
  try {
    if ((await stranger.ask(QUESTION, noSecret())).kind !== "refused") return { kind: "not-sent" };
    if (!isList(await known.ask(QUESTION, secret))) return { kind: "not-sent" };
    return await own.ask(request, secret);
  } finally {
    for (const connection of [own, stranger, known]) connection.close();
    limit.end();
  }
}

const noSecret = () => randomBytes(32).toString("hex");

function isList(answer: LaunchAnswer): boolean {
  return answer.kind === "answered" && "value" in answer.reply && Array.isArray(answer.reply.value);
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

interface Limit {
  /** Whether the time is up or the caller has gone. The clock decides, since a timer can be late. */
  over(): boolean;
  /** Aborted then too, at the latest when a timer can run. */
  readonly signal: AbortSignal;
  end(): void;
}

function startLimit(caller?: AbortSignal): Limit {
  const until = performance.now() + LIMIT_MS;
  const timeUp = new AbortController();
  const timer = setTimeout(() => timeUp.abort(), LIMIT_MS);
  const signal = caller ? AbortSignal.any([caller, timeUp.signal]) : timeUp.signal;
  return {
    signal,
    over: () => signal.aborted || !(performance.now() < until),
    end: () => clearTimeout(timer),
  };
}

/** Connects before it returns, as Node does for a socket file, to whoever listens at that moment. */
function connect(socketPath: string, limit: Limit) {
  const socket = createConnection(socketPath);
  let failed = () => {};
  const failure = new Promise<undefined>((resolve) => (failed = () => resolve(undefined)));
  // The reason can hold a local path, so it goes no further.
  socket.on("error", failed);
  if (limit.signal.aborted) failed();
  else limit.signal.addEventListener("abort", failed, { once: true });
  const connected = new Promise<true>((resolve) => socket.once("connect", () => resolve(true)));

  return {
    close: () => {
      limit.signal.removeEventListener("abort", failed);
      socket.destroy();
    },
    /** One request. For Freefall it is also the only one on its connection. */
    async ask(request: Look | { readonly op: "stop" }, token: string): Promise<LaunchAnswer> {
      const line = `${JSON.stringify({ ...request, token })}\n`;
      if (!(await Promise.race([failure, connected])) || limit.over()) return { kind: "not-sent" };
      socket.write(line);
      const bytes = await Promise.race([failure, readLine(socket)]);
      const reply = bytes && parse(bytes, token);
      // Last, because reading it takes time as well.
      if (!reply || limit.over()) return { kind: "no-answer" };
      const isRefused = "error" in reply && reply.error === "unauthorized";
      return isRefused ? { kind: "refused" } : { kind: "answered", reply };
    },
  };
}

/** What comes before the end of the line or of the connection. Nothing if it is too long. */
function readLine(socket: Socket): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => resolve(Buffer.concat(chunks, size));
    socket.on("data", (chunk: Buffer) => {
      const end = chunk.indexOf(10);
      const part = end < 0 ? chunk : chunk.subarray(0, end);
      size += part.length;
      if (size > MAX_ANSWER_BYTES) return resolve(undefined);
      chunks.push(part);
      if (end >= 0) done();
    });
    socket.once("end", done);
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
