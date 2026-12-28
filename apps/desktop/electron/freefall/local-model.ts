/** Whether Freefall's "Local" provider has its model: one that Ollama keeps on this Mac. */
import { readFile } from "node:fs/promises";
import path from "node:path";

const DEFAULT_ADDRESS = "http://127.0.0.1:11434/v1";
/** `ollama` under `[base_urls]`, or `base_urls.ollama`, as Freefall reads its config file. */
const OWN_ADDRESS =
  /^[ \t]*(?:base_urls\.|\[base_urls\].*\n(?:(?![ \t]*\[).*\n)*[ \t]*)"?ollama"?[ \t]*=[ \t]*["']([^"'\n]+)["']/m;
const THIS_MAC = /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/;
const TIMEOUT_MS = 1_000;

/**
 * Asks for the list of models, as Freefall itself does; that starts no model. A server the person
 * set up on another computer is trusted instead of contacted.
 */
export async function hasLocalModel(home: string, model: string): Promise<boolean> {
  const config = await readFile(
    path.join(home, ".config", "freefall", "config.toml"),
    "utf8",
  ).catch(() => "");
  const address =
    process.env.FREEFALL_OLLAMA_BASE_URL || (OWN_ADDRESS.exec(config)?.[1] ?? DEFAULT_ADDRESS);
  try {
    if (!THIS_MAC.test(new URL(address).hostname)) return true;
    const response = await fetch(`${address.replace(/\/+$/, "")}/models`, {
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const { data } = (await response.json()) as { data: readonly { id: string }[] };
    return data.some(({ id }) => id === model || id === `${model}:latest`);
  } catch {
    return false;
  }
}
