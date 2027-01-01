import { expect, test } from "@playwright/test";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import {
  blockedImageLabel,
  decodeWorkspaceFileLine,
  encodeWorkspaceFileLine,
  parseHttpImageUrl,
  parseWorkspaceFileLine,
  parseWorkspaceFilePath,
  rehypeBlockedImages,
  remarkWorkspaceFileLines,
  workspaceFileLineFromAnchorProps,
} from "../../src/features/conversation/workspace-file-line";

const WORKSPACE = "/repo";

test("parseWorkspaceFileLine accepts the chosen spellings", () => {
  expect(parseWorkspaceFileLine("src/app.ts:298", WORKSPACE)).toEqual({
    path: "src/app.ts",
    line: 298,
    endLine: 298,
  });
  expect(parseWorkspaceFileLine("src/app.ts:10-20", WORKSPACE)).toEqual({
    path: "src/app.ts",
    line: 10,
    endLine: 20,
  });
  expect(parseWorkspaceFileLine("src/app.ts:10:4", WORKSPACE)).toEqual({
    path: "src/app.ts",
    line: 10,
    endLine: 10,
  });
  expect(parseWorkspaceFileLine("src/app.ts#L298", WORKSPACE)).toEqual({
    path: "src/app.ts",
    line: 298,
    endLine: 298,
  });
  expect(parseWorkspaceFileLine("README.md:4", WORKSPACE)).toEqual({
    path: "README.md",
    line: 4,
    endLine: 4,
  });
  expect(parseWorkspaceFileLine("./src/app.ts:8", WORKSPACE)?.path).toBe("src/app.ts");
  expect(parseWorkspaceFileLine("/repo/src/app.ts:298", WORKSPACE)).toEqual({
    path: "src/app.ts",
    line: 298,
    endLine: 298,
  });
  expect(parseWorkspaceFileLine("  src/app.ts:3  ", null)).toEqual({
    path: "src/app.ts",
    line: 3,
    endLine: 3,
  });
});

test("react-markdown passes file lines on the data attribute, not the href", () => {
  const file = { path: "src/app.ts", line: 3, endLine: 3 };
  const encoded = encodeWorkspaceFileLine(file);
  expect(workspaceFileLineFromAnchorProps({ "data-workspace-file-line": encoded })).toEqual(file);
  expect(workspaceFileLineFromAnchorProps({ href: "src/app.ts:3" })).toBeNull();
  expect(workspaceFileLineFromAnchorProps({ dataWorkspaceFileLine: encoded })).toEqual(file);
});

