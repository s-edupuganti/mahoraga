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

function tablesAfter(...seen: readonly Seen[]) {
  const names = createScreenNames();
  for (const [tool, input, texts] of seen) {
    names.received({
      toolName: builtInScreenToolName(tool),
      input,
      content: texts.map((text) => ({ type: "text", text })),
      isError: false,
    });
  }
  return names;
}

const namesAfter = (...seen: readonly Seen[]) => {
  const names = tablesAfter(...seen);
  return (token: string) => names.followed(token)?.name;
};
const askedAfter = (...seen: readonly Seen[]) => {
  const names = tablesAfter(...seen);
  return (token: string) => names.element(token)?.name;
};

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
  expect(askedAfter(READ)("s00000001:15")).toBe("1");
  expect(askedAfter(READ, batch(CALCULATOR_CLEARED))("s00000002:14")).toBeUndefined();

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
const askedOf = (...seen: readonly Seen[]) =>
  Object.values(table(askedAfter(...seen), "s2", [0, 1, 2, 3, 4, 5, 6]));
const next = ([tool, input, texts]: Seen): Seen => [
  tool,
  input,
  texts.map((text) => text.replaceAll("s2", "s3").replaceAll("s1", "s2")),
];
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
  ).toEqual(["W", "New", "A", "B", "Other", "D", undefined]);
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

test("the question never takes a name from a text line that looks like a row", () => {
  const read = listed(6, ...ROWS, ...IMITATING);
  const swapped = "1 added, 0 changed, 1 removed";
  const gone = changes(6, "0 added, 0 changed, 1 removed", '- [2] AXButton "Cancel"');
  const back = next(changes(6, "1 added, 0 changed, 0 removed", '+ [2] AXButton "OK"'));
  const renamed = changes(6, "0 added, 1 changed, 0 removed", '~ [2] AXButton "Cancel"');
  expect(askedOf(read, renamed)).toEqual(["W", "A", undefined, "C", "D", "E", undefined]);
  for (const seen of [
    [changes(6, swapped, '+ [2] AXButton "OK"', '- [2] AXButton "Cancel"')],
    [gone],
    [
      changes(
        6,
        "1 added, 1 changed, 1 removed",
        '+ [3] AXButton "Fake"',
        '~ [2] AXButton "C"',
        '- [2] AXButton "x"',
      ),
    ],
    [
      changes(
        6,
        swapped,
        '+ [2] AXButton "Fake"',
        '- [3] AXButton "x',
        "reindexed: [2-2] -> [3-3]",
      ),
    ],
  ]) {
    expect(askedOf(read, ...seen), seen[0]?.[2][0]).toEqual(UNKNOWN);
  }
  const later = askedAfter(read, gone, back);
  expect(Object.values(table(later, "s3", [0, 1, 2, 3, 4, 5, 6]))).toEqual(UNKNOWN);
});

const FORM = ["AXWindow", "AXButton", "AXTextField"].map(
  (role, row) => `- [${row}] ${role} "${["Form", "Send", "Name"][row]}"`,
);
const TYPING = [
  '+ AXStaticText = "3 left"',
  '~ [2] AXTextField "Name" = "new"',
  '~ AXStaticText = "new"',
  '- AXStaticText = "4 left"',
];

test("the question keeps its names while no row can have moved, and only then", () => {
  const form = ["Form", "Send", "Name", undefined];
  const asked = (...seen: readonly Seen[]) => askedOf(full(...FORM), ...seen).slice(0, 4);
  const typed = changes(3, "1 added, 2 changed, 1 removed", ...TYPING);
  expect(asked(typed)).toEqual(form);
  expect(namesOf(full(...FORM), typed).slice(0, 4)).toEqual(form);
  for (const moving of [
    changes(4, "1 added, 2 changed, 1 removed", ...TYPING),
    changes(4, "1 added, 0 changed, 0 removed", '+ [3] AXButton "New"'),
    changes(3, "1 added, 0 changed, 0 removed", '+ [3] AXButton "New"'),
    changes(2, "0 added, 0 changed, 1 removed", '- [2] AXTextField "Name"'),
    changes(3, "0 added, 1 changed, 0 removed", '~ AXStaticText = "x', "  reindexed: soon"),
  ]) {
    expect(asked(moving), moving[2][0]).toEqual(Array(4).fill(undefined));
  }
});

test("names the question lost come back with the next whole read, not before", () => {
  const grown = changes(7, "1 added, 0 changed, 0 removed", '+ [6] AXButton "New"');
  const typed = next(changes(7, "0 added, 1 changed, 0 removed", '~ AXStaticText = "x"'));
  const seen = [full(...ROWS), grown, typed] as const;
  expect(namesAfter(...seen)("s3:1")).toBe("A");
  expect(askedAfter(...seen)("s3:1")).toBeUndefined();
  expect(askedAfter(...seen, full(...ROWS))("s1:1")).toBe("A");
});

