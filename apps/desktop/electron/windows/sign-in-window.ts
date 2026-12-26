import { app, BrowserWindow } from "electron";
import type {
  RuntimeLoginAuthInfo,
  RuntimeLoginManualCodePrompt,
} from "@pi-gui/session-driver/runtime-types";

const PASTE_ADDRESS =
  "If the browser ends on a page that cannot load, copy that page's address and paste it here.";

interface SignInPageContent {
  readonly instructions?: string;
  readonly paste?: { readonly label: string; readonly placeholder: string };
}

/** The one window a browser sign-in shows while it waits. Make a new one for each sign-in. */
export class SignInWindow {
  private readonly cancellation = new AbortController();
  private window: BrowserWindow | undefined;
  private loaded: Promise<void> = Promise.resolve();

  /** Aborts when the person cancels the sign-in. */
  readonly signal = this.cancellation.signal;

  constructor(
    private readonly parentWindow: () => BrowserWindow | undefined,
    private readonly visible: boolean,
  ) {}

  /** The open window, so another question in the same sign-in can appear above it. */
  current(): BrowserWindow | undefined {
    return this.window;
  }

  async wait({ instructions, signal }: Omit<RuntimeLoginAuthInfo, "url">): Promise<void> {
    if (signal?.aborted) return;
    signal?.addEventListener("abort", this.close, { once: true });
    await this.update(instructions?.trim() ? { instructions: instructions.trim() } : {});
  }

  async askForPaste({
    message,
    placeholder,
    signal,
  }: RuntimeLoginManualCodePrompt): Promise<string> {
    const ended = new Promise<never>((_resolve, reject) => {
      const stop = () => {
        this.close();
        reject(new Error("Login cancelled"));
      };
      for (const each of signal ? [signal, this.signal] : [this.signal]) {
        if (each.aborted) stop();
        else each.addEventListener("abort", stop, { once: true });
      }
    });
    const answered = async () => {
      signal?.throwIfAborted();
      const takesAddress = placeholder?.startsWith("http") ?? false;
      const window = await this.update({
        paste: { label: takesAddress ? PASTE_ADDRESS : message, placeholder: placeholder ?? "" },
      });
      return String(await window.webContents.executeJavaScript("window.signIn.pasted()"));
    };
    return Promise.race([ended, answered()]);
  }

  private readonly cancel = () => {
    if (!this.window) return;
    this.cancellation.abort(new Error("Login cancelled"));
    this.close();
  };

  private readonly close = () => {
    const window = this.window;
    this.window = undefined;
    if (window && !window.isDestroyed()) window.destroy();
  };

  private async update(content: SignInPageContent): Promise<BrowserWindow> {
    const window = this.window ?? this.open();
    await this.loaded;
    if (window.isDestroyed()) return window;
    await window.webContents.executeJavaScript(`window.signIn.update(${JSON.stringify(content)})`);
    if (this.visible && !window.isDestroyed() && !window.isVisible()) {
      window.getParentWindow()?.show();
      window.show();
    }
    return window;
  }

  private open(): BrowserWindow {
    const parent = this.parentWindow();
    if (!parent) throw new Error("Main window is not available for login.");
    const window = new BrowserWindow({
      parent,
      modal: true,
      show: false,
      width: 460,
      height: 270,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      autoHideMenuBar: process.platform !== "darwin",
      title: "Mahoraga",
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: this.visible,
      },
    });
    this.window = window;
    // Only "Cancel sign-in" ends the wait: the browser still has to reach this sign-in.
    window.on("close", (event) => event.preventDefault());
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.once("render-process-gone", this.cancel);
    parent.once("closed", this.cancel);
    app.once("before-quit", this.cancel);
    window.once("closed", () => {
      parent.off("closed", this.cancel);
      app.off("before-quit", this.cancel);
    });
    this.loaded = window.loadURL(SIGN_IN_PAGE).then(() => {
      void window.webContents.executeJavaScript("window.signIn.cancelled").then(
        () => this.cancel(),
        () => undefined,
      );
    });
    return window;
  }
}

const SIGN_IN_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html lang="en"><head><meta charset="utf-8" />
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px; font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: #f4f5f7; color: #1b1d22; display: flex; flex-direction: column; gap: 14px; height: 100vh; }
  h1 { margin: 0 0 4px; font-size: 15px; }
  p { margin: 0; }
  #sign-in-instructions { white-space: pre-wrap; user-select: text; font-size: 15px; font-weight: 600; }
  form { display: flex; flex-direction: column; gap: 8px; }
  [hidden] { display: none !important; }
  input { width: 100%; padding: 8px 10px; font: inherit; border: 1px solid #c3c8d0; border-radius: 6px;
    background: #fff; color: inherit; }
  input:focus { outline: 2px solid #4a8cff; border-color: #4a8cff; }
  #sign-in-status { min-height: 19px; }
  .row { margin-top: auto; display: flex; justify-content: space-between; gap: 8px; }
  button { padding: 6px 16px; font: inherit; border-radius: 6px; border: 1px solid transparent; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: default; }
  #sign-in-cancel { background: transparent; border-color: #b7bdc7; color: inherit; }
  #sign-in-submit { background: #2f6ae0; color: #fff; }
  @media (prefers-color-scheme: dark) {
    body { background: #23262d; color: #e7e9ee; }
    input { background: #171a1f; border-color: #3a3f4a; }
  }
</style></head>
<body>
  <div>
    <h1>Finish signing in using your browser</h1>
    <p>This window closes by itself when you are done.</p>
  </div>
  <p id="sign-in-instructions" hidden></p>
  <form id="sign-in-form" hidden>
    <label id="sign-in-label" for="sign-in-input"></label>
    <input id="sign-in-input" type="text" autocomplete="off" spellcheck="false" />
    <p id="sign-in-status" role="status"></p>
  </form>
  <div class="row">
    <button id="sign-in-cancel" type="button">Cancel sign-in</button>
    <button id="sign-in-submit" type="submit" form="sign-in-form" hidden>Submit</button>
  </div>
  <script>
    (function () {
      var byId = function (id) { return document.getElementById('sign-in-' + id); };
      var form = byId('form'), input = byId('input'), submit = byId('submit'), status = byId('status');
      var answer, pasted;
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        if (!input.value.trim()) {
          status.textContent = 'Nothing is pasted yet. You can also just finish in your browser.';
          input.focus();
          return;
        }
        status.textContent = 'Checking what you pasted\\u2026';
        input.disabled = submit.disabled = true;
        answer(input.value.trim());
      });
      window.signIn = {
        cancelled: new Promise(function (resolve) {
          byId('cancel').addEventListener('click', function () { resolve(); });
        }),
        update: function (content) {
          byId('instructions').textContent = content.instructions || '';
          byId('instructions').hidden = !content.instructions;
          form.hidden = submit.hidden = !content.paste;
          if (!content.paste) return;
          byId('label').textContent = content.paste.label;
          input.placeholder = content.paste.placeholder;
          input.value = status.textContent = '';
          input.disabled = submit.disabled = false;
          pasted = new Promise(function (resolve) { answer = resolve; });
          input.focus();
        },
        pasted: function () { return pasted; },
      };
    })();
  </script>
</body></html>`)}`;
