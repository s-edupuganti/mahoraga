import {
  readElementRow,
  readLaunched,
  readWindowLine,
  type ScreenElement,
  type ScreenElementsDetails,
  type ScreenNames,
  type ScreenWindow,
} from "../../contracts/built-in-screen-words";
import {
  BUILT_IN_SCREEN_BATCH_TOOL,
  batchStep,
  builtInScreenTool,
  type Input,
  isRecord,
} from "../../contracts/screen-driver-tools";

interface Snapshot {
  readonly id: string;
  readonly pid: number;
  readonly rows: ReadonlyMap<number, ScreenElement | undefined>;
}

interface ToolResult {
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly content: readonly { readonly type: string; readonly text?: string }[];
  readonly isError: boolean;
}

const MAX_APPS = 100;
const MAX_WINDOWS = 200;
const MAX_SNAPSHOTS = 20;
const MAX_ROWS = 2_000;
const REINDEXED = /^\s*reindexed:/m;

function keep<Key, Value>(map: Map<Key, Value>, key: Key, value: Value, limit: number): void {
  map.delete(key);
  map.set(key, value);
  const [oldest] = map.keys();
  if (map.size > limit && oldest !== undefined) map.delete(oldest);
}

function elementRows(text: string): Snapshot["rows"] {
  const rows = new Map<number, ScreenElement | undefined>();
  for (const line of text.split("\n")) {
    const element = readElementRow(line);
    if (!element) continue;
    if (rows.has(element.row)) rows.set(element.row, undefined);
    else if (rows.size < MAX_ROWS) rows.set(element.row, element);
  }
  return rows;
}

function renumbered(
  base: Snapshot["rows"],
  added: readonly number[],
  changed: readonly number[],
  removed: readonly number[],
  elements: number,
): { readonly rows: Map<number, ScreenElement | undefined>; readonly said: string } | undefined {
  const coming = new Set(added);
  const going = new Set(removed);
  const redrawn = new Set(changed);
  if (coming.size + redrawn.size + going.size < added.length + changed.length + removed.length) {
    return undefined;
  }
  if (removed.some((row) => base.get(row) === undefined)) return undefined;
  if (base.size - going.size + coming.size !== elements) return undefined;
  if (added.some((row) => row >= elements)) return undefined;
  const rows = new Map<number, ScreenElement | undefined>();
  const ranges: { first: number; last: number; by: number }[] = [];
  let range: (typeof ranges)[number] | undefined;
  let next = 0;
  for (const [old, element] of [...base].sort(([one], [other]) => one - other)) {
    if (going.has(old)) {
      range = undefined;
      continue;
    }
    while (coming.has(next)) next++;
    const by = next - old;
    if (range?.by !== by) range = undefined;
    if (by !== 0 && !redrawn.has(next)) {
      if (range) range.last = old;
      else ranges.push((range = { first: old, last: old, by }));
    }
    rows.set(next++, element);
  }
  if (changed.some((row) => !rows.has(row))) return undefined;
  const said = ranges.map(
    ({ first, last, by }) => `reindexed: [${first}-${last}] -> [${first + by}-${last + by}]`,
  );
  return { rows, said: said.join("\n") };
}

