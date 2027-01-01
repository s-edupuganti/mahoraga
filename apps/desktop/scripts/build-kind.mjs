import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const built = fileURLToPath(new URL("../out/main/build-kind.txt", import.meta.url));

/** "normal", or "test" for a build that other programs can work from outside. */
export async function readBuildKind(executable, platform = process.platform) {
  const resources = platform === "darwin" ? "../Resources" : "resources";
  return readKind(path.join(path.dirname(await realpath(executable)), resources, "build-kind.txt"));
}

async function readKind(file) {
  const kind = (await readFile(file, "utf8")).trim();
  if (kind !== "normal" && kind !== "test") throw new Error(`${file} says "${kind}"`);
  return kind;
}

/**
 * `beforePack` in electron-builder.yml. What people download is never a test build, also not when
 * the switch for it was left on.
 */
export async function beforePack({ targets }, file = built) {
  if ((await readKind(file)) === "normal") return;
  const archives = targets.map(({ name }) => name).filter((name) => name !== "dir");
  if (archives.length > 0) {
    throw new Error(
      `A test build is only for tests, so it is made with --dir and not as ${archives.join(", ")}. ` +
        "Unset MAHORAGA_TEST_BUILD for the normal build.",
    );
  }
}
