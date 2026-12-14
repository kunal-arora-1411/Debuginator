"use client";

import { useRef, useState } from "react";
import { links } from "@/app/links";
import { Art } from "./Art";
import { AnimatedArt } from "./AnimatedArt";

const views = [
  { name: "Issues", file: "catch-it", title: "Spot the repeat offenders.", detail: "See which errors keep coming back, how often they hit and when they last appeared." },
  { name: "Stack trace", file: "error-monitoring", title: "Find the line that broke.", detail: "Open an issue to check the release, stack frames and examples behind the count." },
  { name: "Logs", file: "logs", title: "Follow the request.", detail: "Filter by service and log level, then use the trace ID to follow a request across services." },
  { name: "Context", file: "agent-context", title: "Give your agent the evidence.", detail: "Pair the failing stack with the logs from that request so your coding agent can investigate." },
];

export function Steps() {
  const [count, setCount] = useState(2048);
  const [view, setView] = useState(views[0]);
  const zoom = useRef<HTMLDialogElement>(null);
  const image = `/images/dashboard/${view.file}.webp`;

  return (
    <>
      <section className="press-panel" id="steps" aria-labelledby="press-title">
        <div className="container press-layout">
          <div>
            <h2 id="press-title">Crush the<br />duplicates.</h2>
            <p>When the same error keeps firing, the SDK groups it before it leaves your app. You get one issue, the full count and example events.</p>
            <div className="press-controls">
              <label htmlFor="repeats">Simulate repeated errors</label>
              <div className="press-result">
                <strong>{count.toLocaleString("en-US")}</strong> hits <span>→</span> <strong>1</strong> issue
              </div>
              <input id="repeats" type="range" min="2" max="5000" value={count}
                onChange={(event) => setCount(event.currentTarget.valueAsNumber)} />
            </div>
          </div>
          <AnimatedArt className="machine">
            <Art src="/images/cutouts/bug-press.webp" alt="" width={1150} height={1150} />
          </AnimatedArt>
        </div>
      </section>
      <section id="value-prop" className="explorer" aria-labelledby="explorer-title">
        <div className="container">
          <h2 id="explorer-title">Inside <em>BugBuster</em></h2>
          <div className="screens" role="group" aria-label="Dashboard views">
            {views.map((item) => (
              <button key={item.file} type="button" aria-pressed={item === view}
                onClick={() => setView(item)}>{item.name}</button>
            ))}
          </div>
          <button className="screen" type="button" aria-label={`Enlarge ${view.name} screenshot`} onClick={() => zoom.current?.showModal()}>
            <span className="screen-view" key={image}>
              <Art src={image} alt={view.title} width={1600} height={900} sizes="(min-width: 1200px) 1100px, 95vw" />
            </span>
            <span aria-hidden="true">↗</span>
          </button>
          <div className="screen-caption" aria-live="polite">
            <h3>{view.title}</h3>
            <p>{view.detail}</p>
            <a href={links.dashboard}>Dashboard guide ↗</a>
          </div>
          <dialog className="zoom" ref={zoom} aria-label={view.name} onClick={() => zoom.current?.close()}>
            <button type="button" aria-label="Close preview">×</button>
            <Art src={image} alt={view.title} width={1600} height={900} sizes="100vw" />
          </dialog>
        </div>
      </section>
    </>
  );
}
