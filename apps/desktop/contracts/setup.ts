import type { ScreenCompanionState, ScreenPermission } from "./mahoraga";

/** What first-launch setup shows about Freefall. */
export interface ScreenSetup {
  readonly status: ScreenCompanionState["status"];
  /** Why, when the status is `failed`. */
  readonly message?: string;
  readonly allowed: Readonly<Record<ScreenPermission, boolean>>;
  /** The mode a ready Freefall last gave, in its own word: `drive`, `background`, `guide` or `dry-run`. */
  readonly mode?: string;
}

export const SCREEN_PERMISSIONS: readonly ScreenPermission[] = [
  "screen-recording",
  "accessibility",
  "microphone",
];
