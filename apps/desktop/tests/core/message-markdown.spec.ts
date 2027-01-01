import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";
import { appendMessagesToSessionFile, sessionFilePathFromCatalog } from "../helpers/session-file";

const markdownResponse = [
  "## Markdown rendering proof",
  "",
  "Assistant responses should render **strong text**, *emphasis*, and `inline code`.",
  "",
  "- First bullet",
  "- Second bullet",
  "",
  "1. First numbered item",
  "2. Second numbered item",
  "",
  "```ts",
  'const rendered: string = "markdown";',
  "```",
  "",
  "Open the [issue](https://github.com/minghinmatthewlam/pi-gui/issues/19).",
].join("\n");

const tableResponse = [
  "## Table layout proof",
  "",
  "| Key | Value |",
  "| --- | --- |",
  "| Status | Ready |",
  "",
  "| Package | Platform | Architecture | Artifact | Checksum | Distribution channel |",
  "| --- | --- | --- | --- | --- | --- |",
  `| desktop | macOS | arm64 | ${"pi-gui-release-artifact-".repeat(4)}.dmg | ${"abcdef0123456789".repeat(4)} | GitHub prerelease with automatic updates |`,
].join("\n");

test("renders markdown formatting in assistant responses", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const proofDir = process.env.PI_APP_MARKDOWN_RENDERING_PROOF_DIR?.trim();
  if (proofDir) {
    await mkdir(proofDir, { recursive: true });
  }
  const workspacePath = await makeWorkspace("message-markdown-workspace");
  const firstRun = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  let workspaceId = "";
  let sessionId = "";
  try {
    const window = await firstRun.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Markdown proof thread");
    const state = await getDesktopState(window);
    workspaceId = state.selectedWorkspaceId;
    sessionId = state.selectedSessionId;
    expect(workspaceId).toBeTruthy();
    expect(sessionId).toBeTruthy();
  } finally {
    await firstRun.close();
  }

  const sessionFilePath = await sessionFilePathFromCatalog(userDataDir, { workspaceId, sessionId });
  await appendMessagesToSessionFile(sessionFilePath, [
    { role: "user", text: "Return the verification report." },
    { role: "assistant", text: markdownResponse },
  ]);

  const secondRun = await launchDesktop(userDataDir, { testMode: "background" });
  try {
    const window = await secondRun.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);

    const messageRow = window.locator(".timeline-item--assistant", {
      hasText: "Markdown rendering proof",
    });
    await expect(messageRow).toBeVisible();
    await expect(
      messageRow.getByRole("heading", { level: 2, name: "Markdown rendering proof" }),
    ).toBeVisible();
    await expect(messageRow.locator("strong")).toHaveText("strong text");
    await expect(messageRow.locator("em")).toHaveText("emphasis");
    await expect(messageRow.locator(":not(pre) > code")).toHaveText("inline code");
    await expect(messageRow.locator("ul > li")).toHaveText(["First bullet", "Second bullet"]);
    await expect(messageRow.locator("ol > li")).toHaveText([
      "First numbered item",
      "Second numbered item",
    ]);
    await expect(messageRow.locator("pre code")).toContainText(
      'const rendered: string = "markdown";',
    );

    const issueLink = messageRow.getByRole("link", { name: "issue" });
    await expect(issueLink).toHaveAttribute(
      "href",
      "https://github.com/minghinmatthewlam/pi-gui/issues/19",
    );
    await expect(messageRow).not.toContainText("## Markdown rendering proof");
    await expect(messageRow).not.toContainText("```ts");

    if (proofDir) {
      await window.screenshot({
        path: join(proofDir, "assistant-markdown-rendering.png"),
        fullPage: true,
      });
    }
  } finally {
    await secondRun.close();
  }
});

