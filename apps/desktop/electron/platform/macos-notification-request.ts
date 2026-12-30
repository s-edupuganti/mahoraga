import type { DesktopNotificationPermissionStatus } from "../../contracts/ipc";

const POLL_MS = 500;
const POLLS = 10;

export interface MacOsNotifications {
  /** Asks through the status helper; undefined when there is none. */
  readonly ask: () => Promise<DesktopNotificationPermissionStatus | undefined>;
  /** Connects the app itself to macOS's notification system. */
  readonly connect: () => void;
  readonly status: () => Promise<DesktopNotificationPermissionStatus | undefined>;
  readonly pause: (ms: number) => Promise<void>;
}

/**
 * Shows macOS's own question. macOS refuses the helper without a word when it is not signed as part
 * of the app, as in a build without an Apple certificate. It asks by itself when the app connects.
 */
export async function requestFromMacOs(
  macOs: MacOsNotifications,
): Promise<DesktopNotificationPermissionStatus | undefined> {
  const answer = await macOs.ask();
  if (answer !== "default") return answer;
  macOs.connect();
  for (let poll = 0; poll < POLLS; poll += 1) {
    await macOs.pause(POLL_MS);
    const status = await macOs.status();
    // A status that cannot be read says nothing: the question may still be on the screen.
    if (status === "granted" || status === "denied") return status;
  }
  return "default";
}
