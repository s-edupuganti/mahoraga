export const PERMISSION_LEVELS = ["talk", "look", "point", "write", "act", "drive"] as const;
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

export const SURFACES = ["chat", "shell", "screen"] as const;
export type Surface = (typeof SURFACES)[number];

export type LevelDecision = "allow" | "ask" | "block";

export type ScreenPermission = "screen-recording" | "accessibility" | "microphone";

export const SCREEN_MCP_SERVER_NAME = "freefall";

export interface ScreenMcpServer {
  readonly command: string;
  readonly args: readonly string[];
}

export type ScreenCompanionState =
  | { readonly status: "not-installed" }
  | { readonly status: "stopped" }
  | { readonly status: "starting" }
  | { readonly status: "needs-permission"; readonly missing: readonly ScreenPermission[] }
  | { readonly status: "ready"; readonly mcp: ScreenMcpServer }
  | { readonly status: "failed"; readonly message: string };

export interface ScreenCompanion {
  state(): ScreenCompanionState;
  subscribe(listener: (state: ScreenCompanionState) => void): () => void;
}

export interface MahoragaSettings {
  readonly defaultLevel: PermissionLevel;
  readonly shellFirst: boolean;
}

export const DEFAULT_MAHORAGA_SETTINGS: MahoragaSettings = {
  defaultLevel: "write",
  shellFirst: true,
};
