/** Private first-party moderation. This entrypoint has no GitHub publication path. */
import courses from '../site/courses.json';
import {TYPES} from '../site/js/config.mjs';
import {CONTRIBUTOR_AUTHORIZATION} from '../site/js/contributor-authorization.mjs';
import {CONTRIBUTOR_PRIVACY_CONSENT} from '../site/js/contributor-privacy-consent.mjs';
import {
  WorkerHttpError, verifyGoogleStudentToken, parseMultipartWithByteLimit,
  validateAndExtractPayload, verifyTurnstileToken, sanitizeFilename,
} from './worker';
import {authorizeAdmin, exactOrigin} from './moderation-auth';
import {IMPORT_ATTESTATION, MAX_IMPORT_FILE, SHA256, normalizeTerm, importRequestMaterial} from '../shared/operator-import.mjs';
import {SHA256_BASE64, validateSlug, validateStudyGuideHtml, validateStudyGuidePdf, validateVersion} from '../shared/study-guide.mjs';

type RuntimeBindings = {[K in keyof ModerationBindings]: ModerationBindings[K] extends string ? string : ModerationBindings[K]};
export interface ModerationEnv extends Omit<RuntimeBindings, 'SITE_ORIGIN'> {
  TURNSTILE_SECRET: string;
  SITE_ORIGIN?: string;
}

// Bound an isolated staging window to owner-approved accounts, after Google's
// signature, audience, verified email and exact student domain checks succeed.
async function verifyContributor(request: Request, env: ModerationEnv) {
  const identity = await verifyGoogleStudentToken(request, env);
  // Only the explicit production configuration admits the full eligible domain.
  // Missing mode retains the deployed staging allowlist and cutoff behavior.
  if (env.CONTRIBUTOR_MODE === 'production') return identity;
  if (env.CONTRIBUTOR_MODE && env.CONTRIBUTOR_MODE !== 'staging') {
    throw new WorkerHttpError(503, 'Contributions are not configured.');
  }
  const allowed = (env.STAGING_STUDENT_EMAILS ?? '').split(',')
    .map(email => email.trim().toLowerCase()).filter(Boolean);
  if (!allowed.length) throw new WorkerHttpError(503, 'Staging contributions are not configured.');
  if (!allowed.includes(identity.email.toLowerCase())) {
    throw new WorkerHttpError(403, 'This account is not enabled for staging contributions.');
  }
  return identity;
}

type Status = 'receiving' | 'pending' | 'under_review' | 'published' | 'unpublished' | 'rejected' | 'removed';
interface Submission {
  id: string; course_id: string; type: string; title: string; semester: string; contributor: string | null;
  contributor_sub: string | null; contributor_email: string | null; status: Status; version: number;
  original_revision_id: string | null; candidate_revision_id: string | null;
  created_at: string; updated_at: string; decision_at: string | null; decided_by: string | null;
  reason: string | null; last_operation: string;
}
interface Revision {
  id: string; submission_id: string; object_key: string; kind: 'original' | 'replacement'; filename: string;
  mime: string; size: number; etag: string | null; status: 'uploading' | 'ready' | 'delete_pending' | 'deleted';
  created_at: string; created_by: string; upload_deadline: string; delete_after: string | null;
  delete_attempts: number; last_delete_error: string | null; deleted_at: string | null;
}
interface Resource {
  id: string; course_id: string; type: string; title: string; semester: string; contributor: string | null;
  revision_id: string | null; status: 'published' | 'unpublished' | 'removed';
  published_at: string; updated_at: string; published_by: string;
}
interface PublicCatalogRow {
  id: string; course_id: string; type: string; title: string; semester: string; contributor: string | null;
  slug: string | null; scope: string | null; version: string | null; published_at: string;
}
interface StudyGuide {
  id: string; slug: string; course_id: string; title: string; scope: string; semester: string; version: string;
  status: 'draft' | 'published' | 'unpublished' | 'removed'; record_version: number;
  current_revision_id: string | null; published_revision_id: string | null;
  view_count: number; download_count: number; created_at: string; published_at: string | null;
  updated_at: string; published_by: string; reason: string | null; last_operation: string;
}
interface StudyGuideRevision {
  id: string; guide_id: string; version_label: string; html_object_key: string; html_size: number;
  html_etag: string | null; html_sha256: string; script_sha256: string | null;
  pdf_object_key: string; pdf_size: number; pdf_etag: string | null; pdf_sha256: string;
  status: 'uploading' | 'ready' | 'delete_pending' | 'deleted';
  created_at: string; created_by: string; upload_deadline: string; delete_after: string | null;
  delete_attempts: number; last_delete_error: string | null; deleted_at: string | null;
}
interface Metadata {course_id: string; type: string; title: string; semester: string; contributor: string | null}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const BAD_TEXT = /[\x00-\x1f\x7f-\x9f<>\u202a-\u202e\u2066-\u2069]/u;
const MAX_BODY = 25 * 1024 * 1024;
const MAX_GUIDE_BODY = 27 * 1024 * 1024;
const HOUR = 3600000;
const PRIVATE_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store, max-age=0', 'CDN-Cache-Control': 'no-store',
  'Cloudflare-CDN-Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
};
const FILE_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'";
const COURSE_IDS = new Set(courses.map(c => c.id));
const EDITABLE = "('pending','under_review','published','unpublished')";
const statement = (env: ModerationEnv, sql: string, ...values: (string | number | null)[]) => env.DB.prepare(sql).bind(...values);
const iso = () => new Date().toISOString();

