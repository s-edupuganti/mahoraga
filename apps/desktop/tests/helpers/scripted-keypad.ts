import { createRequire } from "node:module";

// Same offline codec used by scripts/freefall-lab. The tiny display needs only these states.
const { jpegjs } = createRequire(__filename)("playwright-core/lib/utilsBundle") as {
  jpegjs: {
    encode(
      pixels: { width: number; height: number; data: Buffer },
      quality: number,
    ): { data: Buffer };
  };
};
const glyphs: Record<string, string> = {
  "0": "111101101101111",
  "1": "010110010010111",
  "3": "111001111001111",
  "2": "111001111100111",
};

export function display(value: number): Buffer {
  const width = 80;
  const height = 56;
  const data = Buffer.alloc(width * height * 4, 255);
  for (const [digit, ch] of [...String(value)].entries()) {
    const glyph = glyphs[ch];
    if (!glyph) throw new Error(`Unexpected display value ${value}`);
    for (const [i, bit] of [...glyph].entries()) {
      if (bit === "0") continue;
      const left = 8 + digit * 32 + (i % 3) * 8;
      const top = 8 + Math.floor(i / 3) * 8;
      for (let y = top; y < top + 8; y++) {
        const offset = (width * y + left) * 4;
        data.fill(0, offset, offset + 8 * 4);
      }
    }
  }
  return jpegjs.encode({ width, height, data }, 85).data;
}

const keys = new Map([
  [20, "AC"],
  [80, "1"],
  [140, "0"],
  [200, "+"],
  [320, "2"],
  [380, "="],
]);
export const calculation = [20, 80, 140, 200, 320, 80, 380].map((x) => `click ${x} 40`);

/** Record effects separately from the controller acknowledgements and lagging pictures. */
export function keypad() {
  let left = 0;
  let value = 12;
  let posted = 0;
  let firstCorrect = 0;
  return {
    freefall: (lines: readonly string[]) => {
      for (const line of lines) {
        const key = keys.get(Number(/^click (\d+) 40$/.exec(line)?.[1]));
        if (!key) throw new Error("Unknown control");
        posted++;
        if (key === "AC") left = value = 0;
        else if (key === "+") {
          left = value;
          value = 0;
        } else if (key === "=") {
          value += left;
          if (value === 31) firstCorrect ||= performance.now();
        } else value = 10 * value + Number(key);
      }
    },
    // The capture after the clicks is still showing the intermediate clear.
    onLook: async (index: number) => display(index === 2 ? 0 : value),
    outcome: () => ({ value, posted, firstCorrect }),
  };
}
