import files, { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import { writeFileAtomicQueued } from "../../electron/persistence/atomic-file-write";

test("keeps ui-state readable while a new version replaces it", async () => {
  const filePath = join(await mkdtemp(join(tmpdir(), "ui-state-replace-")), "ui-state.json");
  const validate = (value: unknown) => value;
  await writeFileAtomicQueued(filePath, '{"n":0}\n', validate);
  let missing = 0;
  let reads = 0;
  let stop = false;
  const reader = (async () => {
    while (!stop) {
      try {
        await readFile(filePath, "utf8");
        reads += 1;
      } catch (error) {
        if (!isMissingFile(error)) {
          throw error;
        }
        missing += 1;
      }
    }
  })();

  for (let n = 1; n <= 30; n += 1) {
    await writeFileAtomicQueued(filePath, `{"n":${n}}\n`, validate);
  }
  stop = true;
  await reader;

  expect(reads).toBeGreaterThan(0);
  expect(missing).toBe(0);
});

test("leaves nothing behind when the disk is full in the middle of a write", async () => {
  const folder = await mkdtemp(join(tmpdir(), "half-written-"));
  const filePath = join(folder, "ui-state.json");
  await writeFileAtomicQueued(filePath, '{"n":0}\n', (value) => value);
  const probe = await files.open(filePath, "r");
  await probe.close();
  const full = mock.method(Object.getPrototypeOf(probe) as typeof probe, "sync", async () => {
    throw new Error("No space left");
  });
  await expect(writeFileAtomicQueued(filePath, '{"n":1}\n', (value) => value)).rejects.toThrow(
    "No space left",
  );
  full.mock.restore();
  expect(await readdir(folder)).toEqual(["ui-state.json"]);
  expect(await readFile(filePath, "utf8")).toBe('{"n":0}\n');
});

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
