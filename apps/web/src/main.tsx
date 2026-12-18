import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { App } from "./App";
import { SessionProvider } from "./lib/session";
import { ToastProvider } from "./components/ui";
import { Lab } from "./pages/lab";
import "./index.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        <Route path="/lab" element={<Lab />} />
        <Route
          path="*"
          element={
            <SessionProvider>
              <ToastProvider>
                <App />
              </ToastProvider>
            </SessionProvider>
          }
        />
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
