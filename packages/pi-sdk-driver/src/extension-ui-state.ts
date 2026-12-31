import type { ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";
import type { HostUiRequest } from "@pi-gui/session-driver";

export interface ExtensionUiWidgetState {
  readonly key: string;
  readonly lines: readonly string[];
  readonly placement: "aboveComposer" | "belowComposer";
}

export interface ExtensionUiState {
  readonly statuses: Map<string, string>;
  readonly widgets: Map<string, ExtensionUiWidgetState>;
  title: string | undefined;
  editorText: string | undefined;
}

export type ExtensionUiDialogRequest = Extract<
  HostUiRequest,
  { readonly kind: "confirm" | "select" | "input" | "editor" }
>;

/**
 * What `ctx.ui.confirm` takes in this app. Give the options this type before the call, since
 * TypeScript refuses a field that Pi does not know in an object written into the call itself.
 */
export interface ConfirmDialogOptions extends ExtensionUIDialogOptions {
  /**
   * The exact command, text, keys or script that a yes is for, of any length. The window shows all
   * of it in a place of its own, so that nothing in it passes for the `message`, which should not
   * repeat it. Pi's own terminal does not show it.
   */
  readonly step?: string;
}

export function createEmptyExtensionUiState(): ExtensionUiState {
  return {
    statuses: new Map(),
    widgets: new Map(),
    title: undefined,
    editorText: undefined,
  };
}

export function applyHostUiRequestToExtensionUiState(
  state: ExtensionUiState,
  request: HostUiRequest,
): void {
  switch (request.kind) {
    case "status":
      if (request.text) {
        state.statuses.set(request.key, request.text);
      } else {
        state.statuses.delete(request.key);
      }
      break;
    case "widget":
      if (request.lines && request.lines.length > 0) {
        state.widgets.set(request.key, {
          key: request.key,
          lines: [...request.lines],
          placement: request.placement ?? "aboveComposer",
        });
      } else {
        state.widgets.delete(request.key);
      }
      break;
    case "title":
      state.title = request.title;
      break;
    case "editorText":
      state.editorText = request.text;
      break;
    default:
      break;
  }
}

export function isExtensionUiDialogRequest(
  request: HostUiRequest,
): request is ExtensionUiDialogRequest {
  return (
    request.kind === "confirm" ||
    request.kind === "select" ||
    request.kind === "input" ||
    request.kind === "editor"
  );
}
