import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Loaded before every test file: without it Pi saves test threads in the person's own ~/.pi. */
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-sdk-driver-agent-"));
