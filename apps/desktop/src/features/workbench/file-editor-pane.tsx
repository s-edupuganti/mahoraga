import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { WorkspaceRecord, WorktreeRecord } from "../../../contracts/desktop-state";
import type { PiDesktopApi, WorkspaceFilePreview } from "../../../contracts/ipc";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { CloseIcon, CopyIcon, WorktreeIcon } from "../../ui/icons";
import { HighlightedLine } from "../../ui/highlighted-line";
import { MAX_HIGHLIGHTED_LINES, extensionToLanguage } from "../../ui/syntax-highlight";
import {
  breadcrumbSegments,
  fileNameFromPath,
  isMarkdownPath,
  type FileLineMark,
  type FileWorkbenchTabs,
} from "./file-workbench-state";

interface FileEditorPaneProps {
  readonly api: PiDesktopApi;
  readonly workspace: WorkspaceRecord;
  readonly worktree: WorktreeRecord | undefined;
  readonly tabs: FileWorkbenchTabs;
  /** The open file is read again for each new one, and stays on the page meanwhile. */
  readonly revision: number;
  readonly onActivate: (path: string) => void;
  readonly onClose: (path: string) => void;
}

/** What was read of a file: its page, or why there is none. */
interface ReadFile {
  readonly file: string;
  readonly preview: WorkspaceFilePreview | null;
  readonly problem: string | null;
}

const FILE_MARKDOWN_COMPONENTS = {
  code: ({ className, children }: { className?: string; children?: ReactNode }) => {
    const code = String(children).replace(/\n$/, "");
    return <code className={className}>{code}</code>;
  },
  a: ({ href, children }: { href?: string; children?: ReactNode }) => (
    <a href={href} rel="noreferrer" target="_blank">
      {children}
    </a>
  ),
  table: ({ children }: { children?: ReactNode }) => (
    <div className="message__table-scroll">
      <table>{children}</table>
    </div>
  ),
  img: ({ alt }: { alt?: string }) => (
    <span className="file-editor__blocked-image">{alt ? `[image: ${alt}]` : "[image]"}</span>
  ),
};

const FILE_MARKDOWN_PLUGINS = [remarkGfm];

export function FileEditorPane({
  api,
  workspace,
  worktree,
  tabs,
  revision,
  onActivate,
  onClose,
}: FileEditorPaneProps) {
  const activePath = tabs.active;
  const lineMark = tabs.line;
  const [lastRead, setLastRead] = useState<ReadFile | null>(null);
  const [sourceMode, setSourceMode] = useState(() => tabs.line !== null);
  const [sourceKey, setSourceKey] = useState(() => `${tabs.active ?? ""}:${tabs.lineNonce}`);
  const nextSourceKey = `${activePath ?? ""}:${tabs.lineNonce}`;
  if (sourceKey !== nextSourceKey) {
    setSourceKey(nextSourceKey);
    setSourceMode(lineMark !== null);
  }
  const file = activePath ? JSON.stringify([workspace.id, activePath]) : null;
  const shown = lastRead?.file === file ? lastRead : null;
  const preview = shown?.preview ?? null;
  const markdown = activePath ? isMarkdownPath(activePath) : false;
  const worktreeLabel =
    workspace.kind === "worktree"
      ? (worktree?.name ?? workspace.branchName ?? workspace.name)
      : null;

  useEffect(() => {
    if (!activePath || !file) return undefined;
    let cancelled = false;
    const show = (read: Omit<ReadFile, "file">) => {
      if (!cancelled) setLastRead({ file, ...read });
    };
    void api.readWorkspaceFile(workspace.id, activePath).then(
      (preview) => show({ preview, problem: null }),
      (error: unknown) => show({ preview: null, problem: readingProblem(error) }),
    );
    return () => {
      cancelled = true;
    };
  }, [activePath, api, file, revision, workspace.id]);

  const showSource = !markdown || sourceMode;

  return (
    <section className="file-editor" data-testid="file-editor" aria-label="Open file">
      <div className="file-editor__tab-strip">
        {worktreeLabel ? (
          <span className="file-editor__worktree-chip" data-testid="file-editor-worktree-chip">
            <WorktreeIcon />
            <span>{worktreeLabel}</span>
          </span>
        ) : null}
        <div className="file-editor__tabs">
          {tabs.tabs.map((path) => {
            const selected = path === activePath;
            return (
              <div
                className={`file-editor__tab ${selected ? "file-editor__tab--active" : ""}`}
                data-testid="file-workbench-tab"
                key={path}
              >
                <button
                  aria-current={selected ? "page" : undefined}
                  className="file-editor__tab-button"
                  type="button"
                  onClick={() => onActivate(path)}
                >
                  {fileNameFromPath(path)}
                </button>
                <button
                  aria-label={`Close ${fileNameFromPath(path)}`}
                  className="file-editor__tab-close"
                  type="button"
                  onClick={() => onClose(path)}
                >
                  <CloseIcon />
                </button>
              </div>
            );
          })}
        </div>
      </div>
      {activePath ? (
        <div className="file-editor__toolbar">
          <nav
            aria-label="File path"
            className="file-editor__breadcrumb"
            data-testid="file-editor-breadcrumb"
          >
            {breadcrumbSegments(activePath).map((segment, index, segments) => (
              <span key={`${segment}-${index}`}>
                {index > 0 ? <span className="file-editor__breadcrumb-sep">›</span> : null}
                <span
                  className={index === segments.length - 1 ? "file-editor__breadcrumb-file" : ""}
                >
                  {segment}
                </span>
              </span>
            ))}
          </nav>
          <div className="file-editor__actions">
            {markdown ? (
              <button
                aria-pressed={showSource}
                className={
                  showSource
                    ? "file-workbench__mode file-workbench__mode--active"
                    : "file-workbench__mode"
                }
                type="button"
                onClick={() => setSourceMode((current) => !current)}
              >
                View source
              </button>
            ) : null}
            <button
              aria-label="Copy file"
              className="icon-button"
              disabled={!preview || preview.binary}
              type="button"
              onClick={() => {
                if (preview && !preview.binary) {
                  void navigator.clipboard.writeText(preview.content).catch((error: unknown) => {
                    console.error("[renderer] copy file failed", error);
                  });
                }
              }}
            >
              <CopyIcon />
            </button>
            <button
              className="file-workbench__mode"
              disabled={!activePath}
              type="button"
              onClick={() => {
                void api.revealWorkspaceFile(workspace.id, activePath).catch((error: unknown) => {
                  if (!file) return;
                  const failed = { file, preview: null, problem: readingProblem(error) };
                  // Another file can be open by now. Its page stays as it is.
                  setLastRead((last) => (last && last.file !== file ? last : failed));
                });
              }}
            >
              Open
            </button>
          </div>
        </div>
      ) : null}
      <div className="file-editor__body">
        {renderEditorBody({
          activePath,
          lineMark: showSource ? lineMark : null,
          markdown,
          shown,
          showSource,
        })}
      </div>
    </section>
  );
}

