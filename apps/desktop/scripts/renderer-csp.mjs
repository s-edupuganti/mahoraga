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

/** Vite plugin that injects strict production CSP on builds and local HMR CSP in `serve`. */
export function rendererCspPlugin({ command, port }) {
  let resolvedPort = port;
  return {
    name: "mahoraga-renderer-csp",
    configResolved(config) {
      if (typeof config?.server?.port === "number") {
        resolvedPort = config.server.port;
      }
    },
    transformIndexHtml() {
      const policy = command === "serve" ? devRendererCsp(resolvedPort) : PRODUCTION_RENDERER_CSP;
      return [
        {
          tag: "meta",
          attrs: { "http-equiv": "Content-Security-Policy", content: policy },
          injectTo: "head-prepend",
        },
      ];
    },
  };
}
