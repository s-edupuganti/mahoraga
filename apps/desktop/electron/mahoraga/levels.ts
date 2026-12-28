import {
  PERMISSION_LEVELS,
  type LevelDecision,
  type PermissionLevel,
} from "../../contracts/mahoraga";

export const ACTION_KINDS = [
  "read",
  "observe",
  "point",
  "write",
  "capture",
  "act",
  "drive",
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

const REQUIRED_LEVEL: Record<ActionKind, PermissionLevel> = {
  read: "look",
  observe: "look",
  point: "point",
  write: "write",
  // A look at the screen that a command also saves somewhere.
  capture: "write",
  act: "act",
  drive: "drive",
};

export function requiredLevel(kind: ActionKind): PermissionLevel {
  return REQUIRED_LEVEL[kind];
}

export function decide(level: PermissionLevel, kind: ActionKind, saidYes = false): LevelDecision {
  if (PERMISSION_LEVELS.indexOf(level) >= PERMISSION_LEVELS.indexOf(REQUIRED_LEVEL[kind])) {
    return "allow";
  }
  if (level === "talk") {
    return "block";
  }
  return saidYes ? "allow" : "ask";
}
