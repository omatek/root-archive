import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import * as sharedContract from '../shared/study-guide.mjs';
import * as adminContract from '../admin/js/study-guide-contract.mjs';
import {inspectGuidePackage, runUploadMode} from './publish-guide.mjs';

const {validateSlug, validateVersion, validateStudyGuideHtml, validateStudyGuidePdf} = sharedContract;

test('shared/study-guide.mjs re-exports exact canonical contract from admin/js/study-guide-contract.mjs', () => {
  const expectedKeys = [
    'MAX_GUIDE_HTML_BYTES',
    'MAX_GUIDE_PDF_BYTES',
    'SHA256_BASE64',
    'SLUG_REGEX',
    'VERSION_REGEX',
    'validateSlug',
    'validateStudyGuideHtml',
    'validateStudyGuidePdf',
    'validateVersion',
  ];
  assert.deepEqual(Object.keys(sharedContract).sort(), expectedKeys);
  assert.deepEqual(Object.keys(adminContract).sort(), expectedKeys);
  for (const key of expectedKeys) {
    assert.equal(sharedContract[key], adminContract[key], `Expected identical binding for ${key}`);
  }
});

test('study guide slug, version, HTML sanitizer, and PDF signature validator enforce boundaries', async () => {
  assert.equal(validateSlug('data-security-analytics-midterm'), 'data-security-analytics-midterm');
  for (const badSlug of ['ab', 'Upper', 'bad_slug', '-lead', 'trail-', 'two--dash', 'x'.repeat(81)]) {
    assert.equal(validateSlug(badSlug), null);
  }
  assert.equal(validateVersion('v1'), 'v1');
  assert.equal(validateVersion('v2.1'), 'v2.1');
  for (const badVer of ['1', 'v', 'draft', 'v1.2.3']) {
    assert.equal(validateVersion(badVer), null);
  }

  const script = 'document.addEventListener("DOMContentLoaded",()=>{});';
  const html = `<!doctype html>
<html lang="en">
<head><style>@font-face{font-family:Barlow;src:url('/assets/fonts/barlow-semi-condensed-latin-700-normal.woff2') format('woff2');}</style></head>
<body><a href="https://example.org" aria-label="1 > 0">Ref</a><svg><marker id="m"/><path marker-end="url(#m)"/></svg><script>${script}</script></body>
</html>`;
  const validated = await validateStudyGuideHtml(new TextEncoder().encode(html));
  assert.equal(validated.scriptSha256, createHash('sha256').update(script).digest('base64'));
  assert.equal(validated.htmlSha256, createHash('sha256').update(html).digest('hex'));

  for (const badHtml of [
    '<html><body>missing doctype</body></html>',
    '<!doctype html><div onclick="x()"></div>',
    '<!doctype html><script src="/x.js"></script>',
    '<!doctype html><script>1</script><script>2</script>',
    '<!doctype html><style>@import url("https://evil.invalid/x.css");</style>',
    '<!doctype html><style>body{background:url(https://evil.invalid/a.png)}</style>',
    '<!doctype html><iframe src="/"></iframe>',
    '<!doctype html><form action="/steal"></form>',
    '<!doctype html><a href="javascript:alert(1)">bad</a>',
    '<!doctype html><meta http-equiv="refresh" content="0;url=https://evil.invalid">',
  ]) {
    await assert.rejects(validateStudyGuideHtml(new TextEncoder().encode(badHtml)));
  }

  const pdfOk = await validateStudyGuidePdf(new TextEncoder().encode('%PDF-1.7\n%test'));
  assert.equal(pdfOk.pdfSha256, createHash('sha256').update('%PDF-1.7\n%test').digest('hex'));
  await assert.rejects(validateStudyGuidePdf(new TextEncoder().encode('not-a-pdf')));
});

