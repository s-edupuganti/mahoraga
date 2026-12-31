import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { transformMessages } from "@earendil-works/pi-ai/api/transform-messages";
import { convertToLlm, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { openSession as openHeld, viewSession } from "../dist/session-history.js";
import { keepUnsavedEntries } from "../dist/session-saving.js";

/** For the one that holds the file. */
const openSession = (file: string) => openHeld(file, () => undefined);

/**
 * Threads as Pi writes them, damaged at random, opened, gone on with in every way, and opened again.
 * A failure names its run. The same seed always makes the same threads.
 */
const RUNS = 300;
let seed = 423;
const below = (limit: number) => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return (seed >>> 8) % limit;
};
const oneOf = <T,>(all: readonly T[]) => all[below(all.length)]!;

const model = { provider: "fixture", api: "fixture", id: "fixture", input: ["text"] };
const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
let number = 0;
/** One folder for all threads of a test. Each one's files go as soon as it passed. */
function makeFolder(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), "session-history-random-"));
  t.after(() => {
    // After a failure the thread that failed is still in it.
    if (readdirSync(folder).length === 0) rmdirSync(folder);
  });
  return folder;
}

function ask(manager: SessionManager) {
  manager.appendMessage({ role: "user", content: `question ${++number}`, timestamp: 1 });
}
/** What Pi can save without the model seeing it, also in the middle of a turn. */
function aside(manager: SessionManager) {
  oneOf([
    () => manager.appendSessionInfo(`title ${++number}`),
    () => manager.appendThinkingLevelChange("high"),
    () => manager.appendModelChange("fixture", "fixture"),
    () => manager.appendCustomEntry("mine", { number }),
    () => manager.appendLabelChange(oneOf(manager.getBranch()).id, "here"),
  ])();
}
/** What a step can hold: something that looks like the next message of this thread, or nothing. */
function held(manager: SessionManager): Record<string, unknown> {
  if (below(2)) return {};
  const parentId = oneOf([null, ...idsOf(manager.getEntries())]);
  const message = { role: "user", content: "Not said", timestamp: 1 };
  const place = below(3) ? { id: `held-${++number}`, parentId } : {};
  const lookalike = { type: "message", ...place, timestamp: "", message };
  return oneOf<Record<string, unknown>>([{ lookalike }, { list: [1, lookalike], more: "more" }]);
}
function answer(manager: SessionManager, calls: number) {
  const ids = Array.from({ length: calls }, () => `call-${++number}`);
  manager.appendMessage({
    role: "assistant",
    content: [
      { type: "text", text: `answer ${++number}` },
      ...ids.map((id) => ({
        ...{ type: "toolCall" as const, id, name: "look" },
        arguments: held(manager),
      })),
    ],
    ...{ api: "fixture", provider: "fixture", model: "fixture", usage, timestamp: 1 },
    stopReason: calls ? "toolUse" : "stop",
  });
  for (const id of ids) {
    if (below(3) === 0) aside(manager);
    const content = [{ type: "text" as const, text: `result of ${id}` }];
    manager.appendMessage({
      ...{ role: "toolResult", toolCallId: id, toolName: "look", isError: false, timestamp: 1 },
      content,
    });
  }
}
function turn(manager: SessionManager) {
  ask(manager);
  for (let steps = below(3); steps > 0; steps -= 1) answer(manager, 1 + below(2));
  answer(manager, 0);
  if (below(3) === 0) aside(manager);
}
/** Pi never lets the kept part start with a result, which would be without its call. */
function summarize(manager: SessionManager) {
  const starts = manager
    .getBranch()
    .filter((entry) => entry.type === "message" && entry.message.role === "user");
  if (starts.length) manager.appendCompaction(`summary ${++number}`, oneOf(starts).id, 5);
}
/** As the history tree does: back to an entry, or to the one before a message to write it anew. */
function goBack(manager: SessionManager, entry: SessionEntry) {
  const again =
    entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user");
  const to = again ? entry.parentId : entry.id;
  if (to === null) manager.resetLeaf();
  else manager.branch(to);
}
/** A place where a turn has ended, so the thread is sound before it is damaged. */
const ends = (manager: SessionManager) =>
  manager
    .getEntries()
    .filter(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "assistant" &&
        entry.message.stopReason === "stop",
    );

