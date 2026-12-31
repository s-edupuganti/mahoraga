/**
 * Whether the screen driver inside Mahoraga (#502) uses the screen for the agent. Only the exact
 * word says so; without it, or with any other, it is the Freefall app.
 */
export function usesBuiltInScreenDriver(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env.MAHORAGA_SCREEN_DRIVER === "builtin";
}
