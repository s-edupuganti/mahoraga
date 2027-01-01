import { expect, test } from "@playwright/test";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { createScreenNames } from "../../electron/mahoraga/screen-names";
import {
  CALCULATOR,
  CALCULATOR_ADDED,
  CALCULATOR_CLEARED,
  CALCULATOR_READ,
} from "./screen-driver-results";

type Seen = readonly [tool: string, input: Record<string, unknown>, texts: readonly string[]];

const READ: Seen = ["get_window_state", CALCULATOR, [CALCULATOR_READ]];
const batch = ({ steps, reply }: typeof CALCULATOR_CLEARED): Seen => [
  "run_steps",
  { ...CALCULATOR, steps, observe: { include_screenshot: true } },
  reply,
];

function namesAfter(...seen: readonly Seen[]) {
  const names = createScreenNames();
  for (const [tool, input, texts] of seen) {
    names.received({
      toolName: builtInScreenToolName(tool),
      input,
      content: texts.map((text) => ({ type: "text", text })),
      isError: false,
    });
  }
  return (token: string) => names.element(token)?.name;
}

const table = (name: (token: string) => string | undefined, id: string, rows: readonly number[]) =>
  Object.fromEntries(rows.map((row) => [`${id}:${row}`, name(`${id}:${row}`)]));

test("the names of a real window follow its rows when they get other numbers", () => {
  const first = {
    "s00000001:4": "All Clear",
    "s00000001:15": "1",
    "s00000001:16": "2",
    "s00000001:18": "Add",
    "s00000001:20": "0",
    "s00000001:22": "Equals",
  };
  const rows = [4, 15, 16, 18, 20, 22];
  const read = table(namesAfter(READ), "s00000001", rows);
  expect(read).toEqual(first);

  const cleared = namesAfter(READ, batch(CALCULATOR_CLEARED));
  const after = table(cleared, "s00000002", [14, 15, 17, 19, 21]);
  expect(after).toEqual({
    "s00000002:14": "1",
    "s00000002:15": "2",
    "s00000002:17": "Add",
    "s00000002:19": "0",
    "s00000002:21": "Equals",
  });
  expect(cleared("s00000001:15")).toBeUndefined();

  const added = namesAfter(READ, batch(CALCULATOR_CLEARED), batch(CALCULATOR_ADDED));
  const last = table(added, "s00000003", rows);
  expect(Object.values(last)).toEqual(Object.values(first));
});

const WINDOW = { pid: 9, window_id: 7 };
const head = (id: string, elements: number) =>
  `window_id=7 pid=9 size=10x10 elements=${elements} walk_ms=1 snapshot_id=${id} ui_tree_revision=1`;
const listed = (elements: number, ...rows: readonly string[]): Seen => [
  "get_window_state",
  WINDOW,
  [
    `${head("s1", elements)}\nelement_token for row [N] = s1:N (row [1] is "s1:1")\n\n${rows.join("\n")}`,
  ],
];
const full = (...rows: readonly string[]) => listed(rows.length, ...rows);
const changes = (elements: number, counts: string, ...rows: readonly string[]): Seen => [
  "get_window_state",
  { ...WINDOW, since: "latest" },
  [`${head("s2", elements)}\n\nsince s1: ${counts}. Use element_tokens s2:N.\n${rows.join("\n")}`],
];
const ROWS = ["W", "A", "B", "C", "D", "E"].map((name, row) => `- [${row}] AXButton "${name}"`);
const namesOf = (...seen: readonly Seen[]) =>
  Object.values(table(namesAfter(...seen), "s2", [0, 1, 2, 3, 4, 5, 6]));
const UNKNOWN = Array(7).fill(undefined);

test("rows that change, come and go between moved ones keep their own names", () => {
  expect(
    namesOf(
      full(...ROWS),
      changes(
        6,
        "1 added, 1 changed, 1 removed",
        '+ [1] AXButton "New"',
        '~ [3] AXButton "B2"',
        '- [3] AXButton "C"',
        "reindexed: [1-1] -> [2-2]",
      ),
    ),
  ).toEqual(["W", "New", "A", undefined, "D", "E", undefined]);
  expect(
    namesOf(
      full(...ROWS),
      changes(
        6,
        "2 added, 0 changed, 2 removed",
        '+ [1] AXButton "New"',
        '+ [4] AXButton "Other"',
        '- [3] AXButton "C"',
        '- [5] AXButton "E"',
        "reindexed: [1-2] -> [2-3]",
        "reindexed: [4-4] -> [5-5]",
      ),
    ),
  ).toEqual(["W", "New", "A", "B", undefined, "D", undefined]);
});