test("keeps compact GFM tables content-sized and scrolls wide tables locally", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("message-markdown-tables-workspace");
  const firstRun = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  let workspaceId = "";
  let sessionId = "";
  try {
    const window = await firstRun.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Markdown table proof thread");
    const state = await getDesktopState(window);
    workspaceId = state.selectedWorkspaceId;
    sessionId = state.selectedSessionId;
  } finally {
    await firstRun.close();
  }

  const sessionFilePath = await sessionFilePathFromCatalog(userDataDir, { workspaceId, sessionId });
  await appendMessagesToSessionFile(sessionFilePath, [
    { role: "user", text: "Return tables with compact and wide content." },
    { role: "assistant", text: tableResponse },
  ]);

  const secondRun = await launchDesktop(userDataDir, { testMode: "background" });
  try {
    const window = await secondRun.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);

    const messageRow = window.locator(".timeline-item--assistant", {
      hasText: "Table layout proof",
    });
    await expect(messageRow).toBeVisible();
    const tableScrollers = messageRow.locator(".message__table-scroll");
    await expect(tableScrollers).toHaveCount(2);

    await expect
      .poll(() =>
        messageRow.evaluate((element) => {
          const content = element.querySelector<HTMLElement>(".message__content");
          const transcript = document.querySelector<HTMLElement>('[data-testid="transcript"]');
          const scrollers = element.querySelectorAll<HTMLElement>(".message__table-scroll");
          if (!content || !transcript || scrollers.length !== 2) {
            throw new Error("Expected message content, transcript, and two table scrollers");
          }

          const compact = scrollers[0];
          const wide = scrollers[1];
          const tolerance = 1;
          return {
            compactUsesContentWidth: compact.clientWidth < content.clientWidth - 80,
            compactNeedsNoHorizontalScroll: compact.scrollWidth <= compact.clientWidth + tolerance,
            wideStaysWithinContent:
              wide.getBoundingClientRect().right <=
              content.getBoundingClientRect().right + tolerance,
            wideHasLocalHorizontalScroll: wide.scrollWidth > wide.clientWidth + tolerance,
            transcriptHasNoHorizontalOverflow:
              transcript.scrollWidth <= transcript.clientWidth + tolerance,
          };
        }),
      )
      .toEqual({
        compactUsesContentWidth: true,
        compactNeedsNoHorizontalScroll: true,
        wideStaysWithinContent: true,
        wideHasLocalHorizontalScroll: true,
        transcriptHasNoHorizontalOverflow: true,
      });
  } finally {
    await secondRun.close();
  }
});

test("built index.html and screen-bar.html ship with the strict production CSP meta tag", async () => {
  const { PRODUCTION_RENDERER_CSP } = (await import("../../scripts/renderer-csp.mjs")) as {
    readonly PRODUCTION_RENDERER_CSP: string;
  };
  const outRendererDir = resolve(__dirname, "..", "..", "out", "renderer");
  for (const entry of ["index.html", "screen-bar.html"]) {
    const html = await readFile(join(outRendererDir, entry), "utf8");
    const tags = html.match(/<meta\b[^>]*http-equiv="Content-Security-Policy"[^>]*>/gi) ?? [];
    expect(tags, `${entry} should contain exactly one CSP meta tag`).toHaveLength(1);
    const content = tags[0]?.match(/\bcontent="([^"]+)"/i)?.[1]?.replaceAll("&#39;", "'");
    expect(content).toBe(PRODUCTION_RENDERER_CSP);
  }
});

