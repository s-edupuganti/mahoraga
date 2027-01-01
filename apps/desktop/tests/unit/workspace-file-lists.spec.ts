import { expect, test } from "@playwright/test";
import { WorkspaceFileLists } from "../../src/features/workbench/workspace-file-lists";

/** A disk whose readings end when the test says so. */
function slowDisk() {
  const readings: { done(files: readonly string[]): void; fail(): void }[] = [];
  const lists = new WorkspaceFileLists(
    () =>
      new Promise((done, reject) =>
        readings.push({ done, fail: () => reject(new Error("No disk")) }),
      ),
  );
  return { lists, readings };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

test("who asks in the same moment shares one reading, and who asks during one gets another", async () => {
  const { lists, readings } = slowDisk();
  lists.refresh("a");
  lists.refresh("a");
  lists.prepare("a");
  await settled();
  expect(readings).toHaveLength(1);

  // That reading may have passed the newest file already.
  lists.refresh("a");
  lists.refresh("a");
  await settled();
  expect(readings).toHaveLength(1);
  readings[0]!.done(["old.txt"]);
  await settled();
  expect(lists.get("a").files).toEqual(["old.txt"]);
  expect(readings).toHaveLength(2);
  readings[1]!.done(["new.txt", "old.txt"]);
  await settled();
  expect(lists.get("a").files).toEqual(["new.txt", "old.txt"]);
  expect(readings).toHaveLength(2);

  // A folder that was read once is prepared.
  lists.prepare("a");
  await settled();
  expect(readings).toHaveLength(2);
  lists.prepare("b");
  await settled();
  expect(readings).toHaveLength(3);
});

test("the same files are the same list, and nobody is told", async () => {
  const { lists, readings } = slowDisk();
  let told = 0;
  const stop = lists.subscribe("a", () => (told += 1));
  lists.refresh("a");
  await settled();
  readings[0]!.done(["one.txt"]);
  await settled();
  const first = lists.get("a");
  expect(told).toBe(1);
  lists.refresh("a");
  await settled();
  readings[1]!.done(["one.txt"]);
  await settled();
  expect(lists.get("a")).toBe(first);
  expect(told).toBe(1);
  stop();
});

test("a reading that fails keeps the last list and says so, and the next one can work", async () => {
  const { lists, readings } = slowDisk();
  lists.refresh("a");
  await settled();
  readings[0]!.done(["one.txt"]);
  await settled();
  lists.refresh("a");
  await settled();
  readings[1]!.fail();
  await settled();
  expect(lists.get("a")).toEqual({ files: ["one.txt"], failed: true });
  lists.refresh("a");
  await settled();
  readings[2]!.done(["one.txt"]);
  await settled();
  expect(lists.get("a")).toEqual({ files: ["one.txt"], failed: false });
});

test("only the folders looked at last are kept, and never one that somebody looks at", async () => {
  const lists = new WorkspaceFileLists((id) => Promise.resolve([`${id}.txt`]));
  lists.subscribe("first", () => {});
  for (const id of ["first", ...Array.from({ length: 30 }, (_, index) => `folder-${index}`)])
    lists.refresh(id);
  await settled();
  expect(lists.get("first").files).toEqual(["first.txt"]);
  expect(lists.get("folder-0").files).toBeNull();
  expect(lists.get("folder-29").files).toEqual(["folder-29.txt"]);
});
