#!/usr/bin/env node
import {createHash, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {validateSlug, validateStudyGuideHtml, validateStudyGuidePdf, validateVersion} from '../shared/study-guide.mjs';
import {accessToken, validateOrigin} from './bulk-import.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const BAD_TEXT = /[\x00-\x1f\x7f-\x9f<>\u202a-\u202e\u2066-\u2069]/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const DIRECT_TARGETS = Object.freeze({
  staging: {
    accountId: '1b409400fea16e7142f62ac19ecd361d',
    databaseId: 'f4aa2a8b-4b27-4ed3-b7a2-4e6e100a94c6',
    bucketName: 'root-archive-private-staging',
    siteOrigin: 'https://archive-staging.rootamman.com',
    publicApiOrigin: 'https://api-staging.rootamman.com',
  },
  production: {
    accountId: '1b409400fea16e7142f62ac19ecd361d',
    databaseId: 'd381f259-b65c-40d3-9573-8efc296b1535',
    bucketName: 'root-archive-private-production',
    siteOrigin: 'https://archive.rootamman.com',
    publicApiOrigin: 'https://api.rootamman.com',
  },
});

const md5Hex = bytes => createHash('md5').update(bytes).digest('hex');
const iso = () => new Date().toISOString();

function cleanField(value, label, min, max) {
  if (typeof value !== 'string' || BAD_TEXT.test(value)) throw new Error(`Invalid ${label}.`);
  const cleaned = value.trim().replace(/[ \t]+/g, ' ');
  if (cleaned.length < min || cleaned.length > max) throw new Error(`Invalid ${label}.`);
  return cleaned;
}

async function loadCourseIds() {
  const courses = JSON.parse(await readFile(resolve(root, 'site/courses.json'), 'utf8'));
  return new Set(courses.map(c => c.id));
}

function cspPreview(scriptSha256) {
  const scriptSrc = scriptSha256 ? `'sha256-${scriptSha256}'` : "'none'";
  return `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src ${scriptSrc}; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`;
}

export async function inspectGuidePackage({
  htmlPath,
  pdfPath,
  course,
  slug,
  title,
  scope,
  semester,
  version = 'v1',
  allowPartialArtifacts = false,
}) {
  if (!allowPartialArtifacts) {
    if (!htmlPath || !pdfPath || !course || !slug || !title) {
      throw new Error('Required options: --html PATH --pdf PATH --course CODE --slug SLUG --title TITLE');
    }
  } else if (!slug || (!htmlPath && !pdfPath)) {
    throw new Error('Required options for upload: --slug SLUG and at least one of --html PATH or --pdf PATH');
  }

  const validSlug = validateSlug(slug);
  if (!validSlug) throw new Error('Invalid --slug (expected 3–80 lowercase letters, digits, hyphens).');
  const validVersion = validateVersion(version);
  if (!validVersion) throw new Error('Invalid --version (expected e.g. v1 or v1.2).');

  let courseId = null;
  if (course !== undefined) {
    const courses = await loadCourseIds();
    courseId = cleanField(course, 'course', 6, 7);
    if (!courses.has(courseId)) throw new Error(`Unknown course code: ${courseId}`);
  }
  const validTitle = title !== undefined ? cleanField(title, 'title', 3, 120) : null;
  const resolvedScope = allowPartialArtifacts ? scope : (scope ?? '');
  const resolvedSemester = allowPartialArtifacts ? semester : (semester ?? '');
  const validScope = resolvedScope !== undefined ? cleanField(resolvedScope, 'scope', 0, 60) : null;
  const validSemester = resolvedSemester !== undefined ? cleanField(resolvedSemester, 'semester', 0, 20) : null;
  if (validSemester && validSemester.length < 4) throw new Error('Semester must be empty or 4–20 characters.');

  const [htmlBytes, pdfBytes] = await Promise.all([
    htmlPath ? readFile(resolve(htmlPath)) : Promise.resolve(null),
    pdfPath ? readFile(resolve(pdfPath)) : Promise.resolve(null),
  ]);
  const [htmlInfo, pdfInfo] = await Promise.all([
    htmlBytes ? validateStudyGuideHtml(htmlBytes) : Promise.resolve(null),
    pdfBytes ? validateStudyGuidePdf(pdfBytes) : Promise.resolve(null),
  ]);

  return {
    metadata: {
      course_id: courseId,
      slug: validSlug,
      title: validTitle,
      scope: validScope,
      semester: validSemester,
      version: validVersion,
    },
    html: htmlBytes && htmlInfo
      ? {bytes: htmlBytes, size: htmlInfo.byteLength, sha256: htmlInfo.htmlSha256, md5: md5Hex(htmlBytes), script_sha256: htmlInfo.scriptSha256}
      : null,
    pdf: pdfBytes && pdfInfo
      ? {bytes: pdfBytes, size: pdfInfo.byteLength, sha256: pdfInfo.pdfSha256, md5: md5Hex(pdfBytes)}
      : null,
    csp_preview: htmlInfo ? cspPreview(htmlInfo.scriptSha256) : null,
  };
}

