/** A plain log file for one run of the app, one line per event, for reading after a test run. */
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

export type LogValue = string | number | boolean | undefined;
export type WriteLog = (event: string, fields?: Readonly<Record<string, LogValue>>) => void;

const KEEP_MS = 14 * 24 * 60 * 60 * 1_000;
const LOG_NAME = /^mahoraga-.+\.log$/;
const MAX_VALUE_LENGTH = 4_000;
/** Names the app gives itself, which can look like keys. */
const PLAIN_FIELDS: ReadonlySet<string> = new Set(["thread", "call", "file", "tool", "model"]);
const REMOVED = "[removed]";

/** Takes keys, tokens, addresses and links out of text that others wrote, such as an error. */
export function redact(text: string): string {
  return text
    .replace(/\b(https?:\/\/[^\s/?#"'<>]+)[/?#][^\s"'<>]*/gi, `$1/${REMOVED}`)
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, REMOVED)
    .replace(/\bBearer\s+[^\s"']+/gi, `Bearer ${REMOVED}`)
    .replace(
      /\b(api[ _-]?key|(?:access|refresh|id)[ _-]?token|token|secret|password|authorization)(["']?\s*[=:]\s*["']?)(?!Bearer )[^\s"',;&]+/gi,
      `$1$2${REMOVED}`,
    )
    .replace(/\b(?:sk|pk|rk|xox[a-z]|gh[a-z]|github_pat|AIza)[-_]?[\w*-]{8,}/g, REMOVED)
    .replace(/\beyJ[\w-]+(?:\.[\w-]+)+/g, REMOVED)
    .replace(/\b(?=[\w+-]*\d)(?=[\w+-]*[A-Za-z])[\w+-]{32,}/g, REMOVED);
}

function shown(key: string, value: string | number | boolean): string {
  if (typeof value !== "string") return String(value);
  const safe = (PLAIN_FIELDS.has(key) ? value : redact(value)).slice(0, MAX_VALUE_LENGTH);
  return /^[^\s"=]+$/.test(safe) ? safe : JSON.stringify(safe);
}

export function openRunLog({ dir }: { readonly dir: string }): {
  readonly file: string;
  readonly write: WriteLog;
} {
  const started = new Date();
  const stamp = started.toISOString().slice(0, 19).replaceAll(":", "-");
  const file = path.join(dir, `mahoraga-${stamp}-${process.pid}.log`);
  let broken = false;
  const attempt = (action: () => void) => {
    if (broken) return;
    try {
      action();
    } catch (error) {
      broken = true;
      console.error("[run-log] the log cannot be written", error);
    }
  };
  attempt(() => {
    mkdirSync(dir, { recursive: true });
    removeOldLogs(dir, started.getTime() - KEEP_MS);
  });
  return {
    file,
    // Written at once, so the last lines are there after a crash.
    write: (event, fields = {}) =>
      attempt(() => {
        const parts = Object.entries(fields).flatMap(([key, value]) =>
          value === undefined ? [] : [`${key}=${shown(key, value)}`],
        );
        const line = [new Date().toISOString(), event, ...parts].join(" ");
        appendFileSync(file, `${line}\n`, { mode: 0o600 });
      }),
  };
}

function removeOldLogs(dir: string, before: number): void {
  for (const name of readdirSync(dir)) {
    if (!LOG_NAME.test(name)) continue;
    const file = path.join(dir, name);
    if (statSync(file).mtimeMs < before) rmSync(file, { force: true });
  }
}
