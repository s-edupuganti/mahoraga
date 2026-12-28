import test from "node:test";
import assert from "node:assert/strict";
import { readMachineId } from "../dist/machine-id.js";

const unexpected = async (): Promise<string> => {
  throw new Error("must not be read on this platform");
};

await test("macOS uses the hardware UUID from ioreg", async () => {
  const read = (uuid: string) =>
    readMachineId({
      platform: "darwin",
      runIoreg: async () => `{\n  "IOPlatformUUID" = "${uuid}"\n  "model" = <"Mac">\n}\n`,
      readMachineIdFile: unexpected,
    });
  const id = await read("AAAA-1111");
  assert.ok(id);
  assert.equal(await read("AAAA-1111"), id);
  assert.notEqual(await read("BBBB-2222"), id);
  assert.ok(!id.includes("AAAA-1111"), "the raw hardware id is not exposed");
});

await test("Linux uses /etc/machine-id", async () => {
  const id = await readMachineId({
    platform: "linux",
    runIoreg: unexpected,
    readMachineIdFile: async () => "0123456789abcdef\n",
  });
  assert.ok(id);
});

await test("there is no machine id on failure, empty output or another platform", async () => {
  const sources = { runIoreg: unexpected, readMachineIdFile: unexpected };
  assert.equal(await readMachineId({ ...sources, platform: "darwin" }), undefined);
  assert.equal(await readMachineId({ ...sources, platform: "linux" }), undefined);
  assert.equal(await readMachineId({ ...sources, platform: "win32" }), undefined);
  assert.equal(
    await readMachineId({ ...sources, platform: "darwin", runIoreg: async () => "{}" }),
    undefined,
  );
  assert.equal(
    await readMachineId({ ...sources, platform: "linux", readMachineIdFile: async () => "\n" }),
    undefined,
  );
});
