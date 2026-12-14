"use client";

import { useEffect, useRef, type ReactNode } from "react";

export function AnimatedArt({ className, children }: { className: string; children: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = frame.current;
    if (!element || !window.IntersectionObserver) return;

    // Restart the short illustration sequence only after it has left the screen.
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.intersectionRatio >= 0.18) element.classList.add("in-view");
      if (!entry.isIntersecting) element.classList.remove("in-view");
    }, { threshold: [0, 0.18] });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return <div ref={frame} className={className} aria-hidden="true">{children}</div>;
}
