import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { PERMISSION_LEVELS } from "../../contracts/mahoraga";
import {
  levelChoices,
  levelNotSaved,
  takesSecondStep,
} from "../../src/features/settings/permission-levels";
import { translatorFor } from "../../src/i18n/translate";

const offered = (...args: Parameters<typeof levelChoices>) =>
  levelChoices(...args).map((choice) => choice.level);

test("the menu starts with the everyday levels, and always holds the level now", () => {
  for (const level of ["talk", "look", "drive"] as const) {
    expect(offered(level)).toEqual(["talk", "look", "drive"]);
  }
  for (const level of ["point", "write", "act"] as const) {
    expect(offered(level)).toEqual([...PERMISSION_LEVELS]);
  }
});

test("all six levels can be had at every level, lowest first", () => {
  for (const level of PERMISSION_LEVELS) {
    expect(offered(level, "all")).toEqual([...PERMISSION_LEVELS]);
  }
});

test("only going up to Drive takes a second step", () => {
  for (const from of PERMISSION_LEVELS) {
    for (const to of PERMISSION_LEVELS) {
      expect(takesSecondStep(from, to), `${from} to ${to}`).toBe(to === "drive" && from !== to);
    }
  }
});

test("a level that says “also” stands right under the level it adds to", () => {
  for (const [locale, also] of [
    ["en", "Also "],
    ["zh-CN", "还可"],
  ] as const) {
    const t = translatorFor(locale);
    for (const level of PERMISSION_LEVELS) {
      for (const among of ["everyday", "all"] as const) {
        const choices = levelChoices(level, among);
        choices.forEach((choice, index) => {
          expect(t(choice.name)).not.toBe("");
          if (!t(choice.says).startsWith(also)) return;
          const below = PERMISSION_LEVELS[PERMISSION_LEVELS.indexOf(choice.level) - 1];
          expect(choices[index - 1]?.level, `${locale}, ${choice.level} at ${level}`).toBe(below);
        });
      }
    }
  }
});

test("only that the level was not saved is said beside the levels", async () => {
  const store = await readFile(join(__dirname, "../../electron/application/app-store.ts"), "utf8");
  const lastError = /LEVEL_NOT_SAVED =\s+"([^"]+)"/.exec(store)?.[1];
  expect(lastError).toContain("could not be saved");
  expect(levelNotSaved({ lastError })).toBe(lastError);
  expect(levelNotSaved({ lastError: "The model did not answer." })).toBeUndefined();
  expect(levelNotSaved({ lastError: undefined })).toBeUndefined();
});
