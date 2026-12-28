import { isDeepStrictEqual } from "node:util";
import type {
  ScreenCompanion,
  ScreenCompanionState,
  ScreenPermission,
} from "../../contracts/mahoraga";
import { createFreefallHost, freefallPython, type FreefallHost } from "./host";

const CHECK_INTERVAL_MS = 2_000;
const MODE_INTERVAL_MS = 5_000;
/** Freefall allows its own brain 25 seconds to start. */
const START_GRACE_MS = 40_000;

/**
 * Opens Freefall and keeps track of whether its screen tools would work. `freefall mcp` only
 * relays to the running Freefall app. Without one it captures the screen itself, under this app's
 * macOS permissions instead of Freefall's, so the tools are offered only while Freefall is
 * connected.
 */
export class FreefallCompanion implements ScreenCompanion {
  private current: ScreenCompanionState = { status: "stopped" };
  private readonly listeners = new Set<(state: ScreenCompanionState) => void>();
  private timer: NodeJS.Timeout | undefined;
  private watching = false;
  private launched = false;
  private seenRunning = false;
  private startingSince: number | undefined;
  private onlyPractises = false;
  private modeAskedAt: number | undefined;

  constructor(private readonly host: FreefallHost) {}

  state(): ScreenCompanionState {
    return this.current;
  }

  subscribe(listener: (state: ScreenCompanionState) => void): () => void {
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
   * Opens Freefall again after it was closed. One that is already open shows its setup, or the
   * window under its menu-bar icon, where the mode is picked. A ready one stays ready, so no chat
   * loses its screen tools meanwhile.
   */
  async open(): Promise<void> {
    const appPath = this.host.findApp();
    if (!appPath) return;
    this.launched = true;
    this.seenRunning = false;
    this.startingSince = undefined;
    if (this.current.status !== "ready") this.set({ status: "starting" });
    await this.host.launch(appPath);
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

  /** Whether Freefall last said it only shows what it would do, as its Demo model does. */
  practising(): boolean {
    return this.current.status === "ready" && this.onlyPractises;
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
    if (reply.kind === "value" && reply.mode !== undefined) {
      this.onlyPractises = reply.mode === "dry-run";
    }
  }

  async check(): Promise<void> {
    const next = await this.inspect();
    if (next.status !== "starting") this.startingSince = undefined;
    this.set(next);
  }

  private set(next: ScreenCompanionState): void {
    if (isDeepStrictEqual(next, this.current)) return;
    if (next.status !== "ready") {
      this.onlyPractises = false;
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

  private async inspect(): Promise<ScreenCompanionState> {
    const appPath = this.host.findApp();
    if (!appPath) return { status: "not-installed" };

    const brain = await this.host.ask("tasks");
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
      };
    }

    if (await this.host.isRunning(appPath)) {
      this.seenRunning = true;
      const missing = this.missingPermissions();
      if (missing.length > 0) return { status: "needs-permission", missing };
      return this.startingUntil(
        brain.kind === "error"
          ? `Freefall is open but not answering: ${brain.message}`
          : "Freefall is open but not connected. Finish its setup from its menu bar icon.",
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
    return this.startingUntil("Freefall did not open. Open it once from Applications.");
  }

  private missingPermissions(): ScreenPermission[] {
    const readiness = this.host.readReadiness();
    if (!readiness) return [];
    return [
      ...(readiness.screenRecording ? [] : (["screen-recording"] as const)),
      ...(readiness.accessibility ? [] : (["accessibility"] as const)),
    ];
  }

  private startingUntil(failure: string): ScreenCompanionState {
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
