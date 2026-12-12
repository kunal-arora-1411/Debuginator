"use client";

import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { THEME_KEY as KEY } from "./themeBoot";

type Theme = "light" | "dark";
const GLITCH_MS = 820;

const read = (): Theme => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

function apply(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(KEY, theme);
  } catch {}
  listeners.forEach((cb) => cb());
}

/** Light/dark switch. Swaps the theme inside a View Transition styled as an RGB-split glitch. */
export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, read, () => "light" as Theme);
  const next: Theme = theme === "dark" ? "light" : "dark";

  const toggle = () => {
    const root = document.documentElement;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || !document.startViewTransition) {
      apply(next);
      return;
    }
    root.classList.add("theme-glitch");
    const vt = document.startViewTransition(() => {
      flushSync(() => apply(next));
      // The scanline overlay only exists in the *new* snapshot, so it animates in on its own layer.
      root.classList.add("theme-glitch-scan");
    });
    const done = () => root.classList.remove("theme-glitch", "theme-glitch-scan");
    vt.finished.then(done, done);
    window.setTimeout(done, GLITCH_MS + 400);
  };

  return (
    <button
      type="button"
      className="theme-toggle"
      onClick={toggle}
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      data-theme-state={theme}
    >
      <span className="theme-toggle-track" aria-hidden="true">
        <span className="theme-toggle-thumb">
          {/* sun */}
          <svg className="theme-icon sun" viewBox="0 0 24 24" width="14" height="14">
            <circle cx="12" cy="12" r="4.5" fill="currentColor" />
            <g stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
              <path d="M12 1.5v2.5M12 20v2.5M1.5 12H4M20 12h2.5M4.6 4.6l1.8 1.8M17.6 17.6l1.8 1.8M4.6 19.4l1.8-1.8M17.6 6.4l1.8-1.8" />
            </g>
          </svg>
          {/* moon */}
          <svg className="theme-icon moon" viewBox="0 0 24 24" width="14" height="14">
            <path d="M20.5 14.6A8.5 8.5 0 0 1 9.4 3.5a8.5 8.5 0 1 0 11.1 11.1Z" fill="currentColor" />
          </svg>
        </span>
      </span>
    </button>
  );
}
