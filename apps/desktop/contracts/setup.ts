import type { ScreenCompanionState, ScreenPermission } from "./mahoraga";

/** What first-launch setup shows about Freefall. */
export interface ScreenSetup {
  readonly status: ScreenCompanionState["status"];
  /** Why, when the status is `failed`. */
  readonly message?: string;
  readonly allowed: Readonly<Record<ScreenPermission, boolean>>;
  /** Freefall is ready but only shows what it would do: it never clicks or types. */
  readonly practising: boolean;
}

export const SCREEN_PERMISSIONS: readonly ScreenPermission[] = [
  "screen-recording",
  "accessibility",
  "microphone",
];
