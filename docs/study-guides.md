# Interactive Study Guides (`Study Guide`)

`root/archive` supports curated, dual-artifact interactive study guides alongside regular student-submitted resources. Unlike student uploads (`Practice Questions`, `Summary`, `Notes`, `Test Bank`, `Other`), `Study Guide` packages are maintainer-published only and are excluded from `POST /submit` and student upload forms.

## Storage, routing, and isolation

- **D1 tables (`0007_study_guides.sql`):** `study_guides`, `study_guide_revisions`, and `study_guide_audit`, with single-line triggers updating `catalog_state.generation` on publication metadata changes while excluding aggregate `view_count` and `download_count` increments.
- **Single-source validation contract (`admin/js/study-guide-contract.mjs` -> `shared/study-guide.mjs`):** Both the Admin Portal (`admin/`), CLI (`scripts/`), and Worker (`worker/`) share one Web-standard validator without a build step.
- **Private R2 dual artifacts:** Each revision stores both an HTML5 document (`private/v1/guides/<guideId>/<revisionId>/guide.html`) linking shared `/styles.css` and `/guide.css` (legacy inline `<style>` guides remain supported) and its matching pre-compiled browser-exported A4 PDF (`private/v1/guides/<guideId>/<revisionId>/guide.pdf`) in the private R2 bucket. See [`study-guide-authoring.md`](study-guide-authoring.md) for the template and authoring contract.
- **Live reader route (`/guides/:slug`):** Handled by the moderation Worker on `SITE_ORIGIN` (`https://archive.rootamman.com/guides/*` in production) using a Workers Zone Route ahead of Cloudflare Pages.
  - Streams the active published revision directly from D1 + private R2 with `private, no-store` headers and `Cross-Origin-Opener-Policy: same-origin`.
  - Applies `HTMLRewriter` to point `a[data-export-pdf]` at `https://api.rootamman.com/download/:id` (`data-hosted-pdf="1"`), while preserving the fallback `window.print()` click behavior when `data-hosted-pdf="1"` is not set.
  - Enforces a strict hashed Content Security Policy (`default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'sha256-...'; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`), validated before storage by `shared/study-guide.mjs` (allowing same-origin root-relative `<link>` tags while rejecting inline `on*=` handlers, external `src`/`url()`/stylesheets, `<iframe>`/`<object>`/`<embed>`/`<form>`/`<base>`, and >1 inline `<script>`).
- **PDF download (`GET|HEAD /download/:id`):** Served from the API origin with `Content-Disposition: attachment; filename="guide-<slug>-<version>.pdf"` and strict sandbox CSP (`FILE_CSP`), keeping private HTML never executable on the API or administrator origins.
- **Public catalog (`GET /resources`):** Returns published study guides in the same generation-consistent paginated stream with `guide_url`, `asset_url`, `scope`, and `version` (omitting view/download counters). Course pages pin `Study Guides` above regular resource categories.

## Admin Portal editing & isolation

- **Study guides tab (`admin/`):** Administrators can list/search/filter guides, create new private drafts (`create_only=true`), edit metadata (`POST /admin/api/study-guides/:id/metadata`, which updates live catalog listings immediately when published), edit HTML source in a plain-text `<textarea>` with live validation, upload single-artifact (HTML-only or PDF-only) or dual-artifact revisions (`POST /admin/api/study-guides/:id/revisions` with R2 copy-forward to fresh immutable keys), and publish, unpublish, or permanently remove guides.
- **Source-only rendering & export security:** Guide HTML is never rendered into `innerHTML`, `srcdoc`, or an `<iframe>` in the Admin Portal (`ADMIN_ORIGIN` keeps `script-src 'self'` and `frame-src 'none'`); pre-save inspection uses detached `DOMParser` parsing only. **Download edited HTML source** exports raw source bytes only—external-CSS guides depend on `archive.rootamman.com` assets (`/styles.css`, `/guide.css`, `/assets/fonts/*`) and are **not** standalone when saved locally, nor does a local `file://` HTML file inherit the Worker's HTTP CSP.

## Analytics and lifecycle

- Anonymous `GET /guides/:slug` increments `study_guides.view_count` via `ctx.waitUntil`; anonymous `GET /download/:id` increments `study_guides.download_count`. Both skip `HEAD` requests and browser prefetch/prerender headers (`Sec-Purpose`, `Purpose`, `X-Moz`).
- Removing a study guide immediately revokes `/guides/:slug`, `/download/:id`, and `/resources`, scrubs its metadata, and queues both R2 objects for physical deletion through `runPrivateCleanup`. Unpublishing revokes public access while retaining private revisions for review.

## Maintainer publishing CLI

Validate locally without network writes:

```sh
node scripts/publish-guide.mjs --dry-run \
  --html work/guides/guide.html --pdf work/guides/guide.pdf \
  --course 0403272 --slug data-security-analytics-midterm \
  --title "Data & Security Analytics — Midterm Study Guide" \
  --scope "Weeks 1–6" --version v1
```

Upload via Access-protected Admin API (`--upload --origin https://moderation.rootamman.com --execute [--publish]`) or direct Cloudflare API (`--direct --env staging|production --execute [--publish]`). In `--upload` mode, new slugs pass `create_only=true`, while existing slugs look up the current record via `GET /admin/api/study-guides`, apply metadata edits (`/:id/metadata`) when changed, reuse the returned `record_version`, and allow single-artifact `--html` or `--pdf` revision uploads (`/:id/revisions`).
