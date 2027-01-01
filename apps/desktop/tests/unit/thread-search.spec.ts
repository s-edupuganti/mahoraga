import { chmod, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { searchPattern } from "../../contracts/ipc";
import {
  createThreadSearch,
  type SearchProcess,
  type SearchReply,
  type SearchRequest,
} from "../../electron/thread-search/thread-search";
import { createThreadTexts, type ThreadFile } from "../../electron/thread-search/thread-texts";

/** Each line of such a file is a message. */
async function threads(said: Readonly<Record<string, string>>) {
  const folder = await mkdtemp(join(tmpdir(), "thread-search-"));
  const files: ThreadFile[] = [];
  for (const [sessionId, text] of Object.entries(said)) {
    const file = join(folder, sessionId);
    await writeFile(file, text);
    files.push({ workspaceId: "folder", sessionId, file });
  }
  return files;
}

async function searchIn(said: Readonly<Record<string, string>>, now?: () => number) {
  const { readFileSync } = await import("node:fs");
  const files = await threads(said);
  const read: string[] = [];
  const texts = createThreadTexts((file) => {
    read.push(file.slice(file.lastIndexOf("/") + 1));
    const text = readFileSync(file, "utf8");
    if (text === "damaged") throw new Error("Nobody can read this.");
    return text
      .split("|")
      .map((text, at) => ({ id: `m${at}`, createdAt: `2026-12-0${at + 1}T00:00:00.000Z`, text }));
  }, now);
  return {
    files,
    read,
    search: (words: string, list = files, readForMs = 1_000) =>
      texts.search(list, words, readForMs),
    found: (words: string) =>
      texts
        .search(files, words, 1_000)
        .hits.map(({ sessionId, excerpt }) => [sessionId, excerpt.join("·")]),
  };
}

test("words are found in any case, next to each other, and as they are written", () => {
  const finds = (words: string, text: string) => text.match(searchPattern(words)!)?.[0];
  expect(finds("pancakes", "Eat PANCAKES now")).toBe("PANCAKES");
  expect(finds(" short  answer ", "A short\nanswer.")).toBe("short\nanswer");
  expect(finds("a.b(c)*[d]", "xa.b(c)*[d]")).toBe("a.b(c)*[d]");
  expect(finds("a.b", "axb")).toBeUndefined();
  expect(finds("煎饼", "周日做煎饼吃")).toBe("煎饼");
  expect(finds("🥞", "Sunday 🥞")).toBe("🥞");
  expect(finds("ÉCLAIR", "an éclair")).toBe("éclair");
  expect(searchPattern(" \n ")).toBeUndefined();
});

test("each thread gives the newest message with the words, in the order of the threads", async () => {
  const { search } = await searchIn({
    garden: "Water the garden|Fine|The garden is dry. Water it on Monday! Then rest.",
    kitchen: "Nothing here",
    roof: "A roof garden",
  });
  expect(search("garden")).toEqual({
    hits: [
      {
        workspaceId: "folder",
        sessionId: "garden",
        messageId: "m2",
        createdAt: "2026-12-03T00:00:00.000Z",
        excerpt: ["The ", "garden", " is dry."],
      },
      {
        workspaceId: "folder",
        sessionId: "roof",
        messageId: "m0",
        createdAt: "2026-12-01T00:00:00.000Z",
        excerpt: ["A roof ", "garden", ""],
      },
    ],
    done: true,
    unreadable: 0,
  });
  expect(search("monday").hits[0]?.excerpt).toEqual(["Water it on ", "Monday", "!"]);
  expect(search("  ").hits).toEqual([]);
});

test("the sentence is shown as the thread shows it, and a long one is cut beside the words", async () => {
  const long = Array.from({ length: 80 }, (_, at) => `word${at}`).join(" ");
  const { search } = await searchIn({
    bold: "First.\n## The **short** `answer`: *it* is\n\n- next",
    sums: "The sum 2 * 3 * 4 and f(*args, **more) is 2**3 here",
    list: "1. Buy milk",
    chinese: "你好。周日做煎饼吃！再见。",
    long,
  });
  const excerpt = (words: string) => search(words).hits[0]?.excerpt;
  expect(excerpt("short answer")).toEqual(["The ", "short answer", ": it is"]);
  expect(excerpt("**short** `answer`")).toEqual(["The ", "short answer", ": it is"]);
  expect(excerpt("sum")).toEqual(["The ", "sum", " 2 * 3 * 4 and f(*args, **more) is 2**3 here"]);
  expect(excerpt("milk")).toEqual(["Buy ", "milk", ""]);
  expect(excerpt("煎饼")).toEqual(["周日做", "煎饼", "吃！"]);
  const [before, words, after] = excerpt("word40")!;
  expect(before).toMatch(/^…word3\d .*word39 $/);
  expect(words).toBe("word40");
  expect(after).toMatch(/^ word41 .*word6\d…$/);
});

test("a thread is read once, and again only when its file has changed", async () => {
  const { files, read, search } = await searchIn({ one: "apple", two: "pear", three: "apple pie" });
  const ids = (words: string, list = files) => search(words, list).hits.map((hit) => hit.sessionId);
  expect(ids("apple")).toEqual(["one", "three"]);
  expect(ids("pear")).toEqual(["two"]);
  expect(read).toEqual(["one", "two", "three"]);

  // Also when its date is put back, as a restored backup has it.
  const [, two] = files as [ThreadFile, ThreadFile, ThreadFile];
  const { atime, mtime } = await stat(two.file);
  await writeFile(two.file, "plum");
  await utimes(two.file, atime, mtime);
  expect(ids("plum")).toEqual(["two"]);
  expect(ids("pear")).toEqual([]);
  expect(read).toEqual(["one", "two", "three", "two"]);

  // A deleted one is gone from the search, and one that is not listed any more from memory too.
  await rm(two.file);
  expect(search("plum")).toEqual({ hits: [], done: true, unreadable: 0 });
  expect(ids("apple", files.slice(1))).toEqual(["three"]);
  expect(ids("apple")).toEqual(["one", "three"]);
  expect(read.slice(4)).toEqual(["one"]);
});

test("it answers with what it has when the time is over, and goes on when asked again", async () => {
  let clock = 0;
  const { files, read, search } = await searchIn(
    { one: "apple", two: "apple", three: "apple", four: "pear" },
    () => (clock += 10),
  );
  const first = search("apple", files, 15);
  expect(first.done).toBe(false);
  expect(first.hits.map((hit) => hit.sessionId)).toEqual(["one", "two"]);
  // Even without any time one more is read each time, so it always comes to an end.
  expect(search("pear", files, 0)).toMatchObject({ hits: [], done: false });
  expect(read).toEqual(["one", "two", "three"]);
  const last = search("pear", files, 0);
  expect(last).toMatchObject({ hits: [{ sessionId: "four" }], done: true });
  expect(search("apple", files, 0).hits).toHaveLength(3);
});

test("what cannot be read is counted, and does not stop the others", async () => {
  const { files, search } = await searchIn({ one: "damaged", two: "apple", three: "apple" });
  expect(search("apple")).toMatchObject({ hits: [{}, {}], done: true, unreadable: 1 });
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const folder = join(files[0]!.file, "..");
  await chmod(folder, 0o000);
  try {
    expect(search("apple")).toMatchObject({ hits: [], done: true, unreadable: 3 });
  } finally {
    await chmod(folder, 0o700);
  }
});

test("a word that is everywhere gives the first hundred threads", async () => {
  const { search, read } = await searchIn(
    Object.fromEntries(Array.from({ length: 105 }, (_, at) => [`t${at}`, "apple"])),
  );
  expect(search("apple").hits).toHaveLength(100);
  expect(read).toHaveLength(100);
});

/** Stands in for the process: what it was asked, and how it answers or ends. */
function standIn() {
  const started: {
    readonly asked: SearchRequest[];
    killed: boolean;
    answer: (id: number) => void;
    exit: () => void;
  }[] = [];
  const start = (): SearchProcess => {
    const on: { message?: (reply: SearchReply) => void; exit?: () => void } = {};
    const own = {
      asked: [] as SearchRequest[],
      killed: false,
      answer: (id: number) =>
        on.message?.({ id, answer: { hits: [], done: true, unreadable: id } }),
      exit: () => on.exit?.(),
    };
    started.push(own);
    return {
      postMessage: (request) => own.asked.push(request),
      kill: () => (own.killed = true),
      on: (event: "message" | "exit", listener: never) => (on[event] = listener),
    };
  };
  return { started, start };
}

test("the process starts with the first search, answers each, and ends after a while", async () => {
  const { started, start } = standIn();
  const files = await threads({ one: "apple" });
  const search = createThreadSearch({ threads: async () => files, start, endAfterMs: 20 });
  expect(started).toHaveLength(0);

  const answers = [search("a"), search("ap")];
  await expect.poll(() => started[0]?.asked.length).toBe(2);
  expect(started[0]?.asked.map(({ words, threads }) => [words, threads])).toEqual([
    ["a", files],
    ["ap", files],
  ]);
  const [first, second] = started[0]!.asked.map(({ id }) => id) as [number, number];
  started[0]!.answer(second);
  await expect(answers[1]).resolves.toMatchObject({ unreadable: second });
  // It does not end while somebody waits.
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(started[0]!.killed).toBe(false);
  started[0]!.answer(first);
  await expect(answers[0]).resolves.toMatchObject({ unreadable: first });
  await expect.poll(() => started[0]!.killed).toBe(true);

  const again = search("apple");
  await expect.poll(() => started[1]?.asked.length).toBe(1);
  // That the first one is gone by now ends nothing of the second.
  started[0]!.exit();
  started[1]!.answer(started[1]!.asked[0]!.id);
  await again;
});

test("a process that ends by itself fails its searches, without their words, and the next one starts anew", async () => {
  const { started, start } = standIn();
  const search = createThreadSearch({ threads: async () => [], start });
  const failed = search("secret words").catch((error: unknown) => String(error));
  await expect.poll(() => started[0]?.asked.length).toBe(1);
  started[0]!.exit();
  expect(await failed).toBe("Error: The search ended early.");
  const next = search("more");
  await expect.poll(() => started[1]?.asked.length).toBe(1);
  started[1]!.answer(started[1]!.asked[0]!.id);
  await next;
});