function changedRows(
  body: string,
  id: string,
  base: Snapshot,
  elements: number,
): Snapshot["rows"] | undefined {
  const [first = "", ...lines] = body.split("\n");
  const same =
    /^no change since (\S+);.* Rows and indices are as before; use snapshot_id (\S+) in /;
  const [, sameAs, sameId] = same.exec(first) ?? [];
  if (sameAs !== undefined) return sameAs === base.id && sameId === id ? base.rows : undefined;
  const [, since, ...counts] =
    /^since (\S+): (\d+) added, (\d+) changed, (\d+) removed\./.exec(first) ?? [];
  if (since !== base.id) return undefined;
  const marked = (mark: string) =>
    lines.map((line) => line.trimStart()).filter((line) => line.startsWith(`${mark} `));
  const [added, changed, removed] = ["+", "~", "-"].map(marked);
  if (!added || !changed || !removed) return undefined;
  if ([added, changed, removed].some((found, index) => found.length !== Number(counts[index]))) {
    return undefined;
  }
  const rowOf = (line: string) => {
    const [, row] = /^. \[(\d+)\]/.exec(line) ?? [];
    return row === undefined ? undefined : Number(row);
  };
  const reindexed = lines.findIndex((line) => REINDEXED.test(line));
  let rows = new Map(base.rows);
  if (reindexed >= 0) {
    const numbers = (found: readonly string[]) =>
      found.map(rowOf).filter((row) => row !== undefined);
    const moved = renumbered(
      base.rows,
      numbers(added),
      numbers(changed),
      numbers(removed),
      elements,
    );
    const said = lines
      .slice(reindexed)
      .join("\n")
      .replace(/\s*(?:\nInvalidated snapshots [^\n:]*: their element_tokens are stale\.)?\s*$/, "");
    const only = reindexed === added.length + changed.length + removed.length;
    if (!moved || !only || said !== moved.said) return undefined;
    rows = moved.rows;
  }
  // Text on the screen can hold a line like a row, so a number that stands for two is not named.
  const unsure = (row: number) => rows.has(row) && rows.get(row) === undefined;
  if (reindexed < 0) {
    for (const row of removed.map(rowOf)) if (row !== undefined && !unsure(row)) rows.delete(row);
  }
  const seen = new Set<number>();
  const name = (line: string, taken: (row: number) => boolean) => {
    const row = rowOf(line);
    if (row === undefined) return;
    const element = readElementRow(line.replace(/^./, "-"));
    rows.set(row, seen.has(row) || taken(row) ? undefined : element);
    seen.add(row);
  };
  for (const line of changed) name(line, unsure);
  for (const line of added) name(line, (row) => rows.has(row));
  return rows.size > MAX_ROWS ? undefined : rows;
}

/** A window's own title: the one its first row gives, without the app's name at its end. */
function titleOf({ name }: ScreenElement, app: string): string | undefined {
  const tail = ` - ${app}`;
  return (name?.endsWith(tail) ? name.slice(0, -tail.length) : name) || undefined;
}

function stepInputs(tool: string, input: Input): readonly (Input | undefined)[] {
  if (tool !== BUILT_IN_SCREEN_BATCH_TOOL) return [input];
  return Array.isArray(input.steps) ? input.steps.map((step) => batchStep(step)?.[1]) : [];
}

export function stepElements(
  toolName: string,
  input: Input,
  names: ScreenNames,
): ScreenElementsDetails | undefined {
  const tool = builtInScreenTool(toolName);
  if (tool === undefined) return undefined;
  const found = stepInputs(tool, input).flatMap((step) => {
    const token = step?.element_token;
    const element = typeof token === "string" ? names.element(token) : undefined;
    if (typeof token !== "string" || !element || element.unreadable) return [];
    const { role, name } = element;
    return [[token, name === undefined ? { role } : { role, name }] as const];
  });
  return found.length > 0 ? { screenElements: Object.fromEntries(found) } : undefined;
}

/**
 * Whether a read lists only the rows that match. The row whose number a text on the screen imitates
 * can then be missing, so that nothing tells the imitation from a row.
 */
function onlyMatches(tool: string, input: Input): boolean {
  const steps = stepInputs(tool, input);
  const reads = tool === BUILT_IN_SCREEN_BATCH_TOOL ? [input.observe, ...steps] : steps;
  return reads.some(
    (read) => isRecord(read) && typeof read.query === "string" && read.query.trim() !== "",
  );
}

function observedText(tool: string, text: string): string | undefined {
  if (tool === "get_window_state") return text;
  if (tool !== BUILT_IN_SCREEN_BATCH_TOOL) return undefined;
  const parts = text.split(/^observation: .*\n(?=window_id=)/m);
  return parts.length === 2 ? parts[1] : undefined;
}

function withListing(texts: readonly string[]): readonly string[] {
  const listings = texts.flatMap((text, index) => (text.startsWith("window_id=") ? [index] : []));
  const [at = 0] = listings;
  if (at === 0 || listings.length > 1) return texts;
  return [...texts.slice(0, at - 1), `${texts[at - 1]}\n${texts[at]}`, ...texts.slice(at + 1)];
}