function directAuth(envName) {
  const target = DIRECT_TARGETS[envName];
  if (!target) throw new Error('--env must be staging or production.');
  const token = (process.env.CLOUDFLARE_API_TOKEN || process.env.API_KEY_MEOW || '').trim();
  if (!token) throw new Error('Cloudflare API token is required in CLOUDFLARE_API_TOKEN or API_KEY_MEOW.');
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || target.accountId).trim();
  return {...target, accountId, token};
}

async function cfRequest(token, url, init = {}) {
  const response = await fetch(url, {
    ...init,
    redirect: 'manual',
    signal: AbortSignal.timeout(120000),
    headers: {Authorization: `Bearer ${token}`, ...init.headers},
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* handled below */ }
  if (!response.ok || (data && data.success === false)) {
    const detail = data?.errors?.[0]?.message || response.statusText || `HTTP ${response.status}`;
    throw new Error(`Cloudflare API request failed (${response.status}): ${detail}`);
  }
  return {response, data};
}

async function cfD1Query(cfg, sql, params = []) {
  const {data} = await cfRequest(cfg.token, `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/d1/database/${cfg.databaseId}/query`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({sql, params}),
  });
  const statementResult = data?.result?.[0];
  if (!statementResult || statementResult.success === false) {
    throw new Error('Cloudflare D1 query returned an unsuccessful result.');
  }
  return statementResult;
}

const encodeR2Key = key => key.split('/').map(encodeURIComponent).join('/');

