import {
  readElementRow,
  readLaunched,
  readWindowLine,
  type ScreenElement,
  type ScreenNames,
  type ScreenWindow,
} from "../../contracts/built-in-screen-words";
import { builtInScreenTool } from "../../contracts/screen-driver-tools";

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

export function createScreenNames(): ScreenNames & {
  readonly received: (result: ToolResult) => void;
} {
  const apps = new Map<unknown, string>();
  const windows = new Map<unknown, ScreenWindow>();
  const snapshots = new Map<number, Snapshot>();

  const read = (tool: string, input: ToolResult["input"], text: string) => {
    for (const [, id] of text.matchAll(/\bsnapshot_id=(\S+)/g)) {
      for (const [windowId, snapshot] of snapshots) {
        if (snapshot.id === id) snapshots.delete(windowId);
      }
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
    } else if (tool === "get_window_state") {
      const [, windowId, pid, id] =
        /^window_id=(\d+) pid=(\d+) [^\n]*?\bsnapshot_id=(\S+)/.exec(text) ?? [];
      if (id === undefined) return;
      if (input.since !== undefined && input.since !== null) {
        snapshots.delete(Number(windowId));
      } else {
        const snapshot = { id, pid: Number(pid), rows: elementRows(text) };
        keep(snapshots, Number(windowId), snapshot, MAX_SNAPSHOTS);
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
