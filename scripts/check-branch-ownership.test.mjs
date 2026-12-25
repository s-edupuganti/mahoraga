import assert from "node:assert/strict";
import { test } from "node:test";
import { branchOwner, ownershipErrors } from "./check-branch-ownership.mjs";

test("branch prefix names the owner", () => {
  assert.equal(branchOwner("shell/freefall-manager"), "shell");
  assert.equal(branchOwner("core/levels"), "core");
  assert.equal(branchOwner("shared/contract-v2"), undefined);
  assert.equal(branchOwner("fix/typo"), undefined);
  assert.equal(branchOwner("shellfish/x"), undefined);
  assert.equal(branchOwner("core"), undefined);
});

test("a branch may change its own folders and unowned files", () => {
  assert.deepEqual(
    ownershipErrors("shell/setup-screen", [
      "apps/desktop/electron/freefall/manager.ts",
      "apps/desktop/src/features/setup/setup-screen.tsx",
      "apps/desktop/src/app/App.tsx",
      "package.json",
    ]),
    [],
  );
  assert.deepEqual(
    ownershipErrors("core/levels", [
      "apps/desktop/electron/mahoraga/levels.ts",
      "packages/pi-sdk-driver/src/pi-sdk-driver.ts",
      "pnpm-lock.yaml",
    ]),
    [],
  );
  assert.deepEqual(ownershipErrors("fix/typo", ["README.md", "apps/desktop/src/app/App.tsx"]), []);
});

test("a branch cannot change another owner's folders", () => {
  assert.match(
    ownershipErrors("shell/setup-screen", ["apps/desktop/electron/mahoraga/levels.ts"])[0],
    /apps\/desktop\/electron\/mahoraga\/levels\.ts.*core\//,
  );
  assert.match(
    ownershipErrors("core/levels", ["apps/desktop/electron/freefall/manager.ts"])[0],
    /apps\/desktop\/electron\/freefall\/manager\.ts.*shell\//,
  );
  assert.equal(
    ownershipErrors("shell/x", [
      "apps/desktop/electron/mahoraga/a.ts",
      "apps/desktop/contracts/mahoraga.ts",
      "apps/desktop/electron/freefall/c.ts",
    ]).length,
    1,
  );
});

test("either owner may change the contract beside its own folder", () => {
  assert.deepEqual(
    ownershipErrors("core/screen-tools", [
      "apps/desktop/contracts/mahoraga.ts",
      "apps/desktop/electron/mahoraga/surface.ts",
    ]),
    [],
  );
  assert.deepEqual(
    ownershipErrors("shell/setup-screen", [
      "apps/desktop/contracts/mahoraga.ts",
      "apps/desktop/src/features/setup/setup-screen.tsx",
    ]),
    [],
  );
});

test("a branch without an owner prefix cannot change any owned folder", () => {
  for (const file of [
    "apps/desktop/electron/mahoraga/levels.ts",
    "apps/desktop/src/features/setup/setup-screen.tsx",
    "apps/desktop/contracts/mahoraga.ts",
  ]) {
    assert.equal(ownershipErrors("fix/typo", [file]).length, 1, file);
  }
});

test("a folder name that only starts like an owned folder is not owned", () => {
  assert.deepEqual(
    ownershipErrors("shell/x", [
      "apps/desktop/electron/mahoraga-notes/readme.md",
      "apps/desktop/contracts/mahoraga.ts.md",
    ]),
    [],
  );
});
