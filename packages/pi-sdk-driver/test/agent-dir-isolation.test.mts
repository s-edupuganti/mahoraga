import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

await test("driver tests never use the person's own Pi folder", () => {
  assert.ok(getAgentDir().startsWith(join(tmpdir(), "pi-sdk-driver-agent-")), getAgentDir());
});
