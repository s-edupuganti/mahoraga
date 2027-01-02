/**
 * Environment for app-owned Git reads and writes. Inherited `GIT_*` overrides such as
 * GIT_DIR, GIT_INDEX_FILE and GIT_WORK_TREE would redirect a command away from the
 * checkout or store it was pointed at, so none of them reach the child process.
 * Color settings are turned off so `color.ui = always` or `color.diff = always` in a
 * user's or repository's Git config cannot inject ANSI escape codes into parsed output.
 */
export function isolatedGitEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  return {
    ...env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "color.ui",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "color.diff",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "color.status",
    GIT_CONFIG_VALUE_2: "false",
    GIT_CONFIG_KEY_3: "color.branch",
    GIT_CONFIG_VALUE_3: "false",
    ...extra,
  };
}
