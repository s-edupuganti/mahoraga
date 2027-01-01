import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  RefreshIcon,
} from "../../ui/icons";
import { ancestorDirectoryPaths } from "./file-workbench-state";
import { buildFileTree, filterWorkspaceFiles, type FileTreeNode } from "./file-tree";

interface FileExplorerProps {
  readonly workspaceId: string;
  readonly files: readonly string[] | null;
  readonly failed: boolean;
  readonly selectedPath: string | null;
  readonly onSelect: (path: string) => void;
  readonly onRefresh: () => void;
}

/** All that is found is unfolded, and many thousand rows would hold up the typing. */
const MAX_FOUND_ROWS = 500;

/** What is unfolded in each folder, for when Files opens again. */
const unfolded = new Map<string, ReadonlySet<string>>();

export function FileExplorer({
  workspaceId,
  files,
  failed,
  selectedPath,
  onSelect,
  onRefresh,
}: FileExplorerProps) {
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => unfolded.get(workspaceId) ?? new Set(),
  );
  useEffect(() => {
    unfolded.set(workspaceId, expanded);
  }, [expanded, workspaceId]);
  const filterActive = filter.trim().length > 0;
  const visibleFiles = useMemo(
    () => (files ? filterWorkspaceFiles(files, filter) : []),
    [files, filter],
  );
  const isCut = filterActive && visibleFiles.length > MAX_FOUND_ROWS;
  const tree = useMemo(
    () => buildFileTree(isCut ? visibleFiles.slice(0, MAX_FOUND_ROWS) : visibleFiles),
    [isCut, visibleFiles],
  );

  useEffect(() => {
    if (!selectedPath) {
      return;
    }
    setExpanded((current) => {
      const next = new Set(current);
      let changed = false;
      for (const directory of ancestorDirectoryPaths(selectedPath)) {
        if (!next.has(directory)) {
          next.add(directory);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [selectedPath]);

  const emptyCopy = failed
    ? "Couldn't load files"
    : files === null
      ? "Loading files..."
      : files.length === 0
        ? "No indexed files"
        : visibleFiles.length === 0
          ? "No matching files"
          : null;

  return (
    <section className="file-explorer" data-testid="file-explorer" aria-label="File explorer">
      <div className="file-explorer__toolbar">
        <input
          aria-label="Filter files"
          className="file-explorer__filter"
          data-testid="file-workbench-filter"
          onChange={(event) => setFilter(event.target.value)}
          placeholder="Filter files…"
          type="search"
          value={filter}
        />
        <button aria-label="Refresh" className="icon-button" onClick={onRefresh} type="button">
          <RefreshIcon />
        </button>
      </div>
      {isCut ? (
        <p className="file-explorer__cut" role="status">
          {`The first ${MAX_FOUND_ROWS} of ${visibleFiles.length.toLocaleString()} files. Type more to find the others.`}
        </p>
      ) : null}
      {emptyCopy ? (
        <div className="diff-panel__empty">{emptyCopy}</div>
      ) : (
        <div className="file-workbench__tree" data-testid="file-workbench-tree">
          {tree.map((node) => (
            <FileTreeRow
              key={node.path || node.name}
              expandAll={filterActive}
              expanded={expanded}
              node={node}
              selectedPath={selectedPath}
              onSelect={onSelect}
              onToggleDirectory={(path) => {
                setExpanded((current) => {
                  const next = new Set(current);
                  if (next.has(path)) {
                    next.delete(path);
                  } else {
                    next.add(path);
                  }
                  return next;
                });
              }}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function FileTreeRow({
  node,
  expandAll,
  expanded,
  selectedPath,
  onSelect,
  onToggleDirectory,
}: {
  readonly node: FileTreeNode;
  readonly expandAll: boolean;
  readonly expanded: ReadonlySet<string>;
  readonly selectedPath: string | null;
  readonly onSelect: (path: string) => void;
  readonly onToggleDirectory: (path: string) => void;
}) {
  if (node.kind === "directory") {
    const isExpanded = expandAll || expanded.has(node.path);
    return (
      <div>
        <button
          aria-expanded={isExpanded}
          className="file-workbench__tree-row file-workbench__tree-row--dir"
          style={{ "--depth": depthFromPath(node.path) } as CSSProperties}
          type="button"
          onClick={() => onToggleDirectory(node.path)}
        >
          <span className="file-workbench__tree-icon">
            {isExpanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
          </span>
          <span className="file-workbench__tree-icon">
            <FolderIcon />
          </span>
          <span>{node.name}</span>
        </button>
        {isExpanded
          ? node.children.map((child) => (
              <FileTreeRow
                key={child.path || child.name}
                expandAll={expandAll}
                expanded={expanded}
                node={child}
                selectedPath={selectedPath}
                onSelect={onSelect}
                onToggleDirectory={onToggleDirectory}
              />
            ))
          : null}
      </div>
    );
  }

  return (
    <FileTreeFileRow
      name={node.name}
      path={node.path}
      selected={selectedPath === node.path}
      onSelect={onSelect}
    />
  );
}

function FileTreeFileRow({
  name,
  path,
  selected,
  onSelect,
}: {
  readonly name: string;
  readonly path: string;
  readonly selected: boolean;
  readonly onSelect: (path: string) => void;
}) {
  const rowRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (selected && rowRef.current) {
      scrollIntoContainer(rowRef.current, ".file-workbench__tree");
    }
  }, [selected]);
  return (
    <button
      className={`file-workbench__tree-row file-workbench__tree-row--file ${selected ? "file-workbench__tree-row--selected" : ""}`}
      data-file-path={path}
      ref={rowRef}
      style={{ "--depth": depthFromPath(path) } as CSSProperties}
      type="button"
      onClick={() => onSelect(path)}
    >
      <span className="file-workbench__tree-icon">
        <FileIcon />
      </span>
      <span>{name}</span>
    </button>
  );
}

function depthFromPath(path: string): number {
  return path.split("/").filter(Boolean).length - 1;
}

function scrollIntoContainer(element: HTMLElement, containerSelector: string): void {
  const container = element.closest(containerSelector);
  if (!(container instanceof HTMLElement)) {
    return;
  }
  const elementRect = element.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  if (elementRect.top >= containerRect.top && elementRect.bottom <= containerRect.bottom) {
    return;
  }
  const top =
    container.scrollTop +
    (elementRect.top - containerRect.top) -
    container.clientHeight / 2 +
    elementRect.height / 2;
  container.scrollTop = Math.max(0, top);
}
