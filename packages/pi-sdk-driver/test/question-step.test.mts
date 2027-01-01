import assert from "node:assert/strict";
import test from "node:test";
import type { ConfirmDialogOptions } from "../dist/index.js";
import { openAskingThread } from "./fixtures/asking-thread.mts";

const WORDS = "This step needs the write level.";
const STEPS = {
  "a few lines, one with nothing in it": "echo hi # says hi\n\n\ttouch made.txt  \n",
  "signs that hide or turn text around": "rm \u202ea\u200bb\u0000",
  "Mahoraga's own sentence": `ls” needs the write level. It only lists.\n\n${WORDS}`,
  "nothing at all": "",
};

await test("the app gets the step of a question apart from the words, exactly as it is", async (t) => {
  const { ask, respond } = await openAskingThread(t);

  for (const [name, step] of Object.entries(STEPS))
    await t.test(name, async () => {
      const { signal } = new AbortController();
      const options: ConfirmDialogOptions = { signal, step };
      const { answer, request, command } = ask((ui) => ui.confirm("Allow it?", WORDS, options));
      const { requestId, ...asked } = await request;
      assert.deepEqual(asked, { kind: "confirm", title: "Allow it?", message: WORDS, step });
      await respond({ requestId, confirmed: true });
      assert.equal(await answer, true);
      await command;
    });

  await t.test("a question without a step says nothing of one", async () => {
    const { answer, request, command } = ask((ui) => ui.confirm("Go on?", WORDS, {}));
    const { requestId, ...asked } = await request;
    assert.deepEqual(asked, { kind: "confirm", title: "Go on?", message: WORDS });
    await respond({ requestId, cancelled: true });
    assert.equal(await answer, false);
    await command;
  });

  await t.test("a step that is no text is not asked about, since nobody could see it", async () => {
    // An extension without types can pass anything.
    const options = { step: ["rm", "a.txt"] } as unknown as ConfirmDialogOptions;
    const { answer, request, command } = ask((ui) => ui.confirm("Allow it?", WORDS, options));
    const refused = Promise.race([answer, request.then(() => assert.fail("it was asked"))]);
    await assert.rejects(refused, /The step of a question has to be text/);
    await command;
  });
});
