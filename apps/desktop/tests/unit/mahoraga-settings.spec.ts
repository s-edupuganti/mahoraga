import { expect, test } from "@playwright/test";
import { DEFAULT_MAHORAGA_SETTINGS } from "../../contracts/mahoraga";
import { scheduledAnswerLimitMs, settingsFromEnv } from "../../electron/mahoraga/settings";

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

test("only an automated run can shorten how long a scheduled question waits", () => {
  const env = { PI_APP_TEST_SCHEDULED_ANSWER_MS: "50" };
  expect(scheduledAnswerLimitMs(env, true)).toBe(50);
  expect(scheduledAnswerLimitMs(env, false)).toBe(600_000);
  expect(scheduledAnswerLimitMs({}, true)).toBe(600_000);
  expect(scheduledAnswerLimitMs({ PI_APP_TEST_SCHEDULED_ANSWER_MS: "soon" }, true)).toBe(600_000);
});
