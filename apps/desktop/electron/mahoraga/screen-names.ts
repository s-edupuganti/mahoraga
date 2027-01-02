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
  readonly elements: number;
  readonly rows: ReadonlyMap<number, ScreenElement | undefined>;
  readonly sure: boolean;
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

function keep<Key, Value>(map: Map<Key, Value>, key: Key, value: Value, limit: number): void {
  map.delete(key);
  map.set(key, value);
  const [oldest] = map.keys();
  if (map.size > limit && oldest !== undefined) map.delete(oldest);
}

// Text on the screen can hold a line like a row, so a number that stands for two is not named.
function elementRows(text: string, elements: number): Snapshot["rows"] {
  const rows = new Map<number, ScreenElement | undefined>();
  for (const line of text.split("\n")) {
    const row = Number(/^\s*- \[(\d+)\] /.exec(line)?.[1] ?? Number.NaN);
    if (!(row < elements)) continue;
    if (rows.has(row)) rows.set(row, undefined);
    else if (rows.size < MAX_ROWS) rows.set(row, readElementRow(line));
  }
  return rows;
}

function wholeRows(text: string, elements: number): Pick<Snapshot, "rows" | "sure"> {
  const rows = elementRows(text, elements);
  return { rows, sure: rows.size === elements };
}

function renumbered(
  base: Snapshot["rows"],
  added: readonly number[],
  changed: readonly number[],
  removed: readonly number[],
  elements: number,
  said: string,
): Map<number, ScreenElement | undefined> | undefined {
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
  const moved = ranges.map(
    ({ first, last, by }) => `reindexed: [${first}-${last}] -> [${first + by}-${last + by}]`,
  );
  return moved.join("\n") === said ? rows : undefined;
}

function sameName(one: ScreenElement, other: ScreenElement | undefined): boolean {
  if (!other || one.unreadable || other.unreadable) return false;
  return one.role === other.role && one.name === other.name;
}

function changedRows(
  body: string,
  id: string,
  base: Snapshot,
  elements: number,
  matchesOnly: boolean,
): Pick<Snapshot, "rows" | "sure"> | undefined {
  const [first = "", ...lines] = body.split("\n");
  const same =
    /^no change since (\S+?)(?:;.*)?\. Rows and indices are as before; use snapshot_id (\S+) in /;
  const [, sameAs, sameId] = same.exec(first) ?? [];
  if (sameAs !== undefined) {
    if (sameAs !== base.id || sameId !== id) return undefined;
    return { rows: base.rows, sure: base.sure && elements === base.elements };
  }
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
  const numbered = (found: readonly string[]) =>
    found.flatMap((line) => {
      const [, row] = /^. \[(\d+)\]/.exec(line) ?? [];
      const element = readElementRow(line.replace(/^./, "-"));
      return row === undefined ? [] : [{ row: Number(row), element }];
    });
  const [coming, redrawn, going] = [added, changed, removed].map(numbered);
  if (!coming || !redrawn || !going) return undefined;
  const numbers = (found: typeof coming) => found.map(({ row }) => row);
  const moving = numbers([...coming, ...going]);
  const reindexed = lines.findIndex((line) => /^\s*reindexed:/.test(line));
  const still = moving.length === 0 && reindexed < 0 && elements === base.elements;
  let rows: Map<number, ScreenElement | undefined> | undefined = new Map(base.rows);
  if (matchesOnly) {
    if (moving.includes(0)) rows.set(0, undefined);
  } else if (!still) {
    const only = reindexed === added.length + changed.length + removed.length;
    if (reindexed >= 0 && !only) return undefined;
    const end = /\s*(?:\nInvalidated snapshots [^\n:]*: their element_tokens are stale\.)?\s*$/;
    const said = reindexed < 0 ? "" : lines.slice(reindexed).join("\n").replace(end, "");
    rows = renumbered(base.rows, numbers(coming), numbers(redrawn), numbers(going), elements, said);
    if (!rows) return undefined;
  }
  const titles = redrawn.filter(({ row }) => row === 0);
  for (const { row, element } of redrawn) {
    const known = rows.get(row);
    if (!known) continue;
    const title = row === 0 && titles.length === 1 && element?.role === known.role;
    if (title) rows.set(row, element);
    else if (!sameName(known, element)) rows.set(row, undefined);
  }
  for (const { row, element } of coming) if (!rows.has(row)) rows.set(row, element);
  return rows.size > MAX_ROWS ? undefined : { rows, sure: base.sure && still };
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
  elementOf: ScreenNames["element"],
): ScreenElementsDetails | undefined {
  const tool = builtInScreenTool(toolName);
  if (tool === undefined) return undefined;
  const found = stepInputs(tool, input).flatMap((step) => {
    const token = step?.element_token;
    const element = typeof token === "string" ? elementOf(token) : undefined;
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
  readonly followed: ScreenNames["element"];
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
    const elements = Number(/^[^\n]* elements=(\d+) /.exec(text)?.[1]);
    const read = changes
      ? base?.pid === Number(pid)
        ? changedRows(body, id, base, elements, matchesOnly)
        : undefined
      : whole
        ? wholeRows(body, elements)
        : undefined;
    const rows =
      read && matchesOnly ? new Map([...read.rows].filter(([row]) => row === 0)) : read?.rows;
    if (read && rows) {
      const snapshot = { id, pid: Number(pid), elements, rows, sure: read.sure };
      keep(snapshots, Number(windowId), snapshot, MAX_SNAPSHOTS);
    }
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

  const lookUp = (token: string) => {
    const [, id, row] = /^(.+):(\d+)$/.exec(token) ?? [];
    for (const [windowId, snapshot] of snapshots) {
      const element = snapshot.id === id ? snapshot.rows.get(Number(row)) : undefined;
      if (element) return { snapshot, element: { ...element, windowId, pid: snapshot.pid } };
    }
    return undefined;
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
      const found = lookUp(token);
      return found?.snapshot.sure ? found.element : undefined;
    },
    followed: (token) => lookUp(token)?.element,
  };
}
