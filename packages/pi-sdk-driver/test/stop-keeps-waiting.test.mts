import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { SessionQueuedMessage } from "@pi-gui/session-driver";
import { pause, setUp, until } from "./fixtures/scripted-thread.mts";

/** A thread whose model works on "Second" until `answer` is released. */
async function working(t: TestContext, extension?: ExtensionFactory) {
  const thread = await setUp(t, extension);
  assert.equal(await thread.send("First"), "sent");
  const answer = pause(t);
  thread.whenAsked(answer.here);
  const second = thread.send("Second");
  await answer.arrived;
  const change = (
    then: (all: readonly SessionQueuedMessage[]) => readonly SessionQueuedMessage[],
  ) => thread.driver().changeQueuedMessages(thread.ref, then);
  return {
    ...thread,
    second,
    answer,
    change,
    stopNow: async () => {
      const stopped = thread.stop();
      answer.release();
      await Promise.all([stopped, second]);
      await rest();
    },
    /** As when a person presses Send on one of them. */
    release: (id: string) =>
      change((all) =>
        all.map((message) => {
          const { leftOver: _leftOver, ...free } = message;
          return message.id === id ? free : message;
        }),
      ),
    left: () =>
      (thread.snapshot()?.queuedMessages ?? []).map(({ text, mode, leftOver }) => [
        text,
        mode,
        leftOver,
      ]),
    idle: () => until(() => thread.snapshot()?.status === "idle"),
  };
}

/** Time for what must not happen. */
const rest = () => new Promise((resolve) => setTimeout(resolve, 100));
const aside = (...texts: string[]) => texts.map((text) => [text, "followUp", "notSent"]);

await test("after a Stop everything that waited still does, also after a restart, until a person sends or deletes it", async (t) => {
  const thread = await working(t);
  const attachments = [
    { kind: "image", mimeType: "image/png", data: "iVBORw0KGgo=", name: "a.png" },
    { kind: "file", mimeType: "text/plain", name: "note.txt", fsPath: "/tmp/note.txt" },
  ] as const;
  await thread.queue("A", { id: "a" });
  await thread.queue("B", { id: "b", mode: "steer" });
  await thread.queue("C", { id: "c" });
  await thread.change((all) =>
    all.map((each) => (each.id === "a" ? { ...each, attachments } : each)),
  );
  await thread.stopNow();
  assert.deepEqual(thread.left(), aside("A", "B", "C"));
  assert.equal(thread.asked.length, 2);

  // Something else that is sent takes none of them along.
  assert.equal(await thread.send("Third"), "sent");
  await rest();
  assert.deepEqual(thread.asked.at(-1), ["First", "Second", "Third"]);
  await thread.restart();
  await rest();
  assert.deepEqual(thread.left(), aside("A", "B", "C"));
  assert.deepEqual(thread.snapshot()?.queuedMessages?.[0]?.attachments, attachments);
  assert.equal(thread.asked.length, 3);

  await thread.release("b");
  await until(() => thread.asked.length === 4);
  await thread.idle();
  assert.deepEqual(thread.asked.at(-1), ["First", "Second", "Third", "B"]);
  assert.equal(await thread.remove("c"), true);
  assert.deepEqual(thread.left(), aside("A"));
});

await test("a Stop tells that each waits, so that no row goes on showing one as sent", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a", mode: "steer" });
  await thread.queue("B", { id: "b" });
  await thread.stopNow();
  assert.deepEqual(
    thread.returned.map(({ id, leftOver }) => [id, leftOver]),
    [
      ["a", "notSent"],
      ["b", "notSent"],
    ],
  );
});

await test("what waited can be changed and removed at once after a Stop, also while the turn takes long to end", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  await thread.queue("B", { id: "b" });
  const stopped = thread.stop();
  await until(() => thread.returned.length === 2);
  assert.equal(await thread.remove("a"), true);
  assert.deepEqual(thread.left(), aside("B"));
  assert.equal(thread.snapshot()?.status, "running");
  thread.answer.release();
  await Promise.all([stopped, thread.second]);
  await rest();
  assert.deepEqual(thread.left(), aside("B"));
  assert.equal(thread.asked.length, 2);
});

