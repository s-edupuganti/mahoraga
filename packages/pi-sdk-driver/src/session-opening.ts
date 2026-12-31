import { closeSync, existsSync, openSync } from "node:fs";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { cannotGoOn } from "./disk-errors.js";
import { openSession, upgradeOlderFile } from "./session-history.js";
import { leaseHeldBy, SessionLeasedError, type LeaseIdentity } from "./session-lease.js";
import { closeOthers } from "./session-saving.js";
import { sessionIdIn } from "./session-schema.js";

const ANOTHER_THREAD =
  "This chat cannot go on, because its file belongs to another chat now. The file was left as it is.";

/**
 * Opens a thread to go on with it. Refuses unless this process holds its lease and the file is that
 * thread's. That is checked at the last moment before anything is written.
 */
export async function openHeldSession(
  file: string,
  sessionId: string,
  self: LeaseIdentity,
): Promise<SessionManager> {
  // What an earlier copy could not save belongs before this one reads the file.
  closeOthers(file);
  const opened = await openSession(file, () => checkOwner(file, sessionId, self));
  if (opened.getSessionId() !== sessionId) throw new Error(ANOTHER_THREAD);
  return opened;
}

/**
 * To be called before Pi itself opens a file that this process holds. Pi would write an older one
 * anew in place, and a full disk at that moment would cost the thread.
 */
export async function prepareHeldFile(file: string, self: LeaseIdentity): Promise<void> {
  if (existsSync(file)) await upgradeOlderFile(file, () => checkOwner(file, undefined, self));
}

function checkOwner(file: string, sessionId: string | undefined, self: LeaseIdentity): void {
  const holder = leaseHeldBy(file, self);
  if (typeof holder === "object") throw new SessionLeasedError(file, holder, self);
  if (holder !== "us") {
    throw new Error("This chat cannot go on, because its lock was lost. Open it again.");
  }
  let handle: number;
  try {
    handle = openSync(file, "r");
  } catch (error) {
    throw cannotGoOn(error);
  }
  try {
    const id = sessionIdIn(handle);
    // One without a readable start is refused by the reader, in its own words.
    if (sessionId !== undefined && id !== undefined && id !== sessionId) {
      throw new Error(ANOTHER_THREAD);
    }
  } finally {
    closeSync(handle);
  }
}
