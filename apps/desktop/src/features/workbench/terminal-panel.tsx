import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { ClipboardAddon } from "@xterm/addon-clipboard";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import type { WorkspaceRecord } from "../../../contracts/desktop-state";
import { CloseIcon, PlusIcon, RefreshIcon } from "../../ui/icons";
import { getSidePanelTabCommand } from "../../../contracts/ipc";
import type {
  TerminalPanelSnapshot,
  TerminalSessionSnapshot,
  TerminalSize,
} from "../../../contracts/ipc";
import { appendTerminalReplay } from "../../../contracts/terminal-model";
import { getActiveTheme, useActiveTheme } from "../../ui/active-theme";
import { ipcErrorText } from "../setup/setup-view";
import { terminalThemeFor } from "./terminal-theme";

/** Terminals that began to draw in this window. What is saved of them is only drawn from then on. */
const drawnTerminalIds = new Set<string>();

interface TerminalPanelProps {
  readonly workspace: WorkspaceRecord;
  readonly sessionId: string;
  readonly onHide: () => void;
}

export function TerminalPanel({ workspace, sessionId, onHide }: TerminalPanelProps) {
  const api = window.piApp;
  const panelRef = useRef<HTMLElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const activeTerminalIdRef = useRef("");
  const mountedRef = useRef(false);
  const lastSizeRef = useRef<TerminalSize>({ cols: 80, rows: 24 });
  const lastSizedTerminalIdRef = useRef("");
  const [panel, setPanel] = useState<TerminalPanelSnapshot | null>(null);
  const [error, setError] = useState<string>("");
  const [restarts, setRestarts] = useState(0);
  const activeTheme = useActiveTheme();

  useEffect(() => {
    const terminal = terminalRef.current;
    if (terminal) terminal.options.theme = terminalThemeFor(activeTheme);
  }, [activeTheme]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeSession = useMemo(
    () => panel?.sessions.find((session) => session.id === panel.activeSessionId),
    [panel],
  );

  /** After a step that worked. What an earlier one said is over. */
  const showPanel = useCallback((nextPanel: TerminalPanelSnapshot) => {
    setPanel(nextPanel);
    setError("");
  }, []);

  const requestPanel = useCallback(async () => {
    if (!api) {
      return;
    }
    try {
      const nextPanel = await api.ensureTerminalPanel(workspace.id, sessionId, lastSizeRef.current);
      showPanel(nextPanel);
    } catch (err) {
      setError(ipcErrorText(err));
    }
  }, [api, sessionId, showPanel, workspace.id]);

  useEffect(() => {
    setPanel(null);
    setError("");
    void requestPanel().catch((error: unknown) => {
      setError(ipcErrorText(error));
    });
  }, [requestPanel]);

  const createTerminal = useCallback(async () => {
    if (!api) {
      return;
    }
    const nextPanel = await api.createTerminalSession(workspace.id, sessionId, lastSizeRef.current);
    showPanel(nextPanel);
  }, [api, sessionId, showPanel, workspace.id]);

  const setActiveTerminal = useCallback(
    async (terminalId: string) => {
      if (!api) {
        return;
      }
      const nextPanel = await api.setActiveTerminalSession(workspace.id, sessionId, terminalId);
      showPanel(nextPanel);
    },
    [api, sessionId, showPanel, workspace.id],
  );

  const closeTerminal = useCallback(
    async (terminalId: string) => {
      if (!api) {
        return;
      }
      const nextPanel = await api.closeTerminalSession(terminalId);
      drawnTerminalIds.delete(terminalId);
      if (nextPanel) {
        showPanel(nextPanel);
      } else {
        setPanel(null);
        // Closing a shell may finish after its task or tool view was left.
        // Never let that old view close the newly selected task's Terminal tab.
        if (mountedRef.current) onHide();
      }
    },
    [api, onHide, showPanel],
  );

  const restartTerminal = useCallback(async () => {
    const terminal = terminalRef.current;
    if (!api || !activeSession || !terminal || terminal.options.disableStdin) {
      return;
    }
    // It may still be drawing. What it answers from here on would reach the new shell.
    terminal.options.disableStdin = true;
    try {
      const nextPanel = await api.restartTerminalSession(activeSession.id, lastSizeRef.current);
      drawnTerminalIds.delete(activeSession.id);
      showPanel(nextPanel);
      // The new shell gets a terminal of its own, without what the old one has yet to draw.
      if (activeTerminalIdRef.current === activeSession.id) setRestarts((count) => count + 1);
    } catch (error) {
      terminal.options.disableStdin = false;
      throw error;
    }
  }, [activeSession, api, showPanel]);

  const fitAndResize = useCallback(() => {
    const terminal = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    const terminalId = activeTerminalIdRef.current;
    if (!api || !terminalId || !terminal || !fitAddon || !containerRef.current) {
      return;
    }
    fitAddon.fit();
    const nextSize = { cols: terminal.cols, rows: terminal.rows };
    // The panel may have changed size while another tab was shown, which told only that one.
    if (
      terminalId === lastSizedTerminalIdRef.current &&
      nextSize.cols === lastSizeRef.current.cols &&
      nextSize.rows === lastSizeRef.current.rows
    ) {
      return;
    }
    lastSizeRef.current = nextSize;
    lastSizedTerminalIdRef.current = terminalId;
    void api.resizeTerminal(terminalId, nextSize).catch((error: unknown) => {
      setError(ipcErrorText(error));
    });
  }, [api]);

  useEffect(() => {
    const panelElement = panelRef.current;
    if (!api || !panelElement) {
      return undefined;
    }
    const markFocused = () => {
      void api.setTerminalFocused(true).catch((error: unknown) => {
        setError(ipcErrorText(error));
      });
    };
    const markBlurred = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && panelElement.contains(event.relatedTarget)) {
        return;
      }
      void api.setTerminalFocused(false).catch((error: unknown) => {
        setError(ipcErrorText(error));
      });
    };
    panelElement.addEventListener("focusin", markFocused);
    panelElement.addEventListener("focusout", markBlurred);
    return () => {
      panelElement.removeEventListener("focusin", markFocused);
      panelElement.removeEventListener("focusout", markBlurred);
      void api.setTerminalFocused(false).catch((error: unknown) => {
        setError(ipcErrorText(error));
      });
    };
  }, [api]);

  useEffect(() => {
    if (!api) {
      return undefined;
    }
    const removeData = api.onTerminalData((event) => {
      setPanel((currentPanel) =>
        updateSession(currentPanel, event.terminalId, (session) => ({
          ...session,
          ...appendTerminalReplay(session.replay, event.data, session.truncated),
        })),
      );
      if (event.terminalId === activeTerminalIdRef.current) {
        terminalRef.current?.write(event.data);
      }
    });
    const removeExit = api.onTerminalExit((event) => {
      setPanel((currentPanel) =>
        updateSession(currentPanel, event.terminalId, (session) => ({
          ...session,
          status: "exited",
          exitCode: event.exitCode,
          signal: event.signal,
        })),
      );
    });
    const removeError = api.onTerminalError((event) => {
      setPanel((currentPanel) =>
        updateSession(currentPanel, event.terminalId, (session) => ({
          ...session,
          status: "error",
          ...appendTerminalReplay(session.replay, `${event.message}\r\n`, session.truncated),
        })),
      );
    });
    return () => {
      removeData();
      removeExit();
      removeError();
    };
  }, [api]);

  // In one step with what React shows, so no output arrives between the saved output and the live one.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!api || !container || !activeSession) {
      return undefined;
    }

    activeTerminalIdRef.current = activeSession.id;
    const terminal = new Terminal({
      allowProposedApi: true,
      convertEol: true,
      cursorBlink: true,
      fontFamily: "Menlo, Monaco, Consolas, 'Liberation Mono', monospace",
      fontSize: 12,
      scrollback: 2_000,
      theme: terminalThemeFor(getActiveTheme()),
    });
    const fitAddon = new FitAddon();
    const clipboardAddon = new ClipboardAddon();
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      void api.openExternal(uri).catch((error: unknown) => {
        setError(ipcErrorText(error));
      });
    });

    terminal.loadAddon(fitAddon);
    terminal.loadAddon(clipboardAddon);
    terminal.loadAddon(webLinksAddon);
    // Output that was drawn before is only drawn again. Carried out again, its questions would send
    // answers to the shell as if they were typed, and its copying (OSC 52, for the addon) would
    // replace the clipboard.
    let drawingAgain = false;
    terminal.parser.registerOscHandler(52, () => drawingAgain);
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") {
        return true;
      }
      if (
        getSidePanelTabCommand(api.platform, {
          meta: event.metaKey,
          control: event.ctrlKey,
          alt: event.altKey,
          shift: event.shiftKey,
          key: event.key,
          code: event.code,
        })
      ) {
        // Side panel tab chords switch tabs; the shell never sees them.
        return false;
      }
      const commandModifier = api.platform === "darwin" ? event.metaKey : event.ctrlKey;
      const key = event.key.toLowerCase();
      if (commandModifier && !event.shiftKey && key === "t") {
        void createTerminal().catch((error: unknown) => {
          setError(ipcErrorText(error));
        });
        return false;
      }
      if (api.platform !== "darwin" && event.ctrlKey && !event.metaKey && !event.altKey) {
        // Hand these chords back to the browser instead of letting xterm turn them into
        // control characters: paste (Ctrl+V on Windows, Ctrl+Shift+V on Linux, where
        // shells keep Ctrl+V) and Ctrl+J, which App's window listener routes to the terminal
        // toggle. Match the typed letter, not the physical key, so other layouts keep theirs.
        const pasteChord = api.platform === "win32" ? !event.shiftKey : event.shiftKey;
        if ((key === "v" && pasteChord) || (key === "j" && !event.shiftKey)) {
          return false;
        }
      }
      if (api.platform === "darwin" && event.metaKey) {
        const sequence = macTerminalSequenceForEvent(event);
        if (sequence) {
          void api.writeTerminal(activeSession.id, sequence).catch((error: unknown) => {
            setError(ipcErrorText(error));
          });
          return false;
        }
      }
      return true;
    });
    terminal.onData((data) => {
      if (drawingAgain) return;
      void api.writeTerminal(activeSession.id, data).catch((error: unknown) => {
        setError(ipcErrorText(error));
      });
    });
    terminal.onTitleChange((title) => {
      void api.setTerminalTitle(activeSession.id, title).catch((error: unknown) => {
        setError(ipcErrorText(error));
      });
      setPanel((currentPanel) =>
        updateSession(currentPanel, activeSession.id, (session) => ({
          ...session,
          title: title.trim() || session.title,
        })),
      );
    });
    terminal.open(container);
    // xterm goes through one piece of output without a pause, so nothing that is typed falls between
    // these two: what it sends meanwhile are its own answers.
    terminal.write("", () => {
      drawingAgain = drawnTerminalIds.has(activeSession.id);
      if (terminalRef.current === terminal) drawnTerminalIds.add(activeSession.id);
    });
    terminal.write(activeSession.replay, () => {
      drawingAgain = false;
    });
    terminal.focus();
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    window.requestAnimationFrame(fitAndResize);

    const resizeObserver = new ResizeObserver(() => fitAndResize());
    resizeObserver.observe(container);

    return () => {
      resizeObserver.disconnect();
      fitAddonRef.current = null;
      terminalRef.current = null;
      activeTerminalIdRef.current = "";
      terminal.dispose();
    };
  }, [activeSession?.id, api, createTerminal, fitAndResize, restarts]);

  return (
    <section
      ref={panelRef}
      className="terminal-panel"
      data-pi-terminal="true"
      data-testid="integrated-terminal"
    >
      <div className="terminal-panel__toolbar">
        <div className="terminal-panel__tabs" role="tablist" aria-label="Terminal sessions">
          {(panel?.sessions ?? []).map((session) => (
            <div
              key={session.id}
              className={`terminal-panel__tab-item${session.id === panel?.activeSessionId ? " terminal-panel__tab-item--active" : ""}`}
            >
              <button
                className="terminal-panel__tab"
                type="button"
                role="tab"
                aria-selected={session.id === panel?.activeSessionId}
                data-testid="terminal-tab"
                onClick={() =>
                  void setActiveTerminal(session.id).catch((error: unknown) => {
                    setError(ipcErrorText(error));
                  })
                }
              >
                <span
                  className={`terminal-panel__status terminal-panel__status--${session.status}`}
                />
                <span className="terminal-panel__tab-title">{session.title}</span>
              </button>
              <button
                type="button"
                className="terminal-panel__tab-close"
                aria-label={`Close ${session.title}`}
                onClick={(event) => {
                  event.stopPropagation();
                  void closeTerminal(session.id).catch((error: unknown) => {
                    setError(ipcErrorText(error));
                  });
                }}
              >
                <CloseIcon />
              </button>
            </div>
          ))}
        </div>
        <div className="terminal-panel__actions">
          <button
            type="button"
            className="icon-button terminal-panel__action"
            title="New terminal"
            aria-label="New terminal"
            onClick={() =>
              void createTerminal().catch((error: unknown) => {
                setError(ipcErrorText(error));
              })
            }
          >
            <PlusIcon />
          </button>
          <button
            type="button"
            className="icon-button terminal-panel__action"
            title="Restart terminal"
            aria-label="Restart terminal"
            onClick={() =>
              void restartTerminal().catch((error: unknown) => {
                setError(ipcErrorText(error));
              })
            }
          >
            <RefreshIcon />
          </button>
        </div>
      </div>
      {error ? <div className="terminal-panel__error">{error}</div> : null}
      <div className="terminal-panel__viewport" ref={containerRef} />
    </section>
  );
}

function updateSession(
  panel: TerminalPanelSnapshot | null,
  terminalId: string,
  update: (session: TerminalSessionSnapshot) => TerminalSessionSnapshot,
): TerminalPanelSnapshot | null {
  if (!panel) {
    return panel;
  }
  return {
    ...panel,
    sessions: panel.sessions.map((session) =>
      session.id === terminalId ? update(session) : session,
    ),
  };
}

function macTerminalSequenceForEvent(event: KeyboardEvent): string | undefined {
  switch (event.key) {
    case "ArrowLeft":
    case "ArrowUp":
      return "\x01";
    case "ArrowRight":
    case "ArrowDown":
      return "\x05";
    case "Backspace":
      return "\x15";
    case "Delete":
      return "\x0b";
    default:
      return undefined;
  }
}