await test("a message that Pi took right before a Stop is in the thread once, and waits no more", async (t) => {
  const taking = pause(t);
  let holdTurn = false;
  const thread = await working(t, (pi) => {
    pi.on("turn_start", () => (holdTurn ? taking.here() : undefined));
  });
  await thread.queue("A", { id: "a" });
  await thread.queue("B", { id: "b" });
  holdTurn = true;
  thread.answer.release();
  await taking.arrived;
  const stopped = thread.stop();
  await until(() => thread.returned.length > 0);
  // It is too late to take it back, so it is not told to be unsent either.
  assert.equal(await thread.remove("a"), false);
  assert.deepEqual(thread.left(), [["A", "followUp", undefined], ...aside("B")]);
  taking.release();
  await Promise.all([stopped, thread.second]);
  await rest();
  assert.deepEqual(
    thread.returned.map(({ id }) => id),
    ["b"],
  );
  assert.equal(thread.said().filter((text) => text === "A").length, 1);
  assert.deepEqual(thread.started, ["A"]);
  assert.deepEqual(thread.left(), aside("B"));
});

await test("a message that Pi took right before a Stop waits when its turn fails, and is not sent by itself", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  const { agent } = thread.session();
  let stopped: Promise<boolean> | undefined;
  agent.prepareNextTurnWithContext = async () => {
    agent.prepareNextTurnWithContext = undefined;
    stopped = thread.stop();
    throw new Error("preparing was stopped");
  };
  thread.answer.release();
  await thread.second;
  await stopped;
  await rest();
  assert.deepEqual(thread.left(), aside("A"));
  assert.equal(await thread.send("Third"), "sent");
  await rest();
  assert.deepEqual(thread.asked.at(-1), ["First", "Second", "Third"]);
  assert.deepEqual(thread.left(), aside("A"));
});

await test("a message that was just being added when a Stop came waits once, or is sent once", async (t) => {
  const adding = pause(t);
  const thread = await working(t, (pi) => {
    pi.on("input", async ({ text }) => {
      if (text === "A") await adding.here();
      return undefined;
    });
  });
  const added = thread.queue("A", { id: "a" });
  await adding.arrived;
  const stopped = thread.stop();
  adding.release();
  await added;
  thread.answer.release();
  await Promise.all([stopped, thread.second]);
  await rest();
  const sent = thread.said().filter((text) => text === "A").length;
  assert.equal(sent + thread.left().length, 1);
  assert.equal(await thread.send("Third"), "sent");
  await rest();
  assert.equal(thread.said().filter((text) => text === "A").length, sent);
});

for (const end of ["Stop", "quit"] as const)
  await test(`a ${end} while several are given to Pi, one by one, lets none of them through`, async (t) => {
    const [ending, addingA] = [pause(t), pause(t)];
    let holds = false;
    const seen: string[] = [];
    const thread = await working(t, (pi) => {
      pi.on("turn_end", () => (holds ? ending.here() : undefined));
      pi.on("input", async ({ text }) => {
        seen.push(text);
        if (text === "A") await addingA.here();
        return undefined;
      });
    });
    holds = true;
    // The answer is there, and Pi looks for more once this turn has ended.
    thread.answer.release();
    await ending.arrived;
    const added = thread.change((all) => [
      ...all,
      ...["A", "B", "C"].map((text) => ({
        id: text,
        mode: text === "B" ? ("steer" as const) : ("followUp" as const),
        text,
        createdAt: "",
        updatedAt: "",
      })),
    ]);
    await addingA.arrived;
    if (end === "quit") thread.stopSending();
    const stopped = end === "quit" ? thread.stopRuns() : thread.stop();
    addingA.release();
    await added;
    ending.release();
    await Promise.all([stopped, thread.second]);
    await rest();
    assert.deepEqual(thread.started, []);
    assert.equal(thread.asked.length, 2);
    assert.equal(seen.includes("B"), false);
    assert.equal(thread.session().pendingMessageCount, 0);
    assert.deepEqual(
      thread.left().map(([text]) => text),
      ["A", "B", "C"],
    );
    if (end === "Stop") assert.deepEqual(thread.left(), aside("A", "B", "C"));
  });

