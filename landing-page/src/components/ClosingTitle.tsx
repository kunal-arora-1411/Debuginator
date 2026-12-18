"use client";

import { useEffect, useRef } from "react";

export function ClosingTitle() {
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const heading = title.current;
    if (!heading || !window.IntersectionObserver) return;

    const observer = new IntersectionObserver(([entry]) => {
      if (entry.intersectionRatio >= .6) heading.dataset.edit = "draw";
      else if (!entry.isIntersecting) heading.dataset.edit = "ready";
    }, { threshold: [0, .6] });
    observer.observe(heading);
    return () => observer.disconnect();
  }, []);

  return (
    <h2 id="closing-title" aria-label="Bust all bugs." ref={title}>
      Bust <span className="closing-edit">
        <s>some</s>
        <span className="closing-all" aria-hidden="true">
          <span>A</span><span>L</span><span>L</span>
        </span>
      </span> bugs.
    </h2>
  );
}
