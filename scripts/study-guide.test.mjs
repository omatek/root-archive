import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {validateSlug, validateVersion, validateStudyGuideHtml, validateStudyGuidePdf} from '../shared/study-guide.mjs';
import {inspectGuidePackage} from './publish-guide.mjs';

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
    assert.match(pkg.csp_preview, /script-src 'sha256-[A-Za-z0-9+/]{43}='/);
    await assert.rejects(inspectGuidePackage({
      htmlPath, pdfPath, course: '9999999', slug: 'data-security-analytics-midterm', title: 'Bad course',
    }), /Unknown course/);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
