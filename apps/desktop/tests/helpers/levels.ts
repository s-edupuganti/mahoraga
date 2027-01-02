import type { Locator, Page } from "@playwright/test";

/** The levels, and the step before Drive, in Settings, in Setup or in the menu. */
export const levelsIn = (root: Page | Locator) => {
  const step = root.getByRole("dialog", { name: "Let the agent act on its own?" });
  return {
    level: (name: string) => root.getByRole("radio", { name, exact: true }),
    step,
    keep: (name: string) => step.getByRole("button", { name: `Keep ${name}`, exact: true }),
    confirm: step.getByRole("button", { name: "Turn on Drive" }),
  };
};
