import {
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useTranslation } from "../../i18n";
import { CheckIcon, CopyIcon } from "../../ui/icons";
import {
  COPIED_FEEDBACK_MS,
  useCopyFeedback,
  type CopyFeedbackStatus,
} from "../../ui/use-copy-feedback";
import {
  blockedImageLabel,
  rehypeBlockedImages,
  remarkWorkspaceFileLines,
  workspaceFileLineFromAnchorProps,
  type WorkspaceFileLine,
} from "./workspace-file-line";

const REMARK_PLUGINS = [remarkGfm];
const PLAIN_REHYPE_PLUGINS = [
  rehypeBlockedImages({ workspacePath: null, allowWorkspaceFiles: false }),
];

function extractNodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((child) => extractNodeText(child as ReactNode)).join("");
  if (isValidElement<{ readonly children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return "";
}

export function extractCodeBlockInfo(children: ReactNode): {
  readonly code: string;
  readonly language: string | undefined;
} {
  let language: string | undefined;
  if (isValidElement<{ readonly className?: unknown; readonly children?: ReactNode }>(children)) {
    const className = typeof children.props.className === "string" ? children.props.className : "";
    language = /(?:^|\s)language-([^\s]+)/.exec(className)?.[1];
  }
  return {
    code: extractNodeText(children).replace(/\n$/, ""),
    language,
  };
}

function MarkdownCodeBlock({
  children,
  onCopyResult,
}: {
  readonly children: ReactNode;
  readonly onCopyResult: (result: Exclude<CopyFeedbackStatus, "idle">) => void;
}) {
  const { t } = useTranslation();
  const { status, copy } = useCopyFeedback(onCopyResult);
  const { code, language } = extractCodeBlockInfo(children);
  const label =
    status === "copied"
      ? t("copy.copied")
      : status === "failed"
        ? t("copy.notCopied")
        : t("copy.button");
  const title =
    status === "copied"
      ? t("copy.codeCopied")
      : status === "failed"
        ? t("copy.codeNotCopied")
        : t("copy.code");

  return (
    <div className="message__code-block" data-testid="markdown-code-block">
      <div className="message__code-header" data-language={language || undefined}>
        {/* Visible labels live in CSS data-* attributes so button text never enters
            `.message__content` textContent, annotation offsets, or selection quotes. */}
        <button
          aria-label={t("copy.code")}
          className="message__code-copy"
          data-copied={status === "copied" ? "" : undefined}
          data-copy-state={status !== "idle" ? status : undefined}
          data-label={label}
          data-testid="copy-code-block"
          title={title}
          type="button"
          onClick={() => copy(code)}
        >
          {status === "copied" ? <CheckIcon /> : <CopyIcon />}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

function markdownComponents(
  onCodeCopyResult: (result: Exclude<CopyFeedbackStatus, "idle">) => void,
  onOpenWorkspaceFileLine?: (target: WorkspaceFileLine) => void,
): Components {
  return {
    pre: ({ children }) => (
      <MarkdownCodeBlock onCopyResult={onCodeCopyResult}>{children}</MarkdownCodeBlock>
    ),
    code: ({ className, children }) => {
      const code = String(children).replace(/\n$/, "");
      return <code className={className}>{code}</code>;
    },
    a: ({ href, children, ...props }) => {
      const file = onOpenWorkspaceFileLine ? workspaceFileLineFromAnchorProps(props) : null;
      if (file && onOpenWorkspaceFileLine) {
        return (
          <button
            className="message__file-link"
            data-end-line={file.endLine}
            data-line={file.line}
            data-path={file.path}
            data-testid="workspace-file-link"
            title={file.path}
            type="button"
            onClick={() => onOpenWorkspaceFileLine(file)}
          >
            {children}
          </button>
        );
      }
      return (
        <a href={href} rel="noreferrer" target="_blank" title={href}>
          {children}
        </a>
      );
    },
    table: ({ children }) => (
      <div className="message__table-scroll">
        <table>{children}</table>
      </div>
    ),
    img: ({ alt }) => <span className="file-editor__blocked-image">{blockedImageLabel(alt)}</span>,
  };
}

// Memoized: remark parsing is the dominant render cost on long threads, and the
// timeline re-renders on every streaming tick. `text` is a string, so shallow
// comparison skips the re-parse for every message except the one still growing.
export const MessageMarkdown = memo(function MessageMarkdown({
  text,
  workspacePath,
  onOpenWorkspaceFileLine,
  annotationRoot = false,
}: {
  readonly text: string;
  /** Marks this text as what transcript annotations anchor to. */
  readonly annotationRoot?: boolean;
  readonly workspacePath?: string;
  readonly onOpenWorkspaceFileLine?: (target: WorkspaceFileLine) => void;
}) {
  const { t } = useTranslation();
  const [codeCopyAttempt, setCodeCopyAttempt] = useState<{
    readonly count: number;
    readonly result: CopyFeedbackStatus;
  }>({ count: 0, result: "idle" });
  const [codeCopyStatus, setCodeCopyStatus] = useState<CopyFeedbackStatus>("idle");

  useEffect(() => {
    if (codeCopyAttempt.count === 0) return undefined;
    setCodeCopyStatus(codeCopyAttempt.result);
    const timer = window.setTimeout(() => setCodeCopyStatus("idle"), COPIED_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [codeCopyAttempt]);

  const handleCodeCopyResult = useCallback((result: Exclude<CopyFeedbackStatus, "idle">) => {
    setCodeCopyAttempt((current) => ({ count: current.count + 1, result }));
  }, []);

  const components = useMemo(
    () => markdownComponents(handleCodeCopyResult, onOpenWorkspaceFileLine),
    [handleCodeCopyResult, onOpenWorkspaceFileLine],
  );
  const remarkPlugins = useMemo(
    () =>
      onOpenWorkspaceFileLine
        ? [remarkGfm, remarkWorkspaceFileLines(workspacePath ?? null)]
        : REMARK_PLUGINS,
    [onOpenWorkspaceFileLine, workspacePath],
  );
  const rehypePlugins = useMemo(
    () =>
      onOpenWorkspaceFileLine
        ? [rehypeBlockedImages({ workspacePath: workspacePath ?? null, allowWorkspaceFiles: true })]
        : PLAIN_REHYPE_PLUGINS,
    [onOpenWorkspaceFileLine, workspacePath],
  );
  return (
    <div className="message__markdown">
      <div className="message__content" data-annotation-root={annotationRoot ? "" : undefined}>
        <ReactMarkdown
          components={components}
          rehypePlugins={rehypePlugins}
          remarkPlugins={remarkPlugins}
        >
          {text}
        </ReactMarkdown>
      </div>
      <span className="sr-only message__copy-status" data-testid="code-copy-status" role="status">
        {codeCopyStatus === "copied"
          ? t("copy.codeCopied")
          : codeCopyStatus === "failed"
            ? t("copy.codeNotCopied")
            : ""}
      </span>
    </div>
  );
});
