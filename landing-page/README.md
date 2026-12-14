# BugBuster landing page

Run these commands from `Debuginator/landing-page` with Node.js 22.15 or later.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm dev
```

Open `http://localhost:3000`. Run `corepack pnpm lint` and `corepack pnpm build` to check the site.

## Layout

- `src/app/page.tsx` — every section, top to bottom
- `src/app/globals.css` — design tokens (colors, fonts) at the top, then one block per section
- `src/components/` — header, carousel, install tabs, CTA button, image wrapper

## Images are temporary

`public/images/reference/` holds placeholder artwork downloaded from a reference site. It is
**not** licensed for BugBuster. Replace those files before deploying — see the README in that folder.