test("blocks markdown images and enforces renderer CSP against remote image, fetch, and frame probes", async () => {
  test.setTimeout(90_000);
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("unexpected");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("message-markdown-csp-workspace");
  const firstRun = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  let workspaceId = "";
  let sessionId = "";
  try {
    const window = await firstRun.firstWindow();
    const consoleErrors: string[] = [];
    window.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    await waitForWorkspaceByPath(window, workspacePath);
    // Confirm the bundled New Thread app icon still loads cleanly under the renderer CSP.
    await window
      .locator("#primary-sidebar")
      .getByRole("button", { name: "New thread", exact: true })
      .click();
    await expect
      .poll(() =>
        window
          .getByTestId("new-thread-logo")
          .locator("img")
          .evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
      )
      .toBe(true);
    // Wait briefly so async Shiki Oniguruma WASM startup settles and would log if blocked by CSP.
    await window.waitForTimeout(300);
    expect(
      consoleErrors.filter((line) => /syntax highlighter|Content Security Policy/i.test(line)),
    ).toEqual([]);
    await createNamedThread(window, "Markdown CSP proof thread");
    const state = await getDesktopState(window);
    workspaceId = state.selectedWorkspaceId;
    sessionId = state.selectedSessionId;
  } finally {
    await firstRun.close();
  }

  const sessionFilePath = await sessionFilePathFromCatalog(userDataDir, { workspaceId, sessionId });
  await appendMessagesToSessionFile(sessionFilePath, [
    {
      role: "user",
      text: `User check ![user tracker](${baseUrl}/user-tracker.png) and ![](${baseUrl}/user-empty.png).`,
    },
    {
      role: "assistant",
      text: [
        "## Blocked markdown images",
        "",
        `![remote tracker](${baseUrl}/assistant-tracker.png)`,
        "![reference tracker][ref]",
        `[![linked badge](${baseUrl}/badge.png)](https://example.com/ci "https://trusted.invalid/fake")`,
        `[spoofed report](https://evil.invalid/phish "https://github.com/safe")`,
        `![](${baseUrl}/empty-alt.png)`,
        `![   ](${baseUrl}/blank-alt.png)`,
        `![local file](file://${workspacePath}/secret.png)`,
        "![inline data](data:image/png;base64,iVBORw0KGgo=)",
        `<img src="${baseUrl}/raw-html.png" alt="raw" />`,
        "",
        `[ref]: ${baseUrl}/ref-tracker.png`,
      ].join("\n"),
    },
  ]);

  const secondRun = await launchDesktop(userDataDir, { testMode: "background" });
  try {
    const window = await secondRun.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);

    const userRow = window.locator(".timeline-item--user", { hasText: "User check" });
    const assistantRow = window.locator(".timeline-item--assistant", {
      hasText: "Blocked markdown images",
    });
    await expect(userRow).toBeVisible();
    await expect(assistantRow).toBeVisible();

    await expect(userRow.locator(".message__content img")).toHaveCount(0);
    await expect(assistantRow.locator(".message__content img")).toHaveCount(0);
    await expect(userRow).toContainText("[image: user tracker]");
    await expect(userRow).toContainText("[image]");
    await expect(assistantRow).toContainText("[image: remote tracker]");
    await expect(assistantRow).toContainText("[image: reference tracker]");
    await expect(assistantRow).toContainText("[image: linked badge]");
    await expect(assistantRow).toContainText("[image: local file]");
    await expect(assistantRow).toContainText("[image: inline data]");
    await expect(assistantRow.getByRole("link", { name: "[image: linked badge]" })).toHaveAttribute(
      "href",
      "https://example.com/ci",
    );
    expect(requests).toEqual([]);

    const csp = await window.evaluate(() =>
      document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content"),
    );
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("img-src 'self' data: pi-gui-image:");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-src pi-extension:");

    // Defense-in-depth: even direct DOM probes must be blocked by the renderer CSP.
    const probeResult = await window.evaluate(async (probeBaseUrl) => {
      const violations: Array<{ readonly directive: string; readonly blockedURI: string }> = [];
      const onViolation = (event: SecurityPolicyViolationEvent) => {
        violations.push({
          directive: event.effectiveDirective,
          blockedURI: event.blockedURI,
        });
      };
      document.addEventListener("securitypolicyviolation", onViolation);
      const probeRoot = document.createElement("div");
      document.body.appendChild(probeRoot);
      try {
        const imgLoaded = await new Promise<boolean>((resolve) => {
          const img = document.createElement("img");
          img.onload = () => resolve(true);
          img.onerror = () => resolve(false);
          img.src = `${probeBaseUrl}/csp-img.png`;
          probeRoot.appendChild(img);
        });

        let fetchResult = "allowed";
        try {
          await fetch(`${probeBaseUrl}/csp-fetch`);
        } catch {
          fetchResult = "blocked";
        }

        const frame = document.createElement("iframe");
        frame.src = `${probeBaseUrl}/csp-frame`;
        probeRoot.appendChild(frame);

        let inlineScriptRan = false;
        const script = document.createElement("script");
        script.textContent = "window.__cspProbeInlineRan = true;";
        probeRoot.appendChild(script);
        inlineScriptRan = Boolean(
          (window as unknown as { __cspProbeInlineRan?: boolean }).__cspProbeInlineRan,
        );

        let evalBlocked = false;
        try {
          const probe = new Function("return 1") as () => number;
          probe();
        } catch {
          evalBlocked = true;
        }

        let wasmAllowed = false;
        try {
          await WebAssembly.compile(
            new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
          );
          wasmAllowed = true;
        } catch {
          wasmAllowed = false;
        }

        await new Promise((resolve) => setTimeout(resolve, 150));

        return { imgLoaded, fetchResult, inlineScriptRan, evalBlocked, wasmAllowed, violations };
      } finally {
        probeRoot.remove();
        document.removeEventListener("securitypolicyviolation", onViolation);
      }
    }, baseUrl);

    expect(probeResult.imgLoaded).toBe(false);
    expect(probeResult.fetchResult).toBe("blocked");
    expect(probeResult.inlineScriptRan).toBe(false);
    expect(probeResult.evalBlocked).toBe(true);
    expect(probeResult.wasmAllowed).toBe(true);
    const directives = probeResult.violations.map((entry) => entry.directive);
    expect(directives).toContain("img-src");
    expect(directives).toContain("connect-src");
    expect(directives).toContain("frame-src");
    expect(directives.some((directive) => directive.startsWith("script-src"))).toBe(true);
    expect(requests).toEqual([]);
  } finally {
    await secondRun.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("blocked chat markdown images open workspace files and external links only on explicit click", async () => {
  test.setTimeout(60_000);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "/");
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("message-markdown-clickable-images");
  await mkdir(join(workspacePath, "docs"), { recursive: true });
  // Minimal 1x1 PNG bytes so readWorkspaceFile recognizes a binary image inside the workspace.
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  await writeFile(join(workspacePath, "docs", "chart.png"), pngBytes);
  await writeFile(join(workspacePath, "docs", "my chart.png"), pngBytes);

  const firstRun = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  let workspaceId = "";
  let sessionId = "";
  try {
    const window = await firstRun.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Clickable blocked images thread");
    const state = await getDesktopState(window);
    workspaceId = state.selectedWorkspaceId;
    sessionId = state.selectedSessionId;
  } finally {
    await firstRun.close();
  }

  const sessionFilePath = await sessionFilePathFromCatalog(userDataDir, { workspaceId, sessionId });
  await appendMessagesToSessionFile(sessionFilePath, [
    {
      role: "user",
      text: `User link ![user diagram](${baseUrl}/user-diagram.png) and local ![user local](docs/chart.png).`,
    },
    {
      role: "assistant",
      text: [
        "## Clickable blocked images",
        "",
        "![workspace chart](docs/chart.png)",
        "![spaced chart](docs/my%20chart.png)",
        `![absolute chart](${workspacePath}/docs/chart.png)`,
        `![file url chart](file://${workspacePath}/docs/chart.png)`,
        `![remote diagram](${baseUrl}/diagram.png)`,
        "![reference diagram][ref-img]",
        `[![linked badge](${baseUrl}/badge.png)](https://example.com/ci "https://trusted.invalid/fake")`,
        `[spoofed report](https://evil.invalid/phish "https://github.com/safe")`,
        `[**![styled linked](${baseUrl}/styled.png)**](https://example.com/styled)`,
        "![outside relative](../secret.png)",
        "![outside absolute](/etc/hosts)",
        "![outside file](file:///etc/hosts)",
        "![inline data](data:image/png;base64,iVBORw0KGgo=)",
        "![bad scheme](javascript:alert(1))",
        "",
        `[ref-img]: ${baseUrl}/ref-diagram.png`,
      ].join("\n"),
    },
  ]);

  const secondRun = await launchDesktop(userDataDir, { testMode: "background" });
  try {
    await secondRun.electronApp.evaluate(({ shell }) => {
      const globals = globalThis as typeof globalThis & { __piGuiOpenedExternalUrls?: string[] };
      globals.__piGuiOpenedExternalUrls = [];
      shell.openExternal = async (url: string) => {
        globals.__piGuiOpenedExternalUrls?.push(url);
      };
    });
    const openedUrls = () =>
      secondRun.electronApp.evaluate(
        () =>
          (globalThis as typeof globalThis & { __piGuiOpenedExternalUrls?: string[] })
            .__piGuiOpenedExternalUrls ?? [],
      );

    const window = await secondRun.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);

    const userRow = window.locator(".timeline-item--user", { hasText: "User link" });
    const assistantRow = window.locator(".timeline-item--assistant", {
      hasText: "Clickable blocked images",
    });
    await expect(userRow).toBeVisible();
    await expect(assistantRow).toBeVisible();

    // No <img> tags and zero automatic requests before any click.
    await expect(userRow.locator(".message__content img")).toHaveCount(0);
    await expect(assistantRow.locator(".message__content img")).toHaveCount(0);
    expect(requests).toEqual([]);

    // User message: external http image becomes a link; workspace image without handler stays plain.
    await expect(userRow.getByRole("link", { name: "[image: user diagram]" })).toHaveAttribute(
      "href",
      `${baseUrl}/user-diagram.png`,
    );
    await expect(userRow.getByRole("button", { name: "[image: user local]" })).toHaveCount(0);
    await expect(userRow).toContainText("[image: user local]");

    // Standalone external images (inline + reference) render as ordinary external links.
    const remoteLink = assistantRow.getByRole("link", { name: "[image: remote diagram]" });
    await expect(remoteLink).toHaveAttribute("href", `${baseUrl}/diagram.png`);
    await expect(remoteLink).toHaveAttribute("title", `${baseUrl}/diagram.png`);
    await expect(
      assistantRow.getByRole("link", { name: "[image: reference diagram]" }),
    ).toHaveAttribute("href", `${baseUrl}/ref-diagram.png`);

    // Linked images keep the outer link without nesting interactive elements, and hover titles
    // always reflect the real destination rather than markdown title text.
    const linkedBadge = assistantRow.getByRole("link", { name: "[image: linked badge]" });
    await expect(linkedBadge).toHaveAttribute("href", "https://example.com/ci");
    await expect(linkedBadge).toHaveAttribute("title", "https://example.com/ci");
    await expect(linkedBadge.locator("a, button")).toHaveCount(0);
    const spoofedReport = assistantRow.getByRole("link", { name: "spoofed report" });
    await expect(spoofedReport).toHaveAttribute("href", "https://evil.invalid/phish");
    await expect(spoofedReport).toHaveAttribute("title", "https://evil.invalid/phish");
    const styledLinked = assistantRow.getByRole("link", { name: "[image: styled linked]" });
    await expect(styledLinked).toHaveAttribute("href", "https://example.com/styled");
    await expect(styledLinked.locator("a, button")).toHaveCount(0);

    // Unsafe / outside-workspace / data / javascript images remain plain non-interactive spans.
    for (const label of [
      "[image: outside relative]",
      "[image: outside absolute]",
      "[image: outside file]",
      "[image: inline data]",
      "[image: bad scheme]",
    ]) {
      await expect(assistantRow.getByRole("link", { name: label })).toHaveCount(0);
      await expect(assistantRow.getByRole("button", { name: label })).toHaveCount(0);
      await expect(assistantRow).toContainText(label);
    }

    // Standalone workspace images render as workspace file buttons and open in the Files panel on click.
    const chartButton = assistantRow.getByRole("button", { name: "[image: workspace chart]" });
    await expect(chartButton).toHaveAttribute("data-path", "docs/chart.png");
    await expect(chartButton).toHaveAttribute("title", "docs/chart.png");
    await expect(
      assistantRow.getByRole("button", { name: "[image: spaced chart]" }),
    ).toHaveAttribute("data-path", "docs/my chart.png");
    await expect(
      assistantRow.getByRole("button", { name: "[image: absolute chart]" }),
    ).toHaveAttribute("data-path", "docs/chart.png");
    await expect(
      assistantRow.getByRole("button", { name: "[image: file url chart]" }),
    ).toHaveAttribute("data-path", "docs/chart.png");

    // Still zero network requests before clicking.
    expect(requests).toEqual([]);

    await chartButton.click();
    await expect(window.getByTestId("file-workbench")).toBeVisible();
    await expect(
      window.locator('.file-workbench__tree-row--file[data-file-path="docs/chart.png"]'),
    ).toHaveClass(/file-workbench__tree-row--selected/);
    await expect(window.getByTestId("file-editor-breadcrumb")).toContainText("chart.png");

    // Clicking the spaced workspace image also opens it in the Files panel.
    await assistantRow.getByRole("button", { name: "[image: spaced chart]" }).click();
    await expect(
      window.locator('.file-workbench__tree-row--file[data-file-path="docs/my chart.png"]'),
    ).toHaveClass(/file-workbench__tree-row--selected/);
    await expect(window.getByTestId("file-editor-breadcrumb")).toContainText("my chart.png");

    // Clicking the external image link delegates to shell.openExternal (never fetched by renderer).
    await remoteLink.click();
    await expect.poll(openedUrls).toEqual([`${baseUrl}/diagram.png`]);
    expect(requests).toEqual([]);
  } finally {
    await secondRun.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
