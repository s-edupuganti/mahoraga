import { isDeepStrictEqual } from "node:util";
import type {
  ScreenCompanion,
  ScreenCompanionState,
  ScreenPermission,
} from "../../contracts/mahoraga";
import type { ScreenSetupMode } from "../../contracts/setup";
import {
  createFreefallHost,
  freefallPython,
  type BrainReply,
  type FreefallHost,
  type FreefallReadiness,
} from "./host";

const CHECK_INTERVAL_MS = 2_000;
const MODE_INTERVAL_MS = 15_000;
const RUNS_TASKS_TTL_MS = 20_000;
/** Freefall can be in the middle of writing about its permissions. Silence counts only after this. */
const UNSAID_MS = 2_000;
/** Freefall allows its own brain 25 seconds to start. */
const START_GRACE_MS = 40_000;
/** The next check after a missed answer comes this soon, so nobody is left guessing for long. */
const RECHECK_MS = 250;
/** Good answers a Freefall owes after a missed one, about a minute of them, before one is let pass. */
const ANSWERS_OWED = 30;

/** How long the Freefall at one address has said nothing about its permissions. */
interface Silence {
  readonly since: number;
  readonly port: number;
  readonly replaced?: () => boolean;
}

/** A picture, and what Freefall had written before and after it was taken. */
interface Sighting {
  readonly reply: BrainReply;
  readonly port: number;
  readonly picture: number;
  readonly written: FreefallReadiness | undefined;
  /**
   * Newer than what is written. Freefall holds its pictures back without Accessibility, so a new one
   * needs both permissions. It says nothing about what Freefall may do in a certain app.
   */
  readonly proves: boolean;
}

/** What one check or look found. It counts only once its result is accepted. */
interface PendingProbe {
  readonly checksAtStart: number;
  /** Last mode look when the first newer applied check began. */
  through?: number;
  /** Only a tasks answer that survives the final check proves setup. */
  answered?: boolean;
  sighting?: Sighting;
  /** Neither Freefall's writing nor a picture said anything about its permissions. */
  silence?: Silence;
  /** A retired listener cannot prove readiness or failure. */
  replaced?: () => boolean;
  /** Freefall took the question, and no whole answer came. */
  missed?: boolean;
}

/**
 * The state, and for a ready Freefall the port its screen tools have to use.
 *
 * `missedOn` is the port of a Freefall that was ready until its last answer did not come. It is not
 * ready: nobody may start anything on it, or take a permission or a mode from it. Only tools that
 * already work there may stay until the next answer.
 */
export type FreefallState =
  | Exclude<ScreenCompanionState, { readonly status: "ready" | "starting" }>
  | { readonly status: "starting"; readonly missedOn?: number }
  | (Extract<ScreenCompanionState, { readonly status: "ready" }> & { readonly port: number });

/**
 * Opens Freefall and keeps track of whether its screen tools would work. `freefall mcp` only
 * relays to the running Freefall app. Without one it captures the screen itself, under this app's
 * macOS permissions instead of Freefall's, so the tools are offered only while Freefall is
 * connected.
 */
export class FreefallCompanion implements ScreenCompanion {
  private current: FreefallState = { status: "stopped" };
  private readyReplaced: (() => boolean) | undefined;
  /** Stands for the Freefall that is ready, also while one answer of it is missing. */
  private identity: object | undefined;
  /** The copy of Freefall that became ready. */
  private readyCopy: string | undefined;
  private answersOwed = 0;
  private readonly listeners = new Set<(state: FreefallState) => void>();
  private timer: NodeJS.Timeout | undefined;
  private watching = false;
  private checking = 0;
  private startDelays: number[] = [];
  private launched = false;
  private seenRunning = false;
  private startup: { since: number; launchedHere: boolean } | undefined;
  private choicesMade: boolean | undefined;
  private lastMode: { value: string; look: number; reply: BrainReply } | undefined;
  private modeAskedAt: number | undefined;
  /** A surviving newer look still owns its interval when the old cache is discarded. */
  private modePendingAt: number | undefined;
  /** Goes up with each look for the mode, and when the mode is forgotten: only the newest counts. */
  private modeLook = 0;
  private tasksAsked: { readonly at: number; readonly answer: Promise<boolean> } | undefined;
  private checksStarted = 0;
  /** Ignore checks through this number once a result is applied or Freefall restarts. */
  private checkedThrough = 0;
  private readonly pending = new Set<PendingProbe>();
  /** Above zero while Freefall is being closed and opened again, when it is not really stopped. */
  private restarting = 0;
  /** The last picture that came. Only a newer one of the same Freefall shows something. */
  private lastSeen: Sighting | undefined;
  /** A picture proved the permissions of the Freefall that is ready now. */
  private pictured = false;
  /** What Freefall had written before a picture proved it wrong: only old, until it writes again. */
  private outdated: FreefallReadiness | undefined;
  private silence: Silence | undefined;

