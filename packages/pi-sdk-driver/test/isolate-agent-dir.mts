import { temporaryFolder } from "../../../scripts/temporary-folder.mjs";

/** Loaded before every test file: without it Pi saves test threads in the person's own ~/.pi. */
process.env.PI_CODING_AGENT_DIR = temporaryFolder("pi-sdk-driver-agent-");
