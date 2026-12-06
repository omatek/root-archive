import {WorkerHttpError, parseMultipartWithByteLimit} from './shared';
import {exactOrigin} from './moderation-auth';
import {
  MAX_GUIDE_HTML_BYTES, MAX_GUIDE_PDF_BYTES, SHA256_BASE64,
  validateSlug, validateStudyGuideHtml, validateStudyGuidePdf, validateVersion,
} from '../shared/study-guide.mjs';
import {
  type ModerationEnv, isKnownCourse, isUuid, uploadDeadlineIso, privateHeaders, fileCsp,
  statement, iso, json, assertId, requireVersion, text, readJSON,
  resolveSiteOrigin, isPrefetchRequest, runPrivateCleanup,
} from './moderation';

export interface StudyGuide {
  id: string; slug: string; course_id: string; title: string; scope: string; semester: string; version: string;
  status: 'draft' | 'published' | 'unpublished' | 'removed'; record_version: number;
  current_revision_id: string | null; published_revision_id: string | null;
  view_count: number; download_count: number; created_at: string; published_at: string | null;
  updated_at: string; published_by: string; reason: string | null; last_operation: string;
}

export interface StudyGuideRevision {
  id: string; guide_id: string; version_label: string; html_object_key: string; html_size: number;
  html_etag: string | null; html_sha256: string; script_sha256: string | null;
  pdf_object_key: string; pdf_size: number; pdf_etag: string | null; pdf_sha256: string;
  status: 'uploading' | 'ready' | 'delete_pending' | 'deleted';
  created_at: string; created_by: string; upload_deadline: string; delete_after: string | null;
  delete_attempts: number; last_delete_error: string | null; deleted_at: string | null;
}

const MAX_GUIDE_BODY = 27 * 1024 * 1024;

function hasUnpublishedChanges(guide: Pick<StudyGuide, 'published_revision_id' | 'current_revision_id'>): boolean {
  return Boolean(guide.published_revision_id && guide.current_revision_id && guide.current_revision_id !== guide.published_revision_id);
}

function validateGuideMetadata(raw: {course_id: unknown; title: unknown; scope?: unknown; semester?: unknown}) {
  const course_id = text(raw.course_id, 'course', 6, 7);
  if (!isKnownCourse(course_id)) throw new WorkerHttpError(400, 'Unknown course.');
  const title = text(raw.title, 'title', 3, 120);
  const scope = text(raw.scope ?? '', 'scope', 0, 60);
  const semester = text(raw.semester ?? '', 'semester', 0, 20);
  if (semester && semester.length < 4) throw new WorkerHttpError(400, 'Semester must have 4–20 characters or be empty.');
  return {course_id, title, scope, semester};
}

async function readValidatedHtmlFile(file: File) {
  if (file.size > MAX_GUIDE_HTML_BYTES) {
    throw new WorkerHttpError(413, 'Study guide HTML exceeds the 2 MiB limit.');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength > MAX_GUIDE_HTML_BYTES) {
    throw new WorkerHttpError(413, 'Study guide HTML exceeds the 2 MiB limit.');
  }
  try {
    const info = await validateStudyGuideHtml(bytes);
    return {bytes, info};
  } catch (err) {
    throw new WorkerHttpError(400, err instanceof Error ? err.message : 'Invalid study guide HTML.');
  }
}

async function readValidatedPdfFile(file: File) {
  if (file.size > MAX_GUIDE_PDF_BYTES) {
    throw new WorkerHttpError(413, 'Study guide PDF exceeds the 24 MiB limit.');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength > MAX_GUIDE_PDF_BYTES) {
    throw new WorkerHttpError(413, 'Study guide PDF exceeds the 24 MiB limit.');
  }
  try {
    const info = await validateStudyGuidePdf(bytes);
    return {bytes, info};
  } catch (err) {
    throw new WorkerHttpError(400, err instanceof Error ? err.message : 'Invalid study guide PDF.');
  }
}

async function recordGuideView(env: ModerationEnv, id: string) {
  try {
    await statement(env, "UPDATE study_guides SET view_count=view_count+1 WHERE id=? AND status='published'", id).run();
  } catch {
    console.error(JSON.stringify({event: 'study_guide_view_count_failed'}));
  }
}

export async function recordGuideDownload(env: ModerationEnv, id: string) {
  try {
    await statement(env, "UPDATE study_guides SET download_count=download_count+1 WHERE id=? AND status='published'", id).run();
  } catch {
    console.error(JSON.stringify({event: 'study_guide_download_count_failed'}));
  }
}

