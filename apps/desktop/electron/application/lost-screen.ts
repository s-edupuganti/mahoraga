import type { LostScreen } from "../../contracts/ipc";
import type { ScreenCompanion, ScreenCompanionState } from "../../contracts/mahoraga";

/**
 * Keeps what the window is told about a Freefall the agent cannot use. One that is closed counts
 * only when it was ready since Mahoraga opened, so never one that waits for its first mode.
 */
export function createLostScreen(
  companion: Pick<ScreenCompanion, "state" | "subscribe">,
  onChange: (lost: LostScreen | null) => void,
): { current(): LostScreen | null } {
  let current: LostScreen | null = null;
  let since: string | undefined;
  let wasReady = false;
  const read = (state: ScreenCompanionState): LostScreen | null => {
    const { status } = state;
    if (status === "ready" || status === "not-installed") {
      wasReady ||= status === "ready";
      since = undefined;
      return null;
    }
    since ??= new Date().toISOString();
    if (status === "needs-permission" && state.missing.length === 0) {
      return { status: "unproven", since };
    }
    return status === "stopped" && !wasReady ? null : { status, since };
  };
  current = read(companion.state());
  companion.subscribe((state) => {
    const next = read(state);
    if (next?.status === current?.status && next?.since === current?.since) return;
    current = next;
    onChange(next);
  });
  return { current: () => current };
}
