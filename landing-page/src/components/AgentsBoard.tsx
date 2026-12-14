"use client";

import { useEffect, useRef, type CSSProperties } from "react";
import { boardLabel, boardMarkup, boardStyle } from "./agentsBoardMarkup";

const style = Object.fromEntries(
  boardStyle
    .split(";")
    .filter(Boolean)
    .map((decl) => {
      const i = decl.indexOf(":");
      return [decl.slice(0, i).trim(), decl.slice(i + 1).trim()];
    }),
) as CSSProperties;

const LINKS = 7;
const SETTLE_MS = 1900;

export function AgentsBoard() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const board = ref.current;
    if (!board) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let pulseTimer: number | undefined;
    let started = false;
    let visible = false;

    const pulse = () => {
      if (!visible) return;
      const i = Math.floor(Math.random() * LINKS);
      const els = board.querySelectorAll(`[data-pulse="${i}"], [data-pulse-window="${i}"]`);
      els.forEach((el) => el.classList.add("is-pulsing"));
      window.setTimeout(() => els.forEach((el) => el.classList.remove("is-pulsing")), 1100);
      pulseTimer = window.setTimeout(pulse, 900 + Math.random() * 900);
    };

    const io = new IntersectionObserver(
      ([entry]) => {
        visible = entry.isIntersecting;
        if (visible) board.removeAttribute("data-offscreen");
        else board.setAttribute("data-offscreen", "");
        window.clearTimeout(pulseTimer);
        if (!visible) return;
        if (!started) {
          started = true;
          board.dataset.state = reduced ? "fade" : "play";
          if (!reduced) pulseTimer = window.setTimeout(pulse, SETTLE_MS);
        } else if (!reduced) {
          pulse();
        }
      },
      { threshold: 0.25 },
    );
    io.observe(board);
    return () => {
      io.disconnect();
      window.clearTimeout(pulseTimer);
    };
  }, []);

  return (
    <div
      ref={ref}
      className="agents-board"
      data-state="armed"
      role="img"
      aria-label={boardLabel}
      style={style}
      // Browser extensions (cursor skins, Bitdefender) rewrite nodes inside the board.
      suppressHydrationWarning
      dangerouslySetInnerHTML={{ __html: boardMarkup }}
    />
  );
}