export function createScreenNames(): ScreenNames & {
  readonly received: (result: ToolResult) => void;
} {
  const apps = new Map<unknown, string>();
  const windows = new Map<unknown, ScreenWindow>();
  const snapshots = new Map<number, Snapshot>();

  const forget = (ids: readonly (string | undefined)[]) => {
    for (const [windowId, { id }] of snapshots) if (ids.includes(id)) snapshots.delete(windowId);
  };

  const observe = (text: string, wholeRead: boolean, matchesOnly: boolean) => {
    const [, windowId, pid, id, body = ""] =
      /^window_id=(\d+) pid=(\d+) [^\n]*?\bsnapshot_id=(\S+)[^\n]*\n+([^]*)$/.exec(text) ?? [];
    if (id === undefined) return;
    const base = snapshots.get(Number(windowId));
    snapshots.delete(Number(windowId));
    forget([id]);
    const changes = /^(?:no change )?since /.test(body);
    const afterSince = body.replace(/^since=.*; full read follows\.\n/, "");
    const whole = wholeRead || afterSince.startsWith(`element_token for row [N] = ${id}:N`);
    const read = changes
      ? base?.pid === Number(pid)
        ? changedRows(body, id, base, Number(/ elements=(\d+) /.exec(text)?.[1]))
        : undefined
      : whole && !REINDEXED.test(body)
        ? elementRows(body)
        : undefined;
    const rows = read && matchesOnly ? new Map([...read].filter(([row]) => row === 0)) : read;
    if (rows) keep(snapshots, Number(windowId), { id, pid: Number(pid), rows }, MAX_SNAPSHOTS);
    // The title may have changed since the window was listed. A read that does not show it leaves
    // it unknown.
    const listed = windows.get(Number(windowId));
    if (!listed) return;
    const root = listed.pid === Number(pid) ? rows?.get(0) : undefined;
    if (root && !root.unreadable) {
      keep(windows, listed.id, { ...listed, title: titleOf(root, listed.app) }, MAX_WINDOWS);
    } else {
      windows.delete(listed.id);
    }
  };

  const read = (tool: string, input: ToolResult["input"], text: string) => {
    const observed = observedText(tool, text);
    if (observed === undefined) {
      forget([...text.matchAll(/\bsnapshot_id=(\S+)/g)].map(([, id]) => id));
    } else {
      const wholeRead = tool === "get_window_state" && (input.since ?? null) === null;
      observe(observed, wholeRead, onlyMatches(tool, input));
    }
    for (const [, ids = ""] of text.matchAll(/^Invalidated snapshots ([^\n:]*):/gm)) {
      forget(ids.split(/\W+/));
    }
    if (tool === "list_windows") {
      for (const window of text.split("\n").map(readWindowLine)) {
        if (!window) continue;
        keep(apps, window.pid, window.app, MAX_APPS);
        keep(windows, window.id, window, MAX_WINDOWS);
      }
    } else if (tool === "launch_app") {
      const launched = readLaunched(text);
      if (!launched) return;
      const { app, pid } = launched;
      keep(apps, pid, app, MAX_APPS);
      for (const line of text.split("\n")) {
        const window = readWindowLine(line.replace(/^- /, () => `- ${app} (pid ${pid}) `));
        if (window) keep(windows, window.id, window, MAX_WINDOWS);
      }
    }
  };

  return {
    received: ({ toolName, input, content, isError }) => {
      const tool = builtInScreenTool(toolName);
      if (tool === undefined || isError) return;
      const texts = content.flatMap(({ text }) => (text === undefined ? [] : [text]));
      const batch = tool === BUILT_IN_SCREEN_BATCH_TOOL;
      for (const text of batch ? withListing(texts) : texts) read(tool, input, text);
    },
    app: (pid) => apps.get(pid),
    window: (id) => windows.get(id),
    element: (token) => {
      const [, id, row] = /^(.+):(\d+)$/.exec(token) ?? [];
      for (const [windowId, snapshot] of snapshots) {
        const element = snapshot.id === id ? snapshot.rows.get(Number(row)) : undefined;
        if (element) return { ...element, windowId, pid: snapshot.pid };
      }
      return undefined;
    },
  };
}
