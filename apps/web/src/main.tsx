import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { App } from "./App";
import { ErrorBoundary } from "./components/error-boundary";
import { SessionProvider, useSession } from "./lib/session";
import { ToastProvider } from "./components/ui";
import "./index.css";

/** Messages belong to whoever is signed in, so they go when that changes. */
function Toasts({ children }: { children: ReactNode }) {
  return <ToastProvider person={useSession().identity?.publicKey}>{children}</ToastProvider>;
}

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
              <Toasts>
                <ErrorBoundary>
                  <App />
                </ErrorBoundary>
              </Toasts>
            </SessionProvider>
          }
        />
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
