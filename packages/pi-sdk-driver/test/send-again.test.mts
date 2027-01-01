import assert from "node:assert/strict";
import { chmod } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { isMessageSent } from "@pi-gui/session-driver";
import { setUp, until } from "./fixtures/scripted-thread.mts";

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** A thread whose second message got no answer, as with a key that is refused. */
async function unanswered(t: TestContext) {
  const thread = await setUp(t);
  const { send, whenAsked, driver, ref, session } = thread;
  assert.equal(await send("First"), "sent");
  whenAsked(async () => {
    throw new Error("401: refused");
  });
  await driver().sendUserMessage(ref, {
    text: "Second",
    attachments: [{ kind: "image", mimeType: "image/png", data: PIXEL, name: "dot.png" }],
  });
  whenAsked(async () => undefined);
  /** The row of the newest failure, which is what a window has when it asks to send again. */
  const failed = async () =>
    (await driver().getTranscript(ref)).filter(({ kind }) => kind === "failure").at(-1)?.id ?? "";
  return {
    ...thread,
    failed,
    /** What the app asks before it changes anything. */
    can: async (failure?: string) => driver().canSendAgain(ref, failure ?? (await failed())),
    again: async (failure?: string) =>
      driver()
        .sendUserMessage(ref, {
          text: "Second",
          attachments: [{ kind: "image", mimeType: "image/png", data: PIXEL, name: "dot.png" }],
          again: failure ?? (await failed()),
        })
        .then(
          () => "sent",
          (error: unknown) => (isMessageSent(error) ? "sent, with an error" : "not sent"),
        ),
    /** The pictures that the model has with the conversation. */
    pictures: () =>
      session()
        .messages.flatMap((message) =>
          message.role === "user" && Array.isArray(message.content) ? message.content : [],
        )
        .filter(({ type }) => type === "image").length,
    rows: async () =>
      (await driver().getTranscript(ref)).map((item) =>
        item.kind === "message" ? item.text : item.kind,
      ),
  };
}

await test("a message that got no answer takes its own place when it is sent again", async (t) => {
  const { asked, again, pictures, rows, said, saved, restart } = await unanswered(t);
  assert.deepEqual(await rows(), ["First", "Answer 1", "Second", "failure"]);
  assert.equal(await again(), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second"]);
  assert.equal(pictures(), 1);
  assert.deepEqual(said(), ["First", "Answer 1", "Second", "Answer 3"]);
  assert.deepEqual(await saved(), said());
  await restart();
  assert.deepEqual(await rows(), ["First", "Answer 1", "Second", "Answer 3"]);
});

await test("it can be sent again after a restart, and as often as it fails", async (t) => {
  const { asked, again, pictures, rows, restart, whenAsked } = await unanswered(t);
  await restart();
  whenAsked(async () => {
    throw new Error("Overloaded for good: insufficient_quota");
  });
  assert.equal(await again(), "sent");
  assert.deepEqual(await rows(), ["First", "Answer 1", "Second", "failure"]);
  whenAsked(async () => undefined);
  await restart();
  assert.equal(await again(), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second"]);
  assert.equal(pictures(), 1);
  assert.deepEqual(await rows(), ["First", "Answer 1", "Second", "Answer 4"]);
});

await test("the very first message of a thread can be sent again", async (t) => {
  const { asked, send, whenAsked, driver, ref, said, saved } = await setUp(t);
  whenAsked(async () => {
    throw new Error("401: refused");
  });
  await send("First");
  whenAsked(async () => undefined);
  const failure = (await driver().getTranscript(ref)).at(-1)!;
  assert.equal(failure.kind, "failure");
  await driver().sendUserMessage(ref, { text: "First", again: failure.id });
  assert.deepEqual(asked, [["First"], ["First"]]);
  assert.deepEqual(said(), ["First", "Answer 2"]);
  assert.deepEqual(await saved(), said());
});

await test("when it cannot be sent again, the thread stays as it was", async (t) => {
  const { asked, again, rows, file, session, restart, said, saved } = await unanswered(t);
  const before = await rows();
  const told = said();

  // Its file cannot be written to, so the message cannot be saved.
  await chmod(await file(), 0o444);
  assert.equal(await again(), "not sent");
  await chmod(await file(), 0o644);
  assert.deepEqual(await rows(), before);
  assert.deepEqual(said(), told);

  // Pi has no key, and does not begin.
  const prompt = session().prompt.bind(session());
  session().prompt = async () => {
    session().prompt = prompt;
    throw new Error("No API key found for sent-test.");
  };
  assert.equal(await again(), "not sent");
  assert.deepEqual(await rows(), before);
  assert.deepEqual(await saved(), told);
  assert.equal(asked.length, 2);

  await restart();
  assert.deepEqual(await rows(), before);
  assert.equal(await again(), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second"]);
});

await test("a message that only it could not save is back in its place after a restart", async (t) => {
  const { again, can, rows, refuseNextMessage, restart } = await unanswered(t);
  const before = await rows();
  assert.equal(await can(), true);
  refuseNextMessage();
  assert.equal(await again(), "not sent");
  assert.deepEqual(await rows(), before);
  await restart();
  assert.deepEqual(await rows(), before);
  assert.equal(await can(), true);
});

await test("steps that were done are not left behind, and the message is not given twice", async (t) => {
  const { asked, again, can, session, rows } = await unanswered(t);
  const { sessionManager } = session();
  const failed = sessionManager.getBranch().at(-1);
  assert.ok(failed?.type === "message" && failed.message.role === "assistant");
  sessionManager.appendMessage({
    ...failed.message,
    content: [{ type: "toolCall", id: "step", name: "bash", arguments: { command: "send mail" } }],
    stopReason: "toolUse",
  });
  sessionManager.appendMessage({
    role: "toolResult",
    toolCallId: "step",
    toolName: "bash",
    content: [{ type: "text", text: "done" }],
    isError: false,
    timestamp: Date.now(),
  });
  sessionManager.appendMessage(failed.message);
  session().refreshContext();
  const before = await rows();
  assert.deepEqual(before.slice(-4), ["Second", "failure", "tool", "failure"]);
  assert.equal(await can(), false);
  assert.equal(await again(), "not sent");
  assert.equal(asked.length, 2);
  assert.deepEqual(await rows(), before);
});

await test("a failure that a newer message followed is not sent again, and the newer one stays", async (t) => {
  const { asked, again, can, failed, rows, send, whenAsked, driver, ref } = await unanswered(t);
  const shown = await failed();
  whenAsked(async () => {
    throw new Error("401: refused");
  });
  assert.equal(await send("Third"), "sent");
  const before = await rows();
  assert.deepEqual(before, ["First", "Answer 1", "Second", "failure", "Third", "failure"]);
  const times = asked.length;
  assert.equal(await can(shown), false);
  assert.equal(await again(shown), "not sent");
  assert.equal(asked.length, times);
  assert.deepEqual(await rows(), before);

  // The newer one can be sent again itself.
  whenAsked(async () => undefined);
  await driver().sendUserMessage(ref, { text: "Third", again: await failed() });
  assert.equal(asked.at(-1)?.filter((text) => text === "Third").length, 1);
});

await test("a message with no reply at all is not taken for the failed one before it", async (t) => {
  const { asked, again, can, failed, rows, session } = await unanswered(t);
  const shown = await failed();
  session().sessionManager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "Third" }],
    timestamp: Date.now(),
  });
  session().refreshContext();
  const before = await rows();
  assert.equal(before.at(-1), "Third");
  const times = asked.length;
  assert.equal(await can(shown), false);
  assert.equal(await again(shown), "not sent");
  assert.equal(asked.length, times);
  assert.deepEqual(await rows(), before);
});

