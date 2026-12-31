import type { DesktopNotificationPermissionStatus } from "../../contracts/ipc";

const POLL_MS = 500;
/** For the whole wait, however slow each read of the status is. */
const WAIT_MS = 5_000;

export const isDecision = (status: DesktopNotificationPermissionStatus | undefined) =>
  status === "granted" || status === "denied";

/** What the question itself was answered. "seen": a look found the answer, and has reported it. */
export type RequestResult = DesktopNotificationPermissionStatus | "seen";

export interface MacOsNotifications {
  /**
   * Asks through the status helper. "unknown" when it did ask, and ended before the person answered.
   * Undefined when it could not be started, so nobody was asked.
   */
  readonly ask: () => Promise<DesktopNotificationPermissionStatus | undefined>;
  /** Connects the app itself to macOS's notification system. */
  readonly connect: () => void;
  /** One look at the status, which reports what it finds. */
  readonly look: () => Promise<DesktopNotificationPermissionStatus | undefined>;
  readonly pause: (ms: number) => Promise<void>;
  /** Aborted when the app closes. From then on nothing new begins. */
  readonly closing: AbortSignal;
}

/**
 * Shows macOS's own question. macOS refuses the helper without a word when it is not signed as part
 * of the app, as in a build without an Apple certificate. It asks by itself when the app connects.
 * Electron connects only once, so "asked" also says that asking again would show nothing.
 */
export async function requestFromMacOs(
  macOs: MacOsNotifications,
): Promise<RequestResult | undefined> {
  const answer = await macOs.ask();
  // The question is on the screen now. Asking in another way would show it twice.
  if (answer === "unknown") return "default";
  if (answer !== "default" || macOs.closing.aborted) return answer;
  macOs.connect();
  const over = macOs.pause(WAIT_MS).then(() => "over" as const);
  const end = () => {
    // Finds an answer given since the last look. Nobody waits for this one: it reports by itself.
    if (!macOs.closing.aborted) macOs.look().catch(() => undefined);
    return "asked" as const;
  };
  for (;;) {
    const paused = await Promise.race([over, macOs.pause(POLL_MS)]);
    if (paused === "over" || macOs.closing.aborted) return end();
    const status = await Promise.race([over, macOs.look().catch(() => undefined)]);
    if (status === "over") return end();
    // A status that cannot be read says nothing: the question may still be on the screen.
    if (isDecision(status)) return "seen";
  }
}
