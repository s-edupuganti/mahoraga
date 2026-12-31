import {
  readElementRow,
  readLaunched,
  readWindowLine,
  type ScreenElement,
  type ScreenNames,
  type ScreenWindow,
} from "../../contracts/built-in-screen-words";
import { BUILT_IN_SCREEN_BATCH_TOOL, builtInScreenTool } from "../../contracts/screen-driver-tools";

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

function changedRows(body: string, id: string, base: Snapshot): Snapshot["rows"] | undefined {
  const [first = "", ...lines] = body.split("\n");
  const same =
    /^no change since (\S+);.* Rows and indices are as before; use snapshot_id (\S+) in /;
  const [, sameAs, sameId] = same.exec(first) ?? [];
  if (sameAs !== undefined) return sameAs === base.id && sameId === id ? base.rows : undefined;
  const [, since, ...counts] =
    /^since (\S+): (\d+) added, (\d+) changed, (\d+) removed\./.exec(first) ?? [];
  if (since !== base.id || lines.some((line) => /^\s*reindexed:/.test(line))) return undefined;
  const marked = (mark: string) =>
    lines.map((line) => line.trimStart()).filter((line) => line.startsWith(`${mark} `));
  const [added, changed, removed] = ["+", "~", "-"].map(marked);
  if (!added || !changed || !removed) return undefined;
  if ([added, changed, removed].some((found, index) => found.length !== Number(counts[index]))) {
    return undefined;
  }
  const rows = new Map(base.rows);
  const rowOf = (line: string) => /^. \[(\d+)\]/.exec(line)?.[1];
  for (const line of removed) rows.delete(Number(rowOf(line)));
  const seen = new Set<string>();
  for (const line of [...added, ...changed]) {
    const row = rowOf(line);
    if (row === undefined) continue;
    rows.set(Number(row), seen.has(row) ? undefined : readElementRow(line.replace(/^./, "-")));
    seen.add(row);
  }
  return rows.size > MAX_ROWS ? undefined : rows;
}

/** A window's own title: the one its first row gives, without the app's name at its end. */
function titleOf({ name }: ScreenElement, app: string): string | undefined {
  const tail = ` - ${app}`;
  return (name?.endsWith(tail) ? name.slice(0, -tail.length) : name) || undefined;
}

function observedText(tool: string, text: string): string | undefined {
  if (tool === "get_window_state") return text;
  if (tool !== BUILT_IN_SCREEN_BATCH_TOOL) return undefined;
  const parts = text.split(/^observation: .*\n(?=window_id=)/m);
  return parts.length === 2 ? parts[1] : undefined;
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

  const observe = (text: string, wholeRead: boolean) => {
    const [, windowId, pid, id, body = ""] =
      /^window_id=(\d+) pid=(\d+) [^\n]*?\bsnapshot_id=(\S+)[^\n]*\n+([^]*)$/.exec(text) ?? [];
    if (id === undefined) return;
    const base = snapshots.get(Number(windowId));
    snapshots.delete(Number(windowId));
    forget([id]);
    const changes = /^(?:no change )?since /.test(body);
    const whole = wholeRead || body.startsWith(`element_token for row [N] = ${id}:N`);
    const rows = changes
      ? base?.pid === Number(pid)
        ? changedRows(body, id, base)
        : undefined
      : whole
        ? elementRows(body)
        : undefined;
    if (rows) keep(snapshots, Number(windowId), { id, pid: Number(pid), rows }, MAX_SNAPSHOTS);
    // The title may have changed since the window was listed. A read that does not show it leaves
    // it unknown.
    const listed = windows.get(Number(windowId));
    if (!listed) return;
    const root = listed.pid === Number(pid) ? rows?.get(0) : undefined;
    if (root) {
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
      observe(observed, tool === "get_window_state" && (input.since ?? null) === null);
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
      for (const { text } of content) if (text !== undefined) read(tool, input, text);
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
