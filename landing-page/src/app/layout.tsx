import type { Metadata } from "next";
import { IBM_Plex_Mono, Rubik } from "next/font/google";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import { themeBootScript } from "@/components/themeBoot";
import "./globals.css";

// Body font: Rubik.
const rubik = Rubik({
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  style: ["normal", "italic"],
  variable: "--font-rubik",
  display: "swap",
});

// Display font for the giant headings. TEMPORARY: this is the reference site's
// proprietary "Wonky Chonk" face, downloaded for local layout work only. It is
// not licensed for BugBuster — replace the file (or swap to a font you own)
// before deploying. See public/images/reference/README.md.
const chonk = localFont({
  src: "./fonts/WonkyChonk-reference.woff2",
  variable: "--font-wonky-chonk",
  display: "block",
  weight: "400",
  fallback: ["Impact", "Haettenschweiler", "Arial Narrow Bold", "sans-serif"],
});

const mono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-ibm-plex-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "BugBuster — Error monitoring that folds the storm",
  description:
    "Open-source, self-hosted error monitoring. BugBuster groups repeated errors inside your app, links issues to request logs, and runs on infrastructure you control.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${rubik.variable} ${chonk.variable} ${mono.variable}`} suppressHydrationWarning>
      <head>
        {/* Applies the saved/system theme before first paint (no flash). */}
        <script dangerouslySetInnerHTML={{ __html: themeBootScript }} />
      </head>
      <body id="top" suppressHydrationWarning>
        {children}
        {/* Scanline layer for the theme-switch glitch; only shown mid-transition. */}
        <div className="glitch-scan" aria-hidden="true" />
      </body>
    </html>
  );
}