async function cfR2Put(cfg, key, bytes, contentType, expectedMd5) {
  const {response, data} = await cfRequest(
    cfg.token,
    `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/r2/buckets/${cfg.bucketName}/objects/${encodeR2Key(key)}`,
    {
      method: 'PUT',
      headers: {'Content-Type': contentType},
      body: bytes,
    },
  );
  const rawEtag = data?.result?.etag ?? response.headers.get('etag') ?? '';
  const etag = String(rawEtag).replace(/^W\//i, '').replace(/^"|"$/g, '').toLowerCase();
  if (etag !== expectedMd5) {
    throw new Error(`R2 upload ETag mismatch for ${key}: expected ${expectedMd5}, got ${etag || 'missing'}.`);
  }
  if (data?.result?.size != null && Number(data.result.size) !== bytes.byteLength) {
    throw new Error(`R2 upload size mismatch for ${key}.`);
  }
  return etag;
}

async function cfR2Delete(cfg, key) {
  await cfRequest(
    cfg.token,
    `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/r2/buckets/${cfg.bucketName}/objects/${encodeR2Key(key)}`,
    {method: 'DELETE'},
  );
}

export async function runUploadMode({pkg, origin, publish, token, fetchImpl = fetch}) {
  const adminOrigin = validateOrigin(origin);
  const authToken = token ?? await accessToken(adminOrigin);
  const request = async (route, {method = 'GET', body, headers = {}} = {}) => {
    const res = await fetchImpl(adminOrigin + route, {
      method, body, redirect: 'manual', signal: AbortSignal.timeout(120000),
      headers: {'Cf-Access-Token': authToken, Origin: adminOrigin, 'X-Requested-With': 'root-admin', Accept: 'application/json', ...headers},
    });
    const payload = await res.json().catch(() => null);
    if (!res.ok || !payload) throw new Error(payload?.error || `Admin request failed (${res.status}).`);
    return payload;
  };
  await request('/admin/api/session');

  const listed = await request(`/admin/api/study-guides?search=${encodeURIComponent(pkg.metadata.slug)}`);
  const existing = (listed.study_guides ?? []).find(g => g.slug === pkg.metadata.slug) ?? null;

  let result;
  if (!existing) {
    if (!pkg.html || !pkg.pdf || !pkg.metadata.course_id || !pkg.metadata.title) {
      throw new Error('Creating a new study guide requires --html, --pdf, --course, --slug, and --title.');
    }
    const form = new FormData();
    form.set('create_only', 'true');
    form.set('course_id', pkg.metadata.course_id);
    form.set('slug', pkg.metadata.slug);
    form.set('title', pkg.metadata.title);
    form.set('scope', pkg.metadata.scope ?? '');
    form.set('semester', pkg.metadata.semester ?? '');
    form.set('version', pkg.metadata.version);
    form.set('html', new File([pkg.html.bytes], `${pkg.metadata.slug}-${pkg.metadata.version}.html`, {type: 'text/html; charset=utf-8'}));
    form.set('pdf', new File([pkg.pdf.bytes], `${pkg.metadata.slug}-${pkg.metadata.version}.pdf`, {type: 'application/pdf'}));
    result = await request('/admin/api/study-guides', {method: 'POST', body: form});
  } else {
    if (existing.status === 'removed') {
      throw new Error(`Study guide slug "${pkg.metadata.slug}" has been permanently removed.`);
    }
    let recordVersion = existing.record_version;
    const nextMeta = {
      course_id: pkg.metadata.course_id ?? existing.course_id,
      title: pkg.metadata.title ?? existing.title,
      scope: pkg.metadata.scope ?? existing.scope ?? '',
      semester: pkg.metadata.semester ?? existing.semester ?? '',
    };
    const metaChanged =
      nextMeta.course_id !== existing.course_id ||
      nextMeta.title !== existing.title ||
      nextMeta.scope !== (existing.scope ?? '') ||
      nextMeta.semester !== (existing.semester ?? '');

    if (metaChanged) {
      result = await request(`/admin/api/study-guides/${existing.id}/metadata`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({record_version: recordVersion, ...nextMeta}),
      });
      recordVersion = result.guide.record_version;
    }

    if (pkg.html || pkg.pdf) {
      const form = new FormData();
      form.set('record_version', String(recordVersion));
      form.set('version', pkg.metadata.version);
      if (pkg.html) {
        form.set('html', new File([pkg.html.bytes], `${pkg.metadata.slug}-${pkg.metadata.version}.html`, {type: 'text/html; charset=utf-8'}));
      }
      if (pkg.pdf) {
        form.set('pdf', new File([pkg.pdf.bytes], `${pkg.metadata.slug}-${pkg.metadata.version}.pdf`, {type: 'application/pdf'}));
      }
      result = await request(`/admin/api/study-guides/${existing.id}/revisions`, {method: 'POST', body: form});
      recordVersion = result.guide.record_version;
    } else if (!result) {
      result = await request(`/admin/api/study-guides/${existing.id}`);
    }
  }

  if (publish) {
    result = await request(`/admin/api/study-guides/${result.guide.id}/publish`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({record_version: result.guide.record_version, revision_id: result.guide.current_revision_id}),
    });
  }
  return result;
}

