import { Component, type ReactNode } from "react";
import { Button } from "./ui";

/** Without this, React removes the whole app when one component throws, and the person sees an empty page. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    console.error("[ledgerline] page failed to show:", error);
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="mx-auto max-w-xl px-6 py-16">
        <h1>This page couldn't be shown</h1>
        <p className="mt-2 text-ink-soft">Something on it failed to load. Your money and records aren't affected. Reload the page, or open another one.</p>
        <Button className="mt-6" onClick={() => location.reload()}>Reload</Button>
      </div>
    );
  }
}
