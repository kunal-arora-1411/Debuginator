import type { ReactNode } from "react";

type Variant = "pink" | "yellow" | "green" | "orange" | "secondary" | "outline";

/** Pill button with a hard black offset shadow (primary) or flat (secondary/outline). */
export function Cta({
  href,
  children,
  variant = "pink",
  size,
  className = "",
}: {
  href: string;
  children: ReactNode;
  variant?: Variant;
  size?: "lg" | "sm";
  className?: string;
}) {
  const primary = variant !== "secondary" && variant !== "outline";
  const classes = [
    "cta",
    primary ? `cta--primary cta--${variant}` : `cta--${variant}`,
    size ? `cta--${size}` : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <a href={href} className={classes}>
      <span className="cta-face">{children}</span>
    </a>
  );
}
