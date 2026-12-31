import { expect, test } from "@playwright/test";
import { askedParts, inPieces } from "../../src/features/extensions/extension-session-ui";

/** Each part that is shown in a special way, with its mark, or else how it is shown. */
const shown = (text: string) =>
  askedParts(text).flatMap(({ text: part, kind, mark }) => (kind ? [[part, mark ?? kind]] : []));

test("a question in ordinary words is left as it is", () => {
  for (const text of [
    "“touch first.txt” needs the write level and you are at look.",
    'click 10 20; type "Zoë’s naïve façade, 你好"',
    "  an indent, and one space between words",
    "👍 👩‍💻 1️⃣ ❤️ 🏴󠁧󠁢󠁥󠁮󠁧󠁿",
  ])
    expect(askedParts(text)).toEqual([{ text }]);
});

test("what cannot be seen gets a mark", () => {
  expect(shown("a\n\tb  c \nd \r\ne  ")).toEqual([
    ["\n", "↵"],
    ["\t", "→"],
    ["  ", "spaces"],
    [" ", "spaces"],
    ["\n", "↵"],
    [" ", "spaces"],
    ["\r", "U+000D"],
    ["\n", "↵"],
    ["  ", "spaces"],
  ]);
  for (const [character, code] of [
    ["\0", "U+0000"],
    ["\u001b", "U+001B"],
    ["\u007f", "U+007F"],
    ["\u0085", "U+0085"],
    ["\u00a0", "U+00A0"],
    ["\u00ad", "U+00AD"],
    ["\u061c", "U+061C"],
    ["\u200b", "U+200B"],
    ["\u200d", "U+200D"],
    ["\u202e", "U+202E"],
    ["\u2028", "U+2028"],
    ["\u2066", "U+2066"],
    ["\u2800", "U+2800"],
    ["\u3000", "U+3000"],
    ["\u3164", "U+3164"],
    ["\ufe0f", "U+FE0F"],
    ["\ufeff", "U+FEFF"],
    ["\ufffc", "U+FFFC"],
    ["\ud800", "U+D800"],
    ["\u{e0041}", "U+E0041"],
  ] as const)
    expect(shown(`a${character}b`)).toEqual([[character, code]]);
  expect(shown(`ls\n${" ".repeat(41)}x${" ".repeat(40)}y`)).toEqual([
    ["\n", "↵"],
    [" ".repeat(41), "41 spaces"],
    [" ".repeat(40), "spaces"],
  ]);
  expect(shown(`rm${"\u200b".repeat(500)} x`)).toEqual([["\u200b".repeat(500), "U+200B ×500"]]);
});

test("words read from right to left stand on their own, and all that separates them stays outside", () => {
  for (const [text, turned] of [
    ["mv א ב", ["א", "ב"]],
    ["mv من إلى", ["من", "إلى"]],
    ["click ١٠ ٢٠", ["١٠", "٢٠"]],
    ["cp א/ב.ג-ד=ה;ו|ז>ח,ט:י", [..."אבגדהוזחטי"]],
    ["א1b.txt ٣א", ["א", "٣", "א"]],
    ["من؛إلى", ["من", "؛", "إلى"]],
    ["צה״ל בית־ספר שָׁלוֹם", ["צה״ל", "בית־ספר", "שָׁלוֹם"]],
  ] as const)
    expect(shown(text)).toEqual(turned.map((word) => [word, "turned"]));
  expect(shown("mv  א  ב")).toEqual([
    ["  ", "spaces"],
    ["א", "turned"],
    ["  ", "spaces"],
    ["ב", "turned"],
  ]);
  expect(shown("א\u200fב")).toEqual([
    ["א", "turned"],
    ["\u200f", "U+200F"],
    ["ב", "turned"],
  ]);
});

test("the parts together are the text itself, whatever it holds", () => {
  let seed = 7;
  const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  const pool = [...' \t\n\r;#ab"\u200b\u202e\u2069\u0000א👍', "\ud83d", "\u200d", "\ufe0f", "👩‍💻"];
  for (let run = 0; run < 2_000; run += 1) {
    const text = Array.from({ length: next(24) }, () => pool[next(pool.length)]).join("");
    const parts = askedParts(text);
    expect(parts.map((part) => part.text).join("")).toBe(text);
    for (const { text: plain, kind } of parts)
      if (!kind) expect(plain).not.toMatch(/[\t\n\r\0\u202e\u2069א]/);
      else if (kind === "turned") expect(plain).toMatch(/^א+$/);
  }
});

test("a long text is cut into pieces between whole characters, and stays the same text", () => {
  const LIMIT = 20_000;
  const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const cut = (text: string) =>
    inPieces(askedParts(text)).map((piece) => piece.map((part) => part.text).join(""));
  for (const [name, unit] of Object.entries({
    words: "a word ",
    "no space": "x",
    "a pair": "𝒳",
    "a family": "👩‍👩‍👧‍👦",
    flags: "🇩🇪🇫🇷",
    accents: "e\u0301\u0323",
    "a space with an accent": "ab \u0301",
    "Korean by its letters": "\u1112\u1161\u11ab",
    "an Arabic word": "بِسْمِ",
    lines: "echo\n",
    "Windows lines": "echo\r\n",
    "everything unseen": "a\u200b\u202e\t",
  }))
    // So that a cut without any care would fall on every place inside the unit.
    for (let before = 0; before < 8; before += 1) {
      const text = "-".repeat(before) + unit.repeat(Math.ceil(41_000 / unit.length));
      const pieces = cut(text);
      expect(pieces.join("") === text, name).toBe(true);
      expect(pieces.length, name).toBeGreaterThan(2);
      expect(Math.max(...pieces.map(({ length }) => length)), name).toBeLessThanOrEqual(LIMIT);
      const whole = characters.segment(text);
      let place = 0;
      for (const piece of pieces) {
        // A mark stands between the two halves of a Windows line end in any case.
        if (text[place] !== "\n") expect(whole.containing(place)?.index, name).toBe(place);
        place += piece.length;
      }
    }
  expect(cut("")).toEqual([""]);
  expect(cut("ls\nrm x")).toEqual(["ls\nrm x"]);
  // The words stay whole, and so does a mark with its number.
  expect(cut("a word ".repeat(7_000)).every((piece) => /^(a word )+$/.test(piece))).toBe(true);
  expect(cut(`ls${"\u200b".repeat(50_000)}`)).toEqual(["ls", "\u200b".repeat(50_000)]);
  // One letter with more accents than a piece can hold: its pairs still stay whole.
  const heap = `a${"\u{1d167}".repeat(30_000)}`;
  const pieces = cut(heap);
  expect(pieces.join("") === heap && !pieces.some((piece) => /\p{Cs}/u.test(piece))).toBe(true);
  expect(Math.max(...pieces.map(({ length }) => length))).toBeLessThanOrEqual(LIMIT);
});