await test("a failure on a branch that the thread left is not sent again", async (t) => {
  const { asked, again, can, failed, rows, session, driver, ref, whenAsked } = await unanswered(t);
  const shown = await failed();
  const answered = session()
    .sessionManager.getBranch()
    .find((entry) => entry.type === "message" && entry.message.role === "assistant")!;
  await driver().navigateSessionTree(ref, answered.id);
  const [before, times] = [await rows(), asked.length];
  assert.deepEqual(before, ["First", "Answer 1"]);
  assert.equal(await can(shown), false);
  assert.equal(await again(shown), "not sent");
  assert.deepEqual(await rows(), before);

  // Also not when that branch ends with a failure as well.
  whenAsked(async () => {
    throw new Error("401: refused");
  });
  await driver().sendUserMessage(ref, { text: "Other" });
  assert.equal(await can(shown), false);
  assert.equal(await again(shown), "not sent");
  assert.equal(asked.length, times + 1);
  assert.deepEqual(await rows(), ["First", "Answer 1", "Other", "failure"]);
});

await test("a live failure has the ID that it has after a restart", async (t) => {
  const { send, hear, whenAsked, driver, ref, restart } = await setUp(t);
  const told: unknown[] = [];
  hear((event) => {
    if (event.type === "runFailed") told.push(event.failureId);
  });
  whenAsked(async () => {
    throw new Error("401: refused");
  });
  await send("First");
  await until(() => told.length === 1);
  await restart();
  assert.deepEqual(told, [(await driver().getTranscript(ref)).at(-1)!.id]);
});

await test("a missing key is told in plain words, and the message was not sent", async (t) => {
  const { driver, ref, session, hear } = await setUp(t);
  const failures: unknown[] = [];
  hear((event) => {
    if (event.type === "runFailed")
      failures.push([event.error.message, event.error.code, event.error.modelFailure]);
  });
  session().prompt = async () => {
    throw new Error("No API key found for sent-test.\n\nUse /login to log into a provider.");
  };
  const words = "sent-test has no key or sign-in here yet. Add one in Providers.";
  await assert.rejects(driver().sendUserMessage(ref, { text: "First" }), { message: words });
  assert.deepEqual(failures, [[words, "SEND_FAILED", { reason: "noKey", provider: "sent-test" }]]);
});

await test("a failure after a whole answer is not one to send the message again for", async (t) => {
  const { asked, can, again, failed, session } = await unanswered(t);
  const { sessionManager } = session();
  const failure = sessionManager.getBranch().at(-1);
  assert.ok(failure?.type === "message" && failure.message.role === "assistant");
  sessionManager.appendMessage({ ...failure.message, stopReason: "stop", errorMessage: undefined });
  sessionManager.appendMessage(failure.message);
  const times = asked.length;
  assert.equal(await can(await failed()), false);
  assert.equal(await again(), "not sent");
  assert.equal(asked.length, times);
});
