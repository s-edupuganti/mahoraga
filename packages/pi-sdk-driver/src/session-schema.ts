import type { SessionSchemaInfo } from "@pi-gui/session-driver";
import { open } from "node:fs/promises";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";

/**
 * Session-file schema-version skew detection.
 *
 * pi session files carry a header version. The bundled runtime migrates older
 * files up, but a file written by a NEWER pi (a user's global CLI ahead of the
 * app's bundled runtime) is consumed as-is: unknown entry types/roles are
 * silently dropped by transcriptFromMessages / buildSessionContext, so content
 * disappears with no signal. We cannot render what the bundled runtime cannot
 * parse, so instead we detect the skew and surface it, letting the app warn the
 * user that some content may not display.
 *
 * Detection is conservative: only a header version strictly greater than the
 * bundled runtime's is flagged (no false positives relative to the runtime
 * version). Missing/unknown/older versions are never flagged, so current and
 * older sessions see zero behavior change. Note this keys off the version
 * number, not the actual entries — a newer pi that bumps the version without
 * introducing unparseable entries would flag with nothing actually lost.
 */

/** The session schema version the bundled pi runtime writes and understands. */
export const RUNTIME_SCHEMA_VERSION: number = CURRENT_SESSION_VERSION;

export function buildSessionSchemaInfo(fileSchemaVersion: number | undefined): SessionSchemaInfo {
  return {
    fileSchemaVersion,
    runtimeSchemaVersion: RUNTIME_SCHEMA_VERSION,
    writtenByNewerRuntime:
      fileSchemaVersion !== undefined && fileSchemaVersion > RUNTIME_SCHEMA_VERSION,
  };
}

function parseHeader(line: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") {
    return undefined;
  }
  const header = parsed as { type?: unknown; version?: unknown; id?: unknown };
  return header.type === "session" ? header : undefined;
}

/** Extract the schema version from a parsed session header line. */
export function schemaVersionFromHeaderLine(line: string): number | undefined {
  const header = parseHeader(line);
  if (!header) return undefined;
  // pi treats a header with no version as v1 (see migrateToCurrentVersion).
  return typeof header.version === "number" ? header.version : 1;
}

export async function readSessionFileId(filePath: string): Promise<string | undefined> {
  const line = await readHeaderLine(filePath);
  const id = line && parseHeader(line)?.id;
  return typeof id === "string" && id.length ? id : undefined;
}

export async function readSessionFileSchemaVersion(filePath: string): Promise<number | undefined> {
  const line = await readHeaderLine(filePath);
  return line === undefined ? undefined : schemaVersionFromHeaderLine(line);
}

/**
 * Read just the header of a session JSONL. Cheap:
 * reads a single bounded chunk from the front, never the whole file (unlike
 * SessionManager.open, which eagerly parses every entry). Mirrors pi's own
 * unexported readSessionHeader. `undefined` if the file is unreadable or its
 * first line is not a session header.
 */
async function readHeaderLine(filePath: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    // A session header is a single small JSON object on the first line; one
    // bounded read covers it without parsing the rest of the file.
    const buffer = Buffer.allocUnsafe(16 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === 0) {
      return undefined;
    }
    const chunk = buffer.toString("utf8", 0, bytesRead);
    const newlineIndex = chunk.indexOf("\n");
    if (newlineIndex === -1 && bytesRead === buffer.length) return undefined;
    return newlineIndex === -1 ? chunk : chunk.slice(0, newlineIndex);
  } finally {
    await handle.close();
  }
}