function damage(file: string): Set<string> {
  const lines = readFileSync(file, "utf8").split(/(?<=\n)/);
  const lost = new Set<string>();
  for (let hits = 1 + below(3); hits > 0; hits -= 1) {
    const at = 1 + below(lines.length - 1);
    const line = lines[at]!;
    let id: string;
    try {
      ({ id } = JSON.parse(line) as SessionEntry);
    } catch {
      continue; // Already damaged.
    }
    lost.add(id);
    // Often right behind something that a step holds.
    const ends = [...line.matchAll(/\}\}(?=[\]}])/g)].map((end) => end.index + 2);
    const cut = ends.length > 0 && below(2) ? oneOf(ends) : 1 + below(line.length - 2);
    const part = line.slice(0, cut);
    lines[at] = oneOf(["", part, `${part}\n`, "\0".repeat(part.length), `{"type":"mess\n`]);
  }
  writeFileSync(file, lines.join(""));
  return lost;
}

/** As a file holds them, without the fields that are not set. */
const saved = (manager: SessionManager) =>
  JSON.parse(JSON.stringify(manager.getEntries())) as unknown;
const idsOf = (entries: readonly SessionEntry[]) => entries.map(({ id }) => id);

/** Every call has exactly one result, right after its message, once Pi has filled in what is missing. */
function checkForModel(manager: SessionManager) {
  const messages = transformMessages(
    convertToLlm(manager.buildSessionContext().messages),
    model as never,
  );
  let open: string[] = [];
  for (const message of messages) {
    if (message.role === "toolResult") {
      assert.ok(open.includes(message.toolCallId), `a result without its call before it`);
      open = open.filter((id) => id !== message.toolCallId);
      continue;
    }
    assert.deepEqual(open, [], "a call without its result right after it");
    if (message.role === "assistant") {
      open = message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []));
    }
  }
  assert.deepEqual(open, []);
}

/** Every entry comes once and after its parent, so there is no gap and no circle. */
function checkOrder(entries: readonly SessionEntry[]) {
  const seen = new Set<string>();
  for (const { id, parentId } of entries) {
    assert.ok(!seen.has(id), "an entry is there twice");
    assert.ok(parentId === null || seen.has(parentId), "an entry comes without its parent");
    seen.add(id);
  }
}

/** The ways a person or an extension goes on with an open thread. */
const waysOn: readonly ((manager: SessionManager) => void)[] = [
  () => undefined,
  (manager) => goBack(manager, oneOf(manager.getEntries())),
  (manager) => {
    const all = ends(manager);
    if (all.length) manager.branch(oneOf(all).id);
  },
  // Straight to a note, as an extension can.
  (manager) => {
    const notes = manager.getEntries().filter(({ type }) => type === "custom_message");
    if (notes.length) manager.branch(oneOf(notes).id);
  },
  (manager) => {
    manager.appendLabelChange(oneOf(manager.getEntries()).id, "marked");
  },
  (manager) => {
    const starts = manager.getBranch().filter(({ type }) => type === "custom_message");
    if (starts.length) manager.appendCompaction("in short", oneOf(starts).id, 5);
  },
  summarize,
];

