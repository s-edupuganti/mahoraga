import { isDeepStrictEqual } from "node:util";
import type {
  ScreenCompanion,
  ScreenCompanionState,
  ScreenPermission,
} from "../../contracts/mahoraga";
import type { ScreenSetupMode } from "../../contracts/setup";
import { createFreefallHost, freefallPython, type FreefallHost } from "./host";

const CHECK_INTERVAL_MS = 2_000;
const MODE_INTERVAL_MS = 5_000;
/** Freefall allows its own brain 25 seconds to start. */
const START_GRACE_MS = 40_000;

/** The state, and for a ready Freefall the port its screen tools have to use. */
export type FreefallState =
  | Exclude<ScreenCompanionState, { readonly status: "ready" }>
  | (Extract<ScreenCompanionState, { readonly status: "ready" }> & { readonly port: number });

/**
 * Opens Freefall and keeps track of whether its screen tools would work. `freefall mcp` only
 * relays to the running Freefall app. Without one it captures the screen itself, under this app's
 * macOS permissions instead of Freefall's, so the tools are offered only while Freefall is
 * connected.
 */
export class FreefallCompanion implements ScreenCompanion {
  private current: FreefallState = { status: "stopped" };
  private readonly listeners = new Set<(state: FreefallState) => void>();
  private timer: NodeJS.Timeout | undefined;
  private watching = false;
  private launched = false;
  private seenRunning = false;
  private startingSince: number | undefined;
  private choicesMade: boolean | undefined;
  private lastMode: string | undefined;
  private modeAskedAt: number | undefined;

  constructor(private readonly host: FreefallHost) {}

  state(): FreefallState {
    return this.current;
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
    clearTimeout(this.timer);
  }

  /**
   * Opens Freefall again after it was closed. One that is open but failed to connect is closed
   * first: it does not always try again by itself. Only for the person's own click.
   */
  async open(): Promise<void> {
    const appPath = this.host.findApp();
    if (!appPath) return;
    this.launched = true;
    if (this.current.status === "failed" && (await this.host.isRunning(appPath))) {
      this.set({ status: "starting" });
      await this.host.quit(appPath);
    }
    this.seenRunning = false;
    this.startingSince = undefined;
    this.set({ status: "starting" });
    await this.host.launch(appPath);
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
  async use(mode: ScreenSetupMode): Promise<void> {
    const appPath = this.host.findApp();
    if (!appPath) return;
    this.launched = true;
    if (await this.host.isRunning(appPath)) await this.host.quit(appPath);
    await this.host.choices.save(mode);
    this.choicesMade = true;
    await this.open();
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

  /** Whether a ready Freefall can do whole tasks; false only when its local model is missing. */
  async runsTasks(): Promise<boolean> {
    return this.current.status !== "ready" || this.host.choices.runsTasks();
  }

  /** The mode Freefall last said it is in. */
  mode(): string | undefined {
    return this.current.status === "ready" ? this.lastMode : undefined;
  }

  /**
   * Asks Freefall for its mode, at most every few seconds. Freefall takes a picture to answer, so
   * this is for while someone is looking at the answer, not for the regular check.
   */
  async refreshMode(): Promise<void> {
    const now = this.host.now();
    if (this.current.status !== "ready") return;
    if (this.modeAskedAt !== undefined && now - this.modeAskedAt < MODE_INTERVAL_MS) return;
    this.modeAskedAt = now;
    const reply = await this.host.ask("observe");
    if (reply.kind === "value" && reply.mode !== undefined) this.lastMode = reply.mode;
  }

  async check(): Promise<void> {
    const next = await this.inspect();
    if (next.status !== "starting") this.startingSince = undefined;
    this.set(next);
  }

  private set(next: FreefallState): void {
    if (isDeepStrictEqual(next, this.current)) return;
    if (next.status !== "ready") {
      this.lastMode = undefined;
      this.modeAskedAt = undefined;
    }
    this.current = next;
    for (const listener of [...this.listeners]) listener(next);
  }

  private watch(): void {
    this.check()
      .finally(() => {
        if (this.watching) this.timer = setTimeout(() => this.watch(), CHECK_INTERVAL_MS);
      })
      .catch((error: unknown) => console.error("[freefall] checking Freefall failed", error));
  }

  private async inspect(): Promise<FreefallState> {
    const appPath = this.host.findApp();
    if (!appPath) return { status: "not-installed" };

    const brain = await this.host.ask("tasks");
    // One that answers is set up. Another would open with its own welcome, so it is not opened.
    if (brain.kind === "value") this.choicesMade = true;
    else if (!this.choicesMade) this.choicesMade = await this.host.choices.made();
    if (!this.choicesMade) return { status: "stopped" };

    if (brain.kind === "value") {
      this.seenRunning = true;
      const missing = this.missingPermissions();
      // Freefall rewrites its file only when it opens or gets a request, so a permission granted
      // since then shows first as a screen it can read.
      if (missing.length > 0 && (await this.host.ask("observe")).kind !== "value") {
        return { status: "needs-permission", missing };
      }
      return {
        status: "ready",
        mcp: { command: freefallPython(appPath), args: ["-m", "freefall", "mcp"] },
        port: brain.port,
      };
    }

    if (await this.host.isRunning(appPath)) {
      this.seenRunning = true;
      const missing = this.missingPermissions();
      if (missing.length > 0) return { status: "needs-permission", missing };
      return this.startingUntil(
        brain.kind === "error"
          ? `Freefall is open but not answering: ${brain.message}`
          : "Freefall is open but not connected. Restart it to use the screen.",
      );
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
    }
    return this.startingUntil("Freefall did not open. Try to start it again.");
  }

  private missingPermissions(): ScreenPermission[] {
    const readiness = this.host.readReadiness();
    if (!readiness) return [];
    return [
      ...(readiness.screenRecording ? [] : (["screen-recording"] as const)),
      ...(readiness.accessibility ? [] : (["accessibility"] as const)),
    ];
  }

  private startingUntil(failure: string): FreefallState {
    this.startingSince ??= this.host.now();
    // A failure keeps its answer until something changes, instead of starting over.
    if (
      this.current.status === "failed" ||
      this.host.now() - this.startingSince >= START_GRACE_MS
    ) {
      return { status: "failed", message: failure };
    }
    return { status: "starting" };
  }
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
