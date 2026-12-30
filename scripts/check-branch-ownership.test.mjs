import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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

const contracts = "apps/desktop/contracts/";

test("only the two owners may change Mahoraga contracts, including new and nested modules", () => {
  const files = [
    "held-step.ts",
    "mahoraga.ts",
    "screen-outcome.ts",
    "screen-tools.ts",
    "screen-words.ts",
    "screen-work-steps.ts",
    "setup.ts",
    "shell-commands.ts",
    "shell-screen.ts",
    "tool-surface.ts",
    "undo-mark.ts",
    "screen-command.ts",
    "nested/ipc.ts",
    "ipc.tsx",
    ...["tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].map((ext) => `new/contract.${ext}`),
  ].map((name) => contracts + name);
  for (const branch of ["shell/setup", "core/driver"]) {
    assert.deepEqual(ownershipErrors(branch, files), []);
  }
  for (const branch of ["fix/typo", "shellfish/setup", "core", "sync/upstream"]) {
    for (const file of files) {
      assert.equal(ownershipErrors(branch, [file]).length, 1, `${branch} on ${file}`);
    }
  }
});

test("upstream pi-gui contracts and lookalike paths remain unowned", () => {
  const upstream = [
    "composer-attachments",
    "composer-commands",
    "desktop-state",
    "editors",
    "extension-actions",
    "extension-views",
    "ipc",
    "review",
    "scheduled-tasks",
    "terminal-model",
    "theme",
    "thread-message",
    "thread-recency",
    "timeline-types",
    "tool-labels",
    "tool-output-images",
    "workbench",
    "workspace-roots",
  ];
  assert.deepEqual(
    ownershipErrors("fix/typo", [
      ...upstream.map((name) => contracts + name + ".ts"),
      "apps/desktop/contracts-notes/setup.ts",
      "apps/desktop/contracts/mahoraga.ts.md",
      "apps/desktop/contracts/notes.ts.bak",
      "packages/desktop/contracts/screen-tools.ts",
    ]),
    [],
  );
});

test("the CLI checks removed paths and reminds either owner to request contract review", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ownership-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "--quiet");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(cwd, contracts), { recursive: true });
  const renamed = contracts + "screen-work-steps.ts";
  const deleted = contracts + "setup.ts";
  writeFileSync(join(cwd, renamed), "export const steps = 1;");
  writeFileSync(join(cwd, deleted), "export const setup = true;");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  git("mv", renamed, "steps.ts");
  git("rm", "--quiet", deleted);
  git("commit", "--quiet", "-m", "move and delete");

  const script = fileURLToPath(new URL("./check-branch-ownership.mjs", import.meta.url));
  const check = (branch) =>
    spawnSync(process.execPath, [script], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, OWNERSHIP_BRANCH: branch, OWNERSHIP_BASE: "HEAD^" },
    });
  const denied = check("fix/typo");
  assert.equal(denied.status, 1);
  assert.ok(denied.stderr.includes(renamed));
  assert.ok(denied.stderr.includes(deleted));
  for (const branch of ["shell/setup", "core/driver"]) {
    const allowed = check(branch);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.ok(allowed.stdout.includes(renamed));
    assert.ok(allowed.stdout.includes(deleted));
    assert.match(
      allowed.stdout,
      /start the pull request title with "contract:" and request the other person's review/,
    );
  }
});