test("no change with another number of rows leaves the question without names", () => {
  const same = (elements: number): Seen => [
    "get_window_state",
    { ...WINDOW, since: "latest" },
    [
      `${head("s2", elements)}\n\nno change since s1; focused element is [1] AXButton "A". Rows and indices are as before; use snapshot_id s2 in element_tokens (s2:N).`,
    ],
  ];
  expect(askedOf(full(...ROWS), same(6))).toEqual([..."WABCDE", undefined]);
  expect(askedOf(full(...ROWS), same(7))).toEqual(UNKNOWN);
});

const LISTED: Seen = ["list_windows", {}, ['- App (pid 9) "Listed" [window_id: 7] 1x1+0+0']];

test("a changed first row gives the window its new title", () => {
  const read = full(...FORM);
  const one = "0 added, 1 changed, 0 removed";
  const titled = changes(3, one, '~ [0] AXWindow "Next"');
  expect(askedOf(read, titled).slice(0, 3)).toEqual(["Next", "Send", "Name"]);
  expect(namesOf(read, titled).slice(0, 3)).toEqual(["Next", "Send", "Name"]);
  expect(tablesAfter(LISTED, read, titled).window(7)?.title).toBe("Next");
  for (const odd of [
    changes(3, one, '~ [0] AXButton "Next"'),
    changes(
      3,
      "0 added, 2 changed, 0 removed",
      ...['"Next"', '"Fake"'].map((t) => `~ [0] AXWindow ${t}`),
    ),
  ]) {
    expect(askedOf(read, odd)[0], odd[2][0]).toBeUndefined();
    expect(tablesAfter(LISTED, read, odd).window(7), odd[2][0]).toBeUndefined();
  }
});

test("a read with a query keeps the title through a difference", () => {
  const query = ([tool, input, texts]: Seen): Seen => [tool, { ...input, query: "a" }, texts];
  const read = query(listed(40, ...FORM));
  const title = (counts: string, ...rows: readonly string[]) =>
    tablesAfter(LISTED, read, query(changes(41, counts, ...rows))).window(7)?.title;
  const moved = ['+ [9] AXButton "New"', '- [2] AXTextField "Name"', "reindexed: [3-8] -> [2-7]"];
  expect(title("1 added, 0 changed, 1 removed", ...moved)).toBe("Form");
  expect(title("0 added, 1 changed, 0 removed", '~ [2] AXTextField "Name" = "x"')).toBe("Form");
  expect(title("0 added, 1 changed, 0 removed", '~ [0] AXWindow "Next"')).toBe("Next");
  for (const [counts, row] of [
    ["1 added, 0 changed, 0 removed", '+ [0] AXWindow "Next"'],
    ["0 added, 0 changed, 1 removed", '- [0] AXWindow "Form"'],
    ["0 added, 1 changed, 0 removed", '~ [0] AXButton "Next"'],
  ] as const) {
    expect(title(counts, row), row).toBeUndefined();
  }
});

test("a changed row with another name or role is not named, and its neighbours are", () => {
  for (const row of ['AXButton "B2"', 'AXLink "B"', 'AXButton "B', "AXButton"]) {
    expect(
      namesOf(full(...ROWS), changes(6, "0 added, 1 changed, 0 removed", `~ [2] ${row}`)),
      row,
    ).toEqual(["W", "A", undefined, "C", "D", "E", undefined]);
  }
});

test("an inserted or appended row is named in the row of a step", () => {
  const added = "1 added, 0 changed, 0 removed";
  for (const [later, names] of [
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

test("no change keeps the names when the driver names no focused element", () => {
  const same: Seen = [
    "get_window_state",
    { ...WINDOW, since: "latest" },
    [
      `${head("s2", 6)}\n\nno change since s1. Rows and indices are as before; use snapshot_id s2 in element_tokens (s2:N).`,
    ],
  ];
  expect(askedOf(full(...ROWS), same)).toEqual([..."WABCDE", undefined]);
  expect(namesOf(full(...ROWS), same)).toEqual([..."WABCDE", undefined]);
});

test("a whole read that leaves a row out names nothing in a question", () => {
  const short = listed(7, ...ROWS);
  expect(Object.values(table(askedAfter(short), "s1", [0, 1, 5]))).toEqual(
    Array(3).fill(undefined),
  );
  expect(Object.values(table(namesAfter(short), "s1", [0, 1, 5]))).toEqual([..."WAE"]);
});

test("a row whose role is not read keeps its number from a line that looks like a row", () => {
  const real = '- [6] Custom "Real"';
  const alone = listed(7, ...ROWS, real);
  expect(Object.values(table(askedAfter(alone), "s1", [1, 6]))).toEqual(["A", undefined]);
  const imitated = listed(7, ...ROWS, real, '- AXTextArea = "x', '- [6] AXButton "Fake"');
  expect(Object.values(table(askedAfter(imitated), "s1", [1, 6]))).toEqual(["A", undefined]);
  expect(namesAfter(imitated)("s1:6")).toBeUndefined();
});
