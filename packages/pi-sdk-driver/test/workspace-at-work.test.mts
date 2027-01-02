import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { pause, setUp, until } from "./fixtures/scripted-thread.mts";

await test("a project is at work while a thread is made or forked into it", async (t) => {
  const f = await setUp(t);
  await f.send("first");
  const driver = f.driver();
  await until(() => !driver.isWorkspaceAtWork(f.ref.workspaceId));
  const path = join(dirname(f.session().sessionManager.getCwd()), "worktree");
  await mkdir(path);
  const target = { workspaceId: path, path };
  const { supervisor } = driver as unknown as {
    supervisor: { createAgentSessionRuntimeImpl: (options: unknown) => Promise<unknown> };
  };
  const create = supervisor.createAgentSessionRuntimeImpl;
  const ways = {
    made: () => driver.createSession(target),
    forked: () =>
      driver
        .forkSession(f.ref, { targetWorkspace: target, userMessageIndex: 0, position: "after" })
        .then(({ snapshot }) => snapshot),
  };
  for (const [way, make] of Object.entries(ways)) {
    for (const fails of [true, false]) {
      const opening = pause(t);
      supervisor.createAgentSessionRuntimeImpl = async (options) => {
        await opening.here();
        if (fails) throw new Error("no runtime");
        return create(options);
      };
      assert.equal(driver.isWorkspaceAtWork(path), false, way);
      const making = make();
      // A fork first looks for what it copies, and has nothing to do with the folder until then.
      if (way === "made") assert.equal(driver.isWorkspaceAtWork(path), true);
      await opening.arrived;
      assert.equal(driver.isWorkspaceAtWork(path), true, way);
      assert.equal(driver.isWorkspaceAtWork(f.ref.workspaceId), false, way);
      opening.release();
      if (fails) await assert.rejects(making, /no runtime/);
      else await driver.closeSession((await making).ref);
      assert.equal(driver.isWorkspaceAtWork(path), false, way);
    }
  }
  // A folder inside it goes with it.
  const inside = join(path, "inside");
  await mkdir(inside);
  const making = driver.createSession({ workspaceId: inside, path: inside });
  assert.equal(driver.isWorkspaceAtWork(path), true);
  assert.equal(driver.isWorkspaceAtWork(`${path}-2`), false);
  await driver.closeSession((await making).ref);
});
