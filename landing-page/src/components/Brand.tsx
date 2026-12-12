export function Brand({ href = "#top" }: { href?: string }) {
  return (
    <a className="brand" href={href} aria-label="BugBuster home">
      <svg viewBox="0 0 32 32" width="34" height="34" aria-hidden="true">
        <circle cx="16" cy="17.5" r="8.5" fill="none" stroke="currentColor" strokeWidth="2.6" />
        <path d="M16 9.5v16M8 17.5h16" stroke="currentColor" strokeWidth="2.2" />
        <path d="M11 5.5l3 3.5M21 5.5l-3 3.5M3.5 12l4 2.2M28.5 12l-4 2.2M3.5 24l4-2.2M28.5 24l-4-2.2" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
      <span>BugBuster</span>
    </a>
  );
}