await test("a message told to be unsent is not taken in the moment in which Pi would get it", async (t) => {
  const [ending, looking] = [pause(t), pause(t)];
  let holds = false;
  const thread = await working(t, (pi) => {
    pi.on("turn_end", () => (holds ? ending.here() : undefined));
    pi.on("input", async ({ text }) => {
      if (text === "A") await looking.here();
      return undefined;
    });
  });
  holds = true;
  thread.answer.release();
  await ending.arrived;
  const { agent } = thread.session();
  const followUp = agent.followUp.bind(agent);
  // Pi looks for more at once, before anything can take it back.
  agent.followUp = (message) => {
    followUp(message);
    ending.release();
  };
  const added = thread.queue("A", { id: "a" });
  await looking.arrived;
  const stopped = thread.stop();
  await until(() => thread.returned.length === 1);
  looking.release();
  await added;
  ending.release();
  await Promise.all([stopped, thread.second]);
  await rest();
  assert.deepEqual(thread.started, []);
  assert.equal(thread.asked.length, 2);
  assert.deepEqual(thread.left(), aside("A"));
});

for (const way of ["queued", "sent as a correction"] as const)
  await test(`what was ${way} before a Stop, and has its turn only after it, waits as well, and what comes after the Stop is sent once`, async (t) => {
    const [ending, addingA] = [pause(t), pause(t)];
    let holds = false;
    const thread = await working(t, (pi) => {
      pi.on("turn_end", () => (holds ? ending.here() : undefined));
      pi.on("input", async ({ text }) => {
        if (text === "A") await addingA.here();
        return undefined;
      });
    });
    holds = true;
    thread.answer.release();
    await ending.arrived;
    const { agent } = thread.session();
    for (const mode of ["steer", "followUp"] as const) {
      const give = agent[mode].bind(agent);
      // Pi looks for more at once, before anything can take it back.
      agent[mode] = (message) => {
        give(message);
        ending.release();
      };
    }
    const first = thread.queue("A", { id: "a" });
    await addingA.arrived;
    const second =
      way === "queued"
        ? thread.queue("B", { id: "b" })
        : thread.driver().sendUserMessage(thread.ref, { text: "B", deliverAs: "steer" });
    // Time for it to get in line behind A.
    await rest();
    const stopped = thread.stop();
    const later = thread.queue("C", { id: "c" });
    addingA.release();
    await Promise.all([first, second, later]);
    ending.release();
    await Promise.all([stopped, thread.second]);
    await until(() => thread.asked.length === 3);
    await thread.idle();
    await rest();
    assert.deepEqual(thread.started, ["C"]);
    assert.equal(thread.asked.length, 3);
    assert.deepEqual(thread.asked.at(-1), ["First", "Second", "C"]);
    assert.deepEqual(thread.left(), aside("A", "B"));
  });

for (const [when, way] of [
  ["was just asked for", "queue"],
  ["was just asked for", "send"],
  ["is being kept", "send"],
  ["is being saved", "send"],
] as const)
  await test(`a Stop while a message ${when} (${way}) holds it back, and not the next one`, async (t) => {
    const [ending, busy] = [pause(t), pause(t)];
    let holds = false;
    const thread = await working(t, (pi) => {
      pi.on("turn_end", () => (holds ? ending.here() : undefined));
    });
    holds = true;
    thread.answer.release();
    await ending.arrived;
    const { agent } = thread.session();
    const given: string[] = [];
    for (const mode of ["steer", "followUp"] as const) {
      const give = agent[mode].bind(agent);
      agent[mode] = (message) => {
        given.push(mode);
        give(message);
      };
    }
    if (when === "is being saved") thread.whenSaved(busy.here);
    const sent =
      way === "queue"
        ? thread.queue("B", { id: "b" })
        : thread.driver().sendUserMessage(thread.ref, {
            text: "B",
            deliverAs: "steer",
            ...(when === "is being kept" ? { onKept: () => busy.here() } : {}),
          });
    if (when !== "was just asked for") await busy.arrived;
    const stopped = thread.stop();
    if (when !== "was just asked for") {
      // What the Stop does to the queue is over before the message gets there.
      await rest();
      busy.release();
    }
    await sent;
    assert.deepEqual(thread.left(), aside("B"));
    assert.deepEqual(given, []);
    const later = thread.queue("C", { id: "c" });
    ending.release();
    await Promise.all([later, stopped, thread.second]);
    await until(() => thread.asked.length === 3);
    await thread.idle();
    await rest();
    assert.equal(thread.asked.length, 3);
    assert.deepEqual(thread.asked.at(-1), ["First", "Second", "C"]);
    assert.deepEqual(thread.left(), aside("B"));
  });

