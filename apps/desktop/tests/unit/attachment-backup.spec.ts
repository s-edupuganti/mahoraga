import { mkdtemp, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { AttachmentStore } from "../../electron/persistence/attachment-store";

test("an attachment entry with only its backup left is listed, read and pruned", async () => {
  const dir = await mkdtemp(join(tmpdir(), "attachment-backup-"));
  const store = new AttachmentStore(dir);
  const saved = [
    { id: "1", kind: "file" as const, name: "a.txt", mimeType: "text/plain", fsPath: "/a.txt" },
  ];
  await store.write("ws:both", saved);
  await store.write("ws:both", []);
  await store.write("ws:backup", saved);
  const path = join(dir, "attachments", `${encodeURIComponent("ws:backup")}.json`);
  await rename(path, `${path}.bak`);

  expect((await store.listKeys()).sort()).toEqual(["ws:backup", "ws:both"]);
  expect(await store.read("ws:backup")).toEqual(saved);
  expect(await store.read("ws:both")).toEqual([]);
  await store.remove("ws:backup");
  expect(await store.listKeys()).toEqual(["ws:both"]);
});
