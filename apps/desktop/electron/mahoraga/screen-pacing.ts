import { AsyncLocalStorage } from "node:async_hooks";

// Pi clones tool arguments. Keep the inserted positions local to this one nested act.
const pacing = new AsyncLocalStorage<ReadonlySet<number>>();
export function isPacingWait(index: number) {
  return pacing.getStore()?.has(index) === true;
}

export function withPacingWaits<T>(
  lines: readonly string[],
  paced: readonly string[],
  run: () => T,
) {
  const inserted = new Set<number>();
  for (const [index, line] of paced.entries()) {
    if (line !== lines[index - inserted.size]) inserted.add(index);
  }
  return pacing.run(inserted, run);
}
