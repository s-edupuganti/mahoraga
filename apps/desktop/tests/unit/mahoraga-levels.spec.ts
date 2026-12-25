import { expect, test } from "@playwright/test";
import { PERMISSION_LEVELS, type PermissionLevel } from "../../contracts/mahoraga";
import {
  ACTION_KINDS,
  decide,
  requiredLevel,
  type ActionKind,
} from "../../electron/mahoraga/levels";

const expected: Record<PermissionLevel, Record<ActionKind, "allow" | "ask" | "block">> = {
  talk: {
    read: "block",
    observe: "block",
    point: "block",
    write: "block",
    act: "block",
    drive: "block",
  },
  look: { read: "allow", observe: "allow", point: "ask", write: "ask", act: "ask", drive: "ask" },
  point: {
    read: "allow",
    observe: "allow",
    point: "allow",
    write: "ask",
    act: "ask",
    drive: "ask",
  },
  write: {
    read: "allow",
    observe: "allow",
    point: "allow",
    write: "allow",
    act: "ask",
    drive: "ask",
  },
  act: {
    read: "allow",
    observe: "allow",
    point: "allow",
    write: "allow",
    act: "allow",
    drive: "ask",
  },
  drive: {
    read: "allow",
    observe: "allow",
    point: "allow",
    write: "allow",
    act: "allow",
    drive: "allow",
  },
};

test("every level decides every kind of action", () => {
  for (const level of PERMISSION_LEVELS) {
    for (const kind of ACTION_KINDS) {
      expect(decide(level, kind), `${level} / ${kind}`).toBe(expected[level][kind]);
    }
  }
});

test("each kind of action names the lowest level that allows it", () => {
  expect(ACTION_KINDS.map(requiredLevel)).toEqual([
    "look",
    "look",
    "point",
    "write",
    "act",
    "drive",
  ]);
});

test("a yes for one kind of action allows that kind only", () => {
  const granted = new Set<ActionKind>(["act"]);
  expect(decide("point", "act", granted)).toBe("allow");
  expect(decide("point", "drive", granted)).toBe("ask");
  expect(decide("point", "write", granted)).toBe("ask");
});

test("a yes never unlocks anything at the talk level", () => {
  expect(decide("talk", "read", new Set<ActionKind>(["read"]))).toBe("block");
});
