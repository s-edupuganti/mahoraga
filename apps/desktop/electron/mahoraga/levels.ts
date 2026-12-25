import {
  PERMISSION_LEVELS,
  type LevelDecision,
  type PermissionLevel,
} from "../../contracts/mahoraga";

export const ACTION_KINDS = ["read", "observe", "point", "write", "act", "drive"] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

const REQUIRED_LEVEL: Record<ActionKind, PermissionLevel> = {
  read: "look",
  observe: "look",
  point: "point",
  write: "write",
  act: "act",
  drive: "drive",
};

export function requiredLevel(kind: ActionKind): PermissionLevel {
  return REQUIRED_LEVEL[kind];
}

export function decide(
  level: PermissionLevel,
  kind: ActionKind,
  granted: ReadonlySet<ActionKind> = new Set(),
): LevelDecision {
  if (PERMISSION_LEVELS.indexOf(level) >= PERMISSION_LEVELS.indexOf(REQUIRED_LEVEL[kind])) {
    return "allow";
  }
  if (level === "talk") {
    return "block";
  }
  return granted.has(kind) ? "allow" : "ask";
}