export function studyGuideNotFound() {
  return new Response(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Study guide not found — root/archive</title>
<style>body{margin:0;background:#F7F8F2;color:#262229;font:17px/1.6 'Segoe UI',Arial,sans-serif;padding:48px 24px}main{max-width:560px;margin:0 auto;background:#FFFDF9;border:1px solid #E6E1DA;border-top:4px solid #982F22;padding:28px}h1{margin:0 0 12px;font-size:28px;line-height:1.15}p{margin:0 0 18px;color:#514B50}a{color:#982F22;font-weight:600}</style>
<main>
  <h1>Study guide unavailable.</h1>
  <p>This interactive study guide is not currently published on root/archive.</p>
  <p><a href="/">Return to the course directory</a></p>
</main>
</html>`, {status: 404, headers: privateHeaders({
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Cross-Origin-Opener-Policy': 'same-origin',
  })});
}

function rewriteAnchorTag(tag: string, attrs: Record<string, string>) {
  let result = tag;
  for (const [key, value] of Object.entries(attrs)) {
    const esc = value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    const re = new RegExp(`\\s${key}=(?:"[^"]*"|'[^']*'|[^\\s>]+)`, 'i');
    result = re.test(result) ? result.replace(re, ` ${key}="${esc}"`) : result.replace(/\/?>$/, ` ${key}="${esc}"$&`);
  }
  return result;
}

async function rewriteGuideResponse(rawResponse: Response, publicOrigin: string, guideId: string, courseId: string) {
  if (typeof HTMLRewriter !== 'undefined') {
    return new HTMLRewriter()
      .on('a[data-export-pdf]', {
        element(el) {
          el.setAttribute('href', `${publicOrigin}/download/${guideId}`);
          el.setAttribute('data-hosted-pdf', '1');
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        },
      })
      .on('a[data-guide-home]', {element(el) { el.setAttribute('href', '/'); }})
      .on('a[data-guide-course]', {element(el) { el.setAttribute('href', `/?course=${courseId}`); }})
      .on('a[data-guide-about]', {element(el) { el.setAttribute('href', '/?view=about'); }})
      .transform(rawResponse);
  }
  const html = await rawResponse.text();
  const rewritten = html.replace(/<a\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, tag => {
    if (/\bdata-export-pdf\b/i.test(tag)) {
      return rewriteAnchorTag(tag, {href: `${publicOrigin}/download/${guideId}`, 'data-hosted-pdf': '1', target: '_blank', rel: 'noopener noreferrer'});
    }
    if (/\bdata-guide-home\b/i.test(tag)) return rewriteAnchorTag(tag, {href: '/'});
    if (/\bdata-guide-course\b/i.test(tag)) return rewriteAnchorTag(tag, {href: `/?course=${courseId}`});
    if (/\bdata-guide-about\b/i.test(tag)) return rewriteAnchorTag(tag, {href: '/?view=about'});
    return tag;
  });
  return new Response(rewritten, {status: rawResponse.status, headers: rawResponse.headers});
}

export async function serveStudyGuide(request: Request, env: ModerationEnv, slug: string, ctx: ExecutionContext, siteOrigin: string, publicOrigin: string) {
  const validSlug = validateSlug(slug);
  if (!validSlug) return studyGuideNotFound();
  const live = await statement(env, `SELECT g.id,g.slug,g.course_id,g.published_revision_id,
      r.html_object_key,r.html_size,r.html_etag,r.script_sha256
    FROM study_guides g JOIN study_guide_revisions r ON r.id=g.published_revision_id
    WHERE g.slug=? AND g.status='published' AND r.status='ready'`, validSlug)
    .first<Pick<StudyGuide, 'id' | 'slug' | 'course_id' | 'published_revision_id'> &
      Pick<StudyGuideRevision, 'html_object_key' | 'html_size' | 'html_etag' | 'script_sha256'>>();
  if (!live || (live.script_sha256 && !SHA256_BASE64.test(live.script_sha256))) return studyGuideNotFound();
  const object = request.method === 'HEAD' ? await env.PRIVATE_FILES.head(live.html_object_key) : await env.PRIVATE_FILES.get(live.html_object_key);
  if (!object || object.size !== live.html_size || object.etag !== live.html_etag) return studyGuideNotFound();
  const stillLive = await statement(env, "SELECT id FROM study_guides WHERE id=? AND status='published' AND published_revision_id=?", live.id, live.published_revision_id).first();
  if (!stillLive) return studyGuideNotFound();
  const scriptSrc = live.script_sha256 ? `'sha256-${live.script_sha256}'` : "'none'";
  const csp = `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src ${scriptSrc}; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`;
  const headers = privateHeaders({
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': csp,
    'Cross-Origin-Opener-Policy': 'same-origin',
  });
  if (request.method === 'HEAD') return new Response(null, {status: 200, headers});
  const rawResponse = new Response((object as R2ObjectBody).body, {status: 200, headers});
  const response = await rewriteGuideResponse(rawResponse, publicOrigin, live.id, live.course_id);
  if (!isPrefetchRequest(request) && siteOrigin) ctx.waitUntil(recordGuideView(env, live.id));
  return response;
}

function guidePublicUrls(guide: StudyGuide, env: ModerationEnv) {
  const siteOrigin = resolveSiteOrigin(env);
  return {
    public_guide_url: guide.status === 'published' && siteOrigin ? `${siteOrigin}/guides/${guide.slug}` : null,
    public_pdf_url: guide.status === 'published' ? `${exactOrigin(env.PUBLIC_API_ORIGIN)}/download/${guide.id}` : null,
  };
}

async function getStudyGuide(env: ModerationEnv, id: string) {
  assertId(id);
  const guide = await statement(env, 'SELECT * FROM study_guides WHERE id=?', id).first<StudyGuide>();
  if (!guide) throw new WorkerHttpError(404, 'Study guide not found.');
  return guide;
}

export async function guideDetail(env: ModerationEnv, id: string) {
  const guide = await getStudyGuide(env, id);
  const revisions = await statement(env, 'SELECT * FROM study_guide_revisions WHERE guide_id=? ORDER BY created_at,id', id).all<StudyGuideRevision>();
  const audit = await statement(env, 'SELECT action,actor,created_at,reason FROM study_guide_audit WHERE guide_id=? ORDER BY id DESC LIMIT 100', id).all();
  const {last_operation: _operation, ...guideRecord} = guide;
  return {
    guide: guideRecord,
    ...guidePublicUrls(guide, env),
    has_unpublished_changes: hasUnpublishedChanges(guide),
    revisions: revisions.results.map(r => ({
      id: r.id, version_label: r.version_label, html_size: r.html_size, html_sha256: r.html_sha256, script_sha256: r.script_sha256,
      pdf_size: r.pdf_size, pdf_sha256: r.pdf_sha256, status: r.status, created_at: r.created_at, created_by: r.created_by,
      delete_attempts: r.delete_attempts, last_delete_error: r.last_delete_error,
    })),
    audit: audit.results,
  };
}

function guideAuditStatement(env: ModerationEnv, id: string, operation: string, action: string, actor: string, now: string, reason: string | null = null) {
  return statement(env, `INSERT INTO study_guide_audit(guide_id,action,actor,created_at,reason,operation_id)
    SELECT id,?,?,?,?,? FROM study_guides WHERE id=? AND last_operation=?`, action, actor, now, reason, operation, id, operation);
}

async function guideMutation(env: ModerationEnv, statements: D1PreparedStatement[]) {
  // Primary-key updates on study_guides also fire catalog_study_guide_update,
  // which updates catalog_state and can report meta.changes > 1 in D1/Miniflare.
  const results = await env.DB.batch(statements);
  if (!results[0].meta.changes || results[0].meta.changes < 1) {
    throw new WorkerHttpError(409, 'This study guide changed. Reload before deciding.');
  }
}

export async function listStudyGuides(url: URL, env: ModerationEnv) {
  const status = url.searchParams.get('status') ?? '';
  if (status && !['draft', 'published', 'unpublished', 'removed'].includes(status)) {
    throw new WorkerHttpError(400, 'Unknown study guide status.');
  }
  const search = text(url.searchParams.get('search') ?? '', 'search', 0, 120);
  const rows = await statement(env, `SELECT id,slug,course_id,title,scope,semester,version,status,record_version,
      current_revision_id,published_revision_id,view_count,download_count,created_at,published_at,updated_at,published_by,reason
    FROM study_guides
    WHERE (?='' OR status=?)
      AND (?='' OR instr(lower(title),lower(?))>0 OR instr(lower(slug),lower(?))>0 OR instr(lower(course_id),lower(?))>0)
    ORDER BY updated_at DESC, id`,
    status, status, search, search, search, search).all<StudyGuide>();
  return json({
    study_guides: rows.results.map(g => ({...g, ...guidePublicUrls(g, env), has_unpublished_changes: hasUnpublishedChanges(g)})),
  });
}

export async function adminStudyGuideFile(request: Request, env: ModerationEnv, id: string, revisionId: string, artifact: string | null) {
  assertId(revisionId);
  if (artifact !== 'html' && artifact !== 'pdf') throw new WorkerHttpError(400, 'Specify artifact=html or artifact=pdf.');
  const guide = await getStudyGuide(env, id);
  if (guide.status === 'removed') throw new WorkerHttpError(404, 'File is unavailable.');
  const rev = await statement(env, "SELECT * FROM study_guide_revisions WHERE id=? AND guide_id=? AND status='ready'", revisionId, id).first<StudyGuideRevision>();
  if (!rev) throw new WorkerHttpError(404, 'File is unavailable.');
  const key = artifact === 'html' ? rev.html_object_key : rev.pdf_object_key;
  const expectedSize = artifact === 'html' ? rev.html_size : rev.pdf_size;
  const expectedEtag = artifact === 'html' ? rev.html_etag : rev.pdf_etag;
  const object = request.method === 'HEAD' ? await env.PRIVATE_FILES.head(key) : await env.PRIVATE_FILES.get(key);
  if (!object || object.size !== expectedSize || object.etag !== expectedEtag) throw new WorkerHttpError(404, 'File is unavailable.');
  return new Response(request.method === 'HEAD' ? null : (object as R2ObjectBody).body, {headers: privateHeaders({
    'Content-Type': artifact === 'html' ? 'text/html; charset=utf-8' : 'application/pdf',
    'Content-Length': String(expectedSize),
    'Content-Disposition': `attachment; filename="guide-${guide.slug}-${rev.version_label}.${artifact}"`,
    'Content-Security-Policy': fileCsp(),
    'Cross-Origin-Resource-Policy': 'same-origin',
  })});
}

export async function uploadStudyGuide(request: Request, env: ModerationEnv, actor: string) {
  const form = await parseMultipartWithByteLimit(request, MAX_GUIDE_BODY);
  const allowedFields = new Set(['course_id', 'slug', 'title', 'scope', 'semester', 'version', 'html', 'pdf', 'create_only', 'record_version']);
  for (const [key] of form) {
    if (!allowedFields.has(key) || form.getAll(key).length !== 1) throw new WorkerHttpError(400, 'Unexpected or repeated study guide field.');
  }
  for (const reqField of ['course_id', 'slug', 'title', 'version', 'html', 'pdf']) {
    if (!form.has(reqField)) throw new WorkerHttpError(400, `Missing ${reqField}.`);
  }
  const rawCreateOnly = form.get('create_only');
  if (rawCreateOnly !== null && rawCreateOnly !== 'true' && rawCreateOnly !== 'false') {
    throw new WorkerHttpError(400, 'Invalid create_only flag.');
  }
  const createOnly = rawCreateOnly === 'true';
  const rawRecordVersion = form.get('record_version');
  const requestedRecordVersion = rawRecordVersion !== null && rawRecordVersion !== ''
    ? requireVersion(rawRecordVersion)
    : null;

  const meta = validateGuideMetadata({
    course_id: form.get('course_id'),
    title: form.get('title'),
    scope: form.get('scope'),
    semester: form.get('semester'),
  });
  const slug = validateSlug(form.get('slug'));
  if (!slug) throw new WorkerHttpError(400, 'Invalid slug. Use 3–80 lowercase letters, numbers, or hyphens.');
  const version = validateVersion(form.get('version'));
  if (!version) throw new WorkerHttpError(400, 'Invalid version. Use e.g. v1 or v1.2.');
  const htmlFile = form.get('html'), pdfFile = form.get('pdf');
  if (!(htmlFile instanceof File) || !(pdfFile instanceof File)) {
    throw new WorkerHttpError(400, 'Both HTML and PDF files are required.');
  }
  const [htmlData, pdfData] = await Promise.all([
    readValidatedHtmlFile(htmlFile),
    readValidatedPdfFile(pdfFile),
  ]);

  const existing = await statement(env, 'SELECT * FROM study_guides WHERE slug=?', slug).first<StudyGuide>();
  if (existing) {
    if (createOnly) throw new WorkerHttpError(409, 'A study guide with this slug already exists.');
    if (existing.status === 'removed') throw new WorkerHttpError(409, 'This study guide slug has been permanently removed.');
    if (requestedRecordVersion !== null && requestedRecordVersion !== existing.record_version) {
      throw new WorkerHttpError(409, 'This study guide changed. Reload before uploading.');
    }
  } else if (requestedRecordVersion !== null) {
    throw new WorkerHttpError(409, 'Study guide not found for the specified record version.');
  }

  const expectedRecordVersion = existing ? existing.record_version : 1;
  const guideId = existing ? existing.id : crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const intent = `intent:${revisionId}:${crypto.randomUUID()}`;
  const operation = `upload:${revisionId}:${crypto.randomUUID()}`;
  const now = iso();
  const deadline = uploadDeadlineIso();
  const htmlKey = `private/v1/guides/${guideId}/${revisionId}/guide.html`;
  const pdfKey = `private/v1/guides/${guideId}/${revisionId}/guide.pdf`;

  const revisionInsert = statement(env, `INSERT INTO study_guide_revisions(id,guide_id,version_label,html_object_key,html_size,html_sha256,
      script_sha256,pdf_object_key,pdf_size,pdf_sha256,status,created_at,created_by,upload_deadline)
    SELECT ?,?,?,?,?,?,?,?,?,?,'uploading',?,?,? FROM study_guides WHERE id=? AND last_operation=?`,
    revisionId, guideId, version, htmlKey, htmlData.info.byteLength, htmlData.info.htmlSha256, htmlData.info.scriptSha256,
    pdfKey, pdfData.info.byteLength, pdfData.info.pdfSha256, now, actor, deadline, guideId, intent);

  if (existing) {
    await guideMutation(env, [
      statement(env, `UPDATE study_guides SET last_operation=?
        WHERE id=? AND record_version=? AND status IN ('draft','published','unpublished')`,
        intent, guideId, expectedRecordVersion),
      revisionInsert,
    ]);
  } else {
    try {
      await env.DB.batch([
        statement(env, `INSERT INTO study_guides(id,slug,course_id,title,scope,semester,version,status,created_at,updated_at,published_by,last_operation)
          VALUES(?,?,?,?,?,?,?,'draft',?,?,?,?)`,
          guideId, slug, meta.course_id, meta.title, meta.scope, meta.semester, version, now, now, actor, intent),
        revisionInsert,
      ]);
    } catch (err) {
      if (/UNIQUE constraint failed/i.test(String(err)) || await statement(env, 'SELECT id FROM study_guides WHERE slug=?', slug).first()) {
        throw new WorkerHttpError(409, 'A study guide with this slug already exists.');
      }
      throw err;
    }
  }

  try {
    const [htmlObj, pdfObj] = await Promise.all([
      env.PRIVATE_FILES.put(htmlKey, htmlData.bytes, {onlyIf: {etagDoesNotMatch: '*'}, httpMetadata: {contentType: 'text/html; charset=utf-8'}}),
      env.PRIVATE_FILES.put(pdfKey, pdfData.bytes, {onlyIf: {etagDoesNotMatch: '*'}, httpMetadata: {contentType: 'application/pdf'}}),
    ]);
    if (!htmlObj || htmlObj.size !== htmlData.info.byteLength || !pdfObj || pdfObj.size !== pdfData.info.byteLength) {
      throw new Error('incomplete_guide_upload');
    }
    const finalizeNow = iso();
    await guideMutation(env, [
      statement(env, `UPDATE study_guides SET course_id=?,title=?,scope=?,semester=?,
          version=CASE WHEN status='draft' THEN ? ELSE version END,current_revision_id=?,
          record_version=record_version+1,updated_at=?,last_operation=?
        WHERE id=? AND record_version=? AND last_operation=? AND status IN ('draft','published','unpublished')
        AND EXISTS(SELECT 1 FROM study_guide_revisions WHERE id=? AND status='uploading')`,
        meta.course_id, meta.title, meta.scope, meta.semester, version, revisionId, finalizeNow, operation,
        guideId, expectedRecordVersion, intent, revisionId),
      statement(env, `UPDATE study_guide_revisions SET status='ready',html_etag=?,pdf_etag=?
        WHERE id=? AND status='uploading'
        AND EXISTS(SELECT 1 FROM study_guides WHERE id=? AND last_operation=?)`,
        htmlObj.etag, pdfObj.etag, revisionId, guideId, operation),
      statement(env, `UPDATE study_guide_revisions SET status='delete_pending',delete_after=?
        WHERE guide_id=? AND id<>? AND id<>COALESCE((SELECT published_revision_id FROM study_guides WHERE id=?), '')
        AND status='ready' AND EXISTS(SELECT 1 FROM study_guides WHERE id=? AND last_operation=?)`,
        finalizeNow, guideId, revisionId, guideId, guideId, operation),
      guideAuditStatement(env, guideId, operation, 'guide_uploaded', actor, finalizeNow),
    ]);
  } catch (error) {
    const abandonOp = `abandon:${revisionId}:${crypto.randomUUID()}`, abandonNow = iso();
    await env.DB.batch([
      statement(env, `UPDATE study_guide_revisions SET status='delete_pending',delete_after=?
        WHERE id=? AND status IN ('uploading','delete_pending')`,
        abandonNow, revisionId),
      statement(env, `UPDATE study_guides SET last_operation=? WHERE id=? AND last_operation=?`,
        abandonOp, guideId, intent),
      guideAuditStatement(env, guideId, abandonOp, 'guide_upload_abandoned', actor, abandonNow, 'Upload not completed'),
    ]).catch(() => console.error(JSON.stringify({event: 'guide_upload_recovery_needed', guide_id: guideId})));
    await runPrivateCleanup(env, 2).catch(() => console.error(JSON.stringify({event: 'private_cleanup_deferred'})));
    if (error instanceof WorkerHttpError && error.status === 409) throw error;
    throw new WorkerHttpError(502, 'The study guide upload could not be confirmed.');
  }
  await runPrivateCleanup(env, 2).catch(() => console.error(JSON.stringify({event: 'private_cleanup_deferred'})));
  return json(await guideDetail(env, guideId), 201);
}

export async function updateStudyGuideMetadata(request: Request, env: ModerationEnv, actor: string, id: string) {
  const body = await readJSON(request);
  const allowedKeys = new Set(['record_version', 'course_id', 'title', 'scope', 'semester']);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      throw new WorkerHttpError(400, key === 'slug' ? 'Study guide slug cannot be changed after creation.' : 'Unexpected metadata field.');
    }
  }
  const recordVersion = requireVersion(body.record_version);
  const meta = validateGuideMetadata({
    course_id: body.course_id,
    title: body.title,
    scope: body.scope,
    semester: body.semester,
  });
  const current = await getStudyGuide(env, id);
  if (current.status === 'removed') throw new WorkerHttpError(409, 'This study guide has been permanently removed.');
  if (recordVersion !== current.record_version) throw new WorkerHttpError(409, 'This study guide changed. Reload before editing.');

  const operation = `metadata:${crypto.randomUUID()}`;
  const now = iso();
  await guideMutation(env, [
    statement(env, `UPDATE study_guides SET course_id=?,title=?,scope=?,semester=?,
        record_version=record_version+1,updated_at=?,last_operation=?
      WHERE id=? AND record_version=? AND status IN ('draft','published','unpublished')`,
      meta.course_id, meta.title, meta.scope, meta.semester, now, operation, id, recordVersion),
    guideAuditStatement(env, id, operation, 'guide_updated', actor, now, 'Metadata updated'),
  ]);
  return json(await guideDetail(env, id));
}

