import type { DesktopAppState } from "../../../contracts/desktop-state";
import { PERMISSION_LEVELS, type PermissionLevel } from "../../../contracts/mahoraga";

/** How the app begins to say that a new level counts, but could not be saved. */
const NOT_SAVED = "The new permission level counts from now on";

/** What the menu beside the message box offers first. The rest are behind "More levels…". */
const EVERYDAY_LEVELS: readonly PermissionLevel[] = ["talk", "look", "drive"];

/**
 * The levels to offer, lowest first, with the messages that name and explain each. Settings, setup
 * and the menu beside the message box all take them from here.
 *
 * A level outside the everyday ones brings all six, so the level now is always among them.
 */
export function levelChoices(current: PermissionLevel, among: "everyday" | "all" = "everyday") {
  const all = among === "all" || !EVERYDAY_LEVELS.includes(current);
  return (all ? PERMISSION_LEVELS : EVERYDAY_LEVELS).map((level) => ({
    level,
    name: `permissionLevel.${level}` as const,
    // Drive's own words only add to Act's, which the everyday levels leave out.
    says:
      level === "drive" && !all
        ? ("permissionLevel.drive.whole" as const)
        : (`permissionLevel.${level}.description` as const),
  }));
}

/** At Drive the agent acts without asking, so nobody should get there with one press. */
export function takesSecondStep(from: PermissionLevel, to: PermissionLevel): boolean {
  return to === "drive" && from !== "drive";
}

/** That the level could not be saved, for the places that do not show every error of the app. */
export function levelNotSaved({ lastError }: Pick<DesktopAppState, "lastError">) {
  return lastError?.startsWith(NOT_SAVED) ? lastError : undefined;
}