test('inspectGuidePackage validates local HTML+PDF package against site/courses.json without network', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'guide-pkg-'));
  try {
    const htmlPath = join(dir, 'guide.html');
    const pdfPath = join(dir, 'guide.pdf');
    await writeFile(htmlPath, '<!doctype html><html lang="en"><body><h1>Guide</h1><script>console.log(1)</script></body></html>');
    await writeFile(pdfPath, '%PDF-1.7\n%ok');
    const pkg = await inspectGuidePackage({
      htmlPath, pdfPath, course: '0403272', slug: 'data-security-analytics-midterm',
      title: 'Data & Security Analytics — Midterm Study Guide', scope: 'Weeks 1–6', version: 'v1',
    });
    assert.equal(pkg.metadata.course_id, '0403272');
    assert.match(pkg.csp_preview, /style-src 'self' 'unsafe-inline';/);
    assert.match(pkg.csp_preview, /script-src 'sha256-[A-Za-z0-9+/]{43}='/);
    await assert.rejects(inspectGuidePackage({
      htmlPath, pdfPath, course: '9999999', slug: 'data-security-analytics-midterm', title: 'Bad course',
    }), /Unknown course/);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('runUploadMode creates new guides with create_only and reuses record_version across metadata + single-artifact updates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'guide-upload-'));
  const origin = 'https://moderation.example.invalid';
  const guideId = '11111111-1111-4111-8111-111111111111';
  const rev1 = '22222222-2222-4222-8222-222222222222';
  const rev2 = '33333333-3333-4333-8333-333333333333';
  const rev3 = '44444444-4444-4444-8444-444444444444';
  try {
    const htmlPath = join(dir, 'guide.html');
    const pdfPath = join(dir, 'guide.pdf');
    await writeFile(htmlPath, '<!doctype html><html lang="en"><body><h1>Guide</h1><script>console.log(1)</script></body></html>');
    await writeFile(pdfPath, '%PDF-1.7\n%ok');

    // 1. Create new study guide via create_only=true and publish.
    const createCalls = [];
    const createPkg = await inspectGuidePackage({
      htmlPath, pdfPath, course: '0403272', slug: 'dsa-midterm',
      title: 'Initial Title', scope: 'Weeks 1–6', version: 'v1', allowPartialArtifacts: true,
    });
    const createOut = await runUploadMode({
      pkg: createPkg, origin, publish: true, token: 'header.payload.sig',
      fetchImpl: async (url, init) => {
        createCalls.push({url, method: init.method, body: init.body});
        if (url.endsWith('/admin/api/session')) return Response.json({email: 'root@example.invalid'});
        if (url.includes('/admin/api/study-guides?search=')) return Response.json({study_guides: []});
        if (url.endsWith('/admin/api/study-guides')) {
          assert.equal(init.body.get('create_only'), 'true');
          return Response.json({guide: {id: guideId, record_version: 1, current_revision_id: rev1, status: 'draft'}});
        }
        if (url.endsWith(`/admin/api/study-guides/${guideId}/publish`)) {
          assert.deepEqual(JSON.parse(init.body), {record_version: 1, revision_id: rev1});
          return Response.json({guide: {id: guideId, record_version: 2, current_revision_id: rev1, status: 'published'}});
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    assert.equal(createOut.guide.record_version, 2);

    // 2. Existing guide: metadata changed + HTML-only revision update -> reuses record_version 2 -> 3 -> 4.
    const updateCalls = [];
    const htmlOnlyPkg = await inspectGuidePackage({
      htmlPath, course: '0403272', slug: 'dsa-midterm',
      title: 'Updated Title', scope: 'Weeks 1–8', version: 'v2', allowPartialArtifacts: true,
    });
    const updateOut = await runUploadMode({
      pkg: htmlOnlyPkg, origin, publish: true, token: 'header.payload.sig',
      fetchImpl: async (url, init) => {
        updateCalls.push({url, method: init.method});
        if (url.endsWith('/admin/api/session')) return Response.json({email: 'root@example.invalid'});
        if (url.includes('/admin/api/study-guides?search=')) {
          return Response.json({
            study_guides: [{
              id: guideId, slug: 'dsa-midterm', course_id: '0403272', title: 'Initial Title',
              scope: 'Weeks 1–6', semester: '', status: 'published', record_version: 2, current_revision_id: rev1,
            }],
          });
        }
        if (url.endsWith(`/admin/api/study-guides/${guideId}/metadata`)) {
          assert.deepEqual(JSON.parse(init.body), {
            record_version: 2, course_id: '0403272', title: 'Updated Title', scope: 'Weeks 1–8', semester: '',
          });
          return Response.json({guide: {id: guideId, record_version: 3, current_revision_id: rev1, status: 'published'}});
        }
        if (url.endsWith(`/admin/api/study-guides/${guideId}/revisions`)) {
          assert.equal(init.body.get('record_version'), '3');
          assert.equal(init.body.get('version'), 'v2');
          assert.ok(init.body.get('html') instanceof File);
          assert.equal(init.body.get('pdf'), null);
          return Response.json({guide: {id: guideId, record_version: 4, current_revision_id: rev2, status: 'published'}});
        }
        if (url.endsWith(`/admin/api/study-guides/${guideId}/publish`)) {
          assert.deepEqual(JSON.parse(init.body), {record_version: 4, revision_id: rev2});
          return Response.json({guide: {id: guideId, record_version: 5, current_revision_id: rev2, status: 'published'}});
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    assert.equal(updateOut.guide.record_version, 5);
    assert.deepEqual(updateCalls.map(c => new URL(c.url).pathname), [
      '/admin/api/session',
      '/admin/api/study-guides',
      `/admin/api/study-guides/${guideId}/metadata`,
      `/admin/api/study-guides/${guideId}/revisions`,
      `/admin/api/study-guides/${guideId}/publish`,
    ]);

    // 3. Existing guide: unchanged metadata + PDF-only revision skips /metadata.
    const pdfOnlyCalls = [];
    const pdfOnlyPkg = await inspectGuidePackage({
      pdfPath, slug: 'dsa-midterm', version: 'v3', allowPartialArtifacts: true,
    });
    const pdfOnlyOut = await runUploadMode({
      pkg: pdfOnlyPkg, origin, publish: false, token: 'header.payload.sig',
      fetchImpl: async (url, init) => {
        pdfOnlyCalls.push(new URL(url).pathname);
        if (url.endsWith('/admin/api/session')) return Response.json({email: 'root@example.invalid'});
        if (url.includes('/admin/api/study-guides?search=')) {
          return Response.json({
            study_guides: [{
              id: guideId, slug: 'dsa-midterm', course_id: '0403272', title: 'Updated Title',
              scope: 'Weeks 1–8', semester: '', status: 'published', record_version: 5, current_revision_id: rev2,
            }],
          });
        }
        if (url.endsWith(`/admin/api/study-guides/${guideId}/revisions`)) {
          assert.equal(init.body.get('record_version'), '5');
          assert.equal(init.body.get('version'), 'v3');
          assert.equal(init.body.get('html'), null);
          assert.ok(init.body.get('pdf') instanceof File);
          return Response.json({guide: {id: guideId, record_version: 6, current_revision_id: rev3, status: 'published'}});
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    assert.equal(pdfOnlyOut.guide.record_version, 6);
    assert.deepEqual(pdfOnlyCalls, [
      '/admin/api/session',
      '/admin/api/study-guides',
      `/admin/api/study-guides/${guideId}/revisions`,
    ]);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('external-CSS guide template and example validate, match site CSS version tokens, and reject external stylesheets', async () => {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const indexHtml = await readFile(resolve(repoRoot, 'site/index.html'), 'utf8');
  const siteCssHref = /href="\.\/(styles\.css\?v=[^"]+)"/.exec(indexHtml)?.[1];
  assert.ok(siteCssHref, 'Expected versioned styles.css link in site/index.html');

  const authoringDoc = await readFile(resolve(repoRoot, 'docs/study-guide-authoring.md'), 'utf8');
  const guideVersion = /`?\/(guide\.css\?v=guide-\d+)`?/.exec(authoringDoc)?.[1];
  assert.ok(guideVersion, 'Expected documented ?v=guide-N version in docs/study-guide-authoring.md');
  assert.ok(authoringDoc.includes(`/${siteCssHref}`), 'docs/study-guide-authoring.md should match site/index.html styles.css version');

  for (const relPath of ['docs/study-guide-template.html', 'docs/study-guide-example.html']) {
    const html = await readFile(resolve(repoRoot, relPath), 'utf8');
    const validated = await validateStudyGuideHtml(new TextEncoder().encode(html));
    assert.ok(validated.scriptSha256, `${relPath} must produce a valid inline script SHA-256`);
    assert.doesNotMatch(html, /<style\b/i, `${relPath} must not contain inline <style> blocks`);
    assert.match(html, /<body class="guide-page">/);
    assert.doesNotMatch(html, /<a\b[^>]*\bdata-hosted-pdf\b/i, `${relPath} should leave hosted PDF rewriting to HTMLRewriter`);

    const stylesIdx = html.indexOf(`<link rel="stylesheet" href="/${siteCssHref}">`);
    const guideIdx = html.indexOf(`<link rel="stylesheet" href="/${guideVersion}">`);
    assert.ok(stylesIdx !== -1, `${relPath} must link /${siteCssHref}`);
    assert.ok(guideIdx !== -1, `${relPath} must link /${guideVersion}`);
    assert.ok(stylesIdx < guideIdx, `${relPath} must load /styles.css before /guide.css`);
  }

  for (const badHtml of [
    '<!doctype html><html><head><link rel="stylesheet" href="https://evil.invalid/guide.css"></head><body></body></html>',
    '<!doctype html><html><head><link rel="stylesheet" href="//evil.invalid/guide.css"></head><body></body></html>',
  ]) {
    await assert.rejects(validateStudyGuideHtml(new TextEncoder().encode(badHtml)));
  }
});

test('site/guide.css meets size, scoping, flat geometry, zero-shadow, and print-only !important constraints', async () => {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const rawCss = await readFile(resolve(repoRoot, 'site/guide.css'), 'utf8');
  assert.ok(Buffer.byteLength(rawCss, 'utf8') < 25 * 1024, 'site/guide.css must stay under 25 KiB');
  assert.doesNotMatch(rawCss, /box-shadow/i, 'site/guide.css must not declare box-shadow');

  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const match of css.matchAll(/border-radius\s*:\s*([^;}\n]+)/gi)) {
    assert.equal(match[1].trim(), '2px', `Unexpected border-radius in guide.css: ${match[0]}`);
  }

  // Verify every !important is inside @media print and every non-@ selector is scoped to guide-page.
  let depth = 0;
  let printDepth = null;
  let pageDepth = null;
  let buf = '';
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '{') {
      const header = buf.trim();
      buf = '';
      if (header.startsWith('@media')) {
        if (/^@media\s+print\b/i.test(header) && printDepth === null) {
          printDepth = depth;
        }
      } else if (header.startsWith('@page')) {
        if (pageDepth === null) pageDepth = depth;
      } else if (pageDepth === null) {
        const selectors = header.split(',').map(s => s.trim()).filter(Boolean);
        for (const sel of selectors) {
          assert.ok(
            sel.startsWith('body.guide-page') || sel.startsWith('html:has(body.guide-page)'),
            `Unscoped selector in site/guide.css: ${sel}`
          );
        }
      }
      depth++;
    } else if (ch === '}') {
      const body = buf;
      buf = '';
      if (body.includes('!important')) {
        assert.notEqual(printDepth, null, `!important found outside @media print: ${body.trim()}`);
      }
      depth--;
      if (pageDepth !== null && depth === pageDepth) {
        pageDepth = null;
      }
      if (printDepth !== null && depth === printDepth) {
        printDepth = null;
      }
    } else {
      buf += ch;
    }
  }
  assert.equal(depth, 0, 'Unbalanced braces in site/guide.css');
});
