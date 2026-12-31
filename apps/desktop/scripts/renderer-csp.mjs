const COMMON_DIRECTIVES = [
  "default-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: pi-gui-image:",
  "font-src 'self' data:",
  "frame-src pi-extension:",
  "child-src pi-extension:",
  "object-src 'none'",
  "media-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
];

/**
 * Strict Content-Security-Policy for packaged and built renderer HTML (`file://` windows).
 * Blocks all outbound network fetches, remote images/fonts/frames, JS eval, inline scripts,
 * plugins, workers, and form exfiltration while allowing bundled assets, `'wasm-unsafe-eval'`
 * for Shiki's bundled Oniguruma syntax highlighter, `data:` attachments, `pi-gui-image:` tool
 * output images, and `pi-extension:` sandboxed extension iframes.
 */
export const PRODUCTION_RENDERER_CSP = [
  COMMON_DIRECTIVES[0],
  "script-src 'self' 'wasm-unsafe-eval'",
  ...COMMON_DIRECTIVES.slice(1, 6),
  "connect-src 'none'",
  ...COMMON_DIRECTIVES.slice(6),
].join("; ");

const CSP_META_PATTERN =
  /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"Content-Security-Policy"|'Content-Security-Policy'|Content-Security-Policy(?=[\s/>]))[^>]*>/gi;

const CHARSET_META_PATTERN = /<meta\b[^>]*\bcharset\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)[^>]*>/i;

const HEAD_OPEN_PATTERN = /<head\b[^>]*>/i;

/**
 * Relaxed Content-Security-Policy used strictly during `electron-vite dev` (`command === "serve"`)
 * so Vite's local HMR WebSocket and React Refresh preamble work while still blocking remote images,
 * remote frames, remote fetches, and eval.
 */
export function devRendererCsp(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Invalid Vite dev server port for renderer CSP: ${String(port)}`);
  }
  const connectSources = [
    "'self'",
    `http://localhost:${port}`,
    `ws://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    `ws://127.0.0.1:${port}`,
    `http://[::1]:${port}`,
    `ws://[::1]:${port}`,
  ].join(" ");
  return [
    COMMON_DIRECTIVES[0],
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
    ...COMMON_DIRECTIVES.slice(1, 6),
    `connect-src ${connectSources}`,
    ...COMMON_DIRECTIVES.slice(6),
  ].join("; ");
}

/**
 * Ensures the given renderer HTML document contains exactly one Content-Security-Policy meta tag
 * matching `policy`. Replaces an existing CSP meta tag in place or injects one into `<head>`.
 */
export function applyRendererCsp(html, policy) {
  if (typeof policy !== "string" || policy.trim() === "" || /["<>\r\n]/.test(policy)) {
    throw new Error("Invalid Content-Security-Policy value.");
  }
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${policy}" />`;
  const matches = html.match(CSP_META_PATTERN);
  if (matches && matches.length > 1) {
    throw new Error("Expected at most one Content-Security-Policy meta tag in renderer HTML.");
  }
  if (matches && matches.length === 1) {
    return html.replace(CSP_META_PATTERN, () => metaTag);
  }
  if (CHARSET_META_PATTERN.test(html)) {
    return html.replace(CHARSET_META_PATTERN, (match) => `${match}\n    ${metaTag}`);
  }
  if (HEAD_OPEN_PATTERN.test(html)) {
    return html.replace(HEAD_OPEN_PATTERN, (match) => `${match}\n    ${metaTag}`);
  }
  throw new Error("Renderer HTML is missing a <head> element for Content-Security-Policy.");
}

/** Vite plugin that enforces strict production CSP on builds and local HMR CSP in `serve`. */
export function rendererCspPlugin({ command, port }) {
  let resolvedPort = port;
  return {
    name: "mahoraga-renderer-csp",
    configResolved(config) {
      if (typeof config?.server?.port === "number") {
        resolvedPort = config.server.port;
      }
    },
    transformIndexHtml(html) {
      const policy = command === "serve" ? devRendererCsp(resolvedPort) : PRODUCTION_RENDERER_CSP;
      return applyRendererCsp(html, policy);
    },
  };
}