  constructor(private readonly host: FreefallHost) {}

  state(): FreefallState {
    return this.current;
  }

  /**
   * Stands for the Freefall that is ready, or was until its last answer did not come. Any other one
   * has another object, also on the same port.
   */
  readyIdentity(): object | undefined {
    return this.identity;
  }

  /**
   * Whether that very Freefall is ready, once an answer that is missing has come. One that is gone
   * never comes back, so only the same one is waited for. Its socket and secret are looked at last,
   * so one in its place is not taken for it before a check notices.
   */
  async isStillThere(identity: object, waitMs: number, end?: AbortSignal): Promise<boolean> {
    const isSame = () => this.identity === identity && !this.readyReplaced?.();
    if (missedOn(this.current) !== undefined && isSame() && waitMs > 0 && !end?.aborted) {
      await new Promise<void>((done) => {
        const finish = () => {
          clearTimeout(limit);
          unsubscribe();
          end?.removeEventListener("abort", finish);
          done();
        };
        const limit = setTimeout(finish, waitMs);
        const unsubscribe = this.subscribe(finish);
        end?.addEventListener("abort", finish);
      });
    }
    return this.current.status === "ready" && isSame();
  }

  subscribe(listener: (state: FreefallState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.watching) return;
    this.watching = true;
    this.watch();
  }

  /** Stops watching. Freefall stays open: it is the user's app too. */
  stop(): void {
    this.watching = false;
    this.checkedThrough = this.checksStarted;
    clearTimeout(this.timer);
  }

  /**
   * Opens Freefall again after it was closed. One that is open but failed to connect is closed
   * first: it does not always try again by itself. Only for the person's own click.
   */
  open(): Promise<void> {
    return this.whileRestarting(() => this.reopen());
  }

  private async reopen(): Promise<void> {
    const appPath = this.host.findApp();
    if (!appPath) return;
    this.launched = true;
    if (this.current.status === "failed" && (await this.host.isRunning(appPath))) {
      this.set({ status: "starting" });
      await this.host.quit(appPath);
    }
    this.seenRunning = false;
    this.startup = undefined;
    this.set({ status: "starting" });
    await this.host.launch(appPath);
    this.launchedNow();
  }

  private launchedNow(): void {
    this.startup = { since: this.host.now(), launchedHere: true };
    // Four extra checks before the usual two-second interval. Each waits for the last to finish.
    this.startDelays = [125, 125, 250, 500, 1_000];
  }

  /** The version of the installed Freefall. */
  version(): string | undefined {
    const appPath = this.host.findApp();
    return appPath ? this.host.version(appPath) : undefined;
  }

  /** Whether Freefall waits, closed, for its first mode. */
  needsChoice(): boolean {
    return this.choicesMade === false;
  }

  /** Puts Freefall in a mode the person agreed to. It reads its settings only when it opens. */
  use(mode: ScreenSetupMode): Promise<void> {
    return this.whileRestarting(async () => {
      this.tasksAsked = undefined;
      const appPath = this.host.findApp();
      if (!appPath) return;
      this.launched = true;
      // Retire the old mode even if Freefall just went away and saving the new mode fails.
      this.set({ status: "starting" });
      if (await this.host.isRunning(appPath)) await this.host.quit(appPath);
      await this.host.choices.save(mode);
      this.choicesMade = true;
      await this.reopen();
    });
  }

  private async whileRestarting(restart: () => Promise<void>): Promise<void> {
    clearTimeout(this.timer);
    this.startDelays = [];
    this.restarting += 1;
    this.checkedThrough = this.checksStarted;
    this.silence = undefined;
    try {
      await restart();
    } finally {
      this.restarting -= 1;
      this.schedule();
    }
  }

