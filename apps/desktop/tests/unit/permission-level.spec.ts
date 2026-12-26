import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createEmptyDesktopAppState,
  effectivePermissionLevel,
} from "../../contracts/desktop-state";
import { DEFAULT_MAHORAGA_SETTINGS } from "../../contracts/mahoraga";
import { permissionLevelFromEnv } from "../../electron/application/permission-level";
import {
  readPersistedUiState,
  writePersistedUiState,
} from "../../electron/persistence/app-store-persistence";

test("a new install starts at look", () => {
  expect(effectivePermissionLevel(createEmptyDesktopAppState())).toBe("look");
});

test("the contract's default level is the one a new install starts at", () => {
  expect(DEFAULT_MAHORAGA_SETTINGS.defaultLevel).toBe(createEmptyDesktopAppState().permissionLevel);
});

test("the chosen level applies until MAHORAGA_LEVEL names one", () => {
  expect(effectivePermissionLevel({ permissionLevel: "act" })).toBe("act");
  expect(
    effectivePermissionLevel({ permissionLevel: "act", permissionLevelOverride: "talk" }),
  ).toBe("talk");
});

test("only a valid MAHORAGA_LEVEL overrides the choice", () => {
  expect(permissionLevelFromEnv({ MAHORAGA_LEVEL: "drive" })).toBe("drive");
  expect(permissionLevelFromEnv({ MAHORAGA_LEVEL: "write" })).toBe("write");
  expect(permissionLevelFromEnv({ MAHORAGA_LEVEL: "root" })).toBeUndefined();
  expect(permissionLevelFromEnv({ MAHORAGA_LEVEL: "" })).toBeUndefined();
  expect(permissionLevelFromEnv({})).toBeUndefined();
});

test("the chosen level is read back from saved UI state", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "ui-state-level-")), "ui-state.json");
  expect((await readPersistedUiState(path)).permissionLevel).toBeUndefined();
  await writePersistedUiState(path, { permissionLevel: "point" });
  expect((await readPersistedUiState(path)).permissionLevel).toBe("point");
});