async function runDirectUpload({pkg, envName, publish, actor = 'operator-cli'}) {
  const cfg = directAuth(envName);
  const existing = (await cfD1Query(cfg, 'SELECT * FROM study_guides WHERE slug=?', [pkg.metadata.slug])).results?.[0] ?? null;
  if (existing?.status === 'removed') throw new Error(`Study guide slug "${pkg.metadata.slug}" has been permanently removed.`);

  const expectedRecordVersion = existing ? existing.record_version : 1;
  const guideId = existing ? existing.id : randomUUID();
  const revisionId = randomUUID();
  const intent = `intent:${revisionId}:${randomUUID()}`;
  const operation = `upload:${revisionId}:${randomUUID()}`;
  const now = iso();
  const deadline = new Date(Date.now() + 3600000).toISOString();
  const htmlKey = `private/v1/guides/${guideId}/${revisionId}/guide.html`;
  const pdfKey = `private/v1/guides/${guideId}/${revisionId}/guide.pdf`;

  if (existing) {
    const upd = await cfD1Query(cfg, `UPDATE study_guides SET last_operation=? WHERE id=? AND record_version=? AND status IN ('draft','published','unpublished')`,
      [intent, guideId, expectedRecordVersion]);
    if ((upd.meta?.changes ?? 0) < 1) throw new Error('Study guide changed concurrently; reload and retry.');
  } else {
    await cfD1Query(cfg, `INSERT INTO study_guides(id,slug,course_id,title,scope,semester,version,status,created_at,updated_at,published_by,last_operation)
      VALUES(?,?,?,?,?,?,?,'draft',?,?,?,?)`,
      [guideId, pkg.metadata.slug, pkg.metadata.course_id, pkg.metadata.title, pkg.metadata.scope ?? '', pkg.metadata.semester ?? '', pkg.metadata.version, now, now, actor, intent]);
  }
  await cfD1Query(cfg, `INSERT INTO study_guide_revisions(id,guide_id,version_label,html_object_key,html_size,html_sha256,script_sha256,
      pdf_object_key,pdf_size,pdf_sha256,status,created_at,created_by,upload_deadline)
    SELECT ?,?,?,?,?,?,?,?,?,?,'uploading',?,?,? FROM study_guides WHERE id=? AND last_operation=?`,
    [revisionId, guideId, pkg.metadata.version, htmlKey, pkg.html.size, pkg.html.sha256, pkg.html.script_sha256,
      pdfKey, pkg.pdf.size, pkg.pdf.sha256, now, actor, deadline, guideId, intent]);

  let htmlEtag, pdfEtag;
  try {
    htmlEtag = await cfR2Put(cfg, htmlKey, pkg.html.bytes, 'text/html; charset=utf-8', pkg.html.md5);
    pdfEtag = await cfR2Put(cfg, pdfKey, pkg.pdf.bytes, 'application/pdf', pkg.pdf.md5);
    const finalizeNow = iso();
    const upd = await cfD1Query(cfg, `UPDATE study_guides SET course_id=?,title=?,scope=?,semester=?,
        version=CASE WHEN status='draft' THEN ? ELSE version END,current_revision_id=?,
        record_version=record_version+1,updated_at=?,last_operation=?
      WHERE id=? AND record_version=? AND last_operation=? AND status IN ('draft','published','unpublished')`,
      [pkg.metadata.course_id, pkg.metadata.title, pkg.metadata.scope ?? '', pkg.metadata.semester ?? '',
        pkg.metadata.version, revisionId, finalizeNow, operation, guideId, expectedRecordVersion, intent]);
    if ((upd.meta?.changes ?? 0) < 1) throw new Error('Study guide changed concurrently; reload and retry.');
    await cfD1Query(cfg, `UPDATE study_guide_revisions SET status='ready',html_etag=?,pdf_etag=? WHERE id=? AND status='uploading'
      AND EXISTS(SELECT 1 FROM study_guides WHERE id=? AND last_operation=?)`, [htmlEtag, pdfEtag, revisionId, guideId, operation]);
    await cfD1Query(cfg, `UPDATE study_guide_revisions SET status='delete_pending',delete_after=?
      WHERE guide_id=? AND id<>? AND id<>COALESCE((SELECT published_revision_id FROM study_guides WHERE id=?), '')
      AND status='ready' AND EXISTS(SELECT 1 FROM study_guides WHERE id=? AND last_operation=?)`,
      [finalizeNow, guideId, revisionId, guideId, guideId, operation]);
    await cfD1Query(cfg, `INSERT INTO study_guide_audit(guide_id,action,actor,created_at,reason,operation_id)
      SELECT id,'guide_uploaded',?,?,NULL,? FROM study_guides WHERE id=? AND last_operation=?`,
      [actor, finalizeNow, operation, guideId, operation]);
  } catch (err) {
    const abandonNow = iso(), abandonOp = `abandon:${revisionId}:${randomUUID()}`;
    await Promise.allSettled([cfR2Delete(cfg, htmlKey), cfR2Delete(cfg, pdfKey)]);
    await cfD1Query(cfg, `UPDATE study_guide_revisions SET status='delete_pending',delete_after=? WHERE id=?`, [abandonNow, revisionId]).catch(() => {});
    await cfD1Query(cfg, `UPDATE study_guides SET last_operation=? WHERE id=? AND last_operation=?`, [abandonOp, guideId, intent]).catch(() => {});
    await cfD1Query(cfg, `INSERT INTO study_guide_audit(guide_id,action,actor,created_at,reason,operation_id)
      SELECT id,'guide_upload_abandoned',?,?,'Upload failed cleanly',? FROM study_guides WHERE id=? AND last_operation=?`,
      [actor, abandonNow, abandonOp, guideId, abandonOp]).catch(() => {});
    throw err;
  }

  let latest = (await cfD1Query(cfg, 'SELECT * FROM study_guides WHERE id=?', [guideId])).results[0];
  if (publish) {
    const pubNow = iso(), pubOp = `publish:${revisionId}:${randomUUID()}`;
    const isUpdate = latest.status === 'published' || latest.published_revision_id !== null;
    await cfD1Query(cfg, `UPDATE study_guides SET status='published',version=?,published_revision_id=?,record_version=record_version+1,
        published_at=COALESCE(published_at,?),updated_at=?,published_by=?,reason=NULL,last_operation=?
      WHERE id=? AND record_version=? AND current_revision_id=?`,
      [pkg.metadata.version, revisionId, pubNow, pubNow, actor, pubOp, guideId, latest.record_version, revisionId]);
    const oldRevs = (await cfD1Query(cfg, `SELECT id,html_object_key,pdf_object_key FROM study_guide_revisions
      WHERE guide_id=? AND id<>? AND status IN ('ready','uploading')`, [guideId, revisionId])).results ?? [];
    for (const oldRev of oldRevs) {
      await cfD1Query(cfg, `UPDATE study_guide_revisions SET status='delete_pending',delete_after=? WHERE id=?`, [pubNow, oldRev.id]);
      await cfR2Delete(cfg, oldRev.html_object_key);
      await cfR2Delete(cfg, oldRev.pdf_object_key);
      await cfD1Query(cfg, `UPDATE study_guide_revisions SET status='deleted',html_etag=NULL,pdf_etag=NULL,deleted_at=?,delete_attempts=delete_attempts+1 WHERE id=?`, [pubNow, oldRev.id]);
    }
    await cfD1Query(cfg, `INSERT INTO study_guide_audit(guide_id,action,actor,created_at,reason,operation_id)
      SELECT id,?,?,?,NULL,? FROM study_guides WHERE id=? AND last_operation=?`,
      [isUpdate ? 'guide_updated' : 'guide_published', actor, pubNow, pubOp, guideId, pubOp]);
    latest = (await cfD1Query(cfg, 'SELECT * FROM study_guides WHERE id=?', [guideId])).results[0];
  }
  return {
    environment: envName,
    guide: latest,
    revision_id: revisionId,
    public_guide_url: latest.status === 'published' ? `${cfg.siteOrigin}/guides/${latest.slug}` : null,
    public_pdf_url: latest.status === 'published' ? `${cfg.publicApiOrigin}/download/${latest.id}` : null,
  };
}

