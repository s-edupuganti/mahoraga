import { expect, test } from "@playwright/test";
import {
  resolvePalettePosition,
  type PaletteSelection,
} from "../../src/features/command-palette/command-palette";

test("resolvePalettePosition keeps the chosen item by id and falls back to the nearest row", () => {
  const scope = "Command palette\0all\0";
  const selection: PaletteSelection = { scope, id: "chat:first", index: 1 };

  // A new item prepended above the chosen one keeps the chosen item active.
  expect(
    resolvePalettePosition(
      [{ id: "chat:new" }, { id: "chat:second" }, { id: "chat:first" }],
      selection,
      scope,
    ),
  ).toBe(2);

  // If the chosen item disappears, selection clamps to the nearest remaining row (does not wrap).
  expect(
    resolvePalettePosition([{ id: "chat:new" }, { id: "chat:second" }], selection, scope),
  ).toBe(1);
  expect(
    resolvePalettePosition(
      [{ id: "chat:first" }, { id: "chat:second" }],
      { scope, id: "chat:gone", index: 3 },
      scope,
    ),
  ).toBe(1);
  expect(
    resolvePalettePosition([{ id: "chat:only" }], { scope, id: "chat:gone", index: 3 }, scope),
  ).toBe(0);

  // While results are settling, signed arrow steps wrap using the new nonempty result count.
  const settled = [
    { id: "file:0-notes.md" },
    { id: "file:beta-notes.md" },
    { id: "file:alpha-notes.md" },
  ];
  expect(
    resolvePalettePosition(settled, { scope, id: undefined, index: 1, wrap: true }, scope),
  ).toBe(1);
  expect(
    resolvePalettePosition(settled, { scope, id: undefined, index: -1, wrap: true }, scope),
  ).toBe(2);
  expect(
    resolvePalettePosition(settled, { scope, id: undefined, index: 3, wrap: true }, scope),
  ).toBe(0);
  expect(
    resolvePalettePosition(settled, { scope, id: undefined, index: -4, wrap: true }, scope),
  ).toBe(2);
  expect(
    resolvePalettePosition(
      [{ id: "file:only.md" }],
      { scope, id: undefined, index: -1, wrap: true },
      scope,
    ),
  ).toBe(0);

  // Typing a new query or changing filter/mode resets to row 0.
  expect(
    resolvePalettePosition(
      [{ id: "chat:new" }, { id: "chat:first" }],
      selection,
      "Command palette\0all\0f",
    ),
  ).toBe(0);
  expect(resolvePalettePosition([], selection, scope)).toBe(-1);
});
