import { isMainThread } from "node:worker_threads";
import { temporaryFolder } from "../../../scripts/temporary-folder.mjs";

/** Loaded before every test file: without it Pi saves test threads in the person's own ~/.pi. Node
 * loads it again in each worker thread, which already has the folder of its test. */
if (isMainThread) process.env.PI_CODING_AGENT_DIR = temporaryFolder("pi-sdk-driver-agent-");
