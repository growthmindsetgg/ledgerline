import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { App } from "./App";
import { ErrorBoundary } from "./components/error-boundary";
import { SessionProvider } from "./lib/session";
import { ToastProvider } from "./components/ui";
import "./index.css";
import { installSheen } from "./lib/sheen";

installSheen();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        {/* The self-test moved to the owner's Admin page with the other testing tools. */}
        <Route path="/lab" element={<Navigate to="/admin" replace />} />
        <Route
          path="*"
          element={
            <SessionProvider>
              <ToastProvider>
                <ErrorBoundary>
                  <App />
                </ErrorBoundary>
              </ToastProvider>
            </SessionProvider>
          }
        />
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