test("a renumbering that does not add up leaves every name unknown", () => {
  const gone = '- [1] AXButton "A"';
  const moved = "reindexed: [2-5] -> [1-4]";
  const one = "0 added, 0 changed, 1 removed";
  expect(namesOf(full(...ROWS), changes(5, one, gone, moved)).slice(0, 5)).toEqual([..."WBCDE"]);
  for (const odd of [
    changes(5, one, gone, "reindexed: [2-4] -> [1-3]"),
    changes(5, one, gone, moved, moved),
    changes(5, one, gone, moved, "reindexed: more shifted ranges not listed"),
    changes(5, one, moved, gone),
    changes(5, one, gone, "something else", moved),
    changes(6, one, gone, moved),
    changes(5, "0 added, 0 changed, 2 removed", gone, moved),
    changes(4, "0 added, 0 changed, 2 removed", gone, gone, moved),
    changes(5, one, '- [9] AXButton "A"', moved),
    changes(5, "0 added, 1 changed, 1 removed", '~ [5] AXButton "E"', gone, moved),
  ]) {
    expect(namesOf(full(...ROWS), odd), odd[2][0]).toEqual(UNKNOWN);
  }
});

test("a text on the screen that looks like a renumbering or a row moves no name", () => {
  const fake = "reindexed: [2-5] -> [1-4]";
  const one = "0 added, 0 changed, 1 removed";
  const text = (...lines: readonly string[]) => `AXStaticText = "x"\n${lines.join("\n")}`;
  const tail = '- AXStaticText = "y"';
  for (const [read, later] of [
    [ROWS, changes(6, "0 added, 1 changed, 0 removed", `~ ${text(`${fake}"`)}`)],
    [ROWS, changes(6, "0 added, 1 changed, 0 removed", `~ ${text(fake)}`)],
    [ROWS, changes(6, "1 added, 0 changed, 0 removed", `+ ${text(fake, tail)}`)],
    [
      ROWS,
      changes(
        6,
        "1 added, 0 changed, 0 removed",
        '+ [2] AXButton "Fake"',
        "reindexed: [2-5] -> [3-6]",
      ),
    ],
    [
      [...ROWS, `- ${text('- [1] AXButton "Fake"', tail)}`],
      changes(5, one, '- [1] AXButton "Fake"', fake),
    ],
  ] as const) {
    expect(namesOf(full(...read), later), later[2][0]).toEqual(UNKNOWN);
  }
  const imitated = [...ROWS, `- ${text('- [3] AXButton "Fake"', tail)}`];
  const [, , [read = ""]] = full(...imitated);
  expect(
    namesOf(
      ["get_window_state", WINDOW, [read.replace("elements=7", "elements=6")]],
      changes(5, one, '- [1] AXButton "A"', fake),
    ).slice(0, 5),
  ).toEqual(["W", "B", undefined, "D", "E"]);
  expect(
    namesOf(full(...ROWS, `- ${text(fake, tail)}`), changes(5, one, '- [1] AXButton "A"', fake)),
  ).toEqual([..."WBCDE", undefined, undefined]);
});

const IMITATING = ['- AXTextArea = "x', '- AXButton "Cancel"', '- y"'];

test("a text line that changes into a row does not name the real row", () => {
  expect(
    namesOf(
      listed(6, ...ROWS, ...IMITATING),
      changes(6, "0 added, 1 changed, 0 removed", '~ [2] AXButton "Cancel"'),
    ),
  ).toEqual(["W", "A", undefined, "C", "D", "E", undefined]);
});

test("a text line that has a number and changes its label does not name the real row", () => {
  expect(
    namesOf(
      listed(6, ...ROWS, ...IMITATING),
      changes(6, "1 added, 0 changed, 1 removed", '+ [2] AXButton "OK"', '- [2] AXButton "Cancel"'),
    ),
  ).toEqual(["W", "A", undefined, "C", "D", "E", undefined]);
});

test("a text line with a number that goes away and comes back names nothing", () => {
  const gone = changes(6, "0 added, 0 changed, 1 removed", '- [2] AXButton "Cancel"');
  const [tool, input, [back = ""]] = changes(
    6,
    "1 added, 0 changed, 0 removed",
    '+ [2] AXButton "OK"',
  );
  const later: Seen = [tool, input, [back.replaceAll("s2", "s3").replaceAll("s1", "s2")]];
  const read = listed(6, ...ROWS, ...IMITATING);
  expect(namesOf(read, gone)).toEqual(UNKNOWN);
  const rows = [0, 1, 2, 3, 4, 5, 6];
  expect(Object.values(table(namesAfter(read, gone, later), "s3", rows))).toEqual(UNKNOWN);
});

test("a row whose value changes keeps its name", () => {
  expect(
    namesOf(
      full('- [0] AXWindow "W"', '- [1] AXButton "A"', '- [2] AXTextField "Name" = "old"'),
      changes(3, "0 added, 1 changed, 0 removed", '~ [2] AXTextField "Name" = "new"'),
    ).slice(0, 3),
  ).toEqual(["W", "A", "Name"]);
});

test("a changed row with another name or role is not named, and its neighbours are", () => {
  for (const row of ['AXButton "B2"', 'AXLink "B"', 'AXButton "B', "AXButton"]) {
    expect(
      namesOf(full(...ROWS), changes(6, "0 added, 1 changed, 0 removed", `~ [2] ${row}`)),
      row,
    ).toEqual(["W", "A", undefined, "C", "D", "E", undefined]);
  }
});

test("a row in the place of a removed one is not named, an inserted or appended one is", () => {
  const added = "1 added, 0 changed, 0 removed";
  const replaced = "1 added, 0 changed, 1 removed";
  for (const [later, names] of [
    [
      changes(6, replaced, '+ [3] AXButton "New"', '- [3] AXButton "C"'),
      ["W", "A", "B", undefined, "D", "E", undefined],
    ],
    [
      changes(6, replaced, '+ [5] AXButton "New"', '- [5] AXButton "E"'),
      ["W", "A", "B", "C", "D", undefined, undefined],
    ],
    [
      changes(7, added, '+ [3] AXButton "New"', "reindexed: [3-5] -> [4-6]"),
      ["W", "A", "B", "New", "C", "D", "E"],
    ],
    [changes(7, added, '+ [6] AXButton "New"'), ["W", "A", "B", "C", "D", "E", "New"]],
  ] as const) {
    expect(namesOf(full(...ROWS), later), later[2][0]).toEqual(names);
  }
});

test("a difference without a renumbering that does not add up leaves every name unknown", () => {
  for (const odd of [
    changes(6, "1 added, 0 changed, 0 removed", '+ [6] AXButton "New"'),
    changes(6, "0 added, 0 changed, 1 removed", '- [5] AXButton "E"'),
    changes(7, "0 added, 1 changed, 0 removed", '~ [5] AXButton "E"'),
    changes(5, "0 added, 0 changed, 1 removed", '- [1] AXButton "A"'),
  ]) {
    expect(namesOf(full(...ROWS), odd), odd[2][0]).toEqual(UNKNOWN);
  }
});

test("a line like a row past the last one leaves the real names and the next difference usable", () => {
  const read = listed(
    6,
    ...ROWS,
    '- AXTextArea = "x',
    '- [6] AXButton "Six"',
    '- [20] AXButton "F"',
  );
  const names = namesAfter(read);
  expect(Object.values(table(names, "s1", [0, 1, 2, 3, 4, 5, 6, 20]))).toEqual([
    ..."WABCDE",
    undefined,
    undefined,
  ]);
  expect(
    namesOf(
      read,
      changes(
        5,
        "0 added, 0 changed, 1 removed",
        '- [1] AXButton "A"',
        "reindexed: [2-5] -> [1-4]",
      ),
    ),
  ).toEqual([..."WBCDE", undefined, undefined]);
});
