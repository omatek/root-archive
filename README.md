# root/archive

Independent student-led academic resource archive for American University of
Madaba (`std.aum.edu.jo`) students: a static Cloudflare Pages catalog (`site/`),
a private moderation Cloudflare Worker (`worker/moderation.ts`), D1 metadata and
private R2 storage, an Access-protected administrator portal (`admin/`), and
curated interactive Study Guides (`/guides/:slug`).

## Architecture

- **Public catalog (`site/`):** Static vanilla HTML/JS/CSS served on Cloudflare
  Pages (`archive.rootamman.com`). Course routes use `/?course=<code>`; live
  deployments enable `CONFIG.privateModeration: true` via
  `scripts/prepare-production.mjs` to query `GET /resources` and submit via
  `POST /submit`.
- **Private moderation backend (`worker/moderation.ts` + `worker/migrations/`):**
  D1-gated publication state (`0001`–`0007`), private R2 revisions, Google RS256
  `std.aum.edu.jo` authentication, Turnstile verification, and bounded R2 cleanup.
- **Administrator portal (`admin/`):** Served by the moderation Worker with
  `assets.run_worker_first: true` behind Cloudflare Access + Worker JWT/email
  allowlist verification (`worker/moderation-auth.ts`). Supports moderation
  review, client-side raster redaction, and private download/study-guide view
  analytics.
- **Interactive Study Guides (`shared/study-guide.mjs`, `scripts/publish-guide.mjs`):**
  Maintainer-published dual HTML5 + PDF packages served under `/guides/:slug`
  with hashed strict CSP and `/download/:id`.

## Local checks

Use Node 24 and Python 3.11+. From this directory:

```sh
npm ci --prefix worker
npm ci --ignore-scripts
node scripts/catalogs.mjs
node --test scripts/*.test.mjs
npm --prefix worker run check
npx playwright install --with-deps chromium
npm run test:frontend
python3 -m unittest discover -s analytics/tests -v
python3 -m unittest discover -s scripts/tests -v
```

Serve the static site locally with `python3 -m http.server 8000 --directory site`.
Run the moderation Worker locally after applying D1 migrations with
`npm --prefix worker run db:moderation:local` and `npm --prefix worker run dev:moderation`.
Tests and dry-run builds do not deploy.

## Documentation

- [Agent instructions](AGENTS.md)
- [Private moderation architecture](docs/private-moderation.md)
- [Interactive study guides](docs/study-guides.md)
- [Private download analytics](docs/download-analytics.md)
- [Operator bulk import guide](docs/operator-import.md)
- [Frontend architecture & verification](docs/frontend/README.md)
- [Owner & contributor guide](docs/operations.md)
- [Production cutover notes](docs/production-cutover.md)
- [Legal operations](docs/legal-operations.md)
- [Cloud Computing report](docs/academic/cloud-computing/README.md)
- [Security analytics (offline synthetic)](analytics/README.md)

This repository is independent of educational institutions. Coursework does not
change project ownership or authorize collection of student data.
