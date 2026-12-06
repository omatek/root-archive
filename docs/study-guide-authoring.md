# Study Guide Authoring Contract

All interactive study guides served on `/guides/:slug` share the site's authoritative stylesheet (`/styles.css`) and shared chrome, paired with the companion study-guide stylesheet (`/guide.css`). Start new guides from [`study-guide-template.html`](study-guide-template.html) and inspect [`study-guide-example.html`](study-guide-example.html) for a complete multi-module example.

## Required `<head>` & Shared Chrome

1. Always declare `<!doctype html>` and `<html lang="en">`.
2. Include the favicon, font preloads (with `crossorigin`), and both stylesheets in this exact order using root-relative `/` paths (guides are served at `/guides/:slug`):
   ```html
   <link rel="icon" type="image/svg+xml" href="/favicon.svg">
   <link rel="preload" href="/assets/fonts/barlow-semi-condensed-latin-700-normal.woff2" as="font" type="font/woff2" crossorigin>
   <link rel="preload" href="/assets/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
   <link rel="stylesheet" href="/styles.css?v=ux-2">
   <link rel="stylesheet" href="/guide.css?v=guide-1">
   ```
3. Add `class="guide-page"` on `<body>`. All rules in `/guide.css` are scoped under `body.guide-page` so `site/index.html` and policy pages remain completely unaffected.
4. Use the shared `<header class="masthead">` with all three controls (`Course page`, `About root`, and `Export PDF`) and the shared `<footer class="site-footer">` with `/assets/brand/archive.svg` and root-relative policy links.
5. Keep the mobile `Contents` drawer toggle (`#tocToggle`) inside `.guide-shell`, never inside `<header class="masthead">`.

## Non-Standalone HTML Notice

- Never inline `<style>` blocks or duplicate `@font-face` / chrome CSS into R2 HTML or HTML download responses.
- Because new guides link `/styles.css`, `/guide.css`, `/favicon.svg`, `/assets/brand/archive.svg`, and `/assets/fonts/*.woff2` from `archive.rootamman.com`, **downloaded guide HTML is intentionally not standalone**.
- Opening raw downloaded `.html` bytes locally from `file://` will render without site stylesheets or fonts, and does **not** inherit the Worker's HTTP Content Security Policy. Students wanting an offline or printable copy should download the compiled A4 PDF via `/download/:id` (`Export PDF`).
- Legacy R2 HTML documents containing inline `<style>` remain accepted by `shared/study-guide.mjs` and `/guides/:slug`, whose CSP is `style-src 'self' 'unsafe-inline'`.

## Security & CSP Constraints

- **No inline event handlers:** Never use `onclick=`, `onload=`, or any `on*=` attributes.
- **At most one inline `<script>`:** The Worker computes a SHA-256 hash of the single inline `<script>` block and sets `script-src 'sha256-...'`. Multiple `<script>` blocks, `<script src="...">`, `type="module"`, and custom `<script>` attributes are rejected.
- **No external subresources:** `shared/study-guide.mjs` rejects external `http(s):` or `//` URLs in `<link>`, `<img>`, `<script>`, `url(...)`, or inline `style=` attributes. Only `<a href="https://...">` navigation links are permitted externally.
- **No forbidden tags:** Never include `<iframe>`, `<object>`, `<embed>`, `<applet>`, `<base>`, `<form>`, or `<meta http-equiv="refresh">`.
- **No Tailwind or external CDNs:** Never load external CSS, font, or icon libraries.

## Worker Link-Rewriting Hooks

The moderation Worker transforms four anchor hooks dynamically on `GET /guides/:slug` via `HTMLRewriter`:

- `a[data-guide-home]` &rarr; `href="/"`
- `a[data-guide-course]` &rarr; `href="/?course=<course_id>"`
- `a[data-guide-about]` &rarr; `href="/?view=about"`
- `a[data-export-pdf]` &rarr; `href="https://api.rootamman.com/download/<guide_id>"` with `data-hosted-pdf="1" target="_blank" rel="noopener noreferrer"`

In authored source HTML, set `data-export-pdf` anchors to `href="#print" data-export-pdf` and **omit `data-hosted-pdf="1"`**. That way the Worker sets the real hosted PDF download URL in production while local non-hosted renders fall back cleanly to `window.print()`.

## Visual Grammar & Design Tokens

