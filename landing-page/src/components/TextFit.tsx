"use client";

import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";

/**
 * Renders text at its CSS font-size, and shrinks it only if the text would be
 * wider than its box — the same "fit to row" behaviour the reference headings use.
 */
export function TextFit({
  children,
  className = "",
  style,
  as: Tag = "span",
}: {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  as?: "span" | "div";
}) {
  const box = useRef<HTMLElement>(null);
  const inner = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const el = box.current;
    const text = inner.current;
    if (!el || !text) return;
    const fit = () => {
      el.style.fontSize = "";
      const base = parseFloat(getComputedStyle(el).fontSize);
      const available = el.clientWidth;
      const needed = text.getBoundingClientRect().width;
      if (available > 0 && needed > available) {
        el.style.fontSize = `${(base * available) / needed}px`;
      }
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el.parentElement ?? el);
    document.fonts?.ready.then(fit);
    return () => ro.disconnect();
  }, []);

  return (
    <Tag ref={box as never} className={`text-fit ${className}`} style={style}>
      <span ref={inner} className="text-fit-inner">{children}</span>
    </Tag>
  );
}
