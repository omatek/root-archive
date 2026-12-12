# Interactive Quizzes (`Quiz`)

`root/archive` supports maintainer-published, 100% client-side interactive quizzes alongside student-submitted resources and interactive Study Guides. Like `Study Guide`, `Quiz` items are maintainer-published only and are excluded from `POST /submit` and student upload forms.

## Storage, routing, and CSP isolation

- **D1 tables (`0008_quizzes.sql`):** `quizzes`, `quiz_revisions`, and `quiz_audit`, with single-line triggers updating `catalog_state.generation` on publication metadata changes while excluding aggregate `view_count` increments.
- **Single-source validation contract (`admin/js/quiz-contract.mjs` -> `shared/quiz.mjs`):** Validates both the thin HTML shell and the embedded declarative `#quiz-data` JSON schema without external dependencies.
- **Private R2 artifacts:** Each revision stores one thin HTML5 document (`private/v1/quizzes/<quizId>/<revisionId>/quiz.html`) linking shared `/styles.css?v=ux-2`, `/quiz.css?v=quiz-1`, and `/quiz-engine.js?v=quiz-1`, plus a declarative JSON block `<script type="application/json" id="quiz-data">`.
- **Non-standalone HTML notice:** Downloaded or raw R2 quiz HTML relies on `archive.rootamman.com` static assets (`/styles.css`, `/quiz.css`, `/quiz-engine.js`, `/favicon.svg`, `/assets/brand/archive.svg`, `/assets/fonts/*.woff2`) and is intentionally not standalone on `file://`.
- **Live route (`/quizzes/:slug`):** Handled by the moderation Worker on `SITE_ORIGIN` (`https://archive.rootamman.com/quizzes/*` in production) using a Workers Zone Route ahead of Cloudflare Pages.
  - Rewrites `a[data-quiz-home]`, `a[data-quiz-course]`, and `a[data-quiz-about]` dynamically via `HTMLRewriter`.
  - Enforces a zero-inline-script, zero-inline-style Content Security Policy:
    `default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`
- **Public catalog (`GET /resources`):** Returns published quizzes with `type: "Quiz"`, `asset_url: null`, `quiz_url`, `scope`, `version`, `item_count`, `total_marks`, and `duration_minutes` (omitting `view_count`).
- **Deploy ordering requirement:** Updated Pages static assets (`site/js/catalog.mjs`, `site/quiz.css`, `site/quiz-engine.js`, `site/styles.css`) and D1 `0008_quizzes.sql` + Worker `/quizzes/*` routes must be deployed before publishing the first live `Quiz` in D1.

## Declarative `#quiz-data` & Command Validation Schema

Start from [`quiz-template.html`](quiz-template.html). Authoring rules:

1. **No executable inline JS or CSS:** Rejects `<style>`, inline `style=`, inline `<script>` code, `on*=` attributes, `<form>`, `<iframe>`, and external CDNs.
2. **Command validation (`type: "command"`):** Uses declarative regex rules instead of JS closures:
   - `normalize`: optional ordered list from `["trim", "lowercase", "collapseWhitespace"]`.
   - `allMatch` / `anyMatch` / `noneMatch`: arrays of `{ "pattern": "...", "flags": "" | "i" }` (at least one `allMatch` or `anyMatch` rule, max 12 rules per subpart, pattern length ≤ 300, no stateful `g`/`y` flags, no nested-quantifier ReDoS patterns).
3. **HTML encoding inside JSON:** When embedding `#quiz-data` inside HTML, escape `<` as `\u003c` so literal strings can never break out of `</script>`.

## Analytics

Anonymous `GET /quizzes/:slug` increments `quizzes.view_count` via `ctx.waitUntil` (skipping `HEAD` and prefetch/prerender headers `Sec-Purpose`, `Purpose`, `X-Moz`), surfaced to moderators in `/admin/api/analytics`.

## Maintainer publishing CLI

Validate locally without network writes:

```sh
node scripts/publish-quiz.mjs --dry-run \
  --html work/quizzes/quiz.html \
  --course 0403375 --slug ethical-hacking-midterm-simulator \
  --title "Ethical Hacking & Cybersecurity Ethics Midterm Simulator" \
  --scope "Ch 1–3 (Slide 40 Cutoff)" --version v1
```

Upload via Access-protected Admin API (`--upload --origin https://moderation.rootamman.com --execute [--publish]`) or direct Cloudflare API (`--direct --env staging|production --execute [--publish]`).
