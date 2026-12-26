import type { PermissionLevel } from "../../contracts/mahoraga";
import { settingsFromEnv } from "../mahoraga/settings";

/** The level `MAHORAGA_LEVEL` names, or undefined when it is unset or not a level. */
export function permissionLevelFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): PermissionLevel | undefined {
  const { defaultLevel } = settingsFromEnv(env);
  return env.MAHORAGA_LEVEL === defaultLevel ? defaultLevel : undefined;
}
