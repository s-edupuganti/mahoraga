import assert from "node:assert/strict";
import test from "node:test";
import { openAskingThread, type Ask } from "./fixtures/asking-thread.mts";

await test("a question that is out of time says so, and an answer after that is not taken", async (t) => {
  const { ask, respond } = await openAskingThread(t);

  for (const [timeout, question, nothing, late] of [
    [1, (ui) => ui.confirm("Go on?", "", { timeout: 1 }), false, { confirmed: true }],
    [0, (ui) => ui.select("Which?", ["A"], { timeout: 0 }), undefined, { value: "A" }],
    [1, (ui) => ui.input("Name?", "", { timeout: 1 }), undefined, { value: "me" }],
  ] as const satisfies readonly (readonly [number, Ask, unknown, object])[]) {
    const { answer, request, dismissal, command } = ask(question);
    const { requestId } = await request;
    assert.equal(await answer, nothing, `after ${timeout} ms`);
    assert.deepEqual(await dismissal, { kind: "dismiss", requestId, timedOut: true });
    assert.equal(await respond({ requestId, ...late }), false);
    await command;
  }

  const { answer, request, dismissal, command } = ask((ui) =>
    ui.confirm("Go on?", "", { timeout: 60_000 }),
  );
  void dismissal.then(() => assert.fail("it was answered in time"));
  const { requestId } = await request;
  assert.equal(await respond({ requestId, confirmed: true }), true);
  assert.equal(await answer, true);
  assert.equal(await respond({ requestId, confirmed: true }), false);
  await command;
});
