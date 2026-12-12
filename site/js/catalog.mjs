import { TRACKS, CATALOG_TYPES, CONFIG, FILE_POLICIES } from './config.mjs';

export const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/u;
const unsafeMetadata = /[<>\u202a-\u202e\u2066-\u2069]/u;
export function cleanText(value, min, max) {
  if (typeof value !== 'string' || CONTROL_CHARS.test(value) || unsafeMetadata.test(value)) return null;
  const clean = value.trim().replace(/[ \t]+/g, ' ');
  return clean.length >= min && clean.length <= max ? clean : null;
}
export function httpsUrl(value) {
  if (typeof value !== 'string' || CONTROL_CHARS.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

// Catalogs are published data only. Never read submission branches or receipts.
export function parseCatalog(courses, resources, { allowEmptySemester = false, downloadOrigin = null, guideOrigin = null } = {}) {
  const requireValid = (ok) => { if (!ok) throw new Error('The published catalog could not be read.'); };
  const clean = (v, min, max) => typeof v === 'string' && v === v.trim()
    && v.length >= min && v.length <= max && !CONTROL_CHARS.test(v);
  const object = v => v && typeof v === 'object' && !Array.isArray(v);
  requireValid(Array.isArray(courses) && courses.length > 0 && Array.isArray(resources));
  const byId = new Map();
  for (const course of courses) {
    requireValid(object(course) && /^\d{6,7}$/.test(course.id) && typeof course.id === 'string'
      && !byId.has(course.id) && clean(course.name, 2, 160)
      && Array.isArray(course.tracks) && course.tracks.length > 0
      && course.tracks.every(t => TRACKS.includes(t)) && new Set(course.tracks).size === course.tracks.length);
    byId.set(course.id, { ...course, resources: [] });
  }
  const seen = new Set();
  for (const resource of resources) {
    const isQuiz = resource?.type === 'Quiz';
    requireValid(object(resource) && clean(resource.id, 1, 80) && !seen.has(resource.id)
      && byId.has(resource.course_id) && CATALOG_TYPES.includes(resource.type)
      && clean(resource.title, 3, 120) && (clean(resource.semester, 4, 20) || (allowEmptySemester && resource.semester === ''))
      && (resource.contributor == null || clean(resource.contributor, 1, 40))
      && (isQuiz ? resource.asset_url == null : clean(resource.asset_url, 1, 4096) && httpsUrl(resource.asset_url))
      && typeof resource.created_at === 'string'
      && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(resource.created_at)
      && Number.isFinite(Date.parse(resource.created_at))
      && new Date(resource.created_at).toISOString() === resource.created_at);
    if (resource.type === 'Study Guide') {
      requireValid(clean(resource.guide_url, 1, 4096) && httpsUrl(resource.guide_url)
        && resource.quiz_url == null
        && (resource.scope == null || resource.scope === '' || cleanText(resource.scope, 1, 60) !== null)
        && (resource.version == null || resource.version === '' || (typeof resource.version === 'string' && /^v\d+(?:\.\d+)?$/.test(resource.version) && resource.version.length <= 16)));
      const guide = new URL(resource.guide_url);
      const slugMatch = /^\/guides\/([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(guide.pathname);
      requireValid(!!slugMatch && slugMatch[1].length >= 3 && slugMatch[1].length <= 80 && !guide.search && !guide.hash
        && (!guideOrigin || guide.origin === guideOrigin));
    } else if (isQuiz) {
      requireValid(clean(resource.quiz_url, 1, 4096) && httpsUrl(resource.quiz_url)
        && resource.guide_url == null
        && (resource.scope == null || resource.scope === '' || cleanText(resource.scope, 1, 60) !== null)
        && (resource.version == null || resource.version === '' || (typeof resource.version === 'string' && /^v\d+(?:\.\d+)?$/.test(resource.version) && resource.version.length <= 16))
        && (resource.item_count == null || (Number.isSafeInteger(resource.item_count) && resource.item_count >= 1 && resource.item_count <= 500))
        && (resource.total_marks == null || (Number.isSafeInteger(resource.total_marks) && resource.total_marks >= 1 && resource.total_marks <= 1000))
        && (resource.duration_minutes == null || (Number.isSafeInteger(resource.duration_minutes) && resource.duration_minutes >= 0 && resource.duration_minutes <= 360)));
      const quiz = new URL(resource.quiz_url);
      const slugMatch = /^\/quizzes\/([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(quiz.pathname);
      requireValid(!!slugMatch && slugMatch[1].length >= 3 && slugMatch[1].length <= 80 && !quiz.search && !quiz.hash
        && (!guideOrigin || quiz.origin === guideOrigin));
    } else {
      requireValid(resource.guide_url == null && resource.quiz_url == null);
    }
    if (downloadOrigin) {
      requireValid(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(resource.id));
      if (!isQuiz) {
        const download = new URL(resource.asset_url);
        requireValid(download.origin === downloadOrigin && download.pathname === `/download/${resource.id}`
          && !download.search && !download.hash);
      }
    }
    seen.add(resource.id);
    byId.get(resource.course_id).resources.push({
      ...resource,
      asset_url: isQuiz ? null : httpsUrl(resource.asset_url),
      ...(resource.type === 'Study Guide' ? { guide_url: httpsUrl(resource.guide_url) } : {}),
      ...(isQuiz ? { quiz_url: httpsUrl(resource.quiz_url) } : {}),
    });
  }
  for (const course of byId.values()) course.resources.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return { courses: [...byId.values()], byId, resourceCount: resources.length };
}

class CatalogChanged extends Error {}
async function readJson(url) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' }, cache: 'no-store', signal: AbortSignal.timeout(20000)
  });
  if (response.status === 409 && (await response.json().catch(() => null))?.code === 'catalog_changed') throw new CatalogChanged();
  if (!response.ok) throw new Error('The archive could not be loaded.');
  return response.json();
}

// Follow only opaque cursor tokens on the configured API. Never follow a supplied
// URL or fall back to an old static catalog: that could revive removed resources.
export async function loadPublishedResources(endpoint = CONFIG.resourcesEndpoint) {
  if (!httpsUrl(endpoint)) throw new Error('The resource API is not configured.');
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await readPublishedTraversal(endpoint); }
    catch (error) { if (!(error instanceof CatalogChanged)) throw error; }
  }
  throw new Error('The catalog is changing. Please try again shortly.');
}
async function readPublishedTraversal(endpoint) {
  const resources = [], cursors = new Set();
  let cursor = null;
  for (let page = 0; page < 100; page++) {
    const url = new URL(endpoint);
    if (cursor !== null) url.searchParams.set('cursor', cursor);
    const result = await readJson(url);
    if (!result || !Array.isArray(result.resources) || result.resources.length > 200
      || !(result.next_cursor === null || (typeof result.next_cursor === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(result.next_cursor)))) {
      throw new Error('The published resource list could not be read.');
    }
    resources.push(...result.resources);
    if (result.next_cursor === null) return resources;
    if (cursors.has(result.next_cursor)) throw new Error('The published resource list did not finish loading.');
    cursors.add(result.next_cursor); cursor = result.next_cursor;
  }
  throw new Error('The published resource list is too large to load.');
}

export async function loadCatalog() {
  const [courses, resources] = await Promise.all([
    readJson(new URL('../courses.json', import.meta.url)),
    CONFIG.privateModeration
      ? loadPublishedResources()
      : readJson(new URL('../resources.json', import.meta.url))
  ]);
  return parseCatalog(courses, resources, CONFIG.privateModeration
    ? {
        allowEmptySemester: true,
        downloadOrigin: new URL(CONFIG.resourcesEndpoint).origin,
        guideOrigin: CONFIG.siteOrigin ? new URL(CONFIG.siteOrigin).origin : null,
      }
    : {});
}

export function filterCourses(courses, query, track, hasMaterials = false) {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return courses.filter(course => (!hasMaterials || course.resources.length > 0)
    && (track === 'All' || course.tracks.includes(track))
    && terms.every(term => `${course.id} ${course.name} ${course.resources.map(r => r.title).join(' ')}`.toLocaleLowerCase().includes(term)));
}

export const COURSES_PER_PAGE = 20;
const validPage = value => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : 1;
export function paginateCourses(courses, requestedPage = 1) {
  const total = courses.length;
  const pages = Math.max(1, Math.ceil(total / COURSES_PER_PAGE));
  const page = Math.min(validPage(requestedPage), pages);
  const offset = (page - 1) * COURSES_PER_PAGE;
  return { courses: courses.slice(offset, offset + COURSES_PER_PAGE), page, pages, total,
    start: total ? offset + 1 : 0, end: Math.min(offset + COURSES_PER_PAGE, total) };
}

export function readRoute(href) {
  const params = new URL(href).searchParams;
  return {
    course: params.get('course') || '',
    about: params.get('view') === 'about',
    query: params.get('q') || '',
    track: TRACKS.includes(params.get('track')) ? params.get('track') : 'All',
    // Like the existing route fields, the first occurrence wins. Only "1" enables it.
    hasMaterials: params.get('hasMaterials') === '1',
    page: validPage(params.get('page'))
  };
}
export function routeUrl({ course = '', about = false, query = '', track = 'All', hasMaterials = false, page = 1 }, pathname = '/') {
  const params = new URLSearchParams();
  if (course) params.set('course', course);
  else if (about) params.set('view', 'about');
  if (query) params.set('q', query);
  if (TRACKS.includes(track)) params.set('track', track);
  if (hasMaterials === true) params.set('hasMaterials', '1');
  if (validPage(page) > 1) params.set('page', String(validPage(page)));
  return pathname + (params.size ? `?${params}` : '');
}

export async function validateFile(file) {
  if (!file || typeof file.slice !== 'function') return 'Choose a file to contribute.';
  if (!file.name?.trim() || CONTROL_CHARS.test(file.name)) return 'Choose a file with a valid filename.';
  if (!file.size) return 'This file is empty. Choose a file with content.';
  if (file.size > CONFIG.maxFileSize) return 'This file is too large. The limit is 24 MiB.';
  const extension = /\.[a-z0-9]+$/i.exec(file.name.trim())?.[0].toLowerCase();
  const policy = FILE_POLICIES[extension];
  if (!policy) return 'Choose a PDF, DOCX, ZIP, PNG or JPG file.';
  if (!policy.allowedMimes.has((file.type || '').split(';')[0].trim().toLowerCase())) {
    return 'The file type does not match its extension. Export it again in a supported format.';
  }
  try {
    const bytes = new Uint8Array(await file.slice(0, policy.signature.length).arrayBuffer());
    if (!policy.signature.every((byte, i) => bytes[i] === byte)) {
      return 'This file does not appear to be a valid ' + extension.slice(1).toUpperCase() + '. Choose another file.';
    }
  } catch { return 'This file could not be read. Please select it again.'; }
  return '';
}