- **Geometry & elevation:** Flat `2px` `border-radius` (`0px` or `2px` only; zero `box-shadow`).
- **Core tokens (from `/styles.css` + `--mono` in `/guide.css`):**
  - Surfaces & ink: `--canvas` (`#e9ede3`), `--paper` (`#f7f8f2`), `--ink` (`#262229`), `--muted` (`#51574e`), `--rule` (`#b8bfb1`)
  - Accents: `--oxide` (`#982f22`), `--warm` (`#ee8b73`), `--tint` (`#f0dfd7`)
  - Typography: `--display` (`Barlow`), `--body` (`Atkinson`), `--mono`
- **Unwrapped sections:** Modules (`.module-section`) sit directly on `var(--canvas)`, separated by `1px solid var(--ink)` top borders. Never wrap whole modules in cards.
- **Structural accents only:**
  - `.info-card`: `--paper` fill + `1px solid var(--rule)`. **Do not use legacy color modifiers** (`.blue`, `.emerald`, `.amber`, `.indigo`) in new guides; they exist in `/guide.css` solely to neutralize legacy guides.
  - `.formula-card`: `3px solid var(--ink)` left border
  - `.worked-box`: `3px solid var(--oxide)` top border
  - `.supplement-panel`: `3px solid var(--muted)` left border
  - `details.recall-card[open]`: `3px solid var(--oxide)` left border

## Naming, Independence & Non-Affiliation

`root` and `root/archive` are always written lowercase and belong to an independent, unincorporated, student-led technology community in Jordan (see [`AGENTS.md`](../AGENTS.md) and [`docs/legal/root-archive-independence-statement.md`](legal/root-archive-independence-statement.md)).

- Never state or imply institutional affiliation, sponsorship, endorsement, or official university operation in guide titles, descriptions, masthead/footer copy, or print headers/footers.
- Factual references to a course name, course code, or university strictly as subject matter are permitted when accurate.

## Print-Ready Disclosures & Accessibility

- Use `<details class="recall-card">` with `<summary>` and `<div class="recall-answer">` for active recall questions. The script wires `beforeprint` / `afterprint` to expand all recall answers before printing and restore their prior state afterward, paired with `@media print` A4 portrait rules (`@page` running headers/footers, hidden navigation chrome, `break-inside: avoid`).
- Keep `#tocToggle` `aria-expanded` synchronized, close the mobile drawer on link click and `Escape` (returning focus to `#tocToggle`), maintain `aria-current="location"` on the active `.nav-link`, and use `threshold: 0` on the scroll-spy `IntersectionObserver` (as in [`study-guide-template.html`](study-guide-template.html)) so tall modules (>3000px) still trigger on 900px viewports.
- Add `tabindex="0" role="region" aria-label="..."` to scrollable `.table-wrap` and `.svg-scroll` containers, `tabindex="0"` to `<pre class="code-block">` and `<pre class="terminal-out">`, and `role="img" aria-label="..."` on content `<svg>` diagrams.

## Versioning & Cache Busting (`/guide.css`)

`/guide.css` is a public contract relied upon by already-published R2 study guides:

1. **Additive-only evolution:** Future changes to `site/guide.css` must preserve existing class contracts and visual behavior for older published guides in R2. Do not remove or repurpose existing guide selectors.
2. **Cache-busting bump:** When modifying `site/guide.css`, increment its `?v=guide-N` query string (e.g., `?v=guide-1` &rarr; `?v=guide-2`) in:
   - [`docs/study-guide-template.html`](study-guide-template.html)
   - [`docs/study-guide-example.html`](study-guide-example.html)
   - [`docs/study-guide-authoring.md`](study-guide-authoring.md)
   - Any guide revisions republished to R2
3. Keep the `/styles.css?v=ux-N` token aligned with `site/index.html`.
4. **Deploy order:** Changes to `site/styles.css` or `site/guide.css` must be deployed to Cloudflare Pages before uploading or publishing R2 guides that reference new classes or bumped query tokens.

## Local Validation Before Publishing

Validate HTML + compiled A4 PDF locally without network calls or mutations:

```sh
node scripts/publish-guide.mjs --dry-run \
  --html path/to/guide.html --pdf path/to/guide.pdf \
  --course 0403272 --slug course-midterm \
  --title "Course Title — Midterm Study Guide" \
  --scope "Weeks 1–6" --version v1
```
