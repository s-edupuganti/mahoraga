import { readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  SessionManager,
  sessionEntryToContextMessages,
  type AgentSession,
  type AgentSessionEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { LeaseIdentity } from "./session-lease.js";

/**
 * Says in a thread what was cut off when the app was gone in the middle of a run.
 *
 * Pi saves a tool call before the tool runs and its result afterwards. An app that ends in between
 * leaves a call without a result, and Pi tells the model only "No result provided", which reads as a
 * failure and invites a second try. That file alone cannot tell a lost step from one that Pi in the
 * terminal, or another copy of the app, is running right now. So each run keeps a small mark beside
 * the thread, `<session file>.run`: who runs it, and the last entry it saved. It is removed when the
 * run ends. A mark whose process is gone, with nothing said in the thread since, proves that nobody
 * can report back any more.
 */
interface RunMark {
  readonly pid: number;
  readonly machineId: string;
  /** The last entry the run saved. */
  readonly leaf: string;
}

/** In a tool result's details: nobody knows how the step ended. The desktop shows it as unclear. */
const UNREPORTED = { unreported: true } as const;
/** What a person reads above the line about a cut answer. */
const SENDER = "Mahoraga";
const CUT_OFF = "Mahoraga closed before this answer was finished. Nothing was sent again.";
/** These end with the app: they start nothing that could outlive it. */
const RUNS_IN_APP: ReadonlySet<string> = new Set(["read", "write", "edit"]);

function lostWords(toolName: string): string {
  const alive = RUNS_IN_APP.has(toolName) ? "" : ", or still be running";
  return `Mahoraga closed before this step reported back. It may have run in full, in part or not at all${alive}. Check before doing it again.`;
}

/** For a step without a saved result, when it is not proven that it was lost. */
export const UNREPORTED_OUTPUT = {
  content: [
    {
      type: "text",
      text: "No result was saved for this step, so it is not known whether it ran.",
    },
  ],
  details: UNREPORTED,
} as const;

/** Beside the session file, like its lease: Pi lists only names that end in `.jsonl`. */
export function openRunPath(sessionFile: string): string {
  return `${sessionFile}.run`;
}

export class OpenRuns {
  private readonly running = new WeakSet<AgentSession>();

  constructor(
    private readonly options: {
      readonly identity: () => Promise<LeaseIdentity>;
      readonly isPidAlive: (pid: number) => boolean;
    },
  ) {}

  /** Keeps the mark of a session's run up to date. Called for each of its events. */
  follow(session: AgentSession, event: AgentSessionEvent): void {
    const { sessionManager } = session;
    const file = sessionManager.getSessionFile();
    if (!file) return;
    if (event.type === "agent_start") {
      this.running.add(session);
    } else if (event.type === "agent_settled") {
      this.running.delete(session);
      removeMark(file);
    } else if (event.type === "message_end" || event.type === "compaction_end") {
      if (!this.running.has(session)) return;
      // Pi saves the entry right after this event, and starts its tools only after that.
      this.options
        .identity()
        .then(({ pid, machineId }) => {
          const leaf = sessionManager.getLeafId();
          if (!machineId || !leaf || !this.running.has(session)) return;
          const mark: RunMark = { pid, machineId, leaf };
          // Without a mark, or with half of one, nothing is claimed about the run.
          writeFileSync(openRunPath(file), JSON.stringify(mark));
        })
        .catch((error: unknown) => console.warn("[pi-sdk-driver] marking a run failed:", error));
    }
  }

  /** Opens a thread to go on with it, and adds what is missing. Only for the holder of its lease. */
  async settle(file: string): Promise<SessionManager> {
    const leaf = await this.lostLeaf(file);
    const opened = SessionManager.open(file);
    if (!leaf) return opened;
    try {
      addLostWords(opened, leaf);
      removeMark(file);
      return opened;
    } catch (error) {
      console.warn(`[pi-sdk-driver] saving what was cut off in ${file} failed:`, error);
      // Pi keeps an entry it could not save, and the next one would then follow a missing one.
      return SessionManager.open(file);
    }
  }

  /** Opens a thread to read it, with the same words. Nothing is saved. */
  async read(file: string): Promise<SessionManager> {
    const leaf = await this.lostLeaf(file);
    const opened = SessionManager.open(file);
    const header = opened.getHeader();
    if (!leaf || !header) return opened;
    const copy = SessionManager.inMemory(opened.getCwd(), undefined, [
      header,
      ...opened.getEntries(),
    ]);
    addLostWords(copy, leaf);
    return copy;
  }

  /** The last entry of a run that ended with its process, or undefined unless that is certain. */
  private async lostLeaf(file: string): Promise<string | undefined> {
    const mark = readMark(file);
    if (!mark) return undefined;
    // A process number means nothing on another computer, and two can have the same name.
    const { machineId } = await this.options.identity();
    if (mark.machineId !== machineId || this.options.isPidAlive(mark.pid)) return undefined;
    // It may have saved more before it ended. Only now are the mark and the thread final, so the
    // thread is opened after this.
    return readMark(file)?.leaf;
  }
}

/** Never ends the run it belongs to. A mark that stays is overwritten by the thread's next run. */
function removeMark(file: string): void {
  try {
    rmSync(openRunPath(file), { force: true });
  } catch (error) {
    console.warn("[pi-sdk-driver] removing the mark of a run failed:", error);
  }
}

function readMark(file: string): RunMark | undefined {
  let raw: string;
  try {
    raw = readFileSync(openRunPath(file), "utf8");
  } catch {
    return undefined;
  }
  try {
    const { pid, machineId, leaf } = JSON.parse(raw) as Partial<RunMark>;
    return typeof pid === "number" && typeof machineId === "string" && typeof leaf === "string"
      ? { pid, machineId, leaf }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Safe to repeat after a crash at any point: it adds only what is not there yet. */
function addLostWords(thread: SessionManager, leaf: string): void {
  const branch = thread.getBranch();
  const last = branch.findIndex(({ id }) => id === leaf);
  if (last < 0) return;
  const since = branch.slice(last + 1).filter((entry) => roleOf(entry) !== undefined);
  // Someone went on with the thread, so what came before is no longer open.
  if (!since.every(isLostWords)) return;

  const spoken = branch.filter((entry) => roleOf(entry) !== undefined);
  const lost = unansweredCalls(spoken);
  for (const { id, name } of lost) {
    thread.appendMessage({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text: lostWords(name) }],
      details: UNREPORTED,
      isError: true,
      timestamp: Date.now(),
    });
  }
  // A lost step already says it.
  if (lost.length === 0 && since.length === 0 && replyWasDue(spoken.at(-1))) {
    thread.appendCustomMessageEntry(SENDER, CUT_OFF, true, UNREPORTED);
  }
}

/** Only the model's own last word ends an answer. After a failed request Pi was to try again. */
function replyWasDue(last: SessionEntry | undefined): boolean {
  return last?.type === "message" && last.message.role === "assistant"
    ? last.message.stopReason === "error"
    : true;
}

/** Who speaks in an entry; undefined for one that is not part of the conversation. */
function roleOf(entry: SessionEntry | undefined): string | undefined {
  return entry && sessionEntryToContextMessages(entry).find(({ role }) => role !== "system")?.role;
}

function isLostWords(entry: SessionEntry): boolean {
  const details: unknown =
    entry.type === "custom_message"
      ? entry.details
      : entry.type === "message" && entry.message.role === "toolResult"
        ? entry.message.details
        : undefined;
  return (details as Partial<typeof UNREPORTED> | undefined)?.unreported === true;
}

/** The calls of the newest reply that have no result yet, in the order the model made them. */
function unansweredCalls(
  spoken: readonly SessionEntry[],
): readonly { readonly id: string; readonly name: string }[] {
  const answered = new Set<string>();
  for (const entry of [...spoken].reverse()) {
    if (entry.type !== "message") return [];
    const { message } = entry;
    if (message.role === "toolResult") {
      answered.add(message.toolCallId);
      continue;
    }
    // Pi leaves out a reply that was stopped or failed, with its calls. A result would be alone.
    if (
      message.role !== "assistant" ||
      message.stopReason === "aborted" ||
      message.stopReason === "error"
    )
      return [];
    return message.content.flatMap((part) => {
      if (part.type !== "toolCall" || answered.has(part.id)) return [];
      answered.add(part.id);
      return [{ id: part.id, name: part.name }];
    });
  }
  return [];
}
