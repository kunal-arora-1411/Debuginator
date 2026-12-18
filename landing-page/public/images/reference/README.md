# Reference assets — TEMPORARY, do not ship

Everything in this folder (and `src/app/fonts/WonkyChonk-reference.woff2`) was
taken from sentry.io/welcome as a visual reference while matching its layout.
It belongs to Sentry or to the companies whose logos appear here. None of it
is licensed for BugBuster.

Replace all of it before deploying. If a replacement keeps the same file name
and roughly the same proportions, no code changes are needed.

| What | Where it's used |
|---|---|
| `src/app/fonts/WonkyChonk-reference.woff2` | Every giant heading (loaded in `src/app/layout.tsx`) |
| `hero-seer.webp`, `svg/hero-bug.svg` | Hero |
| `svg/logos/*` + `logos.json` | "Name-drop customers" logo rows. **These are Sentry's customers, not yours.** |
| `catch-it.webp`, `fix-it.webp`, `move-on.webp`, `frame1-3.webp` | Carousel screenshots and monitor frames |
| `connected-*.webp` | "Error storm?" heading decorations |
| `lgtm-didnt-read-it.webp`, `to-guess-is-to-assume.webp`, `give-your-agent-some-tlc.webp`, `svg/peek-bug-*.svg` | Feature rows and the peeking bugs |
| `floating-astronaut-*.webp`, `agents/*` | "For however you ship bugs" (board tool logos + Seer grain textures; the board SVG markup itself is copied into `src/components/agentsBoardMarkup.ts`) |
| `script.webp`, `crate.webp`, `magnifier.webp` | Install section |
| `spot-*.webp` | Security section |
| `svg/badge-*.svg` | GDPR / ISO 27001 / SOC 2 / HIPAA badges. **Remove these unless BugBuster actually holds those certifications.** |
| `svg/footer-bug.svg`, `rufus-dog.webp`, `svg/open-source-pledge.svg` | Footer |
