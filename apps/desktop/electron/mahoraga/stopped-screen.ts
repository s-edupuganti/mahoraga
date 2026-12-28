import type { ScreenCompanionState } from "../../contracts/mahoraga";
import { SCREEN_SETUP_MODES } from "../../contracts/setup";
import type { FreefallCompanion } from "../freefall/companion";

/** Freefall gets 40 seconds to open before the companion calls it failed. */
const REOPEN_LIMIT_MS = 60_000;

/**
 * Remembers which step found Freefall stopped, so its row can offer to reopen Freefall.
 *
 * Someone stopped Freefall on purpose, so only the person may lift that: `reopen` is for their
 * click, and the agent's side is given only `found` and `working`.
 */
export class StoppedScreen {
  private stoppedAt: string | null = null;
  private reopening: Promise<boolean> | undefined;

  constructor(
    private readonly companion: Pick<
      FreefallCompanion,
      "state" | "subscribe" | "mode" | "refreshMode" | "use"
    >,
    private readonly onChange: (callId: string | null) => void,
  ) {
    // Freefall opens without the stop.
    companion.subscribe(({ status }) => {
      if (status !== "ready") this.set(null);
    });
  }

  callId(): string | null {
    return this.stoppedAt;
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
    if (this.stoppedAt === null) return this.companion.state().status === "ready";
    // The mode of now, not of the step: the person may have picked a safer one since.
    await this.companion.refreshMode({ force: true });
    const mode = SCREEN_SETUP_MODES.find((known) => known === this.companion.mode());
    if (mode === undefined) return false;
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
    if (callId === this.stoppedAt) return;
    this.stoppedAt = callId;
    this.onChange(callId);
  }
}