test("parseWorkspaceFileLine rejects web, mail, file, escape, and missing lines", () => {
  expect(parseWorkspaceFileLine("https://example.com/src/app.ts:298", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("http://example.com", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("mailto:test@example.com", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("file:///repo/src/app.ts:1", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("../secret.ts:3", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("src/../secret.ts:3", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("/other/src/app.ts:298", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("/repo-other/src/app.ts:1", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("/repo/src/app.ts:298", null)).toBeNull();
  expect(parseWorkspaceFileLine("src/app.ts", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("src/app.ts:0", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("src/app.ts:20-10", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("src/app.ts:08", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFileLine("not a path", WORKSPACE)).toBeNull();
  expect(decodeWorkspaceFileLine("1:1:..%2Fsecret")).toBeNull();
});

test("assistant markdown links file lines and leaves fences and web links alone", () => {
  const text = [
    "See src/app.ts:298.",
    "Use `README.md:4` and [Implementation](src/app.ts#L298).",
    "Range `src/app.ts:10-20` and column src/app.ts:10:4.",
    "Absolute /repo/src/app.ts:298.",
    "Outside /other/src/app.ts:298 and ../secret.ts:3.",
    "Track [Docs](https://example.com/docs) and [email fallback](mailto:test@example.com).",
    "",
    "```",
    "src/app.ts:298",
    "```",
    "",
  ].join("\n");
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkWorkspaceFileLines(WORKSPACE));
  const tree = processor.runSync(processor.parse(text));
  const files: Array<{ readonly label: string; readonly encoded: string }> = [];
  const fences: string[] = [];
  const webUrls: string[] = [];
  walkMarkdown(tree, (node) => {
    if (node.type === "code") {
      fences.push(node.value ?? "");
      expect(node.data?.hProperties?.dataWorkspaceFileLine).toBeUndefined();
      return;
    }
    const encoded = node.data?.hProperties?.dataWorkspaceFileLine;
    if (node.type === "link" && encoded) {
      files.push({ label: textOf(node), encoded });
    }
    if (node.type === "link" && !encoded && node.url) {
      webUrls.push(node.url);
    }
  });

  expect(files.map((file) => decodeWorkspaceFileLine(file.encoded))).toEqual([
    { path: "src/app.ts", line: 298, endLine: 298 },
    { path: "README.md", line: 4, endLine: 4 },
    { path: "src/app.ts", line: 298, endLine: 298 },
    { path: "src/app.ts", line: 10, endLine: 20 },
    { path: "src/app.ts", line: 10, endLine: 10 },
    { path: "src/app.ts", line: 298, endLine: 298 },
  ]);
  expect(files.map((file) => file.label)).toEqual([
    "src/app.ts:298",
    "README.md:4",
    "Implementation",
    "src/app.ts:10-20",
    "src/app.ts:10:4",
    "/repo/src/app.ts:298",
  ]);
  expect(webUrls).toEqual(["https://example.com/docs", "mailto:test@example.com"]);
  expect(fences.join("\n")).toContain("src/app.ts:298");
  expect(files.some((file) => file.label.includes("/other/") || file.label.includes(".."))).toBe(
    false,
  );
});

interface MarkdownWalkNode {
  readonly type: string;
  readonly value?: string;
  readonly url?: string;
  readonly children?: readonly MarkdownWalkNode[];
  readonly data?: { readonly hProperties?: { readonly dataWorkspaceFileLine?: string } };
}

function walkMarkdown(node: unknown, visit: (node: MarkdownWalkNode) => void): void {
  if (!node || typeof node !== "object") {
    return;
  }
  const current = node as MarkdownWalkNode;
  visit(current);
  for (const child of current.children ?? []) {
    walkMarkdown(child, visit);
  }
}

function textOf(node: MarkdownWalkNode): string {
  if (typeof node.value === "string") {
    return node.value;
  }
  return (node.children ?? []).map((child) => textOf(child)).join("");
}

test("parseWorkspaceFilePath accepts workspace image paths and rejects escapes and unsafe schemes", () => {
  expect(parseWorkspaceFilePath("docs/chart.png", WORKSPACE)).toBe("docs/chart.png");
  expect(parseWorkspaceFilePath("./docs/chart.png", WORKSPACE)).toBe("docs/chart.png");
  expect(parseWorkspaceFilePath("chart.png", WORKSPACE)).toBe("chart.png");
  expect(parseWorkspaceFilePath("docs/my%20chart.png", WORKSPACE)).toBe("docs/my chart.png");
  expect(parseWorkspaceFilePath("/repo/docs/chart.png", WORKSPACE)).toBe("docs/chart.png");
  expect(parseWorkspaceFilePath("file:///repo/docs/chart.png", WORKSPACE)).toBe("docs/chart.png");
  expect(parseWorkspaceFilePath("file://localhost/repo/docs/my%20chart.png", WORKSPACE)).toBe(
    "docs/my chart.png",
  );

  expect(parseWorkspaceFilePath("../secret.png", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("docs/..%2Fsecret.png", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("/other/chart.png", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("/repo-other/chart.png", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("file:///etc/hosts", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("file://evil.example/repo/docs/chart.png", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("file:///repo/docs/chart.png", null)).toBeNull();
  expect(parseWorkspaceFilePath("https://example.com/chart.png", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("data:image/png;base64,abc", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("javascript:alert(1)", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("docs/chart.png?v=1", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("docs/chart.png#dark", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("%E0%A4%A", WORKSPACE)).toBeNull();
  expect(parseWorkspaceFilePath("", WORKSPACE)).toBeNull();
});

test("parseHttpImageUrl and blockedImageLabel handle valid and invalid inputs", () => {
  expect(parseHttpImageUrl("https://example.com/a.png")).toBe("https://example.com/a.png");
  expect(parseHttpImageUrl("http://127.0.0.1:8080/b.png")).toBe("http://127.0.0.1:8080/b.png");
  expect(parseHttpImageUrl("javascript:alert(1)")).toBeNull();
  expect(parseHttpImageUrl("data:image/png;base64,abc")).toBeNull();
  expect(parseHttpImageUrl("//example.com/a.png")).toBeNull();
  expect(parseHttpImageUrl("docs/chart.png")).toBeNull();

  expect(blockedImageLabel("chart")).toBe("[image: chart]");
  expect(blockedImageLabel("  spaced alt  ")).toBe("[image: spaced alt]");
  expect(blockedImageLabel("   ")).toBe("[image]");
  expect(blockedImageLabel(undefined)).toBe("[image]");
});

test("rehypeBlockedImages turns standalone images into links or workspace buttons without nesting", () => {
  interface HastWalkNode {
    readonly type: string;
    readonly tagName?: string;
    readonly value?: string;
    readonly properties?: Record<string, unknown>;
    readonly children?: readonly HastWalkNode[];
  }
  const img = (alt: string, src: string): HastWalkNode => ({
    type: "element",
    tagName: "img",
    properties: { alt, src },
    children: [],
  });
  const tree: HastWalkNode = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "p",
        properties: {},
        children: [
          img("chart", "docs/chart.png"),
          img("diagram", "https://example.com/diagram.png"),
          img("ref", "http://127.0.0.1:9000/ref.png"),
          {
            type: "element",
            tagName: "a",
            properties: { href: "https://example.com/ci" },
            children: [img("badge", "https://example.com/badge.png")],
          },
          {
            type: "element",
            tagName: "a",
            properties: { href: "https://example.com/styled" },
            children: [
              {
                type: "element",
                tagName: "strong",
                properties: {},
                children: [img("styled", "docs/chart.png")],
              },
            ],
          },
          img("outside", "../secret.png"),
          img("inline", "data:image/png;base64,abc"),
          img("bad", "javascript:alert(1)"),
        ],
      },
    ],
  };

  rehypeBlockedImages({ workspacePath: WORKSPACE, allowWorkspaceFiles: true })()(tree);

  const anchors: Array<{
    readonly href: unknown;
    readonly title: unknown;
    readonly file: ReturnType<typeof decodeWorkspaceFileLine>;
    readonly text: string;
    readonly nestedInteractive: boolean;
  }> = [];
  const remainingImages: Array<{ readonly alt: unknown; readonly src: unknown }> = [];

  const hastText = (node: HastWalkNode): string =>
    node.type === "text"
      ? (node.value ?? "")
      : (node.children ?? []).map((child) => hastText(child)).join("");
  const hasInteractive = (node: HastWalkNode): boolean =>
    (node.children ?? []).some(
      (child) =>
        (child.type === "element" && (child.tagName === "a" || child.tagName === "button")) ||
        hasInteractive(child),
    );
  const walkHast = (node: HastWalkNode): void => {
    if (node.type === "element" && node.tagName === "a") {
      anchors.push({
        href: node.properties?.href,
        title: node.properties?.title,
        file: workspaceFileLineFromAnchorProps(node.properties ?? {}),
        text: hastText(node),
        nestedInteractive: hasInteractive(node),
      });
    }
    if (node.type === "element" && node.tagName === "img") {
      remainingImages.push({ alt: node.properties?.alt, src: node.properties?.src });
    }
    for (const child of node.children ?? []) {
      walkHast(child);
    }
  };

  walkHast(tree);

  expect(anchors).toEqual([
    {
      href: "",
      title: "docs/chart.png",
      file: { path: "docs/chart.png", line: 1, endLine: 1 },
      text: "[image: chart]",
      nestedInteractive: false,
    },
    {
      href: "https://example.com/diagram.png",
      title: "https://example.com/diagram.png",
      file: null,
      text: "[image: diagram]",
      nestedInteractive: false,
    },
    {
      href: "http://127.0.0.1:9000/ref.png",
      title: "http://127.0.0.1:9000/ref.png",
      file: null,
      text: "[image: ref]",
      nestedInteractive: false,
    },
    {
      href: "https://example.com/ci",
      title: undefined,
      file: null,
      text: "",
      nestedInteractive: false,
    },
    {
      href: "https://example.com/styled",
      title: undefined,
      file: null,
      text: "",
      nestedInteractive: false,
    },
  ]);

  // Linked images (badge, styled) and unsafe/non-openable images remain <img> nodes for
  // components.img to render as plain non-interactive spans.
  expect(remainingImages.map((image) => image.alt)).toEqual([
    "badge",
    "styled",
    "outside",
    "inline",
    "bad",
  ]);

  // Without workspace file support, local images stay plain while http/https links still work.
  const plainTree: HastWalkNode = {
    type: "root",
    children: [img("local", "docs/chart.png"), img("web", "https://example.com/a.png")],
  };
  rehypeBlockedImages({ workspacePath: null, allowWorkspaceFiles: false })()(plainTree);
  expect(plainTree.children?.[0]?.tagName).toBe("img");
  expect(plainTree.children?.[1]?.tagName).toBe("a");
  expect(plainTree.children?.[1]?.properties?.href).toBe("https://example.com/a.png");
});