async function runDirectRemove({envName, guideId, reason, actor = 'operator-cli'}) {
  if (!UUID.test(guideId)) throw new Error('--remove requires a valid study guide UUID.');
  const validReason = cleanField(reason, 'reason', 3, 300);
  const cfg = directAuth(envName);
  const current = (await cfD1Query(cfg, 'SELECT * FROM study_guides WHERE id=?', [guideId])).results?.[0];
  if (!current) throw new Error(`Study guide ${guideId} not found.`);
  if (current.status === 'removed') throw new Error(`Study guide ${guideId} is already removed.`);

  const now = iso(), op = `remove:${randomUUID()}`;
  const revs = (await cfD1Query(cfg, `SELECT id,html_object_key,pdf_object_key FROM study_guide_revisions WHERE guide_id=? AND status<>'deleted'`, [guideId])).results ?? [];
  const upd = await cfD1Query(cfg, `UPDATE study_guides SET status='removed',title='Removed material',scope='',semester='',
      current_revision_id=NULL,published_revision_id=NULL,record_version=record_version+1,updated_at=?,reason=?,last_operation=?
    WHERE id=? AND record_version=? AND status<>'removed'`, [now, validReason, op, guideId, current.record_version]);
  if ((upd.meta?.changes ?? 0) < 1) throw new Error('Study guide changed concurrently; reload and retry.');
  await cfD1Query(cfg, `UPDATE study_guide_revisions SET status='delete_pending',delete_after=? WHERE guide_id=? AND status<>'deleted'`, [now, guideId]);
  await cfD1Query(cfg, `INSERT INTO study_guide_audit(guide_id,action,actor,created_at,reason,operation_id)
    SELECT id,'guide_removed',?,?,?,? FROM study_guides WHERE id=? AND last_operation=?`, [actor, now, validReason, op, guideId, op]);
  for (const rev of revs) {
    await cfR2Delete(cfg, rev.html_object_key);
    await cfR2Delete(cfg, rev.pdf_object_key);
    await cfD1Query(cfg, `UPDATE study_guide_revisions SET status='deleted',html_etag=NULL,pdf_etag=NULL,deleted_at=?,last_delete_error=NULL,
      delete_attempts=delete_attempts+1 WHERE id=?`, [now, rev.id]);
  }
  const latest = (await cfD1Query(cfg, 'SELECT id,slug,status,record_version,view_count,download_count FROM study_guides WHERE id=?', [guideId])).results[0];
  return {environment: envName, removed: latest, deleted_revisions: revs.map(r => r.id)};
}