export function stagingSubmissionWindowOpen(env: Pick<ModerationEnv,
  'SUBMISSIONS_ENABLED' | 'STAGING_SUBMISSIONS_OPENS_AT' | 'STAGING_SUBMISSIONS_CLOSES_AT'>, now = Date.now()) {
  const opens = Date.parse(env.STAGING_SUBMISSIONS_OPENS_AT ?? '');
  const closes = Date.parse(env.STAGING_SUBMISSIONS_CLOSES_AT ?? '');
  return env.SUBMISSIONS_ENABLED === 'true' && Number.isFinite(opens) && Number.isFinite(closes)
    && new Date(opens).toISOString() === env.STAGING_SUBMISSIONS_OPENS_AT
    && new Date(closes).toISOString() === env.STAGING_SUBMISSIONS_CLOSES_AT
    && closes > opens && closes - opens <= HOUR && now >= opens && now < closes;
}
function requireSubmissionWindow(env: ModerationEnv) {
  const open = env.CONTRIBUTOR_MODE === 'production'
    ? env.SUBMISSIONS_ENABLED === 'true'
    : (!env.CONTRIBUTOR_MODE || env.CONTRIBUTOR_MODE === 'staging') && stagingSubmissionWindowOpen(env);
  if (!open) throw new WorkerHttpError(503, 'Contributions are temporarily unavailable. Please try again later.');
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), {status, headers: {...PRIVATE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...headers}});
}
function adminSessionRecovery(adminOrigin: string) {
  // Access accepts returnTo on its application-domain logout endpoint.
  const returnTo = encodeURIComponent(`${adminOrigin}/`);
  return new Response(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in again</title>
<main>
  <h1>Sign in again</h1>
  <p>Your session is unavailable. Reset your Cloudflare Access session to continue.</p>
  <p><a href="/cdn-cgi/access/logout?returnTo=${returnTo}">Sign in again with Cloudflare Access</a></p>
</main>
</html>`, {status: 401, headers: {
    ...PRIVATE_HEADERS, 'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  }});
}
function assertId(id: string) {if (!UUID.test(id)) throw new WorkerHttpError(404, 'Record not found.');}
function requireVersion(value: unknown): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new WorkerHttpError(400, 'A current record version is required.');
  return n;
}
function text(value: unknown, label: string, min: number, max: number) {
  if (typeof value !== 'string' || BAD_TEXT.test(value)) throw new WorkerHttpError(400, `Invalid ${label}.`);
  const cleaned = value.trim().replace(/[ \t]+/g, ' ');
  if (cleaned.length < min || cleaned.length > max) throw new WorkerHttpError(400, `Invalid ${label}.`);
  return cleaned;
}
function metadata(value: Record<string, unknown>): Metadata {
  const course_id = text(value.course_id, 'course', 6, 7);
  if (!COURSE_IDS.has(course_id)) throw new WorkerHttpError(400, 'Unknown course.');
  const type = text(value.type, 'type', 1, 40);
  if (!(TYPES as string[]).includes(type)) throw new WorkerHttpError(400, 'Unknown resource type.');
  const semester = text(value.semester ?? '', 'semester', 0, 20);
  if (semester && semester.length < 4) throw new WorkerHttpError(400, 'Semester must have 4–20 characters or be empty.');
  return {course_id, type, title: text(value.title, 'title', 3, 120), semester,
    contributor: value.contributor == null || value.contributor === '' ? null : text(value.contributor, 'public credit', 1, 40)};
}
async function readJSON(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json') throw new WorkerHttpError(415, 'JSON is required.');
  const reader = request.body?.getReader();
  if (!reader) throw new WorkerHttpError(400, 'Request body is required.');
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    length += next.value.byteLength;
    if (length > 8192) {await reader.cancel(); throw new WorkerHttpError(413, 'Request body is too large.');}
    chunks.push(next.value);
  }
  const all = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {all.set(chunk, offset); offset += chunk.length;}
  try {
    const result: unknown = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(all));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
    return result as Record<string, unknown>;
  } catch {throw new WorkerHttpError(400, 'Invalid JSON.');}
}
function page(url: URL) {
  const raw = url.searchParams.get('cursor') ?? '0';
  if (!/^\d{1,6}$/.test(raw)) throw new WorkerHttpError(400, 'Invalid page cursor.');
  return Number(raw);
}
function resolveSiteOrigin(env: ModerationEnv) {
  if (env.SITE_ORIGIN?.trim()) return exactOrigin(env.SITE_ORIGIN);
  const firstAllowed = env.ALLOWED_ORIGIN?.split(',').map(x => x.trim()).find(Boolean);
  return firstAllowed ? exactOrigin(firstAllowed) : null;
}
function publicRecord(r: PublicCatalogRow | (Resource & {slug?: string | null; scope?: string | null; version?: string | null}), env: ModerationEnv, siteOrigin = resolveSiteOrigin(env)) {
  const base = {id: r.id, course_id: r.course_id, type: r.type, title: r.title, semester: r.semester,
    contributor: r.contributor, created_at: r.published_at, asset_url: `${env.PUBLIC_API_ORIGIN}/download/${r.id}`};
  if (r.type === 'Study Guide' && r.slug && siteOrigin) {
    return {...base, guide_url: `${siteOrigin}/guides/${r.slug}`, scope: r.scope ?? '', version: r.version ?? 'v1'};
  }
  return base;
}
async function getSubmission(env: ModerationEnv, id: string) {
  assertId(id);
  const record = await statement(env, 'SELECT * FROM submissions WHERE id=?', id).first<Submission>();
  if (!record || record.status === 'receiving') throw new WorkerHttpError(404, 'Record not found.');
  return record;
}
async function detail(env: ModerationEnv, id: string) {
  const record = await getSubmission(env, id);
  const revisions = await statement(env, 'SELECT * FROM file_revisions WHERE submission_id=? ORDER BY created_at,id', id).all<Revision>();
  const audit = await statement(env, 'SELECT action,actor,created_at,reason FROM moderation_audit WHERE submission_id=? ORDER BY id DESC LIMIT 100', id).all();
  const published = await statement(env, 'SELECT * FROM resources WHERE id=?', id).first<Resource>();
  const authorization = await statement(env, 'SELECT * FROM contributor_authorizations WHERE submission_id=?', id).first();
  const {last_operation: _operation, ...submission} = record;
  return {submission, revisions: revisions.results.map(r => ({id:r.id, kind:r.kind, filename:r.filename, mime:r.mime,
    size:r.size, status:r.status, created_at:r.created_at, created_by:r.created_by,
    delete_attempts:r.delete_attempts, last_delete_error:r.last_delete_error})), audit: audit.results,
    authorization, operator_import: await statement(env, 'SELECT operation_id,file_sha256,operator_email,attestation_version,attestation_text,attested_at,accepted_at FROM operator_imports WHERE submission_id=?', id).first(), published: published ? {...publicRecord(published, env), revision_id:published.revision_id,
      status:published.status, published_at:published.published_at, updated_at:published.updated_at} : null};
}
function auditStatement(env: ModerationEnv, id: string, operation: string, action: string, actor: string, now: string, reason: string | null = null) {
  return statement(env, `INSERT INTO moderation_audit(submission_id,action,actor,created_at,reason,operation_id)
    SELECT id,?,?,?,?,? FROM submissions WHERE id=? AND last_operation=?`, action, actor, now, reason, operation, id, operation);
}
async function mutation(env: ModerationEnv, statements: D1PreparedStatement[]) {
  // D1 batch is one transaction: neither audit nor publication can outlive a failed guarded update.
  const results = await env.DB.batch(statements);
  if (results[0].meta.changes !== 1) throw new WorkerHttpError(409, 'This record changed. Reload it before deciding.');
}
async function guideMutation(env: ModerationEnv, statements: D1PreparedStatement[]) {
  // Primary-key updates on study_guides also fire catalog_study_guide_update,
  // which updates catalog_state and can report meta.changes > 1 in D1/Miniflare.
  const results = await env.DB.batch(statements);
  if (!results[0].meta.changes || results[0].meta.changes < 1) {
    throw new WorkerHttpError(409, 'This record changed. Reload it before deciding.');
  }
}

async function listPublic(url: URL, env: ModerationEnv, siteOrigin = resolveSiteOrigin(env)) {
  const course = url.searchParams.get('course_id');
  if (course && !COURSE_IDS.has(course)) throw new WorkerHttpError(400, 'Unknown course.');
  let offset = 0, generation: string | null = null;
  const cursor = url.searchParams.get('cursor');
  if (cursor !== null) {
    try {
      if (!/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) throw new Error();
      const decoded: unknown = JSON.parse(atob(cursor.replace(/-/g,'+').replace(/_/g,'/')));
      if (!Array.isArray(decoded) || decoded.length !== 4 || decoded[0] !== 1 ||
          typeof decoded[1] !== 'string' || !/^[a-f0-9]{32}$/.test(decoded[1]) ||
          !Number.isSafeInteger(decoded[2]) || decoded[2] < 200 || decoded[2] > 1000000 || decoded[2] % 200 !== 0 ||
          decoded[3] !== (course ?? '')) throw new Error();
      [,generation,offset] = decoded;
    } catch {throw new WorkerHttpError(400,'Invalid catalog cursor.');}
  }
  // One D1 batch observes the generation and page in the same transaction.
  // A changed generation invalidates the whole traversal, including earlier
  // pages affected by withdrawal. Never assemble pages from different states.
  const [state, rows] = await env.DB.batch<{generation:string} | PublicCatalogRow>([
    statement(env,'SELECT generation FROM catalog_state WHERE singleton=1'),
    statement(env, `SELECT id,course_id,type,title,semester,contributor,NULL AS slug,NULL AS scope,NULL AS version,published_at
      FROM resources WHERE status='published' ${course ? 'AND course_id=?' : ''}
      UNION ALL
      SELECT id,course_id,'Study Guide' AS type,title,semester,NULL AS contributor,slug,scope,version,published_at
      FROM study_guides WHERE status='published' AND published_at IS NOT NULL ${course ? 'AND course_id=?' : ''}
      ORDER BY published_at DESC,id LIMIT 201 OFFSET ?`, ...(course ? [course, course, offset] : [offset])),
  ]);
  const current = (state.results[0] as {generation:string}).generation;
  if (generation !== null && generation !== current) return json({success:false,code:'catalog_changed',
    error:'The catalog changed. Restart from the first page.'},409,{'Access-Control-Allow-Origin':'*'});
  const resources = rows.results as PublicCatalogRow[];
  const next = resources.length > 200 ? btoa(JSON.stringify([1,current,offset+200,course??'']))
    .replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'') : null;
  return json({resources:resources.slice(0,200).map(r => publicRecord(r,env,siteOrigin)),next_cursor:next},200,{'Access-Control-Allow-Origin':'*'});
}
function isPrefetchRequest(request: Request) {
  for (const header of ['Sec-Purpose', 'Purpose', 'X-Moz']) {
    const value = request.headers.get(header);
    if (value && /\b(?:prefetch|prerender)\b/i.test(value)) return true;
  }
  return false;
}
async function recordDownload(env: ModerationEnv, id: string) {
  try {
    await statement(env,"UPDATE resources SET download_count=download_count+1 WHERE id=? AND status='published'",id).run();
  } catch {
    console.error(JSON.stringify({event:'resource_download_count_failed'}));
  }
}
async function recordGuideDownload(env: ModerationEnv, id: string) {
  try {
    await statement(env,"UPDATE study_guides SET download_count=download_count+1 WHERE id=? AND status='published'",id).run();
  } catch {
    console.error(JSON.stringify({event:'study_guide_download_count_failed'}));
  }
}
async function recordGuideView(env: ModerationEnv, id: string) {
  try {
    await statement(env,"UPDATE study_guides SET view_count=view_count+1 WHERE id=? AND status='published'",id).run();
  } catch {
    console.error(JSON.stringify({event:'study_guide_view_count_failed'}));
  }
}
function studyGuideNotFound() {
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
</html>`, {status: 404, headers: {
    ...PRIVATE_HEADERS, 'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Cross-Origin-Opener-Policy': 'same-origin',
  }});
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
async function serveStudyGuide(request: Request, env: ModerationEnv, slug: string, ctx: ExecutionContext, siteOrigin: string, publicOrigin: string) {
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
  const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src ${scriptSrc}; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`;
  const headers = {
    ...PRIVATE_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': csp,
    'Cross-Origin-Opener-Policy': 'same-origin',
  };
  if (request.method === 'HEAD') return new Response(null, {status: 200, headers});
  const rawResponse = new Response((object as R2ObjectBody).body, {status: 200, headers});
  const response = await rewriteGuideResponse(rawResponse, publicOrigin, live.id, live.course_id);
  if (!isPrefetchRequest(request) && siteOrigin) ctx.waitUntil(recordGuideView(env, live.id));
  return response;
}
async function download(request: Request, env: ModerationEnv, id: string, ctx: ExecutionContext) {
  assertId(id);
  // Deliberately use DB directly, never a read-replica session, KV, Cache API, or an R2 public URL.
  const live = await statement(env, `SELECT r.*, f.object_key,f.mime,f.size,f.etag FROM resources r
    JOIN file_revisions f ON f.id=r.revision_id WHERE r.id=? AND r.status='published' AND f.status='ready'`, id)
    .first<Resource & Pick<Revision,'object_key'|'mime'|'size'|'etag'>>();
  if (live) {
    const object = request.method === 'HEAD' ? await env.PRIVATE_FILES.head(live.object_key) : await env.PRIVATE_FILES.get(live.object_key);
    if (!object || object.size !== live.size || object.etag !== live.etag) throw new WorkerHttpError(404, 'Resource is unavailable.');
    // Recheck after storage access: a concurrent withdrawal/replacement cannot grant a new response using an old pointer.
    const stillLive = await statement(env, "SELECT id FROM resources WHERE id=? AND status='published' AND revision_id=?", id, live.revision_id).first();
    if (!stillLive) throw new WorkerHttpError(404, 'Resource is unavailable.');
    const extension = ({'application/pdf':'.pdf','image/png':'.png','image/jpeg':'.jpg',
      'application/zip':'.zip','application/vnd.openxmlformats-officedocument.wordprocessingml.document':'.docx'} as Record<string,string>)[live.mime];
    if (!extension) throw new WorkerHttpError(404,'Resource is unavailable.');
    const headers = {...PRIVATE_HEADERS, 'Access-Control-Allow-Origin':'*', 'Content-Type':live.mime,
      'Content-Length':String(live.size), 'Content-Disposition':`attachment; filename="resource-${id}${extension}"`,
      'Content-Security-Policy':FILE_CSP, 'Cross-Origin-Resource-Policy':'cross-origin'};
    const response = new Response(request.method === 'HEAD' ? null : (object as R2ObjectBody).body, {headers});
    if (request.method === 'GET' && !isPrefetchRequest(request)) ctx.waitUntil(recordDownload(env,id));
    return response;
  }
  const guide = await statement(env, `SELECT g.id,g.slug,g.published_revision_id,r.version_label,r.pdf_object_key,r.pdf_size,r.pdf_etag
    FROM study_guides g JOIN study_guide_revisions r ON r.id=g.published_revision_id
    WHERE g.id=? AND g.status='published' AND r.status='ready'`, id)
    .first<Pick<StudyGuide, 'id' | 'slug' | 'published_revision_id'> &
      Pick<StudyGuideRevision, 'version_label' | 'pdf_object_key' | 'pdf_size' | 'pdf_etag'>>();
  if (!guide) throw new WorkerHttpError(404, 'Resource is unavailable.');
  const object = request.method === 'HEAD' ? await env.PRIVATE_FILES.head(guide.pdf_object_key) : await env.PRIVATE_FILES.get(guide.pdf_object_key);
  if (!object || object.size !== guide.pdf_size || object.etag !== guide.pdf_etag) throw new WorkerHttpError(404, 'Resource is unavailable.');
  const stillLive = await statement(env, "SELECT id FROM study_guides WHERE id=? AND status='published' AND published_revision_id=?", id, guide.published_revision_id).first();
  if (!stillLive) throw new WorkerHttpError(404, 'Resource is unavailable.');
  const headers = {...PRIVATE_HEADERS, 'Access-Control-Allow-Origin':'*', 'Content-Type':'application/pdf',
    'Content-Length':String(guide.pdf_size), 'Content-Disposition':`attachment; filename="guide-${guide.slug}-${guide.version_label}.pdf"`,
    'Content-Security-Policy':FILE_CSP, 'Cross-Origin-Resource-Policy':'cross-origin'};
  const response = new Response(request.method === 'HEAD' ? null : (object as R2ObjectBody).body, {headers});
  if (request.method === 'GET' && !isPrefetchRequest(request)) ctx.waitUntil(recordGuideDownload(env,id));
  return response;
}
async function downloadAnalytics(env: ModerationEnv) {
  type AnalyticsResource = Pick<Resource,'id'|'course_id'|'title'|'type'|'status'> & {download_count:number; view_count:number | null};
  const [resourceRows, guideRows, baseline] = await Promise.all([
    statement(env,`SELECT id,course_id,title,type,status,download_count,NULL AS view_count FROM resources`).all<AnalyticsResource>(),
    statement(env,`SELECT id,course_id,title,'Study Guide' AS type,status,download_count,view_count FROM study_guides WHERE status<>'draft'`).all<AnalyticsResource>(),
    statement(env,"SELECT strftime('%Y-%m-%dT%H:%M:%fZ',applied_at) AS at FROM d1_migrations WHERE name='0006_resource_download_analytics.sql'")
      .first<{at:string}>(),
  ]);
  const resources = [...resourceRows.results, ...guideRows.results].sort((a,b) =>
    b.download_count - a.download_count || (b.view_count ?? 0) - (a.view_count ?? 0)
    || a.title.localeCompare(b.title, undefined, {sensitivity:'base'}) || a.id.localeCompare(b.id));
  const byCourse = new Map<string,{course_id:string; download_count:number; published_download_count:number; guide_view_count:number}>();
  let total_downloads = 0, total_guide_views = 0, published_resources = 0, published_study_guides = 0, downloaded_published_resources = 0;
  for (const resource of resources) {
    const {course_id, download_count, view_count, status} = resource;
    const course = byCourse.get(course_id) ?? {course_id, download_count:0, published_download_count:0, guide_view_count:0};
    total_downloads += download_count;
    course.download_count += download_count;
    if (view_count != null) {
      total_guide_views += view_count;
      course.guide_view_count += view_count;
    }
    if (status === 'published') {
      published_resources++;
      if (view_count != null) published_study_guides++;
      if (download_count > 0) downloaded_published_resources++;
      course.published_download_count += download_count;
    }
    byCourse.set(course_id,course);
  }
  const courses = [...byCourse.values()].sort((a,b) => b.download_count-a.download_count || b.guide_view_count-a.guide_view_count || a.course_id.localeCompare(b.course_id));
  return json({
    counter_baseline_at: baseline?.at ?? null,
    overview: {
      total_downloads, total_guide_views, published_resources, published_study_guides, downloaded_published_resources,
      top_course: courses[0]?.download_count ? courses[0] : null,
      top_resource: resources[0]?.download_count ? resources[0] : null,
    },
    resources, courses,
  });
}
async function submission(request: Request, env: ModerationEnv) {
  const identity = await verifyContributor(request, env);
  requireSubmissionWindow(env);
  if (!env.TURNSTILE_SECRET?.trim()) throw new WorkerHttpError(503, 'Contributions are temporarily unavailable.');
  const form = await parseMultipartWithByteLimit(request, MAX_BODY);
  // Require an affirmative action for the exact version shown by the frontend.
  // Remove these private-only fields before the shared strict legacy parser.
  if (form.getAll('declaration_accepted').length !== 1 || form.get('declaration_accepted') !== 'true'
    || form.getAll('declaration_version').length !== 1 || form.get('declaration_version') !== CONTRIBUTOR_AUTHORIZATION.version) {
    throw new WorkerHttpError(400, 'Accept the current contributor permission before submitting. Reload the page if its wording has changed.');
  }
  form.delete('declaration_accepted'); form.delete('declaration_version');
  if (form.getAll('privacy_consent_accepted').length !== 1 || form.get('privacy_consent_accepted') !== 'true'
    || form.getAll('privacy_consent_version').length !== 1 || form.get('privacy_consent_version') !== CONTRIBUTOR_PRIVACY_CONSENT.version) {
    throw new WorkerHttpError(400, 'Agree to the current contributor privacy and transfer consent. Reload the page if its wording has changed.');
  }
  form.delete('privacy_consent_accepted'); form.delete('privacy_consent_version');
  const payload = await validateAndExtractPayload(form, {optionalSemester:true});
  const fileHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(payload.fileBytes))),
    byte => byte.toString(16).padStart(2,'0')).join('');
  await verifyTurnstileToken(env.TURNSTILE_SECRET, payload.turnstileToken, request.headers.get('CF-Connecting-IP'));
  // Parsing/uploading a body or Siteverify may span the cutoff. Recheck before
  // creating any D1 upload intent; no operator process or scheduled task needed.
  requireSubmissionWindow(env);
  const id = crypto.randomUUID(), revisionId = crypto.randomUUID(), intentOperation = crypto.randomUUID(), operation = crypto.randomUUID(), now = iso();
  const key = `private/v1/${id}/${revisionId}${payload.fileExtension}`;
  const deadline = new Date(Date.now() + HOUR).toISOString();
  // Record the upload intent before R2. A crash or ambiguous PUT is discoverable by cleanup without listing objects.
  await env.DB.batch([
    statement(env, `INSERT INTO submissions(id,course_id,type,title,semester,contributor,contributor_sub,contributor_email,status,
      created_at,updated_at,last_operation) VALUES(?,?,?,?,?,?,?,?,'receiving',?,?,?)`, id,payload.courseId,payload.type,payload.title,
      payload.semester,payload.contributor,identity.sub,identity.email,now,now,intentOperation),
    statement(env, `INSERT INTO file_revisions(id,submission_id,object_key,kind,filename,mime,size,status,created_at,created_by,upload_deadline)
      VALUES(?,?,?,'original',?,?,?,'uploading',?,'contributor',?)`, revisionId,id,key,sanitizeFilename(payload.fileName),payload.fileMimeType,payload.fileBytes.byteLength,now,deadline),
  ]);
  try {
    const object = await env.PRIVATE_FILES.put(key,payload.fileBytes, {onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:payload.fileMimeType}});
    if (!object || object.size !== payload.fileBytes.byteLength) throw new Error('incomplete_upload');
    await mutation(env,[
      statement(env, `UPDATE submissions SET status='pending',original_revision_id=?,candidate_revision_id=?,last_operation=?,updated_at=?
        WHERE id=? AND status='receiving' AND EXISTS(SELECT 1 FROM file_revisions WHERE id=? AND status='uploading')`,revisionId,revisionId,operation,now,id,revisionId),
      statement(env, `UPDATE file_revisions SET status='ready',etag=? WHERE id=? AND status='uploading'
        AND EXISTS(SELECT 1 FROM submissions WHERE id=? AND last_operation=? AND status='pending')`,object.etag,revisionId,id,operation),
      auditStatement(env,id,operation,'submission_received','contributor',now),
      // Receipt, ready revision and submission event commit together. Identity
      // comes from verified Google claims, never public credit or form fields.
      statement(env, `INSERT INTO contributor_authorizations(submission_id,original_revision_id,received_operation_id,
        contributor_sub,contributor_email,declaration_version,declaration_language,declaration_text,acceptance_method,
        public_credit,file_sha256,accepted_at,privacy_consent_version,privacy_consent_text)
        SELECT id,?,?,?,?,?,?,?,'affirmative_checkbox',?,?,?,?,? FROM submissions WHERE id=? AND last_operation=? AND status='pending'`,
        revisionId,operation,identity.sub,identity.email,CONTRIBUTOR_AUTHORIZATION.version,CONTRIBUTOR_AUTHORIZATION.language,
        CONTRIBUTOR_AUTHORIZATION.text,payload.contributor,fileHash,now,CONTRIBUTOR_PRIVACY_CONSENT.version,CONTRIBUTOR_PRIVACY_CONSENT.text,id,operation),
    ]);
  } catch {
    await abandonUpload(env,id,revisionId).catch(() => console.error(JSON.stringify({event:'private_upload_recovery_needed',id})));
    throw new WorkerHttpError(502, 'The upload could not be confirmed. Keep your draft and try again later.');
  }
  return json({success:true,submission_id:id},201);
}
async function abandonUpload(env: ModerationEnv, id: string, revisionId: string) {
  const now = iso();
  await env.DB.batch([
    statement(env, `UPDATE file_revisions SET status='delete_pending',delete_after=? WHERE id=? AND status IN ('uploading','delete_pending')`,now,revisionId),
    statement(env, `UPDATE submissions SET status='rejected',title='Upload not completed',semester='',contributor=NULL,
      contributor_sub=NULL,contributor_email=NULL,reason='Upload not completed',updated_at=? WHERE id=? AND status='receiving'`,now,id),
  ]);
  await runPrivateCleanup(env,1);
}

interface OperatorImportRecord {
  operation_id: string; submission_id: string; file_sha256: string; request_sha256: string;
  accepted_at: string | null; status: Status;
}
const digest = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))),
  byte => byte.toString(16).padStart(2,'0')).join('');
async function findImport(env: ModerationEnv, operation: string) {
  return statement(env, `SELECT i.*,s.status FROM operator_imports i JOIN submissions s ON s.id=i.submission_id
    WHERE i.operation_id=?`,operation).first<OperatorImportRecord>();
}
function importReceipt(record: OperatorImportRecord, status=200) {
  return json({success:!!record.accepted_at,operation_id:record.operation_id,submission_id:record.submission_id,
    file_sha256:record.file_sha256,request_sha256:record.request_sha256,accepted_at:record.accepted_at,
    import_status:record.accepted_at?'imported':record.status==='receiving'?'receiving':'retryable',
    moderation_status:record.status},status);
}
async function operatorImport(request: Request, env: ModerationEnv, actor: string) {
  const form=await parseMultipartWithByteLimit(request,MAX_BODY);
  const fields=['operation_id','file_sha256','course_id','type','title','academic_term','permission_attested','attestation_version','file'];
  for(const [key] of form) if(!fields.includes(key) || form.getAll(key).length!==1) throw new WorkerHttpError(400,'Unexpected or repeated import field.');
  if(fields.some(key=>!form.has(key))) throw new WorkerHttpError(400,'Missing import field.');
  const operationId=form.get('operation_id'),expectedHash=form.get('file_sha256');
  if(typeof operationId!=='string' || !UUID.test(operationId) || typeof expectedHash!=='string' || !SHA256.test(expectedHash)) {
    throw new WorkerHttpError(400,'Invalid import operation or SHA-256.');
  }
  if(form.get('permission_attested')!=='true' || form.get('attestation_version')!==IMPORT_ATTESTATION.version) {
    throw new WorkerHttpError(400,'Explicit current operator publication-permission attestation is required.');
  }
  let semester: string;
  try {semester=normalizeTerm(JSON.parse(String(form.get('academic_term'))));}
  catch {throw new WorkerHttpError(400,'Invalid academic term.');}
  const m=metadata({course_id:form.get('course_id'),type:form.get('type'),title:form.get('title'),semester});
  const file=form.get('file');
  if(!(file instanceof File) || file.size>MAX_IMPORT_FILE) throw new WorkerHttpError(400,'An import file of at most 24 MiB is required.');
  const validation=new FormData();
  for(const [key,value] of Object.entries({course_id:m.course_id,type:m.type,title:m.title,semester:m.semester,turnstile_token:'operator-file-validation'})) validation.set(key,value);
  // Reuse format/MIME/signature validation only. No student identity, challenge,
  // declaration, or privacy receipt is invented or submitted to an identity service.
  validation.set('file',file,file.name);
  const payload=await validateAndExtractPayload(validation,{optionalSemester:true});
  const hash=await digest(payload.fileBytes);
  if(hash!==expectedHash) throw new WorkerHttpError(400,'The uploaded file does not match its reviewed SHA-256.');
  const fingerprint=await digest(new TextEncoder().encode(importRequestMaterial({file_sha256:hash,...m,filename:payload.fileName})));
  const resolvePrior=async () => {
    const prior=await findImport(env,operationId);
    if(prior && prior.request_sha256!==fingerprint) return json({success:false,code:'operation_conflict',error:'This operation belongs to a different reviewed payload. Restore the manifest or review the existing record.'},409);
    if(prior?.accepted_at) return importReceipt(prior);
    if(prior?.status==='receiving') return json({success:false,code:'import_in_progress',error:'The upload outcome is not yet confirmed. Retry this operation after cleanup.',submission_id:prior.submission_id},409);
    return null;
  };
  const resolved=await resolvePrior();if(resolved) return resolved;
  const duplicate=await statement(env,`SELECT submission_id FROM operator_imports WHERE file_sha256=? AND operation_id<>?
    UNION ALL SELECT submission_id FROM contributor_authorizations WHERE file_sha256=? LIMIT 1`,hash,operationId,hash).first<{submission_id:string}>();
  if(duplicate) return json({success:false,code:'duplicate_content',error:'Content already recorded. Review the existing submission.',submission_id:duplicate.submission_id},409);
  const prior=await findImport(env,operationId);
  const id=prior?.submission_id??crypto.randomUUID(),revisionId=crypto.randomUUID(),intent=crypto.randomUUID(),event=crypto.randomUUID(),now=iso();
  const deadline=new Date(Date.now()+HOUR).toISOString(),key=`private/v1/${id}/${revisionId}${payload.fileExtension}`;
  const revisionStatement=statement(env,`INSERT INTO file_revisions(id,submission_id,object_key,kind,filename,mime,size,status,created_at,created_by,upload_deadline)
    SELECT ?,id,?,'original',?,?,?,'uploading',?,?,? FROM submissions WHERE id=? AND status='receiving' AND last_operation=?`,
    revisionId,key,sanitizeFilename(payload.fileName),payload.fileMimeType,payload.fileBytes.byteLength,now,actor,deadline,id,intent);
  try {
    if(prior) {
      // Never revive an accepted/rejected-by-moderator record. A fresh immutable
      // revision is allowed only after all earlier failed attempts are tombstoned.
      await mutation(env,[
        statement(env,`UPDATE submissions SET status='receiving',original_revision_id=?,candidate_revision_id=NULL,reason=NULL,updated_at=?,last_operation=?
          WHERE id=? AND status='rejected' AND EXISTS(SELECT 1 FROM operator_imports WHERE submission_id=? AND accepted_at IS NULL)
          AND NOT EXISTS(SELECT 1 FROM file_revisions WHERE submission_id=? AND status<>'deleted')`,revisionId,now,intent,id,id,id),
        revisionStatement,
      ]);
    } else {
      await env.DB.batch([
        statement(env,`INSERT INTO submissions(id,course_id,type,title,semester,status,original_revision_id,created_at,updated_at,last_operation)
          VALUES(?,?,?,?,?,'receiving',?,?,?,?)`,id,m.course_id,m.type,m.title,m.semester,revisionId,now,now,intent),
        statement(env,`INSERT INTO operator_imports(operation_id,submission_id,file_sha256,request_sha256,operator_email,
          attestation_version,attestation_text,attested_at) VALUES(?,?,?,?,?,?,?,?)`,operationId,id,hash,fingerprint,actor,IMPORT_ATTESTATION.version,IMPORT_ATTESTATION.text,now),
        revisionStatement,
      ]);
    }
  } catch(error) {
    const raced=await resolvePrior();if(raced) return raced;
    const sameHash=await statement(env,'SELECT submission_id FROM operator_imports WHERE file_sha256=? AND operation_id<>?',hash,operationId).first();
    if(sameHash) return json({success:false,code:'duplicate_content',error:'Content already recorded. Review the existing submission.',...sameHash},409);
    if(prior) return json({success:false,code:'cleanup_pending',error:'Previous attempt requires cleanup before retry. Keep the same operation ID.'},409);
    throw error;
  }
  try {
    const object=await env.PRIVATE_FILES.put(key,payload.fileBytes,{onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:payload.fileMimeType}});
    if(!object || object.size!==payload.fileBytes.byteLength) throw new Error('incomplete_upload');
    await mutation(env,[
      statement(env,`UPDATE submissions SET status='pending',title=?,semester=?,candidate_revision_id=?,updated_at=?,last_operation=?
        WHERE id=? AND status='receiving' AND last_operation=? AND original_revision_id=?
        AND EXISTS(SELECT 1 FROM file_revisions WHERE id=? AND status='uploading' AND upload_deadline>?)`,
        m.title,m.semester,revisionId,now,event,id,intent,revisionId,revisionId,iso()),
      statement(env,`UPDATE file_revisions SET status='ready',etag=? WHERE id=? AND status='uploading'
        AND EXISTS(SELECT 1 FROM submissions WHERE id=? AND last_operation=?)`,object.etag,revisionId,id,event),
      statement(env,`UPDATE operator_imports SET accepted_at=?,received_operation_id=? WHERE operation_id=? AND accepted_at IS NULL
        AND EXISTS(SELECT 1 FROM submissions WHERE id=? AND last_operation=?)`,now,event,operationId,id,event),
      auditStatement(env,id,event,'submission_received',actor,now,'Operator-attested permission-based import; no public credit.'),
    ]);
  } catch {
    // A DB acknowledgement may be lost after commit. Never undo a ready record.
    const confirmed=await findImport(env,operationId);
    if(confirmed?.accepted_at) return importReceipt(confirmed);
    await env.DB.batch([
      statement(env,`UPDATE submissions SET status='rejected',title='Upload not completed',semester='',reason='Upload not completed',updated_at=?
        WHERE id=? AND status='receiving' AND last_operation=?`,iso(),id,intent),
      statement(env,"UPDATE file_revisions SET status='delete_pending',delete_after=? WHERE id=? AND status='uploading'",iso(),revisionId),
    ]).catch(()=>console.error(JSON.stringify({event:'operator_import_recovery_needed',id})));
    await runPrivateCleanup(env,1).catch(()=>console.error(JSON.stringify({event:'private_cleanup_deferred'})));
    return json({success:false,code:'import_unconfirmed',error:'Upload not confirmed. Keep the manifest and retry the same operation ID.',submission_id:id},502);
  }
  const accepted=await findImport(env,operationId);
  if(!accepted) throw new WorkerHttpError(503,'Import receipt unavailable. Retry the same operation.');
  return importReceipt(accepted,201);
}

async function listAdmin(url: URL, env: ModerationEnv) {
  const view = url.searchParams.get('view') ?? 'pending';
  const conditions: Record<string,string> = {pending:"status IN ('pending','under_review','unpublished')",published:"status='published'",history:"status IN ('rejected','removed')"};
  if (!conditions[view]) throw new WorkerHttpError(400, 'Unknown moderation view.');
  const search = text(url.searchParams.get('search') ?? '', 'search',0,120);
  const offset = page(url);
  const rows = await statement(env, `SELECT id,course_id,type,title,semester,contributor,contributor_email,status,version,created_at,updated_at,reason
    FROM submissions WHERE ${conditions[view]} AND (?='' OR instr(lower(title),lower(?))>0 OR instr(course_id,?)>0)
    ORDER BY created_at DESC,id LIMIT 51 OFFSET ?`,search,search,search,offset).all();
  return json({submissions:rows.results.slice(0,50),next_cursor:rows.results.length>50?String(offset+50):null});
}
async function adminFile(request: Request, env: ModerationEnv, id: string, revisionId: string) {
  assertId(revisionId);
  const record = await getSubmission(env,id);
  if (['removed','rejected'].includes(record.status)) throw new WorkerHttpError(404,'File is unavailable.');
  const revision = await statement(env,"SELECT * FROM file_revisions WHERE id=? AND submission_id=? AND status='ready'",revisionId,id).first<Revision>();
  if (!revision) throw new WorkerHttpError(404,'File is unavailable.');
  const object = request.method === 'HEAD' ? await env.PRIVATE_FILES.head(revision.object_key) : await env.PRIVATE_FILES.get(revision.object_key);
  if (!object || object.etag !== revision.etag || object.size !== revision.size) throw new WorkerHttpError(404,'File is unavailable.');
  // No raw PDF, Office, ZIP, SVG or HTML executes in the portal's origin.
  const inline = ['image/png','image/jpeg'].includes(revision.mime);
  return new Response(request.method === 'HEAD'?null:(object as R2ObjectBody).body,{headers:{...PRIVATE_HEADERS,
    'Content-Type':revision.mime,'Content-Length':String(revision.size),'Content-Security-Policy':FILE_CSP,
    'Content-Disposition':`${inline?'inline':'attachment'}; filename="${sanitizeFilename(revision.filename)}"`,
    'Cross-Origin-Resource-Policy':'same-origin'}});
}
async function replaceFile(request: Request, env: ModerationEnv, actor: string, id: string) {
  const current = await getSubmission(env,id);
  if (!['pending','under_review','published','unpublished'].includes(current.status)) throw new WorkerHttpError(409,'This record cannot be edited.');
  const form = await parseMultipartWithByteLimit(request,MAX_BODY);
  for (const [key] of form) if (!['version','file'].includes(key) || form.getAll(key).length !== 1) throw new WorkerHttpError(400,'Unexpected or repeated replacement field.');
  const version = requireVersion(form.get('version'));
  if (version !== current.version) throw new WorkerHttpError(409,'This record changed. Reload it.');
  const validation = new FormData();
  for (const [key,value] of Object.entries({course_id:current.course_id,type:current.type,title:current.title,semester:current.semester,turnstile_token:'admin-replacement'})) validation.set(key,value);
  const file = form.get('file');
  if (!(file instanceof File)) throw new WorkerHttpError(400,'A replacement file is required.');
  validation.set('file',file,file.name);
  const payload = await validateAndExtractPayload(validation,{optionalSemester:true});
  const revisionId=crypto.randomUUID(),operation=crypto.randomUUID(),now=iso(),deadline=new Date(Date.now()+HOUR).toISOString();
  const key=`private/v1/${id}/${revisionId}${payload.fileExtension}`;
  const inserted = await statement(env,`INSERT INTO file_revisions(id,submission_id,object_key,kind,filename,mime,size,status,created_at,created_by,upload_deadline)
    SELECT ?,id,?,'replacement',?,?,?,'uploading',?,?,? FROM submissions WHERE id=? AND version=? AND status IN ${EDITABLE}`,
    revisionId,key,sanitizeFilename(payload.fileName),payload.fileMimeType,payload.fileBytes.byteLength,now,actor,deadline,id,version).run();
  if (inserted.meta.changes !== 1) throw new WorkerHttpError(409,'This record changed. Reload it.');
  try {
    const object=await env.PRIVATE_FILES.put(key,payload.fileBytes,{onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:payload.fileMimeType}});
    if (!object || object.size !== payload.fileBytes.byteLength) throw new Error('incomplete_upload');
    await mutation(env,[
      statement(env,`UPDATE submissions SET candidate_revision_id=?,version=version+1,updated_at=?,last_operation=?
        WHERE id=? AND version=? AND status IN ${EDITABLE} AND EXISTS(SELECT 1 FROM file_revisions WHERE id=? AND status='uploading')`,revisionId,now,operation,id,version,revisionId),
      statement(env,`UPDATE file_revisions SET status='ready',etag=? WHERE id=? AND status='uploading'
        AND EXISTS(SELECT 1 FROM submissions WHERE id=? AND last_operation=?)`,object.etag,revisionId,id,operation),
      // Original is retained while preparing a candidate; superseded edited drafts need no indefinite retention.
      statement(env,`UPDATE file_revisions SET status='delete_pending',delete_after=? WHERE submission_id=? AND status='ready'
        AND id<>? AND kind<>'original' AND NOT EXISTS(SELECT 1 FROM resources WHERE id=? AND revision_id=file_revisions.id)
        AND EXISTS(SELECT 1 FROM submissions WHERE id=? AND last_operation=?)`,now,id,revisionId,id,id,operation),
      auditStatement(env,id,operation,'file_replaced',actor,now),
    ]);
  } catch (error) {
    await abandonUpload(env,id,revisionId).catch(()=>console.error(JSON.stringify({event:'private_upload_recovery_needed',id})));
    if (error instanceof WorkerHttpError && error.status===409) throw error;
    throw new WorkerHttpError(502,'The replacement could not be confirmed. The approved version has been preserved.');
  }
  await runPrivateCleanup(env).catch(()=>console.error(JSON.stringify({event:'private_cleanup_deferred'})));
  return json(await detail(env,id));
}

async function adminAction(request: Request, env: ModerationEnv, actor: string, id: string, action: string) {
  const body=await readJSON(request),version=requireVersion(body.version),current=await getSubmission(env,id);
  // Idempotent approval retry is successful only while the exact same snapshot remains published.
  if (action==='approve' && current.status==='published' && current.version===version+1 && typeof body.revision_id==='string') {
    const done=await statement(env,"SELECT revision_id FROM resources WHERE id=? AND status='published'",id).first<{revision_id:string}>();
    const priorApproval=await statement(env,"SELECT id FROM moderation_audit WHERE operation_id=? AND action IN ('submission_approved','resource_modified')",current.last_operation).first();
    if(priorApproval && done?.revision_id===body.revision_id && current.candidate_revision_id===body.revision_id) return json(await detail(env,id));
  }
  if(version!==current.version) throw new WorkerHttpError(409,'This record changed. Reload it before deciding.');
  if(!['pending','under_review','published','unpublished'].includes(current.status)) throw new WorkerHttpError(409,'This decision is final.');
  const operation=crypto.randomUUID(),now=iso();
  if(action==='metadata') {
    const m=metadata(body);
    if (m.contributor && await statement(env,'SELECT operation_id FROM operator_imports WHERE submission_id=?',id).first()) {
      throw new WorkerHttpError(400,'Operator imports cannot have public contributor credit.');
    }
    await mutation(env,[
      statement(env,`UPDATE submissions SET course_id=?,type=?,title=?,semester=?,contributor=?,version=version+1,updated_at=?,last_operation=?
        WHERE id=? AND version=? AND status IN ${EDITABLE}`,m.course_id,m.type,m.title,m.semester,m.contributor,now,operation,id,version),
      auditStatement(env,id,operation,'metadata_changed',actor,now),
    ]);
  } else if(action==='review') {
    if(!['pending','unpublished'].includes(current.status)) throw new WorkerHttpError(409,'The record is already being reviewed.');
    await mutation(env,[
      statement(env,"UPDATE submissions SET status='under_review',version=version+1,updated_at=?,last_operation=? WHERE id=? AND version=? AND status IN ('pending','unpublished')",now,operation,id,version),
      auditStatement(env,id,operation,'review_started',actor,now),
    ]);
  } else if(action==='approve') {
    const revisionId=body.revision_id;
    if(typeof revisionId!=='string' || revisionId!==current.candidate_revision_id) throw new WorkerHttpError(400,'Select and preview the current candidate before approval.');
    const m=metadata({...current});
    const revision=await statement(env,"SELECT * FROM file_revisions WHERE id=? AND submission_id=? AND status='ready'",revisionId,id).first<Revision>();
    if(!revision) throw new WorkerHttpError(409,'The candidate file is not ready.');
    const object=await env.PRIVATE_FILES.head(revision.object_key);
    if(!object || object.etag!==revision.etag || object.size!==revision.size) throw new WorkerHttpError(409,'The candidate file is missing or incomplete. Replace it before approval.');
    await mutation(env,[
      statement(env,`UPDATE submissions SET status='published',version=version+1,updated_at=?,decision_at=?,decided_by=?,reason=NULL,last_operation=?
        WHERE id=? AND version=? AND candidate_revision_id=? AND status IN ${EDITABLE}
        AND EXISTS(SELECT 1 FROM file_revisions WHERE id=? AND status='ready')`,now,now,actor,operation,id,version,revisionId,revisionId),
      statement(env,`INSERT INTO resources(id,course_id,type,title,semester,contributor,revision_id,status,published_at,updated_at,published_by)
        SELECT id,?,?,?,?,?,?,'published',?,?,? FROM submissions WHERE id=? AND last_operation=?
        ON CONFLICT(id) DO UPDATE SET course_id=excluded.course_id,type=excluded.type,title=excluded.title,semester=excluded.semester,
          contributor=excluded.contributor,revision_id=excluded.revision_id,status='published',updated_at=excluded.updated_at,published_by=excluded.published_by`,
        m.course_id,m.type,m.title,m.semester,m.contributor,revisionId,now,now,actor,id,operation),
      statement(env,`UPDATE file_revisions SET status='delete_pending',delete_after=CASE WHEN status='uploading' THEN upload_deadline ELSE ? END WHERE submission_id=? AND id<>? AND status IN ('ready','uploading')
        AND EXISTS(SELECT 1 FROM submissions WHERE id=? AND last_operation=?)`,now,id,revisionId,id,operation),
      auditStatement(env,id,operation,current.status==='published'?'resource_modified':'submission_approved',actor,now),
    ]);
  } else if(['reject','unpublish','remove'].includes(action)) {
    const reason=text(body.reason,'reason',3,300);
    if(action==='reject') {
      const wasPublished=await statement(env,'SELECT id FROM resources WHERE id=?',id).first();
      if(wasPublished || !['pending','under_review'].includes(current.status)) throw new WorkerHttpError(409,'Use permanent removal for a previously published resource.');
    }
    if(action==='unpublish' && current.status!=='published') throw new WorkerHttpError(409,'Only published resources can be unpublished.');
    const target=action==='unpublish'?'unpublished':action==='reject'?'rejected':'removed';
    const isPermanent=action!=='unpublish';
    const statements=[
      statement(env,`UPDATE submissions SET status=?,version=version+1,updated_at=?,decision_at=?,decided_by=?,reason=?,last_operation=?
        ${isPermanent?",title='Removed material',semester='',contributor=NULL,contributor_sub=NULL,contributor_email=NULL,original_revision_id=NULL,candidate_revision_id=NULL":''}
        WHERE id=? AND version=? AND status IN ${EDITABLE}`,target,now,now,actor,reason,operation,id,version),
      statement(env,`UPDATE resources SET status=?,updated_at=? ${isPermanent?",title='Removed material',semester='',contributor=NULL,revision_id=NULL":''}
        WHERE id=? AND EXISTS(SELECT 1 FROM submissions WHERE id=? AND last_operation=?)`,isPermanent?'removed':'unpublished',now,id,id,operation),
      auditStatement(env,id,operation,action==='reject'?'submission_rejected':action==='unpublish'?'resource_unpublished':'resource_removed',actor,now,reason),
    ];
    if(isPermanent) statements.push(statement(env,`UPDATE file_revisions SET status='delete_pending',delete_after=CASE WHEN status='uploading' THEN upload_deadline ELSE ? END,
      filename='removed',created_by=CASE WHEN created_by='contributor' THEN 'contributor' ELSE created_by END
      WHERE submission_id=? AND status<>'deleted' AND EXISTS(SELECT 1 FROM submissions WHERE id=? AND last_operation=?)`,now,id,id,operation));
    await mutation(env,statements);
  } else throw new WorkerHttpError(404,'Unknown moderation action.');
  if(['approve','reject','remove'].includes(action)) await runPrivateCleanup(env).catch(()=>console.error(JSON.stringify({event:'private_cleanup_deferred'})));
  return json(await detail(env,id));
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
async function guideDetail(env: ModerationEnv, id: string) {
  const guide = await getStudyGuide(env, id);
  const revisions = await statement(env, 'SELECT * FROM study_guide_revisions WHERE guide_id=? ORDER BY created_at,id', id).all<StudyGuideRevision>();
  const audit = await statement(env, 'SELECT action,actor,created_at,reason FROM study_guide_audit WHERE guide_id=? ORDER BY id DESC LIMIT 100', id).all();
  const {last_operation: _operation, ...guideRecord} = guide;
  return {
    guide: guideRecord,
    ...guidePublicUrls(guide, env),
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
async function listStudyGuides(url: URL, env: ModerationEnv) {
  const status = url.searchParams.get('status') ?? '';
  if (status && !['draft', 'published', 'unpublished', 'removed'].includes(status)) throw new WorkerHttpError(400, 'Unknown study guide status.');
  const rows = await statement(env, `SELECT id,slug,course_id,title,scope,semester,version,status,record_version,
      current_revision_id,published_revision_id,view_count,download_count,created_at,published_at,updated_at,published_by,reason
    FROM study_guides ${status ? 'WHERE status=?' : ''} ORDER BY updated_at DESC, id`, ...(status ? [status] : [])).all<StudyGuide>();
  return json({
    study_guides: rows.results.map(g => ({...g, ...guidePublicUrls(g, env)})),
  });
}
async function adminStudyGuideFile(request: Request, env: ModerationEnv, id: string, revisionId: string, artifact: string | null) {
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
  return new Response(request.method === 'HEAD' ? null : (object as R2ObjectBody).body, {headers: {
    ...PRIVATE_HEADERS,
    'Content-Type': artifact === 'html' ? 'text/html; charset=utf-8' : 'application/pdf',
    'Content-Length': String(expectedSize),
    'Content-Disposition': `attachment; filename="guide-${guide.slug}-${rev.version_label}.${artifact}"`,
    'Content-Security-Policy': FILE_CSP,
    'Cross-Origin-Resource-Policy': 'same-origin',
  }});
}
async function uploadStudyGuide(request: Request, env: ModerationEnv, actor: string) {
  const form = await parseMultipartWithByteLimit(request, MAX_GUIDE_BODY);
  const allowedFields = new Set(['course_id', 'slug', 'title', 'scope', 'semester', 'version', 'html', 'pdf']);
  for (const [key] of form) {
    if (!allowedFields.has(key) || form.getAll(key).length !== 1) throw new WorkerHttpError(400, 'Unexpected or repeated study guide field.');
  }
  for (const reqField of ['course_id', 'slug', 'title', 'version', 'html', 'pdf']) {
    if (!form.has(reqField)) throw new WorkerHttpError(400, `Missing ${reqField}.`);
  }
  const course_id = text(form.get('course_id'), 'course', 6, 7);
  if (!COURSE_IDS.has(course_id)) throw new WorkerHttpError(400, 'Unknown course.');
  const slug = validateSlug(form.get('slug'));
  if (!slug) throw new WorkerHttpError(400, 'Invalid slug. Use 3–80 lowercase letters, numbers, or hyphens.');
  const title = text(form.get('title'), 'title', 3, 120);
  const scope = text(form.get('scope') ?? '', 'scope', 0, 60);
  const semester = text(form.get('semester') ?? '', 'semester', 0, 20);
  if (semester && semester.length < 4) throw new WorkerHttpError(400, 'Semester must have 4–20 characters or be empty.');
  const version = validateVersion(form.get('version'));
  if (!version) throw new WorkerHttpError(400, 'Invalid version. Use e.g. v1 or v1.2.');
  const htmlFile = form.get('html'), pdfFile = form.get('pdf');
  if (!(htmlFile instanceof File) || !(pdfFile instanceof File)) throw new WorkerHttpError(400, 'Both HTML and PDF files are required.');
  const [htmlBytes, pdfBytes] = [new Uint8Array(await htmlFile.arrayBuffer()), new Uint8Array(await pdfFile.arrayBuffer())];
  let htmlInfo: Awaited<ReturnType<typeof validateStudyGuideHtml>>, pdfInfo: Awaited<ReturnType<typeof validateStudyGuidePdf>>;
  try {
    htmlInfo = await validateStudyGuideHtml(htmlBytes);
    pdfInfo = await validateStudyGuidePdf(pdfBytes);
  } catch (err) {
    throw new WorkerHttpError(400, err instanceof Error ? err.message : 'Invalid study guide artifact.');
  }

  const existing = await statement(env, 'SELECT * FROM study_guides WHERE slug=?', slug).first<StudyGuide>();
  if (existing?.status === 'removed') throw new WorkerHttpError(409, 'This study guide slug has been permanently removed.');

  const guideId = existing ? existing.id : crypto.randomUUID();
  const revisionId = crypto.randomUUID(), intent = crypto.randomUUID(), operation = crypto.randomUUID(), now = iso();
  const deadline = new Date(Date.now() + HOUR).toISOString();
  const htmlKey = `private/v1/guides/${guideId}/${revisionId}/guide.html`;
  const pdfKey = `private/v1/guides/${guideId}/${revisionId}/guide.pdf`;

  const revisionInsert = statement(env, `INSERT INTO study_guide_revisions(id,guide_id,version_label,html_object_key,html_size,html_sha256,
      script_sha256,pdf_object_key,pdf_size,pdf_sha256,status,created_at,created_by,upload_deadline)
    SELECT ?,?, ?, ?,?,?,?,?,?,?,?,?,?,? FROM study_guides WHERE id=? AND last_operation=?`,
    revisionId, guideId, version, htmlKey, htmlInfo.byteLength, htmlInfo.htmlSha256, htmlInfo.scriptSha256,
    pdfKey, pdfInfo.byteLength, pdfInfo.pdfSha256, 'uploading', now, actor, deadline, guideId, intent);

  if (existing) {
    await guideMutation(env, [
      statement(env, `UPDATE study_guides SET updated_at=?,last_operation=? WHERE id=? AND record_version=? AND status IN ('draft','published','unpublished')`,
        now, intent, guideId, existing.record_version),
      revisionInsert,
    ]);
  } else {
    await env.DB.batch([
      statement(env, `INSERT INTO study_guides(id,slug,course_id,title,scope,semester,version,status,created_at,updated_at,published_by,last_operation)
        VALUES(?,?,?,?,?,?,?,'draft',?,?,?,?)`, guideId, slug, course_id, title, scope, semester, version, now, now, actor, intent),
      revisionInsert,
    ]);
  }

  try {
    const [htmlObj, pdfObj] = await Promise.all([
      env.PRIVATE_FILES.put(htmlKey, htmlBytes, {onlyIf: {etagDoesNotMatch: '*'}, httpMetadata: {contentType: 'text/html; charset=utf-8'}}),
      env.PRIVATE_FILES.put(pdfKey, pdfBytes, {onlyIf: {etagDoesNotMatch: '*'}, httpMetadata: {contentType: 'application/pdf'}}),
    ]);
    if (!htmlObj || htmlObj.size !== htmlInfo.byteLength || !pdfObj || pdfObj.size !== pdfInfo.byteLength) {
      throw new Error('incomplete_guide_upload');
    }
    await mutation(env, [
      statement(env, `UPDATE study_guide_revisions SET status='ready',html_etag=?,pdf_etag=? WHERE id=? AND status='uploading'
        AND EXISTS(SELECT 1 FROM study_guides WHERE id=? AND last_operation=?)`,
        htmlObj.etag, pdfObj.etag, revisionId, guideId, intent),
      statement(env, `UPDATE study_guides SET course_id=?,title=?,scope=?,semester=?,
          version=CASE WHEN status='draft' THEN ? ELSE version END,current_revision_id=?,
          record_version=record_version+1,updated_at=?,last_operation=?
        WHERE id=? AND last_operation=?`,
        course_id, title, scope, semester, version, revisionId, now, operation, guideId, intent),
      guideAuditStatement(env, guideId, operation, 'guide_uploaded', actor, now),
    ]);
  } catch {
    const abandonOp = crypto.randomUUID(), abandonNow = iso();
    await env.DB.batch([
      statement(env, `UPDATE study_guide_revisions SET status='delete_pending',delete_after=? WHERE id=? AND status IN ('uploading','delete_pending')`,
        abandonNow, revisionId),
      statement(env, `UPDATE study_guides SET updated_at=?,last_operation=? WHERE id=? AND last_operation=?`,
        abandonNow, abandonOp, guideId, intent),
      guideAuditStatement(env, guideId, abandonOp, 'guide_upload_abandoned', actor, abandonNow, 'Upload not completed'),
    ]).catch(() => console.error(JSON.stringify({event: 'guide_upload_recovery_needed', guide_id: guideId})));
    await runPrivateCleanup(env, 2).catch(() => console.error(JSON.stringify({event: 'private_cleanup_deferred'})));
    throw new WorkerHttpError(502, 'The study guide upload could not be confirmed.');
  }
  return json(await guideDetail(env, guideId), 201);
}
async function studyGuideAction(request: Request, env: ModerationEnv, actor: string, id: string, action: string) {
  const body = await readJSON(request), recordVersion = requireVersion(body.record_version), current = await getStudyGuide(env, id);
  if (recordVersion !== current.record_version) throw new WorkerHttpError(409, 'This study guide changed. Reload before deciding.');
  if (current.status === 'removed') throw new WorkerHttpError(409, 'This study guide has been permanently removed.');
  const operation = crypto.randomUUID(), now = iso();

  if (action === 'publish') {
    const revisionId = typeof body.revision_id === 'string' && UUID.test(body.revision_id) ? body.revision_id : current.current_revision_id;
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
    await guideMutation(env, [
      statement(env, `UPDATE study_guides SET status='unpublished',record_version=record_version+1,updated_at=?,reason=?,last_operation=?
        WHERE id=? AND record_version=? AND status='published'`, now, reason, operation, id, recordVersion),
      guideAuditStatement(env, id, operation, 'guide_unpublished', actor, now, reason),
    ]);
  } else if (action === 'remove') {
    const reason = text(body.reason, 'reason', 3, 300);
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

/** Bounded, idempotent durable retry worker. No public route can call this. */
export async function runPrivateCleanup(env: ModerationEnv, limit=5) {
  const now=iso();
  // An interrupted original upload never became a submission accepted for review.
  await env.DB.batch([
    statement(env,`UPDATE submissions SET status='rejected',title='Upload not completed',semester='',contributor=NULL,contributor_sub=NULL,contributor_email=NULL,
      reason='Upload not completed',updated_at=? WHERE status='receiving' AND created_at<?
      AND NOT EXISTS(SELECT 1 FROM file_revisions WHERE submission_id=submissions.id AND status='uploading' AND upload_deadline>?)`,now,new Date(Date.now()-HOUR).toISOString(),now),
    statement(env,`UPDATE file_revisions SET status='delete_pending',delete_after=? WHERE status='uploading' AND upload_deadline<=?`,now,now),
    statement(env,`UPDATE study_guide_revisions SET status='delete_pending',delete_after=? WHERE status='uploading' AND upload_deadline<=?`,now,now),
  ]);
  // A delayed/ambiguous R2 PUT can outlive the first delete attempt. Reconcile
  // a bounded private prefix page forever, even after a revision is tombstoned.
  // Never infer permission to delete unknown objects; every deletion needs its
  // durable revision record and an explicit terminal/superseded decision.
  const scan=await statement(env,'SELECT cursor,version FROM cleanup_state WHERE singleton=1').first<{cursor:string|null;version:number}>();
  if(scan) {
    const objects=await env.PRIVATE_FILES.list({prefix:'private/v1/',limit:5,...(scan.cursor?{cursor:scan.cursor}:{})});
    for(const object of objects.objects) {
      const revision=await statement(env,'SELECT id,status FROM file_revisions WHERE object_key=?',object.key).first<{id:string;status:string}>();
      const guideRevision=revision ? null : await statement(env,'SELECT id,status FROM study_guide_revisions WHERE html_object_key=? OR pdf_object_key=?',object.key,object.key).first<{id:string;status:string}>();
      if(revision?.status==='deleted') {
        await statement(env,"UPDATE file_revisions SET status='delete_pending',delete_after=?,deleted_at=NULL WHERE id=? AND status='deleted'",now,revision.id).run();
      } else if(guideRevision?.status==='deleted') {
        await statement(env,"UPDATE study_guide_revisions SET status='delete_pending',delete_after=?,deleted_at=NULL WHERE id=? AND status='deleted'",now,guideRevision.id).run();
      } else if(!revision && !guideRevision) console.error(JSON.stringify({event:'private_unassociated_object_requires_review'}));
    }
    await statement(env,'UPDATE cleanup_state SET cursor=?,scanned_at=?,version=version+1 WHERE singleton=1 AND version=?',objects.truncated?(objects.cursor??null):null,now,scan.version).run();
  }
  const rows=await statement(env,`SELECT * FROM file_revisions WHERE status='delete_pending' AND delete_after<=?
    AND NOT EXISTS(SELECT 1 FROM resources WHERE revision_id=file_revisions.id AND status IN ('published','unpublished'))
    AND NOT EXISTS(SELECT 1 FROM submissions WHERE candidate_revision_id=file_revisions.id AND status IN ${EDITABLE})
    ORDER BY delete_after,id LIMIT ?`,now,Math.min(10,Math.max(1,limit))).all<Revision>();
  for(const revision of rows.results) {
    try {
      await env.PRIVATE_FILES.delete(revision.object_key);
      await statement(env,`UPDATE file_revisions SET status='deleted',filename='removed',etag=NULL,deleted_at=?,last_delete_error=NULL,
        delete_attempts=delete_attempts+1 WHERE id=? AND status='delete_pending'`,now,revision.id).run();
    } catch {
      await statement(env,`UPDATE file_revisions SET delete_attempts=delete_attempts+1,last_delete_error='storage_delete_failed',delete_after=?
        WHERE id=? AND status='delete_pending'`,new Date(Date.now()+5*60000).toISOString(),revision.id).run();
      console.error(JSON.stringify({event:'private_cleanup_retry',revision_id:revision.id}));
    }
  }
  const guideRows=await statement(env,`SELECT * FROM study_guide_revisions WHERE status='delete_pending' AND delete_after<=?
    AND NOT EXISTS(SELECT 1 FROM study_guides WHERE (published_revision_id=study_guide_revisions.id AND status IN ('published','unpublished'))
      OR (current_revision_id=study_guide_revisions.id AND status IN ('draft','published','unpublished')))
    ORDER BY delete_after,id LIMIT ?`,now,Math.min(10,Math.max(1,limit))).all<StudyGuideRevision>();
  for(const rev of guideRows.results) {
    try {
      await env.PRIVATE_FILES.delete(rev.html_object_key);
      await env.PRIVATE_FILES.delete(rev.pdf_object_key);
      await statement(env,`UPDATE study_guide_revisions SET status='deleted',html_etag=NULL,pdf_etag=NULL,deleted_at=?,last_delete_error=NULL,
        delete_attempts=delete_attempts+1 WHERE id=? AND status='delete_pending'`,now,rev.id).run();
    } catch {
      await statement(env,`UPDATE study_guide_revisions SET delete_attempts=delete_attempts+1,last_delete_error='storage_delete_failed',delete_after=?
        WHERE id=? AND status='delete_pending'`,new Date(Date.now()+5*60000).toISOString(),rev.id).run();
      console.error(JSON.stringify({event:'study_guide_cleanup_retry',revision_id:rev.id}));
    }
  }
  return {processed:rows.results.length + guideRows.results.length};
}

export default {
  async scheduled(_event: unknown, env: ModerationEnv) {
    if(env.CLEANUP_ENABLED==='true') await runPrivateCleanup(env);
  },
  async fetch(request: Request, env: ModerationEnv, ctx: ExecutionContext): Promise<Response> {
    let cors: Record<string,string>={};
    try {
      const url=new URL(request.url),adminOrigin=exactOrigin(env.ADMIN_ORIGIN),publicOrigin=exactOrigin(env.PUBLIC_API_ORIGIN);
      const siteOrigin=resolveSiteOrigin(env);
      if(adminOrigin===publicOrigin || (siteOrigin && (siteOrigin===adminOrigin || siteOrigin===publicOrigin))) {
        throw new WorkerHttpError(503,'Server origins must be distinct.');
      }
      if(url.origin===adminOrigin) {
        let actor: string;
        try {
          actor=await authorizeAdmin(request,env);
        } catch(error) {
          if(error instanceof WorkerHttpError && error.status===401 && request.method==='GET' &&
            (url.pathname==='/' || url.pathname==='/index.html') &&
            request.headers.get('Sec-Fetch-Mode')==='navigate' && request.headers.get('Sec-Fetch-Dest')==='document') {
            return adminSessionRecovery(adminOrigin);
          }
          throw error;
        }
        if(url.pathname==='/admin/api/session' && request.method==='GET') return json({email:actor});
        if(url.pathname==='/admin/api/import' && request.method==='POST') return await operatorImport(request,env,actor);
        const importMatch=/^\/admin\/api\/import\/([^/]+)$/.exec(url.pathname);
        if(importMatch && request.method==='GET') {
          assertId(importMatch[1]);
          const prior=await findImport(env,importMatch[1]);
          if(!prior) {
            const hash=url.searchParams.get('file_sha256');
            if(hash && !SHA256.test(hash)) throw new WorkerHttpError(400,'Invalid SHA-256.');
            const duplicate=hash ? await statement(env,`SELECT submission_id FROM operator_imports WHERE file_sha256=?
              UNION ALL SELECT submission_id FROM contributor_authorizations WHERE file_sha256=? LIMIT 1`,hash,hash).first() : null;
            if(duplicate) return json({success:false,code:'duplicate_content',error:'Content already recorded. Review the existing submission.',...duplicate},409);
            return json({success:false,code:'import_not_found',error:'Import operation not found.'},404);
          }
          return importReceipt(prior);
        }
        if(url.pathname==='/admin/api/courses' && request.method==='GET') return json({courses});
        if(url.pathname==='/admin/api/analytics' && request.method==='GET') return await downloadAnalytics(env);
        if(url.pathname==='/admin/api/submissions' && request.method==='GET') return await listAdmin(url,env);
        if(url.pathname==='/admin/api/cleanup' && request.method==='POST') {await readJSON(request);return json(await runPrivateCleanup(env));}
        if(url.pathname==='/admin/api/study-guides') {
          if(request.method==='GET') return await listStudyGuides(url,env);
          if(request.method==='POST') return await uploadStudyGuide(request,env,actor);
          throw new WorkerHttpError(405,'Method not allowed.');
        }
        const guideMatch=/^\/admin\/api\/study-guides\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
        if(guideMatch) {
          const [,id,action]=guideMatch;assertId(id);
          if(!action && request.method==='GET') return json(await guideDetail(env,id));
          if(action?.startsWith('files/') && ['GET','HEAD'].includes(request.method)) {
            return await adminStudyGuideFile(request,env,id,action.slice(6),url.searchParams.get('artifact'));
          }
          if(action && request.method==='POST') return await studyGuideAction(request,env,actor,id,action);
          throw new WorkerHttpError(405,'Method not allowed.');
        }
        const match=/^\/admin\/api\/submissions\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
        if(match) {
          const [,id,action]=match;assertId(id);
          if(!action && request.method==='GET') return json(await detail(env,id));
          if(action?.startsWith('files/') && ['GET','HEAD'].includes(request.method)) return await adminFile(request,env,id,action.slice(6));
          if(action==='revisions' && request.method==='POST') return await replaceFile(request,env,actor,id);
          if(action && request.method==='POST') return await adminAction(request,env,actor,id,action);
          throw new WorkerHttpError(405,'Method not allowed.');
        }
        if(url.pathname.startsWith('/admin/api/')) throw new WorkerHttpError(404,'Endpoint not found.');
        if(!['GET','HEAD'].includes(request.method)) throw new WorkerHttpError(405,'Method not allowed.');
        const asset=await env.ASSETS.fetch(request);
        const headers=new Headers(asset.headers);
        for(const [key,value] of Object.entries(PRIVATE_HEADERS)) headers.set(key,value);
        headers.set('Content-Security-Policy',`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' ${publicOrigin}; font-src 'self'; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
        return new Response(asset.body,{status:asset.status,headers});
      }
      if(siteOrigin && url.origin===siteOrigin) {
        const slashMatch=/^\/guides\/([^/]+)\/$/.exec(url.pathname);
        if(slashMatch) {
          if(!['GET','HEAD'].includes(request.method)) throw new WorkerHttpError(405,'Method not allowed.');
          const valid=validateSlug(slashMatch[1]);
          if(!valid) return studyGuideNotFound();
          return new Response(null,{status:308,headers:{...PRIVATE_HEADERS,Location:`${siteOrigin}/guides/${valid}`}});
        }
        const guideMatch=/^\/guides\/([^/]+)$/.exec(url.pathname);
        if(guideMatch) {
          if(!['GET','HEAD'].includes(request.method)) throw new WorkerHttpError(405,'Method not allowed.');
          return await serveStudyGuide(request,env,guideMatch[1],ctx,siteOrigin,publicOrigin);
        }
        if(url.pathname==='/guides' || url.pathname.startsWith('/guides/')) {
          if(!['GET','HEAD'].includes(request.method)) throw new WorkerHttpError(405,'Method not allowed.');
          return studyGuideNotFound();
        }
        throw new WorkerHttpError(404,'Endpoint not found.');
      }
      if(url.origin!==publicOrigin || url.pathname.startsWith('/admin')) throw new WorkerHttpError(404,'Endpoint not found.');
      if(request.method==='GET' && url.pathname==='/resources') {cors={'Access-Control-Allow-Origin':'*'};return await listPublic(url,env,siteOrigin);}
      const fileMatch=/^\/download\/([^/]+)$/.exec(url.pathname);
      if(fileMatch && ['GET','HEAD'].includes(request.method)) {cors={'Access-Control-Allow-Origin':'*'};return await download(request,env,fileMatch[1],ctx);}
      if(!['/submit','/auth/verify'].includes(url.pathname)) throw new WorkerHttpError(404,'Endpoint not found.');
      const allowed=env.ALLOWED_ORIGIN.split(',').map(x=>exactOrigin(x.trim()));
      const origin=request.headers.get('Origin');
      if(!origin || !allowed.includes(origin)) throw new WorkerHttpError(403,'Origin is not permitted.');
      cors={'Access-Control-Allow-Origin':origin,'Vary':'Origin','Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Allow-Headers':'Authorization, Content-Type'};
      if(request.method==='OPTIONS') return json({success:true},200,cors);
      if(request.method!=='POST') throw new WorkerHttpError(405,'Method not allowed.');
      if(url.pathname==='/auth/verify') {await verifyContributor(request,env);return json({success:true,authorized:true},200,cors);}
      const response=await submission(request,env);
      for(const [key,value] of Object.entries(cors)) response.headers.set(key,value);
      return response;
    } catch(error) {
      if(error instanceof WorkerHttpError) return json({success:false,error:error.clientMessage},error.status,cors);
      console.error(JSON.stringify({event:'private_moderation_request_failed'}));
      return json({success:false,error:'The service could not complete this operation. Reload the record before retrying.'},503,cors);
    }
  },
};