for (const when of ["kept", "saved"] as const)
  await test(`a correction that is being ${when} until the stopped turn is over starts none of its own`, async (t) => {
    const busy = pause(t);
    const seen: string[] = [];
    const thread = await working(t, (pi) => {
      pi.on("input", ({ text }) => {
        seen.push(text);
        return undefined;
      });
    });
    if (when === "saved") thread.whenSaved(busy.here);
    const sent = thread.driver().sendUserMessage(thread.ref, {
      text: "B",
      deliverAs: "steer",
      ...(when === "kept" ? { onKept: () => busy.here() } : {}),
    });
    await busy.arrived;
    if (when === "saved") thread.whenSaved(async () => undefined);
    await thread.stopNow();
    await thread.idle();
    busy.release();
    await sent;
    await rest();
    assert.equal(thread.asked.length, 2);
    // An extension could do work of its own with it.
    assert.equal(seen.includes("B"), false);
    assert.deepEqual(thread.left(), aside("B"));
    assert.equal(await thread.send("Third"), "sent");
    await rest();
    assert.deepEqual(thread.asked.at(-1), ["First", "Second", "Third"]);
  });

await test("a correction that an extension still looks at when a Stop comes waits, and does not go out", async (t) => {
  const looking = pause(t);
  const thread = await working(t, (pi) => {
    pi.on("input", async ({ text }) => {
      if (text === "A") await looking.here();
      return undefined;
    });
  });
  const given = thread.driver().sendUserMessage(thread.ref, { text: "A", deliverAs: "steer" });
  await looking.arrived;
  const stopped = thread.stop();
  looking.release();
  await given;
  thread.answer.release();
  await Promise.all([stopped, thread.second]);
  await rest();
  assert.deepEqual(thread.started, []);
  assert.deepEqual(thread.left(), aside("A"));
  assert.equal(thread.asked.length, 2);
});

await test("a message that Pi could not save as a Stop came waits, and is not sent by itself", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  const manager = thread.session().sessionManager;
  const persist = manager._persist.bind(manager);
  let stopped: Promise<boolean> | undefined;
  manager._persist = (entry) => {
    if (entry.type !== "message" || entry.message.role !== "user") return persist(entry);
    manager._persist = persist;
    stopped = thread.stop();
    throw new Error("no room for the message");
  };
  thread.answer.release();
  await thread.second;
  await stopped;
  await until(() => thread.left().length > 0);
  assert.deepEqual(thread.left(), aside("A"));
  assert.equal(await thread.send("Third"), "sent");
  await rest();
  assert.deepEqual(thread.asked.at(-1), ["First", "Second", "Third"]);
  assert.deepEqual(thread.left(), aside("A"));
});

await test("a Stop while a message that failed is on its way back holds it back as well", async (t) => {
  const adding = pause(t);
  const thread = await working(t, (pi) => {
    pi.on("input", async ({ text }) => {
      if (text === "B") await adding.here();
      return undefined;
    });
  });
  await thread.queue("A", { id: "a" });
  const manager = thread.session().sessionManager;
  const persist = manager._persist.bind(manager);
  let added: Promise<void> | undefined;
  manager._persist = (entry) => {
    if (entry.type !== "message" || entry.message.role !== "user") return persist(entry);
    manager._persist = persist;
    // What comes back waits until this is done.
    added = thread.queue("B", { id: "b" });
    throw new Error("no room for the message");
  };
  thread.answer.release();
  await adding.arrived;
  await rest();
  const stopped = thread.stop();
  adding.release();
  await Promise.all([added, stopped, thread.second]);
  await rest();
  // It was never told to go out by itself again, not even for a moment.
  assert.deepEqual([...new Set(thread.returned.map(({ leftOver }) => leftOver))], ["notSent"]);
  assert.deepEqual(thread.left(), aside("A", "B"));
  assert.equal(thread.session().pendingMessageCount, 0);
});