await test(`${RUNS} damaged threads open, go on in every way, and open again`, async (t) => {
  const folder = makeFolder(t);
  let notes = 0;
  for (let run = 0; run < RUNS; run += 1) {
    const where = `run ${run}`;
    const original = SessionManager.create(folder, folder);
    for (let turns = 2 + below(4); turns > 0; turns -= 1) {
      turn(original);
      if (below(4) === 0) original.branch(oneOf(ends(original)).id);
      if (below(8) === 0) summarize(original);
    }
    checkForModel(original);
    const file = original.getSessionFile()!;
    const lost = damage(file);
    const damaged = readFileSync(file);

    try {
      const manager = await openSession(file);
      assert.deepEqual(viewSession(file).getEntries(), manager.getEntries());
      checkOrder(manager.getEntries());
      checkForModel(manager);
      const isMadeUp = (entry: SessionEntry) =>
        entry.type === "message" &&
        "content" in entry.message &&
        entry.message.content === "Not said";
      assert.ok(!manager.getEntries().some(isMadeUp), "a part of a step became a message");
      const whole = idsOf(original.getEntries()).filter((id) => !lost.has(id));
      // A note can have the ID of something that a step held, or one that was made up for it.
      const isKnown = (id: string) => !lost.has(id) && original.getEntry(id) !== undefined;
      assert.deepEqual(
        idsOf(manager.getEntries()).filter(isKnown),
        whole,
        "every whole entry, in its order",
      );
      for (const id of whole) {
        const above = manager.getBranch(id);
        const unsure = above.some(
          (entry) =>
            entry.type === "custom_message" && String(entry.content).includes("not certain"),
        );
        const real = idsOf(original.getBranch(id)).filter((each) => !lost.has(each));
        const shown = idsOf(above).filter(isKnown);
        if (!unsure)
          assert.deepEqual(shown, real, "what is above it, or it says it is not certain");
      }
      notes += manager.getEntries().filter(({ type }) => type === "custom_message").length;

      keepUnsavedEntries(manager);
      for (let times = 1 + below(3); times > 0; times -= 1) {
        oneOf(waysOn)(manager);
        turn(manager);
      }
      const after = readFileSync(file);
      assert.deepEqual(after.subarray(0, damaged.length), damaged, "the file is only added to");
      const readable = after
        .toString()
        .split("\n")
        .flatMap((line) => {
          try {
            return [JSON.parse(line) as SessionEntry];
          } catch {
            return [];
          }
        });
      const inFile = new Set(idsOf(readable));
      const old = new Set(idsOf(original.getEntries()));
      for (const entry of readable) {
        if (old.has(entry.id) && !lost.has(entry.id)) continue;
        if (entry.parentId)
          assert.ok(inFile.has(entry.parentId), "a saved parent is not in the file");
        if (entry.type === "compaction") assert.ok(inFile.has(entry.firstKeptEntryId));
      }
      for (const time of ["once", "twice"]) {
        const again = await openSession(file);
        checkOrder(again.getEntries());
        checkForModel(again);
        assert.deepEqual(saved(again), saved(manager), `the same when opened ${time}`);
        assert.equal(again.getLeafId(), manager.getLeafId());
      }
      // The app ends in the middle of saving: the file stops anywhere in what was added.
      const above = (thread: SessionManager, id: string) =>
        JSON.parse(JSON.stringify(thread.getBranch(id))) as unknown;
      writeFileSync(file, after.subarray(0, damaged.length + below(after.length - damaged.length)));
      const stopped = await openSession(file);
      assert.deepEqual(viewSession(file).getEntries(), stopped.getEntries());
      checkOrder(stopped.getEntries());
      checkForModel(stopped);
      for (const id of whole) assert.deepEqual(above(stopped, id), above(manager, id));
      keepUnsavedEntries(stopped);
      oneOf(waysOn)(stopped);
      turn(stopped);
      assert.deepEqual(saved(await openSession(file)), saved(stopped), "the same after a cut");
      writeFileSync(file, after);

      const copied = await openSession(file);
      copied.createBranchedSession(oneOf(ends(copied)).id);
      const copy = SessionManager.open(copied.getSessionFile()!);
      checkOrder(copy.getEntries());
      checkForModel(copy);
      unlinkSync(copied.getSessionFile()!);
      unlinkSync(file);
    } catch (error) {
      throw new Error(`${where}: ${(error as Error).message}`, { cause: error });
    }
  }
  assert.ok(notes > RUNS / 2, "most runs lost something that others follow");
});

function outOfOrder(lines: readonly string[]): boolean {
  const seen = new Set<string>();
  return lines.some((line) => {
    const { id, parentId } = JSON.parse(line) as SessionEntry;
    seen.add(id);
    return parentId !== null && (parentId === id || !seen.has(parentId));
  });
}

await test("any tangle of parents opens with every entry once, and opens again the same", async (t) => {
  const folder = makeFolder(t);
  for (let run = 0; run < 200; run += 1) {
    const original = SessionManager.create(folder, folder);
    for (let turns = 0; turns < 3; turns += 1) turn(original);
    const file = original.getSessionFile()!;
    const ids = idsOf(original.getEntries());
    const [header, ...lines] = readFileSync(file, "utf8").trim().split("\n");
    const tangled = lines.map((line) => {
      const entry = JSON.parse(line) as SessionEntry;
      return JSON.stringify(below(3) ? entry : { ...entry, parentId: oneOf([...ids, "lost"]) });
    });
    writeFileSync(file, `${[header, ...tangled].join("\n")}\n`);
    const manager = await openSession(file);
    checkOrder(manager.getEntries());
    // A wrong parent that still comes first cannot be told from a branch, so that is left alone.
    if (outOfOrder(tangled)) checkForModel(manager);
    assert.deepEqual(
      idsOf(manager.getEntries())
        .filter((id) => id !== "lost")
        .sort(),
      ids.sort(),
      `run ${run}`,
    );
    keepUnsavedEntries(manager);
    turn(manager);
    assert.deepEqual(saved(await openSession(file)), saved(manager), `run ${run}`);
    unlinkSync(file);
  }
});
