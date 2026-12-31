/** What uses the screen for the agent: the Freefall app, or the driver inside Mahoraga (#502). */
export type ScreenDriverChoice = "freefall" | "built-in";

/** The one place that decides it. There is no setting yet, so only `MAHORAGA_SCREEN_DRIVER` does. */
export function screenDriverFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): ScreenDriverChoice {
  return env.MAHORAGA_SCREEN_DRIVER === "built-in" ? "built-in" : "freefall";
}
