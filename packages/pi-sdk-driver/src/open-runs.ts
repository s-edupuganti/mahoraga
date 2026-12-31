import { execFile } from "node:child_process";
import { closeSync, fsyncSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import {
  sessionEntryToContextMessages,
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionFactory,
  type SessionEntry,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { isMissingFileError } from "@pi-gui/catalogs/node";
import { openForAdding, openSession, viewSession } from "./session-history.js";
import { leaseHeldBy, SessionLeasedError, type LeaseIdentity } from "./session-lease.js";
import { closeOthers, hasUnsavedEntries, makeReady, type SessionHolder } from "./session-saving.js";
import { sessionIdIn } from "./session-schema.js";

/**
 * Says in a thread what was cut off when the app was gone in the middle of a run.
 *
 * Pi saves a tool call before the tool runs and its result afterwards. An app that ends in between
 * leaves a call without a result, and Pi tells the model only "No result provided", which reads as a
 * failure and invites a second try. That file alone cannot tell a lost step from one that Pi in the
 * terminal, or another copy of the app, is running right now. So each run keeps a small mark beside
 * the thread, `<session file>.run`: who runs it, the last entry it saved, and what is known about
 * the steps after that. It is removed when the run ends. A mark whose process is gone, with nothing
 * said in the thread since, proves that nobody can report back any more.
 */
interface RunMark {
  readonly pid: number;
  /** When that process began: its number can belong to another one later. */
  readonly began?: string | undefined;
  readonly machineId: string;
  /** The one that wrote it, as in the thread's lease. No other process has the same. */
  readonly owner: string;
  readonly session: string;
  /** The last entry the run saved. */
  readonly leaf: string;
  /** Steps that never began: a person was still asked, or they were refused. */
  readonly waiting?: readonly string[];
  /** Steps that ended. Pi saves the results of one reply together, once all of them ended. */
  readonly ended?: readonly string[];
  /** The thread was closed in the middle of the run, and the app went on. */
  readonly closed?: true;
}

type Thread = Pick<SessionManager, "getSessionFile" | "getSessionId">;
type StepState = "preparing" | "waiting" | "running" | "ended";

/** A run of this process, by its session file. */
interface Run {
  /** Whether each step passes the driver's extension before it begins. */
  readonly seesSteps: boolean;
  /** The steps of the newest reply, once Pi got to them. */
  steps: Map<string, StepState>;
  leaf?: string | undefined;
  self?: LeaseIdentity;
}

/** Only a person takes this long to let a step begin, so other steps cost no extra write. */
const ASKING_AFTER_MS = 300;

/**
 * In a result's details: whether nobody knows how the step ended. The desktop then shows it as
 * unclear. It is false for one that certainly never began.
 */
type LostDetails = { readonly unreported: boolean };
/** What a person reads above the line about a cut answer. */
const SENDER = "Mahoraga";
/** These end with the app: they start nothing that could outlive it. */
const RUNS_IN_APP: ReadonlySet<string> = new Set(["read", "write", "edit"]);

/** The desktop knows a step that was held back by how such a sentence begins. */
const NOT_RUN = "This requested step was not run, because";

interface OpenCall {
  readonly id: string;
  readonly name: string;
  /** Another step of the same reply has this name too, so what is known fits neither. */
  readonly ambiguous: boolean;
}

function lostResult(
  { id, name, ambiguous }: OpenCall,
  { closed, waiting, ended }: RunMark,
): { readonly text: string; readonly details: LostDetails } {
  const byWhom = closed ? "this thread was closed" : "Mahoraga closed";
  if (!ambiguous && waiting?.includes(id)) {
    return {
      text: `${NOT_RUN} it had not begun when ${byWhom}.`,
      details: { unreported: false },
    };
  }
  if (!ambiguous && ended?.includes(id)) {
    return {
      text: `This step had ended, but ${byWhom} before its result was saved. Check what it did before doing it again.`,
      details: { unreported: true },
    };
  }
  const alive = RUNS_IN_APP.has(name) ? "" : ", or still be running";
  return {
    text: `${sentence(byWhom)} before this step reported back. It may have run in full, in part or not at all${alive}. Check before doing it again.`,
    details: { unreported: true },
  };
}

function cutAnswer({ closed }: RunMark): string {
  const byWhom = closed ? "This thread was closed" : "Mahoraga closed";
  return `${byWhom} before this answer was finished. Nothing was sent again.`;
}

function sentence(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** For a step without a saved result, when it is not proven that it was lost. */
export const UNREPORTED_OUTPUT = {
  content: [
    {
      type: "text",
      text: "No result was saved for this step, so it is not known whether it ran.",
    },
  ],
  details: { unreported: true },
} as const;

/** Beside the session file, like its lease: Pi lists only names that end in `.jsonl`. */
export function openRunPath(sessionFile: string): string {
  return `${sessionFile}.run`;
}

/** The steps of the newest reply with one ID, which nearly always is a single one. */
interface StepNow {
  readonly calls: number;
  over: number;
  /** How it ended. Pi saves its result only once every step of the reply is over. */
  outcome?: Pick<Extract<AgentSessionEvent, { type: "tool_execution_end" }>, "isError" | "result">;
}
export type StepsUnderWay = ReadonlyMap<string, StepNow>;

const underWay = new WeakMap<object, Map<string, StepNow>>();

/**
 * The steps that an open thread still waits for in this app: none of them is lost. Two with one ID
 * stay open until both are over, and then nobody can say which result belongs to which.
 */
export function stepsUnderWay(thread: object): StepsUnderWay | undefined {
  return underWay.get(thread);
}

export class OpenRuns {
  private readonly running = new Map<string, Run>();
  private began: string | undefined;

  constructor(
    private readonly options: {
      readonly identity: () => Promise<LeaseIdentity>;
      readonly isPidAlive: (pid: number) => boolean;
      readonly processStart?: (pid: number) => Promise<string | undefined>;
      /** Asked again before anything that had to wait is saved. */
      readonly holder?: SessionHolder;
    },
  ) {}

  /**
   * Sees each step right before it begins, so it has to come after everything that can hold a step
   * back. One that comes later only makes the words less certain.
   */
  readonly extension: ExtensionFactory = (pi) => {
    pi.on("agent_start", (_event, { sessionManager }) => {
      const file = sessionManager.getSessionFile();
      if (file && !this.running.has(file)) {
        this.running.set(file, { seesSteps: true, steps: new Map() });
      }
    });
    pi.on("tool_call", ({ toolCallId, parentToolCallId }, { sessionManager }) => {
      const file = sessionManager.getSessionFile();
      if (!file || parentToolCallId !== undefined || this.begins(sessionManager, toolCallId))
        return;
      return { block: true, reason: `${NOT_RUN} Mahoraga could not note that it begins.` };
    });
    pi.on("session_shutdown", ({ reason }, { sessionManager }) => {
      const file = sessionManager.getSessionFile();
      const run = file && this.running.get(file);
      if (!run || reason === "reload") return;
      // Whatever still runs can no longer be saved, though this app goes on.
      this.running.delete(file);
      underWay.delete(sessionManager);
      updateLeaf(run, sessionManager);
      this.save(sessionManager, run, { closed: true });
    });
  };

  /** Keeps the mark of a session's run up to date. Called for each of its events. */
  follow({ sessionManager }: AgentSession, event: AgentSessionEvent): void {
    const file = sessionManager.getSessionFile();
    if (!file) return;
    if (event.type === "agent_start") {
      if (!this.running.has(file)) this.running.set(file, { seesSteps: false, steps: new Map() });
      this.learnStart();
      return;
    }
    const run = this.running.get(file);
    if (!run) return;
    switch (event.type) {
      case "agent_settled":
        this.running.delete(file);
        underWay.delete(sessionManager);
        // While its end is not saved, only the mark knows that a step ran.
        if (run.self && !hasUnsavedEntries(sessionManager) && mayTouch(file, run.self)) {
          removeMark(file);
        }
        return;
      case "message_end":
      case "compaction_end": {
        const { steps: before } = run;
        const reply =
          event.type === "message_end" && event.message.role === "assistant"
            ? event.message
            : undefined;
        if (reply) {
          run.steps = new Map();
          const calls = reply.content.flatMap((part) =>
            part.type === "toolCall" ? [part.id] : [],
          );
          const steps = new Map<string, StepNow>();
          for (const id of calls) {
            steps.set(id, { calls: (steps.get(id)?.calls ?? 0) + 1, over: 0 });
          }
          underWay.set(sessionManager, steps);
        }
        // Pi saves the entry right after this event, and starts its tools only after that.
        this.options
          .identity()
          .then((self) => {
            if (this.running.get(file) !== run) return;
            run.self = self;
            updateLeaf(run, sessionManager);
            // A reply that found no room starts no steps, and the mark is still about the one before.
            if (reply && hasUnsavedEntries(sessionManager)) run.steps = before;
            this.save(sessionManager, run);
          })
          .catch((error: unknown) => console.warn("[pi-sdk-driver] marking a run failed:", error));
        return;
      }
      case "tool_execution_start":
        if (event.parentToolCallId === undefined) {
          this.prepares(sessionManager, run, event.toolCallId);
        }
        return;
      case "tool_execution_end": {
        if (event.parentToolCallId !== undefined) return;
        const now = underWay.get(sessionManager);
        const step = now?.get(event.toolCallId);
        if (step) {
          step.over += 1;
          if (step.calls === 1) step.outcome = event;
          else if (step.over === step.calls) now?.delete(event.toolCallId);
        }
        const state = run.steps.get(event.toolCallId);
        // Pi gives a duration only for a tool that it started.
        if (event.durationMs !== undefined) run.steps.set(event.toolCallId, "ended");
        else if (state === "preparing") run.steps.set(event.toolCallId, "waiting");
        this.save(sessionManager, run);
      }
    }
  }

  private prepares(thread: Thread, run: Run, id: string): void {
    run.steps.set(id, run.seesSteps ? "preparing" : "running");
    if (!run.seesSteps) return;
    setTimeout(() => {
      if (this.running.get(thread.getSessionFile()!) !== run) return;
      if (run.steps.get(id) !== "preparing") return;
      run.steps.set(id, "waiting");
      this.save(thread, run);
    }, ASKING_AFTER_MS).unref();
  }

  /** Whether the step may begin: not while its mark says for certain that it never did. */
  private begins(thread: Thread, id: string): boolean {
    const file = thread.getSessionFile()!;
    const run = this.running.get(file);
    if (!run) return true;
    const state = run.steps.get(id);
    run.steps.set(id, "running");
    if (state !== "waiting" || !run.self) return true;
    // Only a mark that was read, and is another's or gone, certainly says nothing about this step.
    const mark = markOf(file, run.self);
    if (mark === "none" || mark === "other") return true;
    // The mark must not come back after a power cut either.
    if (this.save(thread, run, { flush: true })) return true;
    if (mayTouch(file, run.self) && removeForGood(file)) return true;
    run.steps.set(id, "waiting");
    return false;
  }

  /** Without a mark, or with half of one, nothing is claimed about the run. */
  private save(
    thread: Thread,
    { self, leaf, steps }: Run,
    { flush = false, closed = false } = {},
  ): boolean {
    const file = thread.getSessionFile()!;
    if (!self?.machineId || !self.token || !leaf || !mayTouch(file, self)) return false;
    // The mark of a run before this one stays until what it says of that run is saved.
    if (hasUnsavedEntries(thread) && markOf(file, self) === "other") return false;
    const inState = (wanted: StepState) =>
      [...steps].flatMap(([id, state]) => (state === wanted ? [id] : []));
    const waiting = inState("waiting");
    const ended = inState("ended");
    const mark: RunMark = {
      pid: self.pid,
      began: this.began,
      machineId: self.machineId,
      owner: self.token,
      session: thread.getSessionId(),
      leaf,
      ...(waiting.length > 0 ? { waiting } : {}),
      ...(ended.length > 0 ? { ended } : {}),
      ...(closed ? { closed } : {}),
    };
    try {
      writeFileSync(openRunPath(file), JSON.stringify(mark), { flush });
      return true;
    } catch (error) {
      console.warn("[pi-sdk-driver] marking a run failed:", error);
      return false;
    }
  }

  /** Not waited for: a mark without it only says less, should its number be taken over. */
  private learnStart(): void {
    if (this.began !== undefined) return;
    this.options
      .identity()
      .then(({ pid }) => this.startOf(pid))
      .then(
        (began) => {
          this.began = began;
        },
        () => undefined,
      );
  }

  private startOf(pid: number): Promise<string | undefined> {
    return (this.options.processStart ?? processStart)(pid);
  }

  /**
   * Opens a thread to go on with it, and adds what is missing. Refuses unless this process holds its
   * lease and the file is that thread's, before anything is written and again before it is returned:
   * whoever gets it writes to it.
   */
  async settle(file: string, sessionId: string): Promise<SessionManager> {
    // What an earlier copy could not save belongs before this one reads the file.
    closeOthers(file);
    const self = await this.options.identity();
    const mark = await this.lostRun(file);
    const check = () => checkOwner(file, sessionId, self);
    const opened = await (mark ? openForAdding(file, check) : openSession(file, check));
    check();
    if (opened.getSessionId() !== sessionId) throw new Error(ANOTHER_THREAD);
    if (mark?.session !== sessionId) return opened;
    makeReady(opened, this.options.holder);
    addLostWords(opened, mark);
    if (!hasUnsavedEntries(opened)) removeMark(file);
    return opened;
  }

  /** Opens a thread to read it, with the same words. Nothing is saved. */
  async read(file: string): Promise<SessionManager> {
    const mark = await this.lostRun(file);
    const opened = await viewSession(file);
    if (opened.getSessionId() === mark?.session) addLostWords(opened, mark);
    return opened;
  }

  /** The mark of a run that ended with its process, or undefined unless that is certain. */
  private async lostRun(file: string): Promise<RunMark | undefined> {
    const mark = readMark(file);
    if (!mark) return undefined;
    // A process number means nothing on another computer, and two can have the same name.
    const { machineId } = await this.options.identity();
    if (mark.machineId !== machineId || !(await this.isGone(mark))) return undefined;
    // It may have saved more before it ended. Only now are the mark and the thread final, so the
    // thread is opened after this. Another process may have begun a run in it meanwhile.
    const last = readMark(file);
    return last?.owner === mark.owner ? last : undefined;
  }

  private async isGone({ pid, began }: RunMark): Promise<boolean> {
    if (!this.options.isPidAlive(pid)) return true;
    if (began === undefined) return false;
    const now = await this.startOf(pid);
    return now !== undefined && now !== began;
  }
}

/**
 * When a process began, in macOS's own words. They stay the same for as long as it runs, so they are
 * asked for in one language and time zone. Elsewhere they are worked out from the clock, which can
 * be set, so there is no answer.
 */
export async function processStart(pid: number): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    const { stdout } = await promisify(execFile)("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { LC_ALL: "C", TZ: "UTC" },
      timeout: 2_000,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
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

/** Removes a mark so that a power cut does not bring it back. */
function removeForGood(file: string): boolean {
  try {
    rmSync(openRunPath(file), { force: true });
    const folder = openSync(dirname(file), "r");
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
    return true;
  } catch (error) {
    console.warn("[pi-sdk-driver] removing the mark of a run failed:", error);
    return false;
  }
}

function readMark(file: string): RunMark | undefined {
  try {
    return markIn(readFileSync(openRunPath(file), "utf8"));
  } catch {
    return undefined;
  }
}

function markIn(text: string): RunMark | undefined {
  try {
    const mark: unknown = JSON.parse(text);
    return isRunMark(mark) ? mark : undefined;
  } catch {
    return undefined;
  }
}

/** One that is wrong in any part proves nothing, so then nothing in it is believed. */
function isRunMark(value: unknown): value is RunMark {
  if (typeof value !== "object" || value === null) return false;
  const mark = value as Readonly<Record<keyof RunMark, unknown>>;
  const { pid, began, waiting = [], ended = [], closed } = mark;
  return (
    // Others are no process numbers, and would look like a process that is gone.
    typeof pid === "number" &&
    pid > 0 &&
    (pid | 0) === pid &&
    [mark.machineId, mark.owner, mark.session, mark.leaf].every(isText) &&
    (began === undefined || isText(began)) &&
    isTextList(waiting) &&
    isTextList(ended) &&
    !waiting.some((id) => ended.includes(id)) &&
    (closed === undefined || closed === true)
  );
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isTextList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isText);
}

function markOf(file: string, self: LeaseIdentity): "ours" | "other" | "none" | "unreadable" {
  let text: string;
  try {
    text = readFileSync(openRunPath(file), "utf8");
  } catch (error) {
    return isMissingFileError(error) ? "none" : "unreadable";
  }
  return markIn(text)?.owner === self.token ? "ours" : "other";
}

/**
 * Whether this process may write or remove the thread's mark. Another copy of the app takes a
 * thread over from one that was not heard of for minutes. That one can wake up and go on, but the
 * mark is then the new owner's.
 */
function mayTouch(file: string, self: LeaseIdentity): boolean {
  const mark = markOf(file, self);
  if (mark === "ours") return true;
  const holder = leaseHeldBy(file, self);
  return holder === "us" || (holder === "nobody" && mark === "none");
}

/** The last entry that certainly is in the file. */
function updateLeaf(run: Run, thread: Pick<SessionManager, "getSessionFile" | "getLeafId">): void {
  if (!hasUnsavedEntries(thread)) run.leaf = thread.getLeafId() ?? undefined;
}

const ANOTHER_THREAD =
  "This chat cannot go on, because its file belongs to another chat now. The file was left as it is.";

/** Throws unless this process holds the thread, and its file is still that thread's. */
function checkOwner(file: string, sessionId: string, self: LeaseIdentity): void {
  const holder = leaseHeldBy(file, self);
  if (typeof holder === "object") throw new SessionLeasedError(file, holder, self);
  if (holder !== "us") {
    throw new Error("This chat cannot go on, because its lock was lost. Open it again.");
  }
  const handle = openSync(file, "r");
  try {
    const id = sessionIdIn(handle);
    // One without a readable start is refused by the reader, in its own words.
    if (id !== undefined && id !== sessionId) throw new Error(ANOTHER_THREAD);
  } finally {
    closeSync(handle);
  }
}

/** Safe to repeat after a crash at any point: it adds only what is not there yet. */
function addLostWords(thread: SessionManager, mark: RunMark): void {
  const branch = thread.getBranch();
  const last = branch.findIndex(({ id }) => id === mark.leaf);
  if (last < 0) return;
  const since = branch.slice(last + 1).filter((entry) => roleOf(entry) !== undefined);
  // Someone went on with the thread, so what came before is no longer open. Results are the run's own:
  // there was no room for the others.
  if (!since.every((entry) => isLostWords(entry) || isResult(entry))) return;

  const spoken = branch.filter((entry) => roleOf(entry) !== undefined);
  const lost = unansweredCalls(spoken);
  for (const call of lost) {
    const { text, details } = lostResult(call, mark);
    add(() =>
      thread.appendMessage({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text }],
        details,
        isError: true,
        timestamp: Date.now(),
      }),
    );
  }
  // A lost step already says it.
  if (lost.length === 0 && since.length === 0 && replyWasDue(spoken)) {
    const details: LostDetails = { unreported: true };
    add(() => thread.appendCustomMessageEntry(SENDER, cutAnswer(mark), true, details));
  }
}

/** What does not fit on the disk is kept in the open thread, and saved before its next entry. */
function add(words: () => void): void {
  try {
    words();
  } catch (error) {
    console.warn("[pi-sdk-driver] a thread is not up to date yet:", error);
  }
}

/**
 * Only the model's own last word ends an answer. After a failed request Pi was to try again. An
 * extension can add a note to a complete answer before the run ends.
 */
function replyWasDue(spoken: readonly SessionEntry[]): boolean {
  const last = spoken.filter(({ type }) => type !== "custom_message").at(-1);
  return last?.type === "message" && last.message.role === "assistant"
    ? last.message.stopReason === "error"
    : true;
}

/** Who speaks in an entry; undefined for one that is not part of the conversation. */
function roleOf(entry: SessionEntry): string | undefined {
  return sessionEntryToContextMessages(entry).find(({ role }) => role !== "system")?.role;
}

function isResult(entry: SessionEntry): boolean {
  return entry.type === "message" && entry.message.role === "toolResult";
}

function isLostWords(entry: SessionEntry): boolean {
  const details: unknown =
    entry.type === "custom_message"
      ? entry.details
      : entry.type === "message" && entry.message.role === "toolResult"
        ? entry.message.details
        : undefined;
  return typeof (details as Partial<LostDetails> | undefined)?.unreported === "boolean";
}

/** The calls of the newest reply that have no result yet, in the order the model made them. */
function unansweredCalls(spoken: readonly SessionEntry[]): readonly OpenCall[] {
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
    const calls = message.content.flatMap((part) => (part.type === "toolCall" ? [part] : []));
    return calls.flatMap(({ id, name }) => {
      if (answered.has(id)) return [];
      answered.add(id);
      return [{ id, name, ambiguous: calls.filter((call) => call.id === id).length > 1 }];
    });
  }
  return [];
}
