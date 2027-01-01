import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { builtInScreenTool } from "../../contracts/screen-driver-tools";
import { isFastScreenTool, screenToolName } from "../../contracts/screen-tools";
import { surfaceOf } from "../../contracts/tool-surface";

export type Message = ContextEvent["messages"][number];
export type ScreenCapture = Extract<Message, { role: "toolResult" }>;
type Part = ScreenCapture["content"][number];
export type Picture = Extract<Part, { type: "image" }>;

/**
 * A provider can only reuse what it read before while the start of the conversation stays the same.
 * So older pictures leave in batches: one by one would change that start with every picture.
 */
const MAX_LIVE_CAPTURES = 4;
const PRUNE_BATCH = 3;
const KEPT_AFTER_PRUNE = MAX_LIVE_CAPTURES + 1 - PRUNE_BATCH;

const PICTURE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

const showsScreen = (toolName: string) =>
  screenToolName(toolName) === "observe" ||
  isFastScreenTool(toolName) ||
  builtInScreenTool(toolName) !== undefined;

const pictureCount = ({ content }: ScreenCapture) =>
  content.filter((part) => part.type === "image").length;

/**
 * Whether a script's pictures can only be of the screen. Its record does not say which step a
 * picture came from, so one other step that can bring a picture, or a gap, makes it uncertain.
 */
function onlyShowsScreen({ nestedCalls }: ScreenCapture): boolean {
  return (
    nestedCalls?.complete === true &&
    nestedCalls.calls.some(({ name, status }) => showsScreen(name) && status === "ok") &&
    nestedCalls.calls.every(({ name, arguments: input }) =>
      name === "read" ? readsCapture(name, input) : surfaceOf(name) !== "chat",
    )
  );
}

export function isScreenCapture(message: Message): message is ScreenCapture {
  return (
    message.role === "toolResult" &&
    pictureCount(message) > 0 &&
    (showsScreen(message.toolName) || onlyShowsScreen(message))
  );
}

/**
 * The captures whose pictures leave the conversation. The fifth live picture sends the oldest three
 * away. A script may bring several: they leave together, but never while its result is the newest.
 * A picture that came after the newest assistant message stays, as the model has not seen it yet.
 * More messages only ever add to this list.
 */
export function olderCaptures(messages: readonly Message[]): readonly ScreenCapture[] {
  const captures: ScreenCapture[] = [];
  const counts: number[] = [];
  let seen: number | undefined;
  let live = 0;
  let dropped = 0;
  for (const message of messages) {
    if (message.role === "assistant") seen = captures.length;
    if (!isScreenCapture(message)) continue;
    const mayLeave = seen ?? captures.length;
    captures.push(message);
    counts.push(pictureCount(message));
    live += counts.at(-1) ?? 0;
    if (live <= MAX_LIVE_CAPTURES) continue;
    while (dropped < mayLeave && live > KEPT_AFTER_PRUNE) {
      live -= counts[dropped] ?? 0;
      dropped += 1;
    }
  }
  return captures.slice(0, dropped);
}

export function capturePath(sessionFile: string, takenAt: number, picture: Picture): string {
  const time = new Date(takenAt).toISOString().replace(/[:.]/g, "-");
  const hash = createHash("sha256").update(picture.data).digest("hex").slice(0, 12);
  const extension = PICTURE_EXTENSIONS[picture.mimeType] ?? "jpg";
  return join(
    dirname(sessionFile),
    `${basename(sessionFile, ".jsonl")}.captures`,
    `${time}-${hash}.${extension}`,
  );
}

export function captureLine(takenAt: number, path: string): string {
  return `[Screen capture taken at ${new Date(takenAt).toISOString()}. A newer one replaced it here; the picture is saved at ${path}]`;
}

async function savePicture(path: string, picture: Picture): Promise<void> {
  if (existsSync(path)) {
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(partial, Buffer.from(picture.data, "base64"), { flag: "wx" });
    await rename(partial, path);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

export async function saveCapture(
  sessionFile: string,
  capture: Pick<ScreenCapture, "content" | "timestamp">,
): Promise<void> {
  for (const part of capture.content) {
    if (part.type === "image") {
      await savePicture(capturePath(sessionFile, capture.timestamp, part), part);
    }
  }
}

async function shortenCapture(sessionFile: string, capture: ScreenCapture): Promise<ScreenCapture> {
  const shorten = async (part: Part): Promise<Part> => {
    if (part.type !== "image") {
      return part;
    }
    const path = capturePath(sessionFile, capture.timestamp, part);
    try {
      await savePicture(path, part);
    } catch {
      return part;
    }
    return { type: "text", text: captureLine(capture.timestamp, path) };
  };
  return { ...capture, content: await Promise.all(capture.content.map(shorten)) };
}

export async function shortenOlderCaptures(
  sessionFile: string,
  messages: readonly Message[],
): Promise<Message[]> {
  const older = new Set<Message>(olderCaptures(messages));
  return Promise.all(
    messages.map((message) =>
      older.has(message) && isScreenCapture(message)
        ? shortenCapture(sessionFile, message)
        : message,
    ),
  );
}

/** Whether a step reads a saved screen picture back. */
export function readsCapture(toolName: string, input: unknown): boolean {
  if (toolName !== "read" || typeof input !== "object" || input === null) return false;
  return "path" in input && /\.captures\//.test(String(input.path));
}

/** Names no file: whoever reads this may not be the one the pictures are for. */
function withoutPictures<T extends Message>(message: T): T {
  if (message.role !== "toolResult") return message;
  return {
    ...message,
    content: message.content.map((part): Part =>
      part.type === "image" ? { type: "text", text: "[A picture of the screen was here.]" } : part,
    ),
  };
}

/** For the model that works the screen: the newest few, in the same batches as for the chat's. */
export function keepNewestPicture(messages: readonly Message[]): Message[] {
  const older = new Set<Message>(olderCaptures(messages));
  return messages.map((message) => (older.has(message) ? withoutPictures(message) : message));
}

/**
 * For the chat's model while another one works the screen. A script or `read` may have brought a
 * picture of the screen too, and one whose record has gaps counts as if it had.
 */
export function dropScreenPictures(messages: readonly Message[]): Message[] {
  const readBack = new Set(
    messages.flatMap((message) =>
      message.role === "assistant"
        ? message.content.flatMap((part) =>
            part.type === "toolCall" && readsCapture(part.name, part.arguments) ? [part.id] : [],
          )
        : [],
    ),
  );
  const mayShowScreen = (message: Message) =>
    message.role === "toolResult" &&
    (surfaceOf(message.toolName) === "screen" ||
      readBack.has(message.toolCallId) ||
      message.nestedCalls?.complete === false ||
      message.nestedCalls?.calls.some(
        (call) => surfaceOf(call.name) === "screen" || readsCapture(call.name, call.arguments),
      ) === true);
  return messages.map((message) => (mayShowScreen(message) ? withoutPictures(message) : message));
}
