import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rename, writeFile } from "node:fs/promises";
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

// The longest names for which a file could be written before, by the digits of the process ID.
for (const [length, pid] of [
  [203, 99_999],
  [204, 9_999],
  [205, 999],
] as const)
  test(`attachments saved before under a name of ${length} characters are found, replaced and removed`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "attachment-old-name-"));
    const root = join(dir, "attachments");
    const key = `${"a".repeat(length - 39)}:${SESSION}`;
    const name = `${encodeURIComponent(key)}.json`;
    await mkdir(root);
    // As the app wrote it until now.
    const before = join(root, `${name}.${pid}.${randomUUID()}.tmp`);
    await writeFile(before, JSON.stringify(saved));
    await rename(before, join(root, name));

    const store = new AttachmentStore(dir);
    expect(await store.listKeys()).toEqual([key]);
    expect(await store.read(key)).toEqual(saved);
    await store.write(key, [{ ...saved[0]!, id: "2" }]);
    expect((await readdir(root)).sort()).toEqual([name, `${name}.bak`]);
    expect(await store.read(key)).toEqual([{ ...saved[0]!, id: "2" }]);

    await writeFile(join(root, name), "[{damaged");
    await store.write(key, saved);
    expect(await store.read(key)).toEqual(saved);
    await store.remove(key);
    expect(await store.listKeys()).toEqual([]);
    expect(await store.read(key)).toBeUndefined();
    expect(await readdir(root)).toEqual([expect.stringContaining(`${name}.corrupt.`)]);
  });

test("a folder of a long name is not taken for the file of another thread", async () => {
  const dir = await mkdtemp(join(tmpdir(), "attachment-folder-name-"));
  const store = new AttachmentStore(dir);
  // Wherever a long name is divided, one of these has ".json" right before that.
  const long = Array.from(
    { length: 6 },
    (_, index) => `${"a".repeat(195 + index)}.json${"b".repeat(60)}:${SESSION}`,
  );
  const short = long.map((key) => key.slice(0, key.indexOf(".json")));
  const keys = [...long, ...short];
  for (const key of keys) await store.write(key, saved);
  // One that is not ours is not read either.
  await mkdir(join(dir, "attachments", "other.json"));

  const next = new AttachmentStore(dir);
  expect((await next.listKeys()).sort()).toEqual([...keys].sort());
  for (const key of keys) expect(await next.read(key)).toEqual(saved);
});

test("a damaged file is kept beside also where the name of a thread goes on in a folder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "attachment-long-damaged-"));
  const store = new AttachmentStore(dir);
  const key = `${"a".repeat(206 - 39)}:${SESSION}`;
  await store.write(key, saved);
  await store.write(key, saved);
  const files = await readdir(join(dir, "attachments"), { recursive: true });
  const file = files.find((name) => name.endsWith(".json"))!;
  await writeFile(join(dir, "attachments", file), "[{damaged");
  await store.write(key, []);
  expect(await store.read(key)).toEqual([]);
  expect(await readdir(join(dir, "attachments"), { recursive: true })).toContainEqual(
    expect.stringContaining(`${file}.corrupt.`),
  );
});
