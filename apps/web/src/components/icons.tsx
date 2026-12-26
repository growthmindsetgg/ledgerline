import type { ReactNode } from "react";

/* 16px line icons for the navigation, drawn here. */
const ICONS: Record<string, ReactNode> = {
  "/": <><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="9" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="2.5" y="9" width="4.5" height="4.5" rx="1" /><rect x="9" y="9" width="4.5" height="4.5" rx="1" /></>,
  "/treasury": <><path d="M2 6.2 8 2.8l6 3.4" /><path d="M3.5 7v5M6.5 7v5M9.5 7v5M12.5 7v5" /><path d="M2 13.5h12" /></>,
  "/payroll": <><rect x="2" y="3.5" width="12" height="10" rx="1.5" /><path d="M2 6.5h12M5.5 2v3M10.5 2v3" /></>,
  "/expenses": <><path d="M4 2h8v12l-2-1.2L8 14l-2-1.2L4 14z" /><path d="M6 5.5h4M6 8h4" /></>,
  "/company": <><path d="M3 13.5V3.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v10" /><path d="M10 6.5h2a1 1 0 0 1 1 1v6" /><path d="M2 13.5h12M5.5 5.5h2M5.5 8h2M5.5 10.5h2" /></>,
  "/people": <><circle cx="6" cy="5.5" r="2.3" /><path d="M2 13.5c.5-2.3 2-3.5 4-3.5s3.5 1.2 4 3.5" /><path d="M10.5 3.4a2.2 2.2 0 0 1 0 4.2M11.8 10.3c1.1.5 1.8 1.6 2.2 3.2" /></>,
  "/wallet": <><rect x="2" y="4" width="12" height="9.5" rx="1.5" /><path d="M2 6.5h9.5a1 1 0 0 1 1 1v0" /><circle cx="11" cy="9.5" r=".7" fill="currentColor" stroke="none" /><path d="M4 4V3a1 1 0 0 1 1.3-1l6.2 2" /></>,
  "/invest": <><path d="M2.5 13.5h11" /><path d="m3 10.5 3.2-3.2 2.4 2.4L13 5.3" /><path d="M10 5.3h3v3" /></>,
  "/reports": <><path d="M2.5 13.5h11" /><path d="M4.5 11V8M8 11V4.5M11.5 11V6.5" /></>,
  "/co-sign": <><path d="M2.5 13.5h11" /><path d="M4 10.8 4.6 8l5.8-5.8 2.2 2.2-5.8 5.8z" /></>,
  "/audit": <><path d="M8 2 3 4v4c0 3 2.2 5 5 6 2.8-1 5-3 5-6V4z" /><path d="m5.8 8 1.6 1.6L10.4 6.6" /></>,
  "/admin": <><path d="M6.5 2.5h3M7 2.5v3.6L3.4 12.2A1 1 0 0 0 4.3 13.7h7.4a1 1 0 0 0 .9-1.5L9 6.1V2.5" /><path d="M5 10h6" /></>,
  "/docs": <><path d="M3 3.5h3.5A1.5 1.5 0 0 1 8 5v8a1.5 1.5 0 0 0-1.5-1.5H3z" /><path d="M13 3.5H9.5A1.5 1.5 0 0 0 8 5v8a1.5 1.5 0 0 1 1.5-1.5H13z" /></>,
};

/** A 16px line icon, keyed by the page path it stands for. */
export function Icon({ name, className = "size-4" }: { name: string; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={className} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      {ICONS[name]}
    </svg>
  );
}