  allowed(): Readonly<Record<ScreenPermission, boolean>> {
    const readiness = this.host.readReadiness();
    // Ready proves the first two, though Freefall's file may be old.
    const ready = this.current.status === "ready";
    return {
      "screen-recording": ready || readiness?.screenRecording === true,
      accessibility: ready || readiness?.accessibility === true,
      microphone: readiness?.microphone === true,
    };
  }

  /**
   * Whether this connection has a local model for whole tasks. Asked around every
   * message, so the answer is kept for a short while on the same connection.
   */
  async runsTasks(): Promise<boolean> {
    const connection = this.current;
    // Its tools can still be offered, but nobody knows now what it can do.
    if (missedOn(connection) !== undefined) return false;
    if (connection.status !== "ready") return true;
    const now = this.host.now();
    if (!this.tasksAsked || now - this.tasksAsked.at >= RUNS_TASKS_TTL_MS) {
      const asked = { at: now, answer: this.host.choices.runsTasks() };
      this.tasksAsked = asked;
      asked.answer.catch(() => {
        if (this.tasksAsked === asked) this.tasksAsked = undefined;
      });
    }
    // The listener can disappear before the next check, even on a cache hit.
    return (await this.tasksAsked.answer) && this.current === connection && !this.readyReplaced?.();
  }

  private retireChangedMode(): void {
    if (this.lastMode && this.host.replacedSince?.(this.lastMode.reply))
      this.forgetMode(this.lastMode.look);
  }

  /**
   * The mode Freefall last said it is in. None after two looks in a row that did not confirm it, and
   * while it is being closed and opened again.
   */
  mode(): string | undefined {
    this.retireChangedMode();
    return this.current.status === "ready" && this.restarting === 0
      ? this.lastMode?.value
      : undefined;
  }

  /**
   * Asks Freefall for its mode, at most every 15 seconds unless forced. Freefall takes a picture to
   * answer, so this is for while someone is looking at the answer, not for the regular check. A
   * forced look is for acting on the answer, so the old mode is gone even when the look fails, and
   * nothing waits for its picture.
   */
  async refreshMode(options?: { readonly force?: boolean }): Promise<void> {
    this.retireReplacedReady();
    if (this.current.status !== "ready") return;
    const now = this.host.now();
    const state = this.current;
    const { port } = state;
    this.retireChangedMode();
    const askedAt = this.modePendingAt ?? this.modeAskedAt;
    if (options?.force) this.forgetMode();
    else if (askedAt !== undefined && now - askedAt < MODE_INTERVAL_MS) return;
    this.modeAskedAt = now;
    this.modePendingAt = now;
    const look = ++this.modeLook;
    const probe = this.beginProbe();
    const written = this.host.readReadiness();
    let reply: BrainReply;
    try {
      reply = await this.host.ask("observe", { modeOnly: options?.force === true });
      if (this.host.replacedSince?.(reply)) reply = { kind: "replaced" };
    } finally {
      this.pending.delete(probe);
      if (look === this.modeLook) this.modePendingAt = undefined;
      this.retireReplacedReady();
    }
    // Whatever becomes of the mode, its picture counts for the connection it was taken on.
    this.keepSighting(this.sighting(reply, port, written));
    if (look !== this.modeLook || (reply.kind === "replaced" && probe.through !== undefined)) {
      // A newer mode read supersedes this look even before the next readiness check.
      if (reply.kind === "replaced") this.dropOldMode(state, look);
      return;
    }
    if (reply.kind === "replaced") {
      // A check that started before this discovery cannot restore Ready.
      this.checkedThrough = this.checksStarted;
      return this.set(this.replacementState());
    }
    if (reply.kind === "error") return this.missMode(look);
    // The Freefall that gave the old mode is gone, or another one answered.
    if (reply.kind !== "value" || reply.port !== port) this.forgetMode();
    else if (reply.mode === undefined) this.missMode(look);
    else {
      this.lastMode = { value: reply.mode, look, reply };
      this.modeAskedAt = now;
    }
  }

  /**
   * Freefall can be busy once, so one look without a mode changes nothing. After two in a row
   * nothing confirms the old mode. The next look is still not due before its 15 seconds.
   */
  private missMode(look: number): void {
    if (this.lastMode && look - this.lastMode.look > 1) this.lastMode = undefined;
  }

  /** A late answer can retire Ready only if its current listener is itself gone. */
  private retireReplacedReady(): void {
    if (!this.readyReplaced?.()) return;
    this.checkedThrough = this.checksStarted;
    this.set(this.replacementState());
  }

