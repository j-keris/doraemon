import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import "./index.css";

const TRANSPARENT_WINDOWS = new Set([
  "menubar",
  "ibar",
  "palette",
  "clipboard",
  "ai-popup",
  "capture",
  "pin",
  "screen-translate",
  "note",
]);

// Apply transparency synchronously before first paint (theme class is already applied by useAppStore).
const initialWindowKind = new URLSearchParams(window.location.search).get("window");
if (initialWindowKind && TRANSPARENT_WINDOWS.has(initialWindowKind)) {
  document.documentElement.classList.add("window-transparent");
}

window.addEventListener("unhandledrejection", (event) => {
  console.error("[doraemon] Unhandled promise rejection:", event.reason);
});

window.addEventListener("error", (event) => {
  console.error("[doraemon] Uncaught error:", event.error ?? event.message);
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary scope="应用根视图">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
