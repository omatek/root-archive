import {WorkerHttpError, parseMultipartWithByteLimit} from './shared';
import {
  MAX_QUIZ_HTML_BYTES, validateQuizHtml, validateSlug, validateVersion,
} from '../shared/quiz.mjs';
import {
  type ModerationEnv, isKnownCourse, isUuid, uploadDeadlineIso, privateHeaders, fileCsp,
  statement, iso, json, assertId, requireVersion, text, readJSON,
  resolveSiteOrigin, isPrefetchRequest, runPrivateCleanup,
} from './moderation';

export interface Quiz {
  id: string; slug: string; course_id: string; title: string; scope: string; semester: string; version: string;
  item_count: number; total_marks: number; duration_minutes: number;
  status: 'draft' | 'published' | 'unpublished' | 'removed'; record_version: number;
  current_revision_id: string | null; published_revision_id: string | null;
  view_count: number; created_at: string; published_at: string | null;
  updated_at: string; published_by: string; reason: string | null; last_operation: string;
}

export interface QuizRevision {
  id: string; quiz_id: string; version_label: string; html_object_key: string; html_size: number;
  html_etag: string | null; html_sha256: string;
  item_count: number; total_marks: number; duration_minutes: number;
  status: 'uploading' | 'ready' | 'delete_pending' | 'deleted';
  created_at: string; created_by: string; upload_deadline: string; delete_after: string | null;
  delete_attempts: number; last_delete_error: string | null; deleted_at: string | null;
}

const MAX_QUIZ_BODY = 3 * 1024 * 1024;
export const QUIZ_CSP = "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

function hasUnpublishedChanges(quiz: Pick<Quiz, 'published_revision_id' | 'current_revision_id'>): boolean {
  return Boolean(quiz.published_revision_id && quiz.current_revision_id && quiz.current_revision_id !== quiz.published_revision_id);
}

function validateQuizMetadata(raw: {course_id: unknown; title: unknown; scope?: unknown; semester?: unknown}) {
  const course_id = text(raw.course_id, 'course', 6, 7);
  if (!isKnownCourse(course_id)) throw new WorkerHttpError(400, 'Unknown course.');
  const title = text(raw.title, 'title', 3, 120);
  const scope = text(raw.scope ?? '', 'scope', 0, 60);
  const semester = text(raw.semester ?? '', 'semester', 0, 20);
  if (semester && semester.length < 4) throw new WorkerHttpError(400, 'Semester must have 4–20 characters or be empty.');
  return {course_id, title, scope, semester};
}

async function readValidatedQuizHtmlFile(file: File, expectedCourseId?: string) {
  if (file.size > MAX_QUIZ_HTML_BYTES) {
    throw new WorkerHttpError(413, 'Quiz HTML exceeds the 2 MiB limit.');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength > MAX_QUIZ_HTML_BYTES) {
    throw new WorkerHttpError(413, 'Quiz HTML exceeds the 2 MiB limit.');
  }
  let info;
  try {
    info = await validateQuizHtml(bytes);
  } catch (err) {
    throw new WorkerHttpError(400, err instanceof Error ? err.message : 'Invalid quiz HTML.');
  }
  if (expectedCourseId && info.data.meta.courseId.trim() !== expectedCourseId) {
    throw new WorkerHttpError(400, 'Quiz HTML meta.courseId must match the selected course.');
  }
  return {bytes, info};
}

async function recordQuizView(env: ModerationEnv, id: string) {
  try {
    await statement(env, "UPDATE quizzes SET view_count=view_count+1 WHERE id=? AND status='published'", id).run();
  } catch {
    console.error(JSON.stringify({event: 'quiz_view_count_failed'}));
  }
}