export async function uploadStudyGuideRevision(request: Request, env: ModerationEnv, actor: string, id: string) {
  const current = await getStudyGuide(env, id);
  if (current.status === 'removed') throw new WorkerHttpError(409, 'This study guide has been permanently removed.');

  const form = await parseMultipartWithByteLimit(request, MAX_GUIDE_BODY);
  const allowedFields = new Set(['record_version', 'version', 'html', 'pdf']);
  for (const [key] of form) {
    if (!allowedFields.has(key) || form.getAll(key).length !== 1) {
      throw new WorkerHttpError(400, 'Unexpected or repeated revision field.');
    }
  }
  const recordVersion = requireVersion(form.get('record_version'));
  const version = validateVersion(form.get('version'));
  if (!version) throw new WorkerHttpError(400, 'Invalid version. Use e.g. v1 or v1.2.');

  const hasHtml = form.has('html');
  const hasPdf = form.has('pdf');
  if (!hasHtml && !hasPdf) {
    throw new WorkerHttpError(400, 'Provide an HTML file, a PDF file, or both.');
  }
  const rawHtml = form.get('html');
  const rawPdf = form.get('pdf');
  if (hasHtml && !(rawHtml instanceof File)) throw new WorkerHttpError(400, 'Invalid HTML file.');
  if (hasPdf && !(rawPdf instanceof File)) throw new WorkerHttpError(400, 'Invalid PDF file.');

  let htmlData = rawHtml instanceof File ? await readValidatedHtmlFile(rawHtml) : null;
  let pdfData = rawPdf instanceof File ? await readValidatedPdfFile(rawPdf) : null;

  if (recordVersion !== current.record_version) {
    throw new WorkerHttpError(409, 'This study guide changed. Reload before uploading.');
  }

  if (!htmlData || !pdfData) {
    const baseRevId = current.current_revision_id ?? current.published_revision_id;
    if (!baseRevId) throw new WorkerHttpError(400, 'Both HTML and PDF files are required when no ready revision exists.');
    const baseRev = await statement(env, "SELECT * FROM study_guide_revisions WHERE id=? AND guide_id=? AND status='ready'", baseRevId, id)
      .first<StudyGuideRevision>();
    if (!baseRev) throw new WorkerHttpError(409, 'Current study guide revision is not ready.');

    if (!htmlData) {
      const obj = await env.PRIVATE_FILES.get(baseRev.html_object_key);
      if (!obj || obj.size !== baseRev.html_size || obj.etag !== baseRev.html_etag) {
        throw new WorkerHttpError(409, 'Existing HTML artifact is missing or incomplete.');
      }
      const bytes = new Uint8Array(await obj.arrayBuffer());
      if (bytes.byteLength !== baseRev.html_size) {
        throw new WorkerHttpError(409, 'Existing HTML artifact size mismatch.');
      }
      const info = await validateStudyGuideHtml(bytes);
      if (info.htmlSha256 !== baseRev.html_sha256) {
        throw new WorkerHttpError(409, 'Existing HTML artifact integrity check failed.');
      }
      htmlData = {bytes, info};
    }

    if (!pdfData) {
      const obj = await env.PRIVATE_FILES.get(baseRev.pdf_object_key);
      if (!obj || obj.size !== baseRev.pdf_size || obj.etag !== baseRev.pdf_etag) {
        throw new WorkerHttpError(409, 'Existing PDF artifact is missing or incomplete.');
      }
      const bytes = new Uint8Array(await obj.arrayBuffer());
      if (bytes.byteLength !== baseRev.pdf_size) {
        throw new WorkerHttpError(409, 'Existing PDF artifact size mismatch.');
      }
      const info = await validateStudyGuidePdf(bytes);
      if (info.pdfSha256 !== baseRev.pdf_sha256) {
        throw new WorkerHttpError(409, 'Existing PDF artifact integrity check failed.');
      }
      pdfData = {bytes, info};
    }
  }

  const revisionId = crypto.randomUUID();
  const intent = `intent:${revisionId}:${crypto.randomUUID()}`;
  const operation = `upload:${revisionId}:${crypto.randomUUID()}`;
  const now = iso();
  const deadline = uploadDeadlineIso();
  const htmlKey = `private/v1/guides/${id}/${revisionId}/guide.html`;
  const pdfKey = `private/v1/guides/${id}/${revisionId}/guide.pdf`;

  await guideMutation(env, [
    statement(env, `UPDATE study_guides SET last_operation=?
      WHERE id=? AND record_version=? AND status IN ('draft','published','unpublished')`,
      intent, id, recordVersion),
    statement(env, `INSERT INTO study_guide_revisions(id,guide_id,version_label,html_object_key,html_size,html_sha256,
        script_sha256,pdf_object_key,pdf_size,pdf_sha256,status,created_at,created_by,upload_deadline)
      SELECT ?,?,?,?,?,?,?,?,?,?,'uploading',?,?,? FROM study_guides WHERE id=? AND last_operation=?`,
      revisionId, id, version, htmlKey, htmlData.info.byteLength, htmlData.info.htmlSha256, htmlData.info.scriptSha256,
      pdfKey, pdfData.info.byteLength, pdfData.info.pdfSha256, now, actor, deadline, id, intent),
  ]);

  try {
    const [htmlObj, pdfObj] = await Promise.all([
      env.PRIVATE_FILES.put(htmlKey, htmlData.bytes, {onlyIf: {etagDoesNotMatch: '*'}, httpMetadata: {contentType: 'text/html; charset=utf-8'}}),
      env.PRIVATE_FILES.put(pdfKey, pdfData.bytes, {onlyIf: {etagDoesNotMatch: '*'}, httpMetadata: {contentType: 'application/pdf'}}),
    ]);
    if (!htmlObj || htmlObj.size !== htmlData.info.byteLength || !pdfObj || pdfObj.size !== pdfData.info.byteLength) {
      throw new Error('incomplete_guide_upload');
    }
    const finalizeNow = iso();
    await guideMutation(env, [
      statement(env, `UPDATE study_guides SET version=CASE WHEN status='draft' THEN ? ELSE version END,
          current_revision_id=?,record_version=record_version+1,updated_at=?,last_operation=?
        WHERE id=? AND record_version=? AND last_operation=? AND status IN ('draft','published','unpublished')
        AND EXISTS(SELECT 1 FROM study_guide_revisions WHERE id=? AND status='uploading')`,
        version, revisionId, finalizeNow, operation, id, recordVersion, intent, revisionId),
      statement(env, `UPDATE study_guide_revisions SET status='ready',html_etag=?,pdf_etag=?
        WHERE id=? AND status='uploading'
        AND EXISTS(SELECT 1 FROM study_guides WHERE id=? AND last_operation=?)`,
        htmlObj.etag, pdfObj.etag, revisionId, id, operation),
      statement(env, `UPDATE study_guide_revisions SET status='delete_pending',delete_after=?
        WHERE guide_id=? AND id<>? AND id<>COALESCE((SELECT published_revision_id FROM study_guides WHERE id=?), '')
        AND status='ready' AND EXISTS(SELECT 1 FROM study_guides WHERE id=? AND last_operation=?)`,
        finalizeNow, id, revisionId, id, id, operation),
      guideAuditStatement(env, id, operation, 'guide_uploaded', actor, finalizeNow),
    ]);
  } catch (error) {
    const abandonOp = `abandon:${revisionId}:${crypto.randomUUID()}`, abandonNow = iso();
    await env.DB.batch([
      statement(env, `UPDATE study_guide_revisions SET status='delete_pending',delete_after=?
        WHERE id=? AND status IN ('uploading','delete_pending')`,
        abandonNow, revisionId),
      statement(env, `UPDATE study_guides SET last_operation=? WHERE id=? AND last_operation=?`,
        abandonOp, id, intent),
      guideAuditStatement(env, id, abandonOp, 'guide_upload_abandoned', actor, abandonNow, 'Upload not completed'),
    ]).catch(() => console.error(JSON.stringify({event: 'guide_upload_recovery_needed', guide_id: id})));
    await runPrivateCleanup(env, 2).catch(() => console.error(JSON.stringify({event: 'private_cleanup_deferred'})));
    if (error instanceof WorkerHttpError && error.status === 409) throw error;
    throw new WorkerHttpError(502, 'The study guide upload could not be confirmed.');
  }
  await runPrivateCleanup(env, 2).catch(() => console.error(JSON.stringify({event: 'private_cleanup_deferred'})));
  return json(await guideDetail(env, id));
}

