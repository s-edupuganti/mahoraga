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
import { COPIED_FEEDBACK_MS, useCopyFeedback } from "../../ui/use-copy-feedback";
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
  onCopied,
}: {
  readonly children: ReactNode;
  readonly onCopied: () => void;
}) {
  const { t } = useTranslation();
  const { copied, copy } = useCopyFeedback(onCopied);
  const { code, language } = extractCodeBlockInfo(children);

  return (
    <div className="message__code-block" data-testid="markdown-code-block">
      <div className="message__code-header" data-language={language || undefined}>
        {/* Visible labels live in CSS data-* attributes so button text never enters
            `.message__content` textContent, annotation offsets, or selection quotes. */}
        <button
          aria-label={t("copy.code")}
          className="message__code-copy"
          data-copied={copied ? "" : undefined}
          data-label={copied ? t("copy.copied") : t("copy.button")}
          data-testid="copy-code-block"
          title={copied ? t("copy.codeCopied") : t("copy.code")}
          type="button"
          onClick={() => copy(code)}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

function markdownComponents(
  onCodeCopied: () => void,
  onOpenWorkspaceFileLine?: (target: WorkspaceFileLine) => void,
): Components {
  return {
    pre: ({ children }) => (
      <MarkdownCodeBlock onCopied={onCodeCopied}>{children}</MarkdownCodeBlock>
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
  const [codeCopyCount, setCodeCopyCount] = useState(0);
  const [codeCopied, setCodeCopied] = useState(false);

  useEffect(() => {
    if (codeCopyCount === 0) return undefined;
    setCodeCopied(true);
    const timer = window.setTimeout(() => setCodeCopied(false), COPIED_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [codeCopyCount]);

  const handleCodeCopied = useCallback(() => {
    setCodeCopyCount((count) => count + 1);
  }, []);

  const components = useMemo(
    () => markdownComponents(handleCodeCopied, onOpenWorkspaceFileLine),
    [handleCodeCopied, onOpenWorkspaceFileLine],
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
        {codeCopied ? t("copy.codeCopied") : ""}
      </span>
    </div>
  );
});