  private beginProbe(): PendingProbe {
    const probe = { checksAtStart: this.checksStarted };
    this.pending.add(probe);
    return probe;
  }

  private dropOldMode(state: FreefallState, look: number, through = look): void {
    if (state === this.current) return this.forgetMode(through);
    // A state transition retired every earlier look. Preserve newer evidence
    // unless the host independently sees that its endpoint has also changed.
    if (this.lastMode) this.forgetMode(look);
  }

  private forgetMode(through = this.modeLook): void {
    // A newer look may have failed, leaving an older cached answer. Retire
    // that answer without cancelling a newer look or erasing its result.
    if (through === this.modeLook) {
      this.modeLook += 1;
      this.modePendingAt = undefined;
    } else if (this.lastMode && this.lastMode.look > through) {
      // The endpoint may have changed *after* even the newer check.
      if (!this.host.replacedSince?.(this.lastMode.reply)) return;
    }
    this.lastMode = undefined;
    this.modeAskedAt = undefined;
  }

  async check(): Promise<void> {
    if (this.restarting > 0) return;
    clearTimeout(this.timer);
    this.checking += 1;
    const check = ++this.checksStarted;
    const probe = this.beginProbe();
    try {
      const look = this.modeLook;
      const outdated = () => check <= this.checkedThrough;
      let next = await this.inspect(outdated, probe);
      if (!next || outdated()) return;
      // Check the previous listener before the final validation of the new answer.
      const reconnected = next.status === "ready" && this.readyReplaced?.();
      if (probe.replaced?.()) next = this.replacementState();
      else if (probe.answered) this.choicesMade = true;
      const waitedFor = missedOn(this.current);
      if (next.status === "ready") {
        this.answersOwed = Math.max(0, this.answersOwed - 1);
        const back = !reconnected && next.port === waitedFor && this.copy() === this.readyCopy;
        if (waitedFor !== undefined && !back) {
          // Another one answers. End what the old one had before anything starts on this one.
          next = { status: "starting" };
          this.startDelays = [RECHECK_MS];
        }
      } else if (probe.missed && this.current.status === "ready") {
        this.answersOwed = ANSWERS_OWED;
        if (missedOn(next) !== undefined) this.startDelays = [RECHECK_MS];
      }
      // Starting a later check must not starve a slow one. Only a completed check supersedes
      // earlier ones, even if its result agrees with the state we are already showing.
      this.checkedThrough = check;
      // Only the first superseding check sets each pending probe's boundary.
      // Later checks must not carry it past a new mode read.
      for (const older of this.pending) {
        if (older.checksAtStart < check) older.through ??= look;
      }
      if (next.status !== "starting") {
        this.startup = undefined;
        this.startDelays = [];
      }
      this.set(next, probe.replaced, reconnected);
      this.keepSighting(probe.sighting);
      this.silence = probe.silence;
    } finally {
      this.pending.delete(probe);
      this.checking -= 1;
      if (check !== this.checkedThrough) this.retireReplacedReady();
      this.schedule();
    }
  }

  private set(next: FreefallState, replaced?: () => boolean, reconnected = false): void {
    // Whether the one that missed an answer is still there decides what happens next.
    if (missedOn(next) === undefined)
      this.readyReplaced = next.status === "ready" ? replaced : undefined;
    const same = isDeepStrictEqual(next, this.current);
    if (same && !reconnected) return;
    if (next.status === "ready") this.readyCopy = this.copy();
    // `check` lets only the very same Freefall come back from a missed answer.
    const waited = missedOn(next) ?? (next.status === "ready" ? missedOn(this.current) : undefined);
    if (waited === undefined) this.identity = next.status === "ready" ? next : undefined;
    this.tasksAsked = undefined;
    this.forgetMode();
    this.pictured = false;
    // Reopen binds to this object, even if subscribers see the same port and status.
    this.current = next;
    if (same) return;
    for (const listener of [...this.listeners]) listener(next);
  }

  private watch(): void {
    if (!this.watching || this.checking > 0 || this.restarting > 0) return;
    this.check().catch((error: unknown) =>
      console.error("[freefall] checking Freefall failed", error),
    );
  }

  /** A restart and a check can finish in either order. Only the last one arms the watch. */
  private schedule(): void {
    if (!this.watching || this.checking > 0 || this.restarting > 0) return;
    this.timer = setTimeout(() => this.watch(), this.startDelays.shift() ?? CHECK_INTERVAL_MS);
  }

