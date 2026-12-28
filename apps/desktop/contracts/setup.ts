import type { ScreenCompanionState, ScreenPermission } from "./mahoraga";

/** What first-launch setup shows about Freefall. */
export interface ScreenSetup {
  readonly status: ScreenCompanionState["status"];
  /** Why, when the status is `failed`. */
  readonly message?: string;
  readonly allowed: Readonly<Record<ScreenPermission, boolean>>;
  /** The mode a ready Freefall last gave, in its own word: `drive`, `background`, `guide` or `dry-run`. */
  readonly mode?: string;
  /** Freefall was never set up. It stays closed until the person picks a mode here. */
  readonly needsChoice: boolean;
  /** How much of Freefall is downloaded, from 0 to 100, while setup installs it. */
  readonly installing?: number;
  /** The installed version, when it is older than the one Mahoraga is made for. */
  readonly outdated?: string;
}

/** The Freefall release setup installs. Its file and checksum are in `electron/freefall/install.ts`. */
export const FREEFALL_VERSION = "0.3.2";

/** The modes setup can put Freefall in. */
export const SCREEN_SETUP_MODES = ["drive", "background"] as const;
export type ScreenSetupMode = (typeof SCREEN_SETUP_MODES)[number];

export const SCREEN_PERMISSIONS: readonly ScreenPermission[] = [
  "screen-recording",
  "accessibility",
  "microphone",
];