export function quizNotFound() {
  return new Response(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Quiz not found — root/archive</title>
<style>body{margin:0;background:#F7F8F2;color:#262229;font:17px/1.6 'Segoe UI',Arial,sans-serif;padding:48px 24px}main{max-width:560px;margin:0 auto;background:#FFFDF9;border:1px solid #E6E1DA;border-top:4px solid #982F22;padding:28px}h1{margin:0 0 12px;font-size:28px;line-height:1.15}p{margin:0 0 18px;color:#514B50}a{color:#982F22;font-weight:600}</style>
<main>
  <h1>Quiz unavailable.</h1>
  <p>This interactive quiz is not currently published on root/archive.</p>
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

async function rewriteQuizResponse(rawResponse: Response, courseId: string) {
  if (typeof HTMLRewriter !== 'undefined') {
    return new HTMLRewriter()
      .on('a[data-quiz-home]', {element(el) { el.setAttribute('href', '/'); }})
      .on('a[data-quiz-course]', {element(el) { el.setAttribute('href', `/?course=${courseId}`); }})
      .on('a[data-quiz-about]', {element(el) { el.setAttribute('href', '/?view=about'); }})
      .transform(rawResponse);
  }
  const html = await rawResponse.text();
  const rewritten = html.replace(/<a\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, tag => {
    if (/\bdata-quiz-home\b/i.test(tag)) return rewriteAnchorTag(tag, {href: '/'});
    if (/\bdata-quiz-course\b/i.test(tag)) return rewriteAnchorTag(tag, {href: `/?course=${courseId}`});
    if (/\bdata-quiz-about\b/i.test(tag)) return rewriteAnchorTag(tag, {href: '/?view=about'});
    return tag;
  });
  return new Response(rewritten, {status: rawResponse.status, headers: rawResponse.headers});
}

export async function serveQuiz(request: Request, env: ModerationEnv, slug: string, ctx: ExecutionContext, siteOrigin: string) {
  const validSlug = validateSlug(slug);
  if (!validSlug) return quizNotFound();
  const live = await statement(env, `SELECT q.id,q.slug,q.course_id,q.published_revision_id,
      r.html_object_key,r.html_size,r.html_etag
    FROM quizzes q JOIN quiz_revisions r ON r.id=q.published_revision_id
    WHERE q.slug=? AND q.status='published' AND r.status='ready'`, validSlug)
    .first<Pick<Quiz, 'id' | 'slug' | 'course_id' | 'published_revision_id'> &
      Pick<QuizRevision, 'html_object_key' | 'html_size' | 'html_etag'>>();
  if (!live) return quizNotFound();
  const object = request.method === 'HEAD' ? await env.PRIVATE_FILES.head(live.html_object_key) : await env.PRIVATE_FILES.get(live.html_object_key);
  if (!object || object.size !== live.html_size || object.etag !== live.html_etag) return quizNotFound();
  const stillLive = await statement(env, "SELECT id FROM quizzes WHERE id=? AND status='published' AND published_revision_id=?", live.id, live.published_revision_id).first();
  if (!stillLive) return quizNotFound();
  const headers = privateHeaders({
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': QUIZ_CSP,
    'Cross-Origin-Opener-Policy': 'same-origin',
  });
  if (request.method === 'HEAD') return new Response(null, {status: 200, headers});
  const rawResponse = new Response((object as R2ObjectBody).body, {status: 200, headers});
  const response = await rewriteQuizResponse(rawResponse, live.course_id);
  if (!isPrefetchRequest(request) && siteOrigin) ctx.waitUntil(recordQuizView(env, live.id));
  return response;
}

function quizPublicUrls(quiz: Quiz, env: ModerationEnv) {
  const siteOrigin = resolveSiteOrigin(env);
  return {
    public_quiz_url: quiz.status === 'published' && siteOrigin ? `${siteOrigin}/quizzes/${quiz.slug}` : null,
  };
}

async function getQuiz(env: ModerationEnv, id: string) {
  assertId(id);
  const quiz = await statement(env, 'SELECT * FROM quizzes WHERE id=?', id).first<Quiz>();
  if (!quiz) throw new WorkerHttpError(404, 'Quiz not found.');
  return quiz;
}

export async function quizDetail(env: ModerationEnv, id: string) {
  const quiz = await getQuiz(env, id);
  const revisions = await statement(env, 'SELECT * FROM quiz_revisions WHERE quiz_id=? ORDER BY created_at,id', id).all<QuizRevision>();
  const audit = await statement(env, 'SELECT action,actor,created_at,reason FROM quiz_audit WHERE quiz_id=? ORDER BY id DESC LIMIT 100', id).all();
  const {last_operation: _operation, ...quizRecord} = quiz;
  return {
    quiz: quizRecord,
    ...quizPublicUrls(quiz, env),
    has_unpublished_changes: hasUnpublishedChanges(quiz),
    revisions: revisions.results.map(r => ({
      id: r.id, version_label: r.version_label, html_size: r.html_size, html_sha256: r.html_sha256,
      item_count: r.item_count, total_marks: r.total_marks, duration_minutes: r.duration_minutes,
      status: r.status, created_at: r.created_at, created_by: r.created_by,
      delete_attempts: r.delete_attempts, last_delete_error: r.last_delete_error,
    })),
    audit: audit.results,
  };
}

function quizAuditStatement(env: ModerationEnv, id: string, operation: string, action: string, actor: string, now: string, reason: string | null = null) {
  return statement(env, `INSERT INTO quiz_audit(quiz_id,action,actor,created_at,reason,operation_id)
    SELECT id,?,?,?,?,? FROM quizzes WHERE id=? AND last_operation=?`, action, actor, now, reason, operation, id, operation);
}

async function quizMutation(env: ModerationEnv, statements: D1PreparedStatement[]) {
  const results = await env.DB.batch(statements);
  if (!results[0].meta.changes || results[0].meta.changes < 1) {
    throw new WorkerHttpError(409, 'This quiz changed. Reload before deciding.');
  }
}

export async function listQuizzes(url: URL, env: ModerationEnv) {
  const status = url.searchParams.get('status') ?? '';
  if (status && !['draft', 'published', 'unpublished', 'removed'].includes(status)) {
    throw new WorkerHttpError(400, 'Unknown quiz status.');
  }
  const search = text(url.searchParams.get('search') ?? '', 'search', 0, 120);
  const rows = await statement(env, `SELECT id,slug,course_id,title,scope,semester,version,item_count,total_marks,duration_minutes,status,record_version,
      current_revision_id,published_revision_id,view_count,created_at,published_at,updated_at,published_by,reason
    FROM quizzes
    WHERE (?='' OR status=?)
      AND (?='' OR instr(lower(title),lower(?))>0 OR instr(lower(slug),lower(?))>0 OR instr(lower(course_id),lower(?))>0)
    ORDER BY updated_at DESC, id`,
    status, status, search, search, search, search).all<Quiz>();
  return json({
    quizzes: rows.results.map(q => ({...q, ...quizPublicUrls(q, env), has_unpublished_changes: hasUnpublishedChanges(q)})),
  });
}

export async function adminQuizFile(request: Request, env: ModerationEnv, id: string, revisionId: string) {
  assertId(revisionId);
  const quiz = await getQuiz(env, id);
  if (quiz.status === 'removed') throw new WorkerHttpError(404, 'File is unavailable.');
  const rev = await statement(env, "SELECT * FROM quiz_revisions WHERE id=? AND quiz_id=? AND status='ready'", revisionId, id).first<QuizRevision>();
  if (!rev) throw new WorkerHttpError(404, 'File is unavailable.');
  const object = request.method === 'HEAD' ? await env.PRIVATE_FILES.head(rev.html_object_key) : await env.PRIVATE_FILES.get(rev.html_object_key);
  if (!object || object.size !== rev.html_size || object.etag !== rev.html_etag) throw new WorkerHttpError(404, 'File is unavailable.');
  return new Response(request.method === 'HEAD' ? null : (object as R2ObjectBody).body, {headers: privateHeaders({
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(rev.html_size),
    'Content-Disposition': `attachment; filename="quiz-${quiz.slug}-${rev.version_label}.html"`,
    'Content-Security-Policy': fileCsp(),
    'Cross-Origin-Resource-Policy': 'same-origin',
  })});
}

export async function uploadQuiz(request: Request, env: ModerationEnv, actor: string) {
  const form = await parseMultipartWithByteLimit(request, MAX_QUIZ_BODY);
  const allowedFields = new Set(['course_id', 'slug', 'title', 'scope', 'semester', 'version', 'html', 'create_only', 'record_version']);
  for (const [key] of form) {
    if (!allowedFields.has(key) || form.getAll(key).length !== 1) throw new WorkerHttpError(400, 'Unexpected or repeated quiz field.');
  }
  for (const reqField of ['course_id', 'slug', 'title', 'version', 'html']) {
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

  const meta = validateQuizMetadata({
    course_id: form.get('course_id'),
    title: form.get('title'),
    scope: form.get('scope'),
    semester: form.get('semester'),
  });
  const slug = validateSlug(form.get('slug'));
  if (!slug) throw new WorkerHttpError(400, 'Invalid slug. Use 3–80 lowercase letters, numbers, or hyphens.');
  const version = validateVersion(form.get('version'));
  if (!version) throw new WorkerHttpError(400, 'Invalid version. Use e.g. v1 or v1.2.');
  const htmlFile = form.get('html');
  if (!(htmlFile instanceof File)) {
    throw new WorkerHttpError(400, 'Quiz HTML file is required.');
  }
  const htmlData = await readValidatedQuizHtmlFile(htmlFile, meta.course_id);

  const existing = await statement(env, 'SELECT * FROM quizzes WHERE slug=?', slug).first<Quiz>();
  if (existing) {
    if (createOnly) throw new WorkerHttpError(409, 'A quiz with this slug already exists.');
    if (existing.status === 'removed') throw new WorkerHttpError(409, 'This quiz slug has been permanently removed.');
    if (requestedRecordVersion !== null && requestedRecordVersion !== existing.record_version) {
      throw new WorkerHttpError(409, 'This quiz changed. Reload before uploading.');
    }
  } else if (requestedRecordVersion !== null) {
    throw new WorkerHttpError(409, 'Quiz not found for the specified record version.');
  }

  const expectedRecordVersion = existing ? existing.record_version : 1;
  const quizId = existing ? existing.id : crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const intent = `intent:${revisionId}:${crypto.randomUUID()}`;
  const operation = `upload:${revisionId}:${crypto.randomUUID()}`;
  const now = iso();
  const deadline = uploadDeadlineIso();
  const htmlKey = `private/v1/quizzes/${quizId}/${revisionId}/quiz.html`;

  const revisionInsert = statement(env, `INSERT INTO quiz_revisions(id,quiz_id,version_label,html_object_key,html_size,html_sha256,
      item_count,total_marks,duration_minutes,status,created_at,created_by,upload_deadline)
    SELECT ?,?,?,?,?,?,?,?,?,'uploading',?,?,? FROM quizzes WHERE id=? AND last_operation=?`,
    revisionId, quizId, version, htmlKey, htmlData.info.byteLength, htmlData.info.htmlSha256,
    htmlData.info.itemCount, htmlData.info.totalMarks, htmlData.info.durationMinutes, now, actor, deadline, quizId, intent);

  if (existing) {
    await quizMutation(env, [
      statement(env, `UPDATE quizzes SET last_operation=?
        WHERE id=? AND record_version=? AND status IN ('draft','published','unpublished')`,
        intent, quizId, expectedRecordVersion),
      revisionInsert,
    ]);
  } else {
    try {
      await env.DB.batch([
        statement(env, `INSERT INTO quizzes(id,slug,course_id,title,scope,semester,version,item_count,total_marks,duration_minutes,status,created_at,updated_at,published_by,last_operation)
          VALUES(?,?,?,?,?,?,?,?,?,?,'draft',?,?,?,?)`,
          quizId, slug, meta.course_id, meta.title, meta.scope, meta.semester, version,
          htmlData.info.itemCount, htmlData.info.totalMarks, htmlData.info.durationMinutes, now, now, actor, intent),
        revisionInsert,
      ]);
    } catch (err) {
      if (/UNIQUE constraint failed/i.test(String(err)) || await statement(env, 'SELECT id FROM quizzes WHERE slug=?', slug).first()) {
        throw new WorkerHttpError(409, 'A quiz with this slug already exists.');
      }
      throw err;
    }
  }

  try {
    const htmlObj = await env.PRIVATE_FILES.put(htmlKey, htmlData.bytes, {
      onlyIf: {etagDoesNotMatch: '*'},
      httpMetadata: {contentType: 'text/html; charset=utf-8'},
    });
    if (!htmlObj || htmlObj.size !== htmlData.info.byteLength) {
      throw new Error('incomplete_quiz_upload');
    }
    const finalizeNow = iso();
    await quizMutation(env, [
      statement(env, `UPDATE quizzes SET course_id=?,title=?,scope=?,semester=?,
          version=CASE WHEN status='draft' THEN ? ELSE version END,
          item_count=CASE WHEN status='draft' THEN ? ELSE item_count END,
          total_marks=CASE WHEN status='draft' THEN ? ELSE total_marks END,
          duration_minutes=CASE WHEN status='draft' THEN ? ELSE duration_minutes END,
          current_revision_id=?,record_version=record_version+1,updated_at=?,last_operation=?
        WHERE id=? AND record_version=? AND last_operation=? AND status IN ('draft','published','unpublished')
        AND EXISTS(SELECT 1 FROM quiz_revisions WHERE id=? AND status='uploading')`,
        meta.course_id, meta.title, meta.scope, meta.semester, version,
        htmlData.info.itemCount, htmlData.info.totalMarks, htmlData.info.durationMinutes,
        revisionId, finalizeNow, operation, quizId, expectedRecordVersion, intent, revisionId),
      statement(env, `UPDATE quiz_revisions SET status='ready',html_etag=?
        WHERE id=? AND status='uploading'
        AND EXISTS(SELECT 1 FROM quizzes WHERE id=? AND last_operation=?)`,
        htmlObj.etag, revisionId, quizId, operation),
      statement(env, `UPDATE quiz_revisions SET status='delete_pending',delete_after=?
        WHERE quiz_id=? AND id<>? AND id<>COALESCE((SELECT published_revision_id FROM quizzes WHERE id=?), '')
        AND status='ready' AND EXISTS(SELECT 1 FROM quizzes WHERE id=? AND last_operation=?)`,
        finalizeNow, quizId, revisionId, quizId, quizId, operation),
      quizAuditStatement(env, quizId, operation, 'quiz_uploaded', actor, finalizeNow),
    ]);
  } catch (error) {
    const abandonOp = `abandon:${revisionId}:${crypto.randomUUID()}`, abandonNow = iso();
    await env.DB.batch([
      statement(env, `UPDATE quiz_revisions SET status='delete_pending',delete_after=?
        WHERE id=? AND status IN ('uploading','delete_pending')`,
        abandonNow, revisionId),
      statement(env, `UPDATE quizzes SET last_operation=? WHERE id=? AND last_operation=?`,
        abandonOp, quizId, intent),
      quizAuditStatement(env, quizId, abandonOp, 'quiz_upload_abandoned', actor, abandonNow, 'Upload not completed'),
    ]).catch(() => console.error(JSON.stringify({event: 'quiz_upload_recovery_needed', quiz_id: quizId})));
    await runPrivateCleanup(env, 2).catch(() => console.error(JSON.stringify({event: 'private_cleanup_deferred'})));
    if (error instanceof WorkerHttpError && error.status === 409) throw error;
    throw new WorkerHttpError(502, 'The quiz upload could not be confirmed.');
  }
  await runPrivateCleanup(env, 2).catch(() => console.error(JSON.stringify({event: 'private_cleanup_deferred'})));
  return json(await quizDetail(env, quizId), 201);
}

export async function updateQuizMetadata(request: Request, env: ModerationEnv, actor: string, id: string) {
  const body = await readJSON(request);
  const allowedKeys = new Set(['record_version', 'course_id', 'title', 'scope', 'semester']);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      throw new WorkerHttpError(400, key === 'slug' ? 'Quiz slug cannot be changed after creation.' : 'Unexpected metadata field.');
    }
  }
  const recordVersion = requireVersion(body.record_version);
  const meta = validateQuizMetadata({
    course_id: body.course_id,
    title: body.title,
    scope: body.scope,
    semester: body.semester,
  });
  const current = await getQuiz(env, id);
  if (current.status === 'removed') throw new WorkerHttpError(409, 'This quiz has been permanently removed.');
  if (recordVersion !== current.record_version) throw new WorkerHttpError(409, 'This quiz changed. Reload before editing.');

  const operation = `metadata:${crypto.randomUUID()}`;
  const now = iso();
  await quizMutation(env, [
    statement(env, `UPDATE quizzes SET course_id=?,title=?,scope=?,semester=?,
        record_version=record_version+1,updated_at=?,last_operation=?
      WHERE id=? AND record_version=? AND status IN ('draft','published','unpublished')`,
      meta.course_id, meta.title, meta.scope, meta.semester, now, operation, id, recordVersion),
    quizAuditStatement(env, id, operation, 'quiz_updated', actor, now, 'Metadata updated'),
  ]);
  return json(await quizDetail(env, id));
}

export async function uploadQuizRevision(request: Request, env: ModerationEnv, actor: string, id: string) {
  const current = await getQuiz(env, id);
  if (current.status === 'removed') throw new WorkerHttpError(409, 'This quiz has been permanently removed.');

  const form = await parseMultipartWithByteLimit(request, MAX_QUIZ_BODY);
  const allowedFields = new Set(['record_version', 'version', 'html']);
  for (const [key] of form) {
    if (!allowedFields.has(key) || form.getAll(key).length !== 1) {
      throw new WorkerHttpError(400, 'Unexpected or repeated revision field.');
    }
  }
  const recordVersion = requireVersion(form.get('record_version'));
  const version = validateVersion(form.get('version'));
  if (!version) throw new WorkerHttpError(400, 'Invalid version. Use e.g. v1 or v1.2.');
  const rawHtml = form.get('html');
  if (!(rawHtml instanceof File)) throw new WorkerHttpError(400, 'Quiz HTML file is required.');
  const htmlData = await readValidatedQuizHtmlFile(rawHtml, current.course_id);

  if (recordVersion !== current.record_version) {
    throw new WorkerHttpError(409, 'This quiz changed. Reload before uploading.');
  }

  const revisionId = crypto.randomUUID();
  const intent = `intent:${revisionId}:${crypto.randomUUID()}`;
  const operation = `upload:${revisionId}:${crypto.randomUUID()}`;
  const now = iso();
  const deadline = uploadDeadlineIso();
  const htmlKey = `private/v1/quizzes/${id}/${revisionId}/quiz.html`;

  await quizMutation(env, [
    statement(env, `UPDATE quizzes SET last_operation=?
      WHERE id=? AND record_version=? AND status IN ('draft','published','unpublished')`,
      intent, id, recordVersion),
    statement(env, `INSERT INTO quiz_revisions(id,quiz_id,version_label,html_object_key,html_size,html_sha256,
        item_count,total_marks,duration_minutes,status,created_at,created_by,upload_deadline)
      SELECT ?,?,?,?,?,?,?,?,?,'uploading',?,?,? FROM quizzes WHERE id=? AND last_operation=?`,
      revisionId, id, version, htmlKey, htmlData.info.byteLength, htmlData.info.htmlSha256,
      htmlData.info.itemCount, htmlData.info.totalMarks, htmlData.info.durationMinutes, now, actor, deadline, id, intent),
  ]);

  try {
    const htmlObj = await env.PRIVATE_FILES.put(htmlKey, htmlData.bytes, {
      onlyIf: {etagDoesNotMatch: '*'},
      httpMetadata: {contentType: 'text/html; charset=utf-8'},
    });
    if (!htmlObj || htmlObj.size !== htmlData.info.byteLength) {
      throw new Error('incomplete_quiz_upload');
    }
    const finalizeNow = iso();
    await quizMutation(env, [
      statement(env, `UPDATE quizzes SET version=CASE WHEN status='draft' THEN ? ELSE version END,
          item_count=CASE WHEN status='draft' THEN ? ELSE item_count END,
          total_marks=CASE WHEN status='draft' THEN ? ELSE total_marks END,
          duration_minutes=CASE WHEN status='draft' THEN ? ELSE duration_minutes END,
          current_revision_id=?,record_version=record_version+1,updated_at=?,last_operation=?
        WHERE id=? AND record_version=? AND last_operation=? AND status IN ('draft','published','unpublished')
        AND EXISTS(SELECT 1 FROM quiz_revisions WHERE id=? AND status='uploading')`,
        version, htmlData.info.itemCount, htmlData.info.totalMarks, htmlData.info.durationMinutes,
        revisionId, finalizeNow, operation, id, recordVersion, intent, revisionId),
      statement(env, `UPDATE quiz_revisions SET status='ready',html_etag=?
        WHERE id=? AND status='uploading'
        AND EXISTS(SELECT 1 FROM quizzes WHERE id=? AND last_operation=?)`,
        htmlObj.etag, revisionId, id, operation),
      statement(env, `UPDATE quiz_revisions SET status='delete_pending',delete_after=?
        WHERE quiz_id=? AND id<>? AND id<>COALESCE((SELECT published_revision_id FROM quizzes WHERE id=?), '')
        AND status='ready' AND EXISTS(SELECT 1 FROM quizzes WHERE id=? AND last_operation=?)`,
        finalizeNow, id, revisionId, id, id, operation),
      quizAuditStatement(env, id, operation, 'quiz_uploaded', actor, finalizeNow),
    ]);
  } catch (error) {
    const abandonOp = `abandon:${revisionId}:${crypto.randomUUID()}`, abandonNow = iso();
    await env.DB.batch([
      statement(env, `UPDATE quiz_revisions SET status='delete_pending',delete_after=?
        WHERE id=? AND status IN ('uploading','delete_pending')`,
        abandonNow, revisionId),
      statement(env, `UPDATE quizzes SET last_operation=? WHERE id=? AND last_operation=?`,
        abandonOp, id, intent),
      quizAuditStatement(env, id, abandonOp, 'quiz_upload_abandoned', actor, abandonNow, 'Upload not completed'),
    ]).catch(() => console.error(JSON.stringify({event: 'quiz_upload_recovery_needed', quiz_id: id})));
    await runPrivateCleanup(env, 2).catch(() => console.error(JSON.stringify({event: 'private_cleanup_deferred'})));
    if (error instanceof WorkerHttpError && error.status === 409) throw error;
    throw new WorkerHttpError(502, 'The quiz upload could not be confirmed.');
  }
  await runPrivateCleanup(env, 2).catch(() => console.error(JSON.stringify({event: 'private_cleanup_deferred'})));
  return json(await quizDetail(env, id));
}

export async function quizAction(request: Request, env: ModerationEnv, actor: string, id: string, action: string) {
  const body = await readJSON(request), recordVersion = requireVersion(body.record_version), current = await getQuiz(env, id);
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
      `SELECT id FROM quiz_audit
       WHERE quiz_id=? AND operation_id=? AND action IN ('quiz_published','quiz_updated')`,
      id, current.last_operation,
    ).first();
    if (priorPublish) return json(await quizDetail(env, id));
  }

  if (recordVersion !== current.record_version) throw new WorkerHttpError(409, 'This quiz changed. Reload before deciding.');
  if (current.status === 'removed') throw new WorkerHttpError(409, 'This quiz has been permanently removed.');
  const now = iso();

  if (action === 'publish') {
    const revisionId = requestedRevisionId ?? current.current_revision_id;
    if (!revisionId || revisionId !== current.current_revision_id) {
      throw new WorkerHttpError(400, 'Select the current candidate revision before publishing.');
    }
    const rev = await statement(env, "SELECT * FROM quiz_revisions WHERE id=? AND quiz_id=? AND status='ready'", revisionId, id).first<QuizRevision>();
    if (!rev) throw new WorkerHttpError(409, 'The candidate quiz revision is not ready.');
    const htmlObj = await env.PRIVATE_FILES.head(rev.html_object_key);
    if (!htmlObj || htmlObj.size !== rev.html_size || htmlObj.etag !== rev.html_etag) {
      throw new WorkerHttpError(409, 'The candidate quiz file is missing or incomplete.');
    }
    const operation = `publish:${revisionId}:${crypto.randomUUID()}`;
    const isUpdate = current.status === 'published' || current.published_revision_id !== null;
    await quizMutation(env, [
      statement(env, `UPDATE quizzes SET status='published',version=?,item_count=?,total_marks=?,duration_minutes=?,published_revision_id=?,
          record_version=record_version+1,published_at=COALESCE(published_at,?),updated_at=?,published_by=?,reason=NULL,last_operation=?
        WHERE id=? AND record_version=? AND current_revision_id=? AND status IN ('draft','published','unpublished')
        AND EXISTS(SELECT 1 FROM quiz_revisions WHERE id=? AND status='ready')`,
        rev.version_label, rev.item_count, rev.total_marks, rev.duration_minutes, revisionId, now, now, actor, operation, id, recordVersion, revisionId, revisionId),
      statement(env, `UPDATE quiz_revisions SET status='delete_pending',delete_after=CASE WHEN status='uploading' THEN upload_deadline ELSE ? END
        WHERE quiz_id=? AND id<>? AND status IN ('ready','uploading') AND EXISTS(SELECT 1 FROM quizzes WHERE id=? AND last_operation=?)`,
        now, id, revisionId, id, operation),
      quizAuditStatement(env, id, operation, isUpdate ? 'quiz_updated' : 'quiz_published', actor, now),
    ]);
  } else if (action === 'unpublish') {
    if (current.status !== 'published') throw new WorkerHttpError(409, 'Only published quizzes can be unpublished.');
    const reason = text(body.reason, 'reason', 3, 300);
    const operation = `unpublish:${crypto.randomUUID()}`;
    await quizMutation(env, [
      statement(env, `UPDATE quizzes SET status='unpublished',record_version=record_version+1,updated_at=?,reason=?,last_operation=?
        WHERE id=? AND record_version=? AND status='published'`, now, reason, operation, id, recordVersion),
      quizAuditStatement(env, id, operation, 'quiz_unpublished', actor, now, reason),
    ]);
  } else if (action === 'remove') {
    const reason = text(body.reason, 'reason', 3, 300);
    const operation = `remove:${crypto.randomUUID()}`;
    await quizMutation(env, [
      statement(env, `UPDATE quizzes SET status='removed',title='Removed material',scope='',semester='',
          current_revision_id=NULL,published_revision_id=NULL,record_version=record_version+1,updated_at=?,reason=?,last_operation=?
        WHERE id=? AND record_version=? AND status<>'removed'`, now, reason, operation, id, recordVersion),
      statement(env, `UPDATE quiz_revisions SET status='delete_pending',delete_after=CASE WHEN status='uploading' THEN upload_deadline ELSE ? END
        WHERE quiz_id=? AND status<>'deleted' AND EXISTS(SELECT 1 FROM quizzes WHERE id=? AND last_operation=?)`,
        now, id, id, operation),
      quizAuditStatement(env, id, operation, 'quiz_removed', actor, now, reason),
    ]);
  } else {
    throw new WorkerHttpError(404, 'Unknown quiz action.');
  }
  if (['publish', 'remove'].includes(action)) await runPrivateCleanup(env).catch(() => console.error(JSON.stringify({event: 'private_cleanup_deferred'})));
  return json(await quizDetail(env, id));
}
