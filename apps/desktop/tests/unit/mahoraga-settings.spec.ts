import { expect, test } from "@playwright/test";
import { DEFAULT_MAHORAGA_SETTINGS } from "../../contracts/mahoraga";
import { settingsFromEnv } from "../../electron/mahoraga/settings";

test("the level comes from MAHORAGA_LEVEL when it names a level", () => {
  expect(settingsFromEnv({ MAHORAGA_LEVEL: "look" })).toEqual({
    ...DEFAULT_MAHORAGA_SETTINGS,
    defaultLevel: "look",
  });
});

test("anything else keeps the defaults", () => {
  expect(settingsFromEnv({})).toEqual(DEFAULT_MAHORAGA_SETTINGS);
  expect(settingsFromEnv({ MAHORAGA_LEVEL: "root" })).toEqual(DEFAULT_MAHORAGA_SETTINGS);
  expect(settingsFromEnv({ MAHORAGA_LEVEL: "" })).toEqual(DEFAULT_MAHORAGA_SETTINGS);
});
