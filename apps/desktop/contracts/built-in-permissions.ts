/**
 * The macOS permissions of the screen driver inside Mahoraga. A small helper app holds them and
 * Mahoraga itself holds none, so only the helper can say what macOS allows, and make macOS ask.
 */

export interface BuiltInPermissions {
  /**
   * The driver's `accessibility_scope`. `per_app` (macOS 27) is not enough for everything: apps that
   * are not on the person's list refuse, and macOS's own Open and Save windows are out of reach.
   */
  readonly appControl: "none" | "per_app" | "all_apps" | "unknown";
  readonly screenRecording: "on" | "off" | "unknown";
  /**
   * Why the driver cannot work at all, if that is known. `refused`: the helper took no commands from
   * Mahoraga. Its own words are only in the log.
   */
  readonly problem?: "missing" | "not-built" | "macos-too-old" | "refused";
  /** The oldest macOS the driver is for, with `macos-too-old`. */
  readonly needs?: string;
}
export type BuiltInPermission = "appControl" | "screenRecording";

/**
 * The name under which macOS lists each of them. For a helper inside `Mahoraga.app`, macOS 27 files
 * screen recording under the app around it.
 */
export const LISTED_AS: Readonly<Record<BuiltInPermission, string>> = {
  screenRecording: "Mahoraga",
  appControl: "Mahoraga Screen",
};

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
   * Makes the request to macOS, from the helper's own process. Only for the person's press. Where
   * macOS shows no question, as for app control on macOS 27 or the second time, open its page in
   * System Settings too.
   */
  askFor(which: BuiltInPermission): Promise<void>;
  openSettingsFor(which: BuiltInPermission): Promise<void>;
}