async function main(argv = process.argv.slice(2)) {
  const {values} = parseArgs({
    args: argv,
    options: {
      html: {type: 'string'},
      pdf: {type: 'string'},
      course: {type: 'string'},
      slug: {type: 'string'},
      title: {type: 'string'},
      scope: {type: 'string'},
      semester: {type: 'string'},
      version: {type: 'string', default: 'v1'},
      'dry-run': {type: 'boolean', default: false},
      execute: {type: 'boolean', default: false},
      upload: {type: 'boolean', default: false},
      origin: {type: 'string'},
      publish: {type: 'boolean', default: false},
      direct: {type: 'boolean', default: false},
      env: {type: 'string'},
      remove: {type: 'string'},
      reason: {type: 'string'},
      actor: {type: 'string', default: 'operator-cli'},
      help: {type: 'boolean', default: false},
    },
  });
  if (values.help || !argv.length) {
    console.log('Usage:\n  node scripts/publish-guide.mjs --dry-run --html GUIDE.html --pdf GUIDE.pdf --course CODE --slug SLUG --title TITLE [--scope TEXT] [--semester TERM] [--version v1]\n  node scripts/publish-guide.mjs --upload --origin https://moderation.rootamman.com --execute [--publish] ...\n  node scripts/publish-guide.mjs --direct --env staging|production --execute [--publish] ...\n  node scripts/publish-guide.mjs --direct --env staging|production --remove GUIDE_UUID --reason TEXT --execute');
    return;
  }
  if (values['dry-run'] && values.execute) throw new Error('Choose either --dry-run or --execute.');
  if (values.upload && values.direct) throw new Error('Choose either --upload or --direct.');
  if (values.remove) {
    if (!values.direct || !values.execute) throw new Error('--remove requires --direct --env <staging|production> --execute.');
    console.log(JSON.stringify(await runDirectRemove({envName: values.env, guideId: values.remove, reason: values.reason, actor: values.actor}), null, 2));
    return;
  }
  const allowPartialArtifacts = Boolean(values.upload && values.execute && !values['dry-run']);
  const pkg = await inspectGuidePackage({
    htmlPath: values.html, pdfPath: values.pdf, course: values.course, slug: values.slug,
    title: values.title, scope: values.scope, semester: values.semester, version: values.version,
    allowPartialArtifacts,
  });
  if (!values.execute || values['dry-run']) {
    console.log(JSON.stringify({
      dry_run: true,
      metadata: pkg.metadata,
      html: {size: pkg.html.size, sha256: pkg.html.sha256, script_sha256: pkg.html.script_sha256},
      pdf: {size: pkg.pdf.size, sha256: pkg.pdf.sha256},
      csp_preview: pkg.csp_preview,
    }, null, 2));
    return;
  }
  if (values.upload) {
    if (!values.origin) throw new Error('--upload requires --origin https://moderation.rootamman.com (or staging admin origin).');
    console.log(JSON.stringify(await runUploadMode({pkg, origin: values.origin, publish: values.publish}), null, 2));
    return;
  }
  if (values.direct) {
    console.log(JSON.stringify(await runDirectUpload({pkg, envName: values.env, publish: values.publish, actor: values.actor}), null, 2));
    return;
  }
  throw new Error('Specify --upload --origin ... or --direct --env ... alongside --execute.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
