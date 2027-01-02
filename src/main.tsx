import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { getCurrentWindow } from "@tauri-apps/api/window";
import App from "./App";
import PanelWindow from "./components/PanelWindow";
import { isPanelLabel } from "./panelState";
import { WindowEvents } from "./windowEvents";
import { ErrorBoundary } from "./ErrorBoundary";

const isPanel = (() => {
  try {
    return isPanelLabel(getCurrentWindow().label);
  } catch {
    return false;
  }
})();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {isPanel ? (
      <ErrorBoundary panel>
        <PanelWindow />
      </ErrorBoundary>
    ) : (
      <>
        <WindowEvents />
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </>
    )}
  </React.StrictMode>
);
