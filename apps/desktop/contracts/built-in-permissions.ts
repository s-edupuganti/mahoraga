/**
 * The macOS permissions of the screen driver inside Mahoraga. A small helper app holds them and
 * Mahoraga itself holds none, so only the helper can say what macOS allows, and make macOS ask.
 */

/** How macOS lists the helper. */
export const SCREEN_HELPER_NAME = "Mahoraga Screen";

export interface BuiltInPermissions {
  /**
   * The driver's `accessibility_scope`. `per_app` (macOS 27) is not enough for everything: apps that
   * are not on the person's list refuse, and macOS's own Open and Save windows are out of reach.
   */
  readonly appControl: "none" | "per_app" | "all_apps" | "unknown";
  readonly screenRecording: "on" | "off" | "unknown";
}
export type BuiltInPermission = keyof BuiltInPermissions;

export const NOTHING_KNOWN: BuiltInPermissions = {
  appControl: "unknown",
  screenRecording: "unknown",
};

/** What setup needs from the helper. #502 connects it. */
export interface BuiltInPermissionsSource {
  /**
   * What macOS says now, without asking the person anything. If a running helper cannot see a new
   * grant, start it again in here, or answer `unknown`.
   */
  readScreenPermissions(): Promise<BuiltInPermissions>;
  /**
   * Makes macOS ask, from the helper's own process. Only for the person's press. If macOS will not
   * ask again, open its page in System Settings instead.
   */
  askFor(which: BuiltInPermission): Promise<void>;
  openSettingsFor(which: BuiltInPermission): Promise<void>;
}
