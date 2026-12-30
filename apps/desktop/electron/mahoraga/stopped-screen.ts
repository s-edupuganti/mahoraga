import type { ScreenCompanion, ScreenCompanionState } from "../../contracts/mahoraga";
import { SCREEN_SETUP_MODES, type ScreenSetupMode } from "../../contracts/setup";

type Ready = Extract<ScreenCompanionState, { status: "ready" }>;

interface ReopenCompanion extends ScreenCompanion {
  /** Return the current object unchanged until the connection changes, even on the same port. */
  state(): Exclude<ScreenCompanionState, Ready> | (Ready & { readonly port: number });
  mode(): string | undefined;
  refreshMode(options: { readonly force: true }): Promise<void>;
  use(mode: ScreenSetupMode): Promise<void>;
}

/** Freefall gets 40 seconds to open before the companion calls it failed. */
const REOPEN_LIMIT_MS = 60_000;

/**
 * Remembers which step found Freefall stopped, so its row can offer to reopen Freefall.
 *
 * Someone stopped Freefall on purpose, so only the person may lift that: `reopen` is for their
 * click, and the agent's side is given only `found` and `working`.
 */
export class StoppedScreen {
  private port: number | undefined;
  private stoppedAt: string | null = null;
  private visible: string | null = null;
  private reopening: Promise<boolean> | undefined;

  constructor(
    private readonly companion: ReopenCompanion,
    private readonly onChange: (callId: string | null) => void,
  ) {
    this.update();
    companion.subscribe(() => this.update());
  }

  callId(): string | null {
    return this.visible;
  }

  found(callId: string): void {
    this.set(callId);
  }

  /** Freefall took a step, so someone let it continue in its own window. */
  working(): void {
    this.set(null);
  }

  /** Whether Freefall is open again. False also when only setup can choose its mode. */
  reopen(): Promise<boolean> {
    this.reopening ??= this.restart().finally(() => {
      this.reopening = undefined;
    });
    return this.reopening;
  }

  private async restart(): Promise<boolean> {
    const state = this.companion.state();
    if (state.status !== "ready") return false;
    const step = this.stoppedAt;
    if (step === null) return true;
    // The mode of now, not of the step: the person may have picked a safer one since.
    await this.companion.refreshMode({ force: true });
    // The click belonged to this step and this connection, not a later stop or reconnect.
    if (step !== this.stoppedAt || state !== this.companion.state()) return false;
    const mode = SCREEN_SETUP_MODES.find((known) => known === this.companion.mode());
    if (mode === undefined) return false;
    this.set(null);
    await this.companion.use(mode);
    return this.isBack();
  }

  private isBack(): Promise<boolean> {
    return new Promise((resolve) => {
      let unsubscribe = () => {};
      const finish = (back: boolean) => {
        clearTimeout(timer);
        unsubscribe();
        resolve(back);
      };
      const timer = setTimeout(() => finish(false), REOPEN_LIMIT_MS);
      const settle = ({ status }: ScreenCompanionState) => {
        if (status === "ready") finish(true);
        // `use` has opened it by now, so "stopped" is no longer the old one closing.
        else if (status !== "starting") finish(false);
      };
      unsubscribe = this.companion.subscribe(settle);
      settle(this.companion.state());
    });
  }

  private set(callId: string | null): void {
    this.stoppedAt = callId;
    this.update();
  }

  /** A connection can come back while input remains paused. Hide the button until then. */
  private update(): void {
    const state = this.companion.state();
    if (state.status === "ready") {
      if (state.port !== this.port) this.stoppedAt = null;
      this.port = state.port;
    }
    const visible = state.status === "ready" ? this.stoppedAt : null;
    if (visible === this.visible) return;
    this.visible = visible;
    this.onChange(visible);
  }
}