  /** A stale check can disqualify an old mode, but cannot publish readiness. */
  private async inspect(
    outdated: () => boolean,
    probe: PendingProbe,
  ): Promise<FreefallState | undefined> {
    const appPath = this.host.findApp();
    if (!appPath) return { status: "not-installed" };

    const state = this.current;
    const look = this.modeLook;
    const replaced = () => {
      probe.replaced = undefined;
      this.dropOldMode(state, look, probe.through);
      return outdated() ? undefined : this.replacementState();
    };
    const brain = await this.host.ask("tasks");
    let frame: BrainReply | undefined;
    probe.replaced = () =>
      !!this.host.replacedSince?.(brain) || (!!frame && !!this.host.replacedSince?.(frame));
    if (brain.kind === "replaced" || probe.replaced()) return replaced();
    if (outdated()) return undefined;
    probe.missed = this.host.missedAt?.(brain) !== undefined;
    if (brain.kind === "value") {
      // During startup the listener can still belong to the previous copy.
      // Wait for any required frame check before counting it as running.
      let written = this.host.readReadiness();
      const missing = () => (written === this.outdated ? [] : notAllowed(written));
      const sure = () =>
        written === undefined || written === this.outdated
          ? this.pictured && this.isReadyOn(brain.port)
          : missing().length === 0;
      const settled = sure();
      if (probe.replaced()) return replaced();
      if (settled || this.current.status !== "starting") this.seenRunning = true;
      // Freefall writes about its permissions only when it opens or gets a request, so one granted
      // since then shows first as a screen it can read. A picture also settles what cannot be read.
      if (!settled) {
        frame = await this.host.ask("observe");
        if (frame.kind === "replaced" || probe.replaced()) return replaced();
        if (outdated()) return undefined;
        this.seenRunning = true;
        probe.sighting = this.sighting(frame, brain.port, written);
        written = this.host.readReadiness();
      }
      probe.answered = true;
      if (frame && !probe.sighting?.proves && !sure()) {
        // Asked again, as another look can have brought a picture while this one was waiting.
        const lacks = missing();
        if (lacks.length > 0) return { status: "needs-permission", missing: lacks };
        return this.unproven(brain.port, probe);
      }
      return {
        status: "ready",
        mcp: { command: freefallPython(appPath), args: ["-m", "freefall", "mcp"] },
        port: brain.port,
      };
    }

    // An unanswered first choice would open Freefall's own welcome.
    if (!this.choicesMade) {
      const made = await this.host.choices.made();
      if (probe.replaced()) return replaced();
      if (outdated()) return undefined;
      this.choicesMade ||= made;
      if (!this.choicesMade) return { status: "stopped" };
    }
    const running = await this.host.isRunning(appPath);
    if (probe.replaced()) return replaced();
    if (outdated()) return undefined;
    if (running) {
      this.seenRunning = true;
      const missing = this.missingPermissions();
      if (missing.length > 0) return { status: "needs-permission", missing };
      const state = this.startingUntil(
        brain.kind === "error"
          ? `Freefall is open but not answering: ${brain.message}`
          : "Freefall is open but not connected. Restart it to use the screen.",
      );
      const port = this.letsPass(brain);
      return state.status === "starting" && port !== undefined
        ? { status: "starting", missedOn: port }
        : state;
    }

    if (this.seenRunning) return { status: "stopped" };
    if (!this.launched) {
      this.launched = true;
      try {
        await this.host.launch(appPath);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { status: "failed", message: `Freefall could not be opened: ${reason}` };
      }
      if (outdated()) return undefined;
      // Our own successful launch may itself replace that listener.
      probe.replaced = undefined;
      this.launchedNow();
    }
    return this.startingUntil("Freefall did not open. Try to start it again.");
  }

  private replacementState(): FreefallState {
    // Opening a new copy can itself replace the old listener. Keep the quick
    // startup checks and the original deadline without launching again.
    if (this.current.status === "starting" && this.startup) {
      // Only our own launch has a grace period across a process gap. Forgetting an
      // externally opened process here could trigger a second, automatic launch.
      if (this.startup.launchedHere) this.seenRunning = false;
      return this.startingUntil("Freefall did not open. Try to start it again.");
    }
    // An endpoint just disappeared. Do not start another app automatically,
    // or use the old mode or frame to override current missing permissions.
    this.seenRunning = true;
    const missing = this.missingPermissions();
    if (missing.length) return { status: "needs-permission", missing };
    // Losing the listener does not prove the app closed. Keep the failure
    // so Reopen still checks for a running app and quits it first.
    return this.current.status === "failed" ? this.current : { status: "stopped" };
  }

