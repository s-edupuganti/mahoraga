import type { ScreenCompanionState, ScreenPermission } from "./mahoraga";

/** What first-launch setup shows about Freefall. */
export interface ScreenSetup {
  readonly status: ScreenCompanionState["status"];
  /** Why, when the status is `failed`. */
  readonly message?: string;
  readonly allowed: Readonly<Record<ScreenPermission, boolean>>;
}

export const SCREEN_PERMISSIONS: readonly ScreenPermission[] = [
  "screen-recording",
  "accessibility",
  "microphone",
];
