"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

type Step = { label: string; code: string; lang: "shell" | "code" };
type Platform = { label: string; steps: Step[] };

const nodeInit = (project: string) => `import { init } from "@bugbusterhq/sdk-node";

export const bugbuster = init({
  project: "${project}",
  apiKey: process.env.BUGBUSTER_API_KEY,
  // Ties issues to the deploy that caused them.
  // We recommend setting this in production.
  release: process.env.GIT_SHA,
});`;

const pyInit = (where: string) => `import bugbuster

# ${where}
bugbuster.init(
    project="orders-api",
)`;

const platforms: Record<string, Platform> = {
  node: { label: "Node", steps: [{ label: "Grab the BugBuster Node SDK", code: "npm install @bugbusterhq/sdk-node", lang: "shell" }, { label: "Initialize once, at startup", code: nodeInit("orders-api"), lang: "code" }] },
  express: { label: "Express", steps: [{ label: "Grab the BugBuster Node SDK", code: "npm install @bugbusterhq/sdk-node", lang: "shell" }, { label: "Initialize before you create the app", code: nodeInit("express-api"), lang: "code" }] },
  nestjs: { label: "NestJS", steps: [{ label: "Grab the BugBuster Node SDK", code: "npm install @bugbusterhq/sdk-node", lang: "shell" }, { label: "Initialize in main.ts, before bootstrap()", code: nodeInit("nest-api"), lang: "code" }] },
  python: { label: "Python", steps: [{ label: "Grab the BugBuster Python SDK", code: "pip install --upgrade bugbuster-sdk", lang: "shell" }, { label: "Configure it", code: pyInit("Call init once, after your app sets up logging."), lang: "code" }] },
  django: { label: "Django", steps: [{ label: "Grab the BugBuster Python SDK", code: "pip install --upgrade bugbuster-sdk", lang: "shell" }, { label: "Configure it", code: pyInit("settings.py — at the end, after LOGGING."), lang: "code" }] },
  fastapi: { label: "FastAPI", steps: [{ label: "Grab the BugBuster Python SDK", code: "pip install --upgrade bugbuster-sdk", lang: "shell" }, { label: "Configure it", code: pyInit("main.py — where you create app."), lang: "code" }] },
  flask: { label: "Flask", steps: [{ label: "Grab the BugBuster Python SDK", code: "pip install --upgrade bugbuster-sdk", lang: "shell" }, { label: "Configure it", code: pyInit("app.py — where you create app."), lang: "code" }] },
  celery: { label: "Celery", steps: [{ label: "Grab the BugBuster Python SDK", code: "pip install --upgrade bugbuster-sdk", lang: "shell" }, { label: "Configure it", code: pyInit("worker.py — where you create the Celery app."), lang: "code" }] },
};

/** Tiny highlighter: keywords, strings, comments, numbers — One Dark palette. */
function highlight(code: string, lang: Step["lang"]) {
  if (lang === "shell") {
    const [cmd, ...rest] = code.split(" ");
    return (
      <>
        <span className="tok-fn">{cmd}</span>{" "}
        {rest.map((w, i) => (
          <span key={i} className={w.startsWith("-") ? "tok-num" : i === 0 ? "tok-str" : "tok-plain"}>{w}{i < rest.length - 1 ? " " : ""}</span>
        ))}
      </>
    );
  }
  const re = /(\/\/.*|#.*)|("[^"]*")|\b(import|from|export|const|true|false)\b|\b(\d+(?:\.\d+)?)\b|(\w+)(?=\()|(\w+)(?==|:)/g;
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(code))) {
    if (m.index > last) out.push(code.slice(last, m.index));
    const cls = m[1] ? "tok-com" : m[2] ? "tok-str" : m[3] ? "tok-kw" : m[4] ? "tok-num" : m[5] ? "tok-fn" : "tok-prop";
    out.push(<span key={k++} className={cls}>{m[0]}</span>);
    last = m.index + m[0].length;
  }
  out.push(code.slice(last));
  return out;
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="codeblock-copy"
      aria-label={done ? "Copied" : "Copy code to clipboard"}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          window.setTimeout(() => setDone(false), 1600);
        } catch {
          /* clipboard unavailable */
        }
      }}
    >
      {done ? (
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
      ) : (
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M3.5 10.5h-.5A1.5 1.5 0 0 1 1.5 9V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>
      )}
    </button>
  );
}

export function Install() {
  const [key, setKey] = useState("python");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const platform = platforms[key];

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  return (
    <div className="install">
      <div className="picker" ref={ref}>
        <button type="button" className="picker-current" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span>{platform.label}</span>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 6l4.5 4.5L12.5 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
        {open && (
          <ul className="picker-list" role="listbox">
            {Object.entries(platforms).map(([id, p]) => (
              <li key={id} role="option" aria-selected={id === key}>
                <button type="button" onClick={() => { setKey(id); setOpen(false); }}>{p.label}</button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {platform.steps.map((step) => (
        <div className="install-step" key={`${key}-${step.label}`}>
          <p className="install-label">{step.label}</p>
          <div className="codeblock">
            <pre><code>{highlight(step.code, step.lang)}</code></pre>
            <CopyButton text={step.code} />
          </div>
        </div>
      ))}
    </div>
  );
}