  /** What Freefall last said is missing. Its silence is no proof that nothing is. */
  private missingPermissions(): ScreenPermission[] {
    const written = this.host.readReadiness();
    return written === this.outdated ? [] : notAllowed(written);
  }

  private isReadyOn(port: number): boolean {
    return this.current.status === "ready" && this.current.port === port && !this.readyReplaced?.();
  }

  /**
   * What a look at the Freefall on this port brought, or `undefined` when that was no picture. A
   * picture can be older than what is written, as Freefall may show the same one again. So it shows
   * something only if this Freefall had shown an earlier one since it wrote that.
   */
  private sighting(
    reply: BrainReply,
    port: number,
    written: FreefallReadiness | undefined,
  ): Sighting | undefined {
    if (reply.kind !== "value" || reply.port !== port || reply.picture === undefined) return;
    if (this.host.readReadiness() !== written) return;
    const { picture } = reply;
    const last = this.lastSeen;
    const proves =
      last?.port === port &&
      last.written === written &&
      last.picture < picture &&
      !this.host.replacedSince?.(last.reply);
    return { reply, port, picture, written, proves };
  }

  /** Once its result is accepted, a picture counts for the Freefall that is ready now. */
  private keepSighting(seen: Sighting | undefined): void {
    if (!seen) return;
    this.lastSeen = seen;
    if (!seen.proves || !this.isReadyOn(seen.port)) return;
    this.pictured = true;
    if (notAllowed(seen.written).length > 0) this.outdated = seen.written;
  }

  /** Nothing current is written, and no picture came. What was known stands in for one check. */
  private unproven(port: number, probe: PendingProbe): FreefallState {
    const now = this.host.now();
    const before = this.silence;
    probe.silence =
      before?.port === port && !before.replaced?.()
        ? before
        : { since: now, port, replaced: probe.replaced };
    const silent = now - probe.silence.since;
    if (silent >= 0 && silent < UNSAID_MS) {
      const known = this.isReadyOn(port) || this.current.status === "needs-permission";
      return known ? this.current : { status: "starting" };
    }
    // Freefall needs its permissions to go on, but nobody can say that one is missing.
    return { status: "needs-permission", missing: [] };
  }

  private startingUntil(failure: string): FreefallState {
    this.startup ??= { since: this.host.now(), launchedHere: false };
    // A failure keeps its answer until something changes, instead of starting over.
    if (
      this.current.status === "failed" ||
      this.host.now() - this.startup.since >= START_GRACE_MS
    ) {
      return { status: "failed", message: failure };
    }
    return { status: "starting" };
  }

  /** Which copy of Freefall is installed now. */
  private copy(): string | undefined {
    const appPath = this.host.findApp();
    return appPath && `${appPath} ${this.host.version(appPath)}`;
  }

  /** The port, for one missed answer of the very Freefall that was ready and missed none lately. */
  private letsPass(brain: BrainReply): number | undefined {
    const port = this.host.missedAt?.(brain);
    const pass =
      this.current.status === "ready" &&
      this.current.port === port &&
      this.answersOwed === 0 &&
      this.copy() === this.readyCopy &&
      !this.readyReplaced?.();
    return pass ? port : undefined;
  }
}

export function missedOn(state: FreefallState): number | undefined {
  return state.status === "starting" ? state.missedOn : undefined;
}

/** The permissions Freefall wrote it does not have, of the two that it needs for the screen. */
function notAllowed(written: FreefallReadiness | undefined): ScreenPermission[] {
  if (!written) return [];
  return [
    ...(written.screenRecording ? [] : (["screen-recording"] as const)),
    ...(written.accessibility ? [] : (["accessibility"] as const)),
  ];
}

/**
 * The companion for this launch. Automated runs leave the Mac's real Freefall alone unless
 * MAHORAGA_FREEFALL_APP names the one to use.
 */
export function createFreefallCompanion(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly automated: boolean;
}): FreefallCompanion {
  const appPath = options.env.MAHORAGA_FREEFALL_APP;
  const host = createFreefallHost(appPath ? { appPath } : {});
  return new FreefallCompanion(
    options.automated && !appPath ? { ...host, findApp: () => undefined } : host,
  );
}
