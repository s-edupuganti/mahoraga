export interface WordMarks {
  /** The marks of each place, in order. A place has several where bold or a link begins in it. */
  readonly places: readonly (readonly HTMLElement[])[];
  readonly clear: () => void;
}

const BLOCK = "p, li, h1, h2, h3, h4, h5, h6, td, th, pre, button, summary, div, article";

/** Marks every place in a thread's rows where the pattern is found. */
export function markWords(rows: Element, pattern: RegExp): WordMarks {
  const places: HTMLElement[][] = [];
  const undo: (() => void)[] = [];
  for (const nodes of textBlocks(rows)) {
    const text = nodes.map((node) => node.data).join("");
    const found = [...text.matchAll(pattern)].map(({ index, 0: words }) => ({
      from: index,
      to: index + words.length,
      marks: [] as HTMLElement[],
    }));
    if (found.length === 0) continue;
    places.push(...found.map(({ marks }) => marks));
    let start = 0;
    for (const node of nodes) {
      const end = start + node.length;
      undo.push(
        markIn(
          node,
          start,
          found.filter(({ from, to }) => from < end && to > start),
        ),
      );
      start = end;
    }
  }
  return { places, clear: () => undo.forEach((each) => each()) };
}

/** The text of each paragraph or the like, in the order on the page. */
function textBlocks(rows: Element): Text[][] {
  const blocks: { readonly element: Element | null; readonly nodes: Text[] }[] = [];
  const walker = document.createTreeWalker(rows, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement?.closest(BLOCK) ?? null;
    const last = blocks.at(-1);
    if (last && last.element === element) last.nodes.push(node as Text);
    else blocks.push({ element, nodes: [node as Text] });
  }
  return blocks.map(({ nodes }) => nodes);
}

/** React owns the node, so it stays where it is and gets its text back. What is added here goes. */
function markIn(
  node: Text,
  start: number,
  found: readonly { readonly from: number; readonly to: number; readonly marks: HTMLElement[] }[],
): () => void {
  const whole = node.data;
  const added: ChildNode[] = [];
  for (const { from, to, marks } of [...found].reverse()) {
    if (to - start < node.length) added.push(node.splitText(to - start));
    const words = node.splitText(Math.max(0, from - start));
    const mark = document.createElement("mark");
    words.replaceWith(mark);
    mark.append(words);
    marks.push(mark);
    added.push(mark);
  }
  const left = node.data;
  return () => {
    for (const each of added) each.remove();
    if (node.data === left) node.data = whole;
  };
}