export async function studyGuideAction(request: Request, env: ModerationEnv, actor: string, id: string, action: string) {
  const body = await readJSON(request), recordVersion = requireVersion(body.record_version), current = await getStudyGuide(env, id);
  const requestedRevisionId = typeof body.revision_id === 'string' && isUuid(body.revision_id) ? body.revision_id : null;
  if (
    action === 'publish' &&
    current.status === 'published' &&
    current.record_version === recordVersion + 1 &&
    requestedRevisionId !== null &&
    current.published_revision_id === requestedRevisionId &&
    current.current_revision_id === requestedRevisionId &&
    current.last_operation.startsWith(`publish:${requestedRevisionId}:`)
  ) {
    const priorPublish = await statement(
      env,
      `SELECT id FROM study_guide_audit
       WHERE guide_id=? AND operation_id=? AND action IN ('guide_published','guide_updated')`,
      id, current.last_operation,
    ).first();
    if (priorPublish) return json(await guideDetail(env, id));
  }

  if (recordVersion !== current.record_version) throw new WorkerHttpError(409, 'This study guide changed. Reload before deciding.');
  if (current.status === 'removed') throw new WorkerHttpError(409, 'This study guide has been permanently removed.');
  const now = iso();

  if (action === 'publish') {
    const revisionId = requestedRevisionId ?? current.current_revision_id;
    if (!revisionId || revisionId !== current.current_revision_id) {
      throw new WorkerHttpError(400, 'Select the current candidate revision before publishing.');
    }
    const rev = await statement(env, "SELECT * FROM study_guide_revisions WHERE id=? AND guide_id=? AND status='ready'", revisionId, id).first<StudyGuideRevision>();
    if (!rev) throw new WorkerHttpError(409, 'The candidate study guide revision is not ready.');
    const [htmlObj, pdfObj] = await Promise.all([env.PRIVATE_FILES.head(rev.html_object_key), env.PRIVATE_FILES.head(rev.pdf_object_key)]);
    if (!htmlObj || htmlObj.size !== rev.html_size || htmlObj.etag !== rev.html_etag ||
        !pdfObj || pdfObj.size !== rev.pdf_size || pdfObj.etag !== rev.pdf_etag) {
      throw new WorkerHttpError(409, 'The candidate study guide files are missing or incomplete.');
    }
    const operation = `publish:${revisionId}:${crypto.randomUUID()}`;
    const isUpdate = current.status === 'published' || current.published_revision_id !== null;
    await guideMutation(env, [
      statement(env, `UPDATE study_guides SET status='published',version=?,published_revision_id=?,record_version=record_version+1,
          published_at=COALESCE(published_at,?),updated_at=?,published_by=?,reason=NULL,last_operation=?
        WHERE id=? AND record_version=? AND current_revision_id=? AND status IN ('draft','published','unpublished')
        AND EXISTS(SELECT 1 FROM study_guide_revisions WHERE id=? AND status='ready')`,
        rev.version_label, revisionId, now, now, actor, operation, id, recordVersion, revisionId, revisionId),
      statement(env, `UPDATE study_guide_revisions SET status='delete_pending',delete_after=CASE WHEN status='uploading' THEN upload_deadline ELSE ? END
        WHERE guide_id=? AND id<>? AND status IN ('ready','uploading') AND EXISTS(SELECT 1 FROM study_guides WHERE id=? AND last_operation=?)`,
        now, id, revisionId, id, operation),
      guideAuditStatement(env, id, operation, isUpdate ? 'guide_updated' : 'guide_published', actor, now),
    ]);
  } else if (action === 'unpublish') {
    if (current.status !== 'published') throw new WorkerHttpError(409, 'Only published study guides can be unpublished.');
    const reason = text(body.reason, 'reason', 3, 300);
    const operation = `unpublish:${crypto.randomUUID()}`;
    await guideMutation(env, [
      statement(env, `UPDATE study_guides SET status='unpublished',record_version=record_version+1,updated_at=?,reason=?,last_operation=?
        WHERE id=? AND record_version=? AND status='published'`, now, reason, operation, id, recordVersion),
      guideAuditStatement(env, id, operation, 'guide_unpublished', actor, now, reason),
    ]);
  } else if (action === 'remove') {
    const reason = text(body.reason, 'reason', 3, 300);
    const operation = `remove:${crypto.randomUUID()}`;
    await guideMutation(env, [
      statement(env, `UPDATE study_guides SET status='removed',title='Removed material',scope='',semester='',
          current_revision_id=NULL,published_revision_id=NULL,record_version=record_version+1,updated_at=?,reason=?,last_operation=?
        WHERE id=? AND record_version=? AND status<>'removed'`, now, reason, operation, id, recordVersion),
      statement(env, `UPDATE study_guide_revisions SET status='delete_pending',delete_after=CASE WHEN status='uploading' THEN upload_deadline ELSE ? END
        WHERE guide_id=? AND status<>'deleted' AND EXISTS(SELECT 1 FROM study_guides WHERE id=? AND last_operation=?)`,
        now, id, id, operation),
      guideAuditStatement(env, id, operation, 'guide_removed', actor, now, reason),
    ]);
  } else {
    throw new WorkerHttpError(404, 'Unknown study guide action.');
  }
  if (['publish', 'remove'].includes(action)) await runPrivateCleanup(env).catch(() => console.error(JSON.stringify({event: 'private_cleanup_deferred'})));
  return json(await guideDetail(env, id));
}
