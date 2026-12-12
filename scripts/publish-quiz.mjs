#!/usr/bin/env node
import {createHash, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {validateQuizHtml, validateSlug, validateVersion} from '../shared/quiz.mjs';
import {accessToken, validateOrigin} from './bulk-import.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const BAD_TEXT = /[\x00-\x1f\x7f-\x9f<>\u202a-\u202e\u2066-\u2069]/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const QUIZ_CSP = "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";
const DIRECT_TARGETS = Object.freeze({
  staging: {
    accountId: '1b409400fea16e7142f62ac19ecd361d',
    databaseId: 'f4aa2a8b-4b27-4ed3-b7a2-4e6e100a94c6',
    bucketName: 'root-archive-private-staging',
    siteOrigin: 'https://archive-staging.rootamman.com',
  },
  production: {
    accountId: '1b409400fea16e7142f62ac19ecd361d',
    databaseId: 'd381f259-b65c-40d3-9573-8efc296b1535',
    bucketName: 'root-archive-private-production',
    siteOrigin: 'https://archive.rootamman.com',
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

export async function inspectQuizPackage({
  htmlPath,
  course,
  slug,
  title,
  scope,
  semester,
  version = 'v1',
  allowMetadataOnly = false,
}) {
  if (!allowMetadataOnly) {
    if (!htmlPath || !course || !slug || !title) {
      throw new Error('Required options: --html PATH --course CODE --slug SLUG --title TITLE');
    }
  } else if (!slug) {
    throw new Error('Required option for upload: --slug SLUG');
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
  const resolvedScope = allowMetadataOnly ? scope : (scope ?? '');
  const resolvedSemester = allowMetadataOnly ? semester : (semester ?? '');
  const validScope = resolvedScope !== undefined ? cleanField(resolvedScope, 'scope', 0, 60) : null;
  const validSemester = resolvedSemester !== undefined ? cleanField(resolvedSemester, 'semester', 0, 20) : null;
  if (validSemester && validSemester.length < 4) throw new Error('Semester must be empty or 4–20 characters.');

  const htmlBytes = htmlPath ? await readFile(resolve(htmlPath)) : null;
  const htmlInfo = htmlBytes ? await validateQuizHtml(htmlBytes) : null;
  if (htmlInfo && courseId && htmlInfo.data.meta.courseId.trim() !== courseId) {
    throw new Error(`Quiz HTML meta.courseId (${htmlInfo.data.meta.courseId}) does not match --course (${courseId}).`);
  }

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
      ? {
          bytes: htmlBytes,
          size: htmlInfo.byteLength,
          sha256: htmlInfo.htmlSha256,
          md5: md5Hex(htmlBytes),
          item_count: htmlInfo.itemCount,
          total_marks: htmlInfo.totalMarks,
          duration_minutes: htmlInfo.durationMinutes,
          course_id: htmlInfo.data.meta.courseId.trim(),
        }
      : null,
    csp_preview: htmlInfo ? QUIZ_CSP : null,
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

  const listed = await request(`/admin/api/quizzes?search=${encodeURIComponent(pkg.metadata.slug)}`);
  const existing = (listed.quizzes ?? []).find(q => q.slug === pkg.metadata.slug) ?? null;

  let result;
  if (!existing) {
    if (!pkg.html || !pkg.metadata.course_id || !pkg.metadata.title) {
      throw new Error('Creating a new quiz requires --html, --course, --slug, and --title.');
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
    result = await request('/admin/api/quizzes', {method: 'POST', body: form});
  } else {
    if (existing.status === 'removed') {
      throw new Error(`Quiz slug "${pkg.metadata.slug}" has been permanently removed.`);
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
      result = await request(`/admin/api/quizzes/${existing.id}/metadata`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({record_version: recordVersion, ...nextMeta}),
      });
      recordVersion = result.quiz.record_version;
    }

    if (pkg.html) {
      const form = new FormData();
      form.set('record_version', String(recordVersion));
      form.set('version', pkg.metadata.version);
      form.set('html', new File([pkg.html.bytes], `${pkg.metadata.slug}-${pkg.metadata.version}.html`, {type: 'text/html; charset=utf-8'}));
      result = await request(`/admin/api/quizzes/${existing.id}/revisions`, {method: 'POST', body: form});
      recordVersion = result.quiz.record_version;
    } else if (!result) {
      result = await request(`/admin/api/quizzes/${existing.id}`);
    }
  }

  if (publish) {
    result = await request(`/admin/api/quizzes/${result.quiz.id}/publish`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({record_version: result.quiz.record_version, revision_id: result.quiz.current_revision_id}),
    });
  }
  return result;
}

async function runDirectUpload({pkg, envName, publish, actor = 'operator-cli'}) {
  if (!pkg.html || !pkg.metadata.course_id || !pkg.metadata.title) {
    throw new Error('--direct upload requires --html, --course, --slug, and --title.');
  }
  const cfg = directAuth(envName);
  const existing = (await cfD1Query(cfg, 'SELECT * FROM quizzes WHERE slug=?', [pkg.metadata.slug])).results?.[0] ?? null;
  if (existing?.status === 'removed') throw new Error(`Quiz slug "${pkg.metadata.slug}" has been permanently removed.`);

  const expectedRecordVersion = existing ? existing.record_version : 1;
  const quizId = existing ? existing.id : randomUUID();
  const revisionId = randomUUID();
  const intent = `intent:${revisionId}:${randomUUID()}`;
  const operation = `upload:${revisionId}:${randomUUID()}`;
  const now = iso();
  const deadline = new Date(Date.now() + 3600000).toISOString();
  const htmlKey = `private/v1/quizzes/${quizId}/${revisionId}/quiz.html`;

  if (existing) {
    const upd = await cfD1Query(cfg, `UPDATE quizzes SET last_operation=? WHERE id=? AND record_version=? AND status IN ('draft','published','unpublished')`,
      [intent, quizId, expectedRecordVersion]);
    if ((upd.meta?.changes ?? 0) < 1) throw new Error('Quiz changed concurrently; reload and retry.');
  } else {
    await cfD1Query(cfg, `INSERT INTO quizzes(id,slug,course_id,title,scope,semester,version,item_count,total_marks,duration_minutes,status,created_at,updated_at,published_by,last_operation)
      VALUES(?,?,?,?,?,?,?,?,?,?,'draft',?,?,?,?)`,
      [quizId, pkg.metadata.slug, pkg.metadata.course_id, pkg.metadata.title, pkg.metadata.scope ?? '', pkg.metadata.semester ?? '', pkg.metadata.version,
        pkg.html.item_count, pkg.html.total_marks, pkg.html.duration_minutes, now, now, actor, intent]);
  }
  await cfD1Query(cfg, `INSERT INTO quiz_revisions(id,quiz_id,version_label,html_object_key,html_size,html_sha256,
      item_count,total_marks,duration_minutes,status,created_at,created_by,upload_deadline)
    SELECT ?,?,?,?,?,?,?,?,?,'uploading',?,?,? FROM quizzes WHERE id=? AND last_operation=?`,
    [revisionId, quizId, pkg.metadata.version, htmlKey, pkg.html.size, pkg.html.sha256,
      pkg.html.item_count, pkg.html.total_marks, pkg.html.duration_minutes, now, actor, deadline, quizId, intent]);

  let htmlEtag;
  try {
    htmlEtag = await cfR2Put(cfg, htmlKey, pkg.html.bytes, 'text/html; charset=utf-8', pkg.html.md5);
    const finalizeNow = iso();
    const upd = await cfD1Query(cfg, `UPDATE quizzes SET course_id=?,title=?,scope=?,semester=?,
        version=CASE WHEN status='draft' THEN ? ELSE version END,
        item_count=CASE WHEN status='draft' THEN ? ELSE item_count END,
        total_marks=CASE WHEN status='draft' THEN ? ELSE total_marks END,
        duration_minutes=CASE WHEN status='draft' THEN ? ELSE duration_minutes END,
        current_revision_id=?,record_version=record_version+1,updated_at=?,last_operation=?
      WHERE id=? AND record_version=? AND last_operation=? AND status IN ('draft','published','unpublished')`,
      [pkg.metadata.course_id, pkg.metadata.title, pkg.metadata.scope ?? '', pkg.metadata.semester ?? '',
        pkg.metadata.version, pkg.html.item_count, pkg.html.total_marks, pkg.html.duration_minutes,
        revisionId, finalizeNow, operation, quizId, expectedRecordVersion, intent]);
    if ((upd.meta?.changes ?? 0) < 1) throw new Error('Quiz changed concurrently; reload and retry.');
    await cfD1Query(cfg, `UPDATE quiz_revisions SET status='ready',html_etag=? WHERE id=? AND status='uploading'
      AND EXISTS(SELECT 1 FROM quizzes WHERE id=? AND last_operation=?)`, [htmlEtag, revisionId, quizId, operation]);
    await cfD1Query(cfg, `UPDATE quiz_revisions SET status='delete_pending',delete_after=?
      WHERE quiz_id=? AND id<>? AND id<>COALESCE((SELECT published_revision_id FROM quizzes WHERE id=?), '')
      AND status='ready' AND EXISTS(SELECT 1 FROM quizzes WHERE id=? AND last_operation=?)`,
      [finalizeNow, quizId, revisionId, quizId, quizId, operation]);
    await cfD1Query(cfg, `INSERT INTO quiz_audit(quiz_id,action,actor,created_at,reason,operation_id)
      SELECT id,'quiz_uploaded',?,?,NULL,? FROM quizzes WHERE id=? AND last_operation=?`,
      [actor, finalizeNow, operation, quizId, operation]);
  } catch (err) {
    const abandonNow = iso(), abandonOp = `abandon:${revisionId}:${randomUUID()}`;
    await Promise.allSettled([cfR2Delete(cfg, htmlKey)]);
    await cfD1Query(cfg, `UPDATE quiz_revisions SET status='delete_pending',delete_after=? WHERE id=?`, [abandonNow, revisionId]).catch(() => {});
    await cfD1Query(cfg, `UPDATE quizzes SET last_operation=? WHERE id=? AND last_operation=?`, [abandonOp, quizId, intent]).catch(() => {});
    await cfD1Query(cfg, `INSERT INTO quiz_audit(quiz_id,action,actor,created_at,reason,operation_id)
      SELECT id,'quiz_upload_abandoned',?,?,'Upload failed cleanly',? FROM quizzes WHERE id=? AND last_operation=?`,
      [actor, abandonNow, abandonOp, quizId, abandonOp]).catch(() => {});
    throw err;
  }

  let latest = (await cfD1Query(cfg, 'SELECT * FROM quizzes WHERE id=?', [quizId])).results[0];
  if (publish) {
    const pubNow = iso(), pubOp = `publish:${revisionId}:${randomUUID()}`;
    const isUpdate = latest.status === 'published' || latest.published_revision_id !== null;
    await cfD1Query(cfg, `UPDATE quizzes SET status='published',version=?,item_count=?,total_marks=?,duration_minutes=?,published_revision_id=?,
        record_version=record_version+1,published_at=COALESCE(published_at,?),updated_at=?,published_by=?,reason=NULL,last_operation=?
      WHERE id=? AND record_version=? AND current_revision_id=?`,
      [pkg.metadata.version, pkg.html.item_count, pkg.html.total_marks, pkg.html.duration_minutes, revisionId,
        pubNow, pubNow, actor, pubOp, quizId, latest.record_version, revisionId]);
    const oldRevs = (await cfD1Query(cfg, `SELECT id,html_object_key FROM quiz_revisions
      WHERE quiz_id=? AND id<>? AND status IN ('ready','uploading')`, [quizId, revisionId])).results ?? [];
    for (const oldRev of oldRevs) {
      await cfD1Query(cfg, `UPDATE quiz_revisions SET status='delete_pending',delete_after=? WHERE id=?`, [pubNow, oldRev.id]);
      await cfR2Delete(cfg, oldRev.html_object_key);
      await cfD1Query(cfg, `UPDATE quiz_revisions SET status='deleted',html_etag=NULL,deleted_at=?,delete_attempts=delete_attempts+1 WHERE id=?`, [pubNow, oldRev.id]);
    }
    await cfD1Query(cfg, `INSERT INTO quiz_audit(quiz_id,action,actor,created_at,reason,operation_id)
      SELECT id,?,?,?,NULL,? FROM quizzes WHERE id=? AND last_operation=?`,
      [isUpdate ? 'quiz_updated' : 'quiz_published', actor, pubNow, pubOp, quizId, pubOp]);
    latest = (await cfD1Query(cfg, 'SELECT * FROM quizzes WHERE id=?', [quizId])).results[0];
  }
  return {
    environment: envName,
    quiz: latest,
    revision_id: revisionId,
    public_quiz_url: latest.status === 'published' ? `${cfg.siteOrigin}/quizzes/${latest.slug}` : null,
  };
}

async function runDirectRemove({envName, quizId, reason, actor = 'operator-cli'}) {
  if (!UUID.test(quizId)) throw new Error('--remove requires a valid quiz UUID.');
  const validReason = cleanField(reason, 'reason', 3, 300);
  const cfg = directAuth(envName);
  const current = (await cfD1Query(cfg, 'SELECT * FROM quizzes WHERE id=?', [quizId])).results?.[0];
  if (!current) throw new Error(`Quiz ${quizId} not found.`);
  if (current.status === 'removed') throw new Error(`Quiz ${quizId} is already removed.`);

  const now = iso(), op = `remove:${randomUUID()}`;
  const revs = (await cfD1Query(cfg, `SELECT id,html_object_key FROM quiz_revisions WHERE quiz_id=? AND status<>'deleted'`, [quizId])).results ?? [];
  const upd = await cfD1Query(cfg, `UPDATE quizzes SET status='removed',title='Removed material',scope='',semester='',
      current_revision_id=NULL,published_revision_id=NULL,record_version=record_version+1,updated_at=?,reason=?,last_operation=?
    WHERE id=? AND record_version=? AND status<>'removed'`, [now, validReason, op, quizId, current.record_version]);
  if ((upd.meta?.changes ?? 0) < 1) throw new Error('Quiz changed concurrently; reload and retry.');
  await cfD1Query(cfg, `UPDATE quiz_revisions SET status='delete_pending',delete_after=? WHERE quiz_id=? AND status<>'deleted'`, [now, quizId]);
  await cfD1Query(cfg, `INSERT INTO quiz_audit(quiz_id,action,actor,created_at,reason,operation_id)
    SELECT id,'quiz_removed',?,?,?,? FROM quizzes WHERE id=? AND last_operation=?`, [actor, now, validReason, op, quizId, op]);
  for (const rev of revs) {
    await cfR2Delete(cfg, rev.html_object_key);
    await cfD1Query(cfg, `UPDATE quiz_revisions SET status='deleted',html_etag=NULL,deleted_at=?,last_delete_error=NULL,
      delete_attempts=delete_attempts+1 WHERE id=?`, [now, rev.id]);
  }
  const latest = (await cfD1Query(cfg, 'SELECT id,slug,status,record_version,view_count FROM quizzes WHERE id=?', [quizId])).results[0];
  return {environment: envName, removed: latest, deleted_revisions: revs.map(r => r.id)};
}

async function main(argv = process.argv.slice(2)) {
  const {values} = parseArgs({
    args: argv,
    options: {
      html: {type: 'string'},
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
    console.log('Usage:\n  node scripts/publish-quiz.mjs --dry-run --html QUIZ.html --course CODE --slug SLUG --title TITLE [--scope TEXT] [--semester TERM] [--version v1]\n  node scripts/publish-quiz.mjs --upload --origin https://moderation.rootamman.com --execute [--publish] ...\n  node scripts/publish-quiz.mjs --direct --env staging|production --execute [--publish] ...\n  node scripts/publish-quiz.mjs --direct --env staging|production --remove QUIZ_UUID --reason TEXT --execute');
    return;
  }
  if (values['dry-run'] && values.execute) throw new Error('Choose either --dry-run or --execute.');
  if (values.upload && values.direct) throw new Error('Choose either --upload or --direct.');
  if (values.remove) {
    if (!values.direct || !values.execute) throw new Error('--remove requires --direct --env <staging|production> --execute.');
    console.log(JSON.stringify(await runDirectRemove({envName: values.env, quizId: values.remove, reason: values.reason, actor: values.actor}), null, 2));
    return;
  }
  const allowMetadataOnly = Boolean(values.upload && values.execute && !values['dry-run']);
  const pkg = await inspectQuizPackage({
    htmlPath: values.html, course: values.course, slug: values.slug,
    title: values.title, scope: values.scope, semester: values.semester, version: values.version,
    allowMetadataOnly,
  });
  if (!values.execute || values['dry-run']) {
    console.log(JSON.stringify({
      dry_run: true,
      metadata: pkg.metadata,
      html: {
        size: pkg.html.size,
        sha256: pkg.html.sha256,
        item_count: pkg.html.item_count,
        total_marks: pkg.html.total_marks,
        duration_minutes: pkg.html.duration_minutes,
      },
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
