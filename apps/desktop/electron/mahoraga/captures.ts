import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { isFastScreenTool, screenToolName } from "../../contracts/screen-tools";

export type Message = ContextEvent["messages"][number];
export type ScreenCapture = Extract<Message, { role: "toolResult" }>;
type Part = ScreenCapture["content"][number];
export type Picture = Extract<Part, { type: "image" }>;

const PICTURE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function isScreenCapture(message: Message): message is ScreenCapture {
  return (
    message.role === "toolResult" &&
    (screenToolName(message.toolName) === "observe" || isFastScreenTool(message.toolName)) &&
    message.content.some((part) => part.type === "image")
  );
}

export function olderCaptures(messages: readonly Message[]): readonly ScreenCapture[] {
  return messages.filter(isScreenCapture).slice(0, -1);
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

/**
 * The messages without their screen pictures, or with only the newest. It names no file: whoever
 * reads this may not be the one the pictures are for.
 */
export function dropPictures(
  messages: readonly Message[],
  { keepNewest }: { readonly keepNewest: boolean },
): Message[] {
  const newest = keepNewest ? messages.filter(isScreenCapture).at(-1) : undefined;
  return messages.map((message) =>
    message !== newest && isScreenCapture(message)
      ? {
          ...message,
          content: message.content.map((part): Part =>
            part.type === "image"
              ? { type: "text", text: "[A picture of the screen was here.]" }
              : part,
          ),
        }
      : message,
  );
}
