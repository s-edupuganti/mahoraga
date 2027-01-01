import { spokenMessages } from "@pi-gui/pi-sdk-driver";
import { parseCrossProjectMessage } from "../../contracts/thread-message";
import type { SearchReply, SearchRequest } from "./thread-search";
import { createThreadTexts } from "./thread-texts";

/** A new letter ends the search before it, which has to wait for this at most, and one file. */
const READ_FOR_MS = 200;

/** A process of its own, so that reading many large files never holds up the app. */
const texts = createThreadTexts((file) =>
  spokenMessages(file).map(({ id, createdAt, role, text }) => ({
    id,
    createdAt,
    text: (role === "user" && parseCrossProjectMessage(text)?.body) || text,
  })),
);

process.parentPort.on("message", ({ data }) => {
  const { id, threads, words } = data as SearchRequest;
  const reply: SearchReply = { id, answer: texts.search(threads, words, READ_FOR_MS) };
  process.parentPort.postMessage(reply);
});