function readingProblem(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("ENOENT") ? "This file is not there." : message;
}

function renderEditorBody({
  activePath,
  lineMark,
  markdown,
  shown,
  showSource,
}: {
  readonly activePath: string | null;
  readonly lineMark: FileLineMark | null;
  readonly markdown: boolean;
  readonly shown: ReadFile | null;
  readonly showSource: boolean;
}): ReactNode {
  if (!activePath) {
    return <div className="diff-panel__empty">Select a file from the explorer.</div>;
  }
  if (!shown) {
    return <div className="diff-panel__empty">Loading file...</div>;
  }
  const { preview, problem } = shown;
  if (problem) {
    return <div className="diff-panel__empty">{problem}</div>;
  }
  if (!preview) {
    return <div className="diff-panel__empty">No preview available.</div>;
  }
  if (preview.binary) {
    return <div className="diff-panel__empty">Binary or directory preview is not available.</div>;
  }
  return (
    <>
      {markdown && !showSource ? (
        <FileMarkdown text={preview.content} />
      ) : (
        <SourceView content={preview.content} lineMark={lineMark} path={activePath} />
      )}
      {preview.truncated ? (
        <div className="file-editor__truncated" role="status">
          Preview truncated
        </div>
      ) : null}
    </>
  );
}

function FileMarkdown({ text }: { readonly text: string }) {
  return (
    <div className="file-editor__markdown message__content" data-testid="file-workbench-preview">
      <ReactMarkdown remarkPlugins={FILE_MARKDOWN_PLUGINS} components={FILE_MARKDOWN_COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
}

function SourceView({
  path,
  content,
  lineMark,
}: {
  readonly path: string;
  readonly content: string;
  readonly lineMark: FileLineMark | null;
}) {
  const language = extensionToLanguage(path);
  const lines = content.split("\n");
  const highlightActive = language !== undefined && lines.length <= MAX_HIGHLIGHTED_LINES;
  const firstMarkedRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const line = firstMarkedRef.current;
    if (line) {
      scrollIntoContainer(line, ".file-editor__body");
    }
  }, [lineMark, path]);
  return (
    <pre
      className="file-editor__source file-workbench__preview"
      data-testid="file-workbench-preview"
    >
      {lines.map((line, index) => {
        const lineNumber = index + 1;
        const marked =
          lineMark !== null && lineNumber >= lineMark.start && lineNumber <= lineMark.end;
        return (
          <div
            className={marked ? "file-editor__line file-editor__line--marked" : "file-editor__line"}
            data-line={lineNumber}
            data-testid={marked ? "file-line-mark" : undefined}
            key={lineNumber}
            ref={marked && lineNumber === lineMark?.start ? firstMarkedRef : undefined}
          >
            {highlightActive ? <HighlightedLine content={line} language={language} /> : line || " "}
          </div>
        );
      })}
    </pre>
  );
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
