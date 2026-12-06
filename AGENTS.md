# Working on `omatek/root-archive`

## Architecture & Live State

- **Public frontend (`site/`):** Static vanilla HTML/ES modules/CSS deployed on
  Cloudflare Pages (`archive.rootamman.com`). `site/courses.json` defines `{id,
  name, tracks}`. Committed `site/js/config.mjs` keeps `privateModeration: false`
  and `site/resources.json` stays `[]`; `scripts/prepare-production.mjs` emits
  the live Pages build (`privateModeration: true`) using `production/release.json`.
- **Private moderation Worker (`worker/moderation.ts`, `worker/moderation-auth.ts`,
  `worker/migrations/` 0001–0007):** Primary backend on `api.rootamman.com`,
  `moderation.rootamman.com`, and `archive.rootamman.com/guides/*`. All uploaded
  revisions stay in private R2 (`PRIVATE_FILES`); D1 publication state gates
  every anonymous download (`/download/:id`) and paginated `/resources` stream
  via `catalog_state.generation`. Read `docs/private-moderation.md` before editing
  this boundary.
- **Administrator portal (`admin/`):** Served by the moderation Worker with
  `assets.run_worker_first: true`. Both static assets and `/admin/api/*` share
  the Cloudflare Access + RS256 JWT + `ADMIN_EMAILS` allowlist + same-origin
  `X-Requested-With: root-admin` CSRF gate. Do not serve `admin/` as an
  unprotected Pages site or relax `ADMIN_ORIGIN` CSP (`script-src 'self'`,
  `frame-src 'none'`).
- **Interactive Study Guides (`shared/study-guide.mjs`, `scripts/publish-guide.mjs`):**
  Maintainer-published dual HTML5 + A4 PDF artifacts (`0007_study_guides.sql`),
  served on `/guides/:slug` with `HTMLRewriter` link rewriting and hashed
  `script-src 'sha256-...'` CSP, excluded from student `POST /submit`. Read
  `docs/study-guides.md` before changing this boundary.
- **Operator bulk import & analytics (`shared/operator-import.mjs`, `scripts/bulk-import.mjs`):**
  Authenticated operator import with SHA-256 deduplication (`0005`), and private
  per-resource/per-guide view/download counters (`0006`, `0007`). Read
  `docs/operator-import.md` and `docs/download-analytics.md`.
- **Staging & legacy status:** Isolated staging remains active on
  `archive-staging.rootamman.com` (`worker/wrangler.student-staging.jsonc`,
  `scripts/prepare-student-staging.mjs`) and `root-archive-moderation-staging`
  (`worker/wrangler.moderation.jsonc`, `SUBMISSIONS_ENABLED=false`). The legacy
  GitHub-PR Worker source (`worker/worker.ts`, `github.ts`, `cleanup.ts`) and its
  scripts/tests/docs were retired from the repository; the shared auth,
  multipart, Turnstile and filename helpers now live in `worker/shared.ts`.
  The Cloudflare `root-archive-worker` deployment is unrouted/paused and is not
  managed from this repo. `production/legacy-artifacts.json` records the 4 legacy
  R2 objects on hold; do not delete it or touch those objects.
  `analytics/` is offline synthetic data only.

## Development & Verification

Inspect code, Git state, and open issues/PRs before editing. Preserve unrelated
uncommitted work. Use focused patches, vanilla JS/TS, existing contracts, and
few dependencies. Never commit secrets, student information, real traffic, or raw
authentication material. Clearly distinguish verified observations from
assumptions or mocked tests.

Use Node 24 and Python 3.11+ from the repository root:

```sh
npm ci --prefix worker
npm ci --ignore-scripts
node scripts/catalogs.mjs
node --test scripts/*.test.mjs
npm --prefix worker run check
npm run test:frontend
python3 -m unittest discover -s analytics/tests -v
python3 -m unittest discover -s scripts/tests -v
```

`worker` checks run typechecking, dry-run Wrangler bundling, and local
Miniflare/workerd + emulated D1/R2 tests. Never weaken authentication, validation,
storage authorization, or CSP/origin boundaries to make a test pass.

## Git & Human Control

Use a separate feature branch/worktree per independent task. No direct pushes to
`main`, force pushes, automatic merges, security-check bypasses, or destructive
operations. No Cloudflare deployments, D1/R2 mutations, live configuration
changes, or real-data collection without explicit human approval. Keep PRs small
and reviewable, and finish by reporting modified files, exact test commands and
results, security implications, manual actions, commit SHA, and PR URL.

## Independence & Naming Guardrail

`root` (always lowercase) and `root/archive` are strictly independent, unofficial,
student-led projects with zero university affiliation or endorsement; see
`docs/legal/root-archive-independence-statement.md`. Do not mention the
university's name, abbreviations, logos, or email domains in `README.md`, public
UI copy, OG/social assets, or marketing/overview text unless strictly required
for technical auth/eligibility configuration or explicit legal disclaimers.
