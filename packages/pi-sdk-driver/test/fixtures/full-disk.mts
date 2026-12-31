import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";
import { transformMessages } from "@earendil-works/pi-ai/api/transform-messages";

/**
 * A disk on which what is added to a file can find no room. `room` says how many bytes fit, or
 * undefined for all of it. As a real one, it takes what fits and then fails.
 */
export function fullDisk(
  t: Pick<TestContext, "after" | "mock">,
  room: (text: string) => number | undefined = () => 0,
  code = "ENOSPC",
) {
  const { appendFileSync } = fs;
  const full = t.mock.method(fs, "appendFileSync", (target: string | number, text: string) => {
    const fits = room(text);
    if (fits === undefined) return appendFileSync(target, text);
    if (code === "ENOSPC") appendFileSync(target, Buffer.from(text).subarray(0, fits));
    throw Object.assign(new Error(`${code}: injected, write`), { code });
  });
  syncBuiltinESMExports();
  t.mock.method(console, "warn", () => undefined);
  const free = () => {
    full.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(free);
  return { free };
}

interface Sent {
  readonly role: string;
  readonly toolCallId?: string;
  readonly content:
    string | readonly { readonly type: string; readonly id?: string; readonly text?: string }[];
}

function afterPi(messages: readonly object[]): readonly Sent[] {
  const model = { provider: "p", api: "openai-completions", id: "m", input: ["text"] };
  return transformMessages(messages as never, model as never) as never;
}

/** What a provider gets of a request, after all that Pi does to it. */
export const asSent = (messages: readonly object[]) => JSON.stringify(afterPi(messages));

/** The results in a request. Throws unless every step has exactly one, right behind its reply. */
export function resultsOf(messages: readonly object[]) {
  const results: { readonly id: string; readonly text: string }[] = [];
  let open: string[] = [];
  const close = () => {
    if (open.length > 0) throw new Error(`No result for ${open.join(", ")}`);
  };
  for (const { role, toolCallId: id = "", content } of afterPi(messages)) {
    const parts = typeof content === "string" ? [] : content;
    if (role === "toolResult") {
      if (!open.includes(id)) throw new Error(`A result too many for ${id}`);
      open = open.filter((other) => other !== id);
      results.push({ id, text: parts.map(({ text = "" }) => text).join("") });
    } else {
      close();
      open = parts.flatMap((part) => (part.type === "toolCall" ? [part.id ?? ""] : []));
    }
  }
  close();
  return results;
}
