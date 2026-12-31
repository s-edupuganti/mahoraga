import React from "react";
import ReactDOM from "react-dom/client";
import { ScreenBarFrame } from "./app/screen-bar";
import { I18nProvider } from "./i18n";
import { applyLastTheme } from "./ui/active-theme";
import "./styles.css";

// The page of a window that is only a bar. The app windows save the theme they show.
applyLastTheme();
window.addEventListener("storage", applyLastTheme);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <I18nProvider>
      <ScreenBarFrame api={window.piApp} />
    </I18nProvider>
  </React.StrictMode>,
);
