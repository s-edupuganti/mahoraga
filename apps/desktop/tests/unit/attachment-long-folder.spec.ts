import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { AttachmentStore } from "../../electron/persistence/attachment-store";

const SESSION = "0199e9a5-6f0e-7c3b-9d54-3f1f0c9a7b21";
const saved = [
  { id: "1", kind: "file" as const, name: "a.txt", mimeType: "text/plain", fsPath: "/a.txt" },
];

for (const [what, folder] of [
  ["a deep folder", `/Users/person/${"projects/".repeat(25)}app`],
  [
    "a folder with a Chinese name",
    "/Users/person/文稿/客户项目/二零二七年/产品设计与开发/移动应用",
  ],
  ["a very deep folder", `/Users/person/${"文件夹/".repeat(20)}app`],
] as const)
  test(`attachments of a thread in ${what} are kept, listed and pruned`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "attachment-long-folder-"));
    const store = new AttachmentStore(dir);
    const key = `${folder}:${SESSION}`;
    const other = `${folder}:${SESSION.replace("0199", "0200")}`;

    await store.write(key, saved);
    await store.write(other, []);
    await store.write(other, saved);

    const next = new AttachmentStore(dir);
    expect((await next.listKeys()).sort()).toEqual([key, other].sort());
    expect(await next.read(key)).toEqual(saved);
    await next.remove(key);
    expect(await next.listKeys()).toEqual([other]);
    expect(await next.read(other)).toEqual(saved);
  });

test("attachments of any other thread are in the same file as before", async () => {
  const dir = await mkdtemp(join(tmpdir(), "attachment-short-folder-"));
  // The longest key for which a file could be written before.
  const key = `${"a".repeat(203 - 39)}:${SESSION}`;
  await new AttachmentStore(dir).write(key, saved);
  expect(await readdir(join(dir, "attachments"))).toEqual([`${encodeURIComponent(key)}.json`]);
});
