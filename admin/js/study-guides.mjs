import {
  MAX_GUIDE_HTML_BYTES,
  MAX_GUIDE_PDF_BYTES,
  validateSlug,
  validateStudyGuideHtml,
  validateStudyGuidePdf,
  validateVersion,
} from './study-guide-contract.mjs';

const GUIDE_STATUSES = {
  draft: 'Draft',
  published: 'Published',
  unpublished: 'Unpublished',
  removed: 'Permanently removed',
};
const BAD_TEXT = /[\x00-\x1f\x7f-\x9f<>\u202a-\u202e\u2066-\u2069]/u;
const number = new Intl.NumberFormat();

function safeGuideReaderUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && /^\/guides\/[a-z0-9-]+$/.test(url.pathname) &&
      !url.username && !url.password && !url.hash && !url.search ? url.href : null;
  } catch {
    return null;
  }
}

function safeGuidePdfUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && /^\/download\/[a-zA-Z0-9-]+$/.test(url.pathname) &&
      !url.username && !url.password && !url.hash && !url.search ? url.href : null;
  } catch {
    return null;
  }
}

function cleanText(value, label, min, max) {
  if (typeof value !== 'string' || BAD_TEXT.test(value)) throw new Error(`Invalid ${label}.`);
  const cleaned = value.trim().replace(/[ \t]+/g, ' ');
  if (cleaned.length < min || cleaned.length > max) throw new Error(`Invalid ${label}.`);
  return cleaned;
}

function inspectHtmlInert(html) {
  // DOMParser parses into a detached inert document: scripts/handlers never run.
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const title = doc.querySelector('title')?.textContent?.trim() || 'Untitled';
  const headingCount = doc.querySelectorAll('h1,h2,h3,h4,h5,h6').length;
  const hooks = [];
  if (doc.querySelector('a[data-export-pdf]')) hooks.push('data-export-pdf');
  if (doc.querySelector('a[data-guide-home]')) hooks.push('data-guide-home');
  if (doc.querySelector('a[data-guide-course]')) hooks.push('data-guide-course');
  if (doc.querySelector('a[data-guide-about]')) hooks.push('data-guide-about');
  return {title, headingCount, hooks};
}

function suggestNextVersion(version) {
  const m = /^v(\d+)$/.exec(version || '');
  return m ? `v${Number(m[1]) + 1}` : 'v2';
}

function formatBytesDetail(count) {
  const n = Number(count || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB (${number.format(n)} B)`;
  return `${(n / 1024 / 1024).toFixed(2)} MiB (${number.format(n)} B)`;
}

export function createStudyGuidesController(deps) {
  const {
    $, element, message, date, bytes, api, jsonPost, run, saveBlob,
    expired, courseLabel, openDecisionDialog, getSessionState,
  } = deps;

  let courses = [];
  let guidesListGeneration = 0;
  let guideDetail = null;
  let guideMetaDirty = false;
  let guideEditorDirty = false;
  let loadedEditorSource = null;
  let loadedEditorRevId = null;
  let createValidationSeq = 0;
  let editorValidationSeq = 0;
  let createValidationOk = false;
  let editorValidationOk = true;
  let createPendingBusy = false;

  function renderValidation(targetId, ok, summaryText, items = []) {
    const box = $(targetId);
    box.replaceChildren();
    box.hidden = false;
    box.className = ok ? 'notice compact validation-ok' : 'notice compact validation-error';
    box.append(element('p', summaryText));
    if (items.length) {
      const list = element('ul', undefined, 'validation-list');
      for (const item of items) list.append(element('li', item));
      box.append(list);
    }
  }

  function clearValidation(targetId) {
    const box = $(targetId);
    box.replaceChildren();
    box.hidden = true;
    box.className = 'help';
  }

  function setCourses(loaded) {
    courses = Array.isArray(loaded) ? loaded : [];
    for (const selectId of ['create-guide-course', 'guide-meta-course']) {
      const select = $(selectId);
      const currentValue = select.value;
      const options = courses.map(c => {
        const opt = element('option', `${c.id} · ${c.name}`);
        opt.value = c.id;
        return opt;
      });
      select.replaceChildren(...options);
      if (currentValue && courses.some(c => c.id === currentValue)) select.value = currentValue;
    }
  }

  function isDirty() {
    return guideMetaDirty || guideEditorDirty;
  }

  function hasOpenDialog() {
    return $('create-guide-dialog').open || $('guide-dialog').open;
  }

  function updateCarryForwardNote() {
    const hasHtml = Boolean($('guide-rev-html').files[0]) || guideEditorDirty;
    const hasPdf = Boolean($('guide-rev-pdf').files[0]);
    $('guide-carry-forward-note').hidden = !(hasHtml && !hasPdf);
  }

  function paintEnabled(sessionState = getSessionState()) {
    const {authorized, busy} = sessionState;
    for (const id of ['search-guides', 'refresh-guides', 'new-guide-button']) {
      $(id).disabled = busy || !authorized;
    }

    const createReady = authorized && !busy && !createPendingBusy;
    for (const control of $('create-guide-form').elements) {
      control.disabled = !createReady;
    }
    $('submit-create-guide').disabled = !createReady;
    $('create-guide-dialog').setAttribute('aria-busy', String(busy));

    const g = guideDetail?.guide;
    const removed = g?.status === 'removed';
    const writable = authorized && !busy && Boolean(g) && !removed;

    for (const control of $('guide-metadata-form').elements) {
      control.disabled = !writable;
    }
    for (const control of $('guide-revision-form').elements) {
      control.disabled = !writable;
    }
    for (const id of [
      'save-guide-metadata', 'toggle-guide-editor', 'validate-guide-html',
      'download-guide-html-source', 'discard-guide-html-edits', 'save-guide-revision',
      'publish-guide', 'unpublish-guide', 'remove-guide',
    ]) {
      $(id).disabled = !writable;
    }
    $('guide-html-source').disabled = !writable;
    $('guide-review-check').disabled = !writable;
    $('reload-guide').disabled = busy || !authorized || !g;
    $('check-guide-pdf').disabled = busy || !authorized || g?.status !== 'published';

    const hasReadyCandidate = Boolean(
      g?.current_revision_id &&
      (guideDetail?.revisions || []).some(r => r.id === g.current_revision_id && r.status === 'ready')
    );
    $('publish-guide').disabled ||= !$('guide-review-check').checked || !hasReadyCandidate;
    $('guide-dialog').setAttribute('aria-busy', String(busy));
  }

  async function validateCreateInputs({requireFiles = false} = {}) {
    const seq = ++createValidationSeq;
    const items = [];
    const errors = [];

    const slugInput = $('create-guide-slug').value;
    const validSlug = validateSlug(slugInput);
    if (slugInput.trim()) {
      if (!validSlug) {
        errors.push('Slug must be 3–80 lowercase letters, numbers, or single hyphens.');
        $('create-slug-hint').textContent = 'Invalid slug: use 3–80 lowercase letters, numbers, or single hyphens.';
      } else {
        $('create-slug-hint').textContent = `Valid slug: ${validSlug}`;
      }
    } else {
      $('create-slug-hint').textContent = '3–80 lowercase letters, numbers, or single hyphens.';
      if (requireFiles) errors.push('Slug is required.');
    }

    if (requireFiles) {
      try { cleanText($('create-guide-course').value, 'course', 6, 7); } catch (e) { errors.push(e.message); }
      try { cleanText($('create-guide-title').value, 'title', 3, 120); } catch (e) { errors.push(e.message); }
      try { cleanText($('create-guide-scope').value, 'scope', 0, 60); } catch (e) { errors.push(e.message); }
      try {
        const sem = cleanText($('create-guide-semester').value, 'semester', 0, 20);
        if (sem && sem.length < 4) errors.push('Semester must be blank or 4–20 characters.');
      } catch (e) { errors.push(e.message); }
      if (!validateVersion($('create-guide-version').value)) {
        errors.push('Version must look like v1 or v1.2.');
      }
    }

    const htmlFile = $('create-guide-html').files[0];
    const pdfFile = $('create-guide-pdf').files[0];
    if (requireFiles && !htmlFile) errors.push('Select a study guide HTML file.');
    if (requireFiles && !pdfFile) errors.push('Select a matching A4 PDF file.');

    if (htmlFile) {
      try {
        if (htmlFile.size > MAX_GUIDE_HTML_BYTES) throw new Error('Study guide HTML exceeds 2 MiB.');
        const buf = new Uint8Array(await htmlFile.arrayBuffer());
        if (seq !== createValidationSeq) return false;
        const info = await validateStudyGuideHtml(buf);
        if (seq !== createValidationSeq) return false;
        const parsed = inspectHtmlInert(info.html);
        const scriptDirective = info.scriptSha256 ? `'sha256-${info.scriptSha256}'` : "'none'";
        items.push(`HTML: valid (${formatBytesDetail(info.byteLength)} · SHA-256 ${info.htmlSha256.slice(0, 12)}…)`);
        items.push(`CSP: script-src ${scriptDirective}`);
        items.push(`Inert DOM check: title "${parsed.title}" · ${parsed.headingCount} heading${parsed.headingCount === 1 ? '' : 's'}`);
        items.push(`Detected hooks: ${parsed.hooks.length ? parsed.hooks.join(', ') : 'None detected'}`);
      } catch (err) {
        if (seq !== createValidationSeq) return false;
        errors.push(`HTML: ${err.message}`);
      }
    }

    if (pdfFile) {
      try {
        if (pdfFile.size > MAX_GUIDE_PDF_BYTES) throw new Error('Study guide PDF exceeds 24 MiB.');
        const buf = new Uint8Array(await pdfFile.arrayBuffer());
        if (seq !== createValidationSeq) return false;
        const info = await validateStudyGuidePdf(buf);
        if (seq !== createValidationSeq) return false;
        items.push(`PDF: valid (${formatBytesDetail(info.byteLength)} · SHA-256 ${info.pdfSha256.slice(0, 12)}…)`);
      } catch (err) {
        if (seq !== createValidationSeq) return false;
        errors.push(`PDF: ${err.message}`);
      }
    }

    if (!htmlFile && !pdfFile && !errors.length) {
      $('create-validation-summary').hidden = true;
      createValidationOk = false;
      return false;
    }

    const ok = errors.length === 0 && Boolean(htmlFile && pdfFile && validSlug);
    createValidationOk = ok;
    if (errors.length) {
      renderValidation('create-validation-summary', false, 'Pre-save validation failed:', [...errors, ...items]);
    } else if (ok) {
      renderValidation('create-validation-summary', true, 'Pre-save validation passed. Ready to create draft.', items);
    } else {
      renderValidation('create-validation-summary', true, 'File validation passed. Complete the remaining fields to create the draft.', items);
    }
    return ok;
  }

  async function validateEditorHtml(textValue, targetId = 'guide-html-validation') {
    const seq = ++editorValidationSeq;
    try {
      const encoded = new TextEncoder().encode(textValue);
      if (encoded.byteLength > MAX_GUIDE_HTML_BYTES) {
        throw new Error('Study guide HTML must be between 1 byte and 2 MiB.');
      }
      const info = await validateStudyGuideHtml(encoded);
      if (seq !== editorValidationSeq) return null;
      const parsed = inspectHtmlInert(info.html);
      const scriptDirective = info.scriptSha256 ? `'sha256-${info.scriptSha256}'` : "'none'";
      renderValidation(targetId, true, 'HTML validation passed.', [
        `Size: ${formatBytesDetail(info.byteLength)} · SHA-256 ${info.htmlSha256.slice(0, 12)}…`,
        `CSP: script-src ${scriptDirective}`,
        `Inert DOM check: title "${parsed.title}" · ${parsed.headingCount} heading${parsed.headingCount === 1 ? '' : 's'}`,
        `Detected hooks: ${parsed.hooks.length ? parsed.hooks.join(', ') : 'None detected'}`,
      ]);
      editorValidationOk = true;
      return info;
    } catch (err) {
      if (seq !== editorValidationSeq) return null;
      editorValidationOk = false;
      renderValidation(targetId, false, `HTML validation failed: ${err.message}`);
      return null;
    }
  }

  async function downloadGuideArtifact(guide, rev, artifact) {
    let response;
    try {
      response = await fetch(
        `/admin/api/study-guides/${encodeURIComponent(guide.id)}/files/${encodeURIComponent(rev.id)}?artifact=${artifact}`,
        {credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(120000)},
      );
    } catch {
      expired();
      throw new Error('Private download could not be confirmed. Check your connection or sign in again, then retry.');
    }
    if (response.status === 401 || response.status === 403) {
      expired();
      throw new Error('Sign in again to inspect private study guide files.');
    }
    if (!response.ok) {
      throw new Error('This study guide artifact is unavailable. Reload the guide and retry.');
    }
    const blob = await response.blob();
    saveBlob(blob, `guide-${guide.slug}-${rev.version_label}.${artifact}`);
    message(`Private ${artifact.toUpperCase()} download prepared.`, 'guide-status');
  }

  async function fetchGuideHtmlText(guideId, revisionId) {
    let response;
    try {
      response = await fetch(
        `/admin/api/study-guides/${encodeURIComponent(guideId)}/files/${encodeURIComponent(revisionId)}?artifact=html`,
        {credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(120000)},
      );
    } catch {
      expired();
      throw new Error('Could not load HTML source. Check your connection or sign in again, then retry.');
    }
    if (response.status === 401 || response.status === 403) {
      expired();
      throw new Error('Your Access session is unavailable or this identity is not an administrator.');
    }
    if (!response.ok) {
      throw new Error('Current study guide HTML is unavailable. Reload the guide and retry.');
    }
    return await response.text();
  }

  async function loadGuides() {
    const generation = ++guidesListGeneration;
    message('Loading study guides…');
    const query = new URLSearchParams();
    const status = $('guides-status-filter').value;
    const search = $('guides-search').value.trim();
    if (status) query.set('status', status);
    if (search) query.set('search', search);
    const qs = query.toString();
    const result = await api('/study-guides' + (qs ? `?${qs}` : ''));
    if (generation !== guidesListGeneration) return;

    const list = $('guides-list');
    list.replaceChildren();
    const rows = result.study_guides || [];
    for (const item of rows) {
      const card = element('article', undefined, 'record');
      const info = element('div');
      const titleBtn = element('button', item.title || 'Untitled study guide');
      titleBtn.type = 'button';
      titleBtn.addEventListener('click', () => run(() => openGuide(item.id), 'status'));
      info.append(titleBtn);

      const course = courses.find(c => c.id === item.course_id);
      info.append(element('p', [
        item.course_id,
        course?.name,
        item.slug,
        item.version,
        item.scope,
        item.semester,
      ].filter(Boolean).join(' · ')));
      info.append(element('p', `Updated ${date(item.updated_at)} · ${number.format(item.view_count ?? 0)} views · ${number.format(item.download_count ?? 0)} downloads`));

      const badges = element('div', undefined, 'badge-group');
      badges.append(element('span', GUIDE_STATUSES[item.status] || item.status, 'badge'));
      if (item.has_unpublished_changes === true) {
        badges.append(element('span', 'Unpublished draft ready', 'badge badge-draft-ready'));
      }
      card.append(info, badges);
      list.append(card);
    }
    if (!list.children.length) list.append(element('p', 'No matching study guides.', 'notice'));
    message(rows.length ? `${rows.length} study guide${rows.length === 1 ? '' : 's'} loaded.` : 'No matching study guides.');
  }

  async function refreshGuidesAfterWrite() {
    try {
      await loadGuides();
    } catch {
      message('The study guide change was saved. Refresh the list after reconnecting.');
    }
  }

  function paintGuide({preserveMetadata = false, preserveEditor = false} = {}) {
    const g = guideDetail.guide;
    const removed = g.status === 'removed';
    if (!preserveMetadata) guideMetaDirty = false;
    if (!preserveEditor) {
      guideEditorDirty = false;
      loadedEditorSource = null;
      loadedEditorRevId = null;
      $('guide-editor-panel').hidden = true;
      $('toggle-guide-editor').setAttribute('aria-expanded', 'false');
      $('toggle-guide-editor').textContent = 'Open HTML source editor';
      $('guide-html-source').value = '';
      clearValidation('guide-html-validation');
    }
    clearValidation('guide-rev-validation');

    $('guide-state').textContent = GUIDE_STATUSES[g.status] || g.status;
    $('guide-heading').textContent = g.title;
    $('guide-reference').textContent = `Reference ${g.id} · Slug ${g.slug} · Record v${g.record_version} · Updated ${date(g.updated_at)}`;

    const reasonNotice = $('guide-reason-notice');
    reasonNotice.replaceChildren();
    reasonNotice.hidden = !g.reason;
    if (g.reason) reasonNotice.append(element('p', `Decision reason: ${g.reason}`));

    $('guide-live-meta-note').hidden = g.status !== 'published';
    $('guide-meta-slug').value = g.slug;
    $('guide-meta-live-version').value = g.version;
    if (!preserveMetadata) {
      $('guide-meta-title').value = g.title || '';
      $('guide-meta-course').value = g.course_id || '';
      $('guide-meta-scope').value = g.scope || '';
      $('guide-meta-semester').value = g.semester || '';
    }

    const revList = $('guide-revisions');
    revList.replaceChildren();
    for (const rev of guideDetail.revisions || []) {
      const row = element('div', undefined, 'file-row');
      const labels = [];
      if (rev.id === g.current_revision_id) labels.push('Current candidate');
      if (rev.id === g.published_revision_id) labels.push('Published live');
      const scriptSummary = rev.script_sha256 ? `script-src 'sha256-${rev.script_sha256}'` : "script-src 'none'";
      row.append(
        element('strong', [rev.version_label, labels.join(' / ')].filter(Boolean).join(' · ')),
        element('p', `HTML ${bytes(rev.html_size)} (SHA-256 ${rev.html_sha256.slice(0, 12)}…) · ${scriptSummary}`),
        element('p', `PDF ${bytes(rev.pdf_size)} (SHA-256 ${rev.pdf_sha256.slice(0, 12)}…) · ${rev.status} · ${date(rev.created_at)} · ${rev.created_by}`),
      );
      if (rev.status === 'ready' && !removed) {
        const actions = element('div', undefined, 'actions');
        const dlHtml = element('button', 'Download HTML', 'text-button');
        dlHtml.type = 'button';
        dlHtml.addEventListener('click', () => run(() => downloadGuideArtifact(g, rev, 'html'), 'guide-status'));
        const dlPdf = element('button', 'Download PDF', 'text-button');
        dlPdf.type = 'button';
        dlPdf.addEventListener('click', () => run(() => downloadGuideArtifact(g, rev, 'pdf'), 'guide-status'));
        actions.append(dlHtml, dlPdf);
        row.append(actions);
      }
      revList.append(row);
    }
    if (!revList.children.length) revList.append(element('p', 'No retained study guide revisions.', 'help'));

    const candidateRev = (guideDetail.revisions || []).find(r => r.id === g.current_revision_id && r.status === 'ready');
    if (!preserveEditor) {
      $('guide-rev-version').value = suggestNextVersion(candidateRev?.version_label || g.version);
      $('guide-rev-html').value = '';
      $('guide-rev-pdf').value = '';
    }
    updateCarryForwardNote();

    $('toggle-guide-editor').hidden = removed || !candidateRev;
    if (removed || !candidateRev) $('guide-editor-panel').hidden = true;
    $('guide-revision-form').hidden = removed;

    $('publish-guide').hidden = removed;
    $('unpublish-guide').hidden = g.status !== 'published';
    $('remove-guide').hidden = removed;
    $('guide-review-check-label').hidden = removed;
    $('guide-review-check').checked = false;

    if (removed) {
      $('guide-candidate-summary').textContent = 'This study guide has been permanently removed. Stored HTML and PDF files are queued for deletion.';
    } else if (guideDetail.has_unpublished_changes) {
      $('guide-candidate-summary').textContent = `A newer private candidate (${candidateRev?.version_label || 'staged'}) is ready to replace the currently published version (${g.version}).`;
    } else if (g.status === 'published') {
      $('guide-candidate-summary').textContent = `Version ${g.version} is currently published. Save a new revision above to stage an updated candidate.`;
    } else {
      $('guide-candidate-summary').textContent = `Guide is ${g.status}. Inspect the candidate HTML and PDF before publishing.`;
    }

    const publicState = $('guide-public-state');
    publicState.hidden = g.status !== 'published';
    if (g.status === 'published') {
      $('guide-public-description').textContent = `Public reader and PDF download are active for ${g.title} (${g.version}). Views: ${number.format(g.view_count ?? 0)} · Downloads: ${number.format(g.download_count ?? 0)}.`;
      $('guide-pdf-availability').textContent = '';
      const readerUrl = safeGuideReaderUrl(guideDetail.public_guide_url);
      const pdfUrl = safeGuidePdfUrl(guideDetail.public_pdf_url);
      $('guide-public-reader-link').hidden = !readerUrl;
      $('guide-public-pdf-link').hidden = !pdfUrl;
      $('check-guide-pdf').hidden = !pdfUrl;
      if (readerUrl) $('guide-public-reader-link').href = readerUrl;
      if (pdfUrl) $('guide-public-pdf-link').href = pdfUrl;
    }

    const auditList = $('guide-audit-list');
    auditList.replaceChildren();
    for (const event of guideDetail.audit || []) {
      const li = element('li', event.action.replaceAll('_', ' '));
      li.append(element('span', [date(event.created_at), event.actor, event.reason].filter(Boolean).join(' · ')));
      auditList.append(li);
    }

    paintEnabled();
  }

  async function openGuide(id) {
    guideDetail = await api(`/study-guides/${encodeURIComponent(id)}`);
    paintGuide();
    message('', 'guide-status');
    $('guide-dialog').showModal();
    $('guide-heading').focus();
  }

  function closeCreateDialog() {
    if (getSessionState().busy) return;
    $('create-guide-dialog').close();
  }

  function closeGuideDialog() {
    if (getSessionState().busy) return;
    if (isDirty() && !confirm('Close and discard unsaved metadata or HTML source edits?')) return;
    $('guide-dialog').close();
    guideDetail = null;
    guideMetaDirty = false;
    guideEditorDirty = false;
    loadedEditorSource = null;
    loadedEditorRevId = null;
  }

  function requireSavedGuideState() {
    if (guideMetaDirty || guideEditorDirty) {
      throw new Error('Save unsaved metadata and source edits before deciding.');
    }
  }

  // Event wiring
  $('guides-filter-form').addEventListener('submit', event => {
    event.preventDefault();
    run(() => loadGuides(), 'status');
  });
  $('guides-status-filter').addEventListener('change', () => run(() => loadGuides(), 'status'));
  $('refresh-guides').addEventListener('click', () => run(() => loadGuides(), 'status'));

  $('new-guide-button').addEventListener('click', () => {
    if (!getSessionState().authorized || getSessionState().busy) return;
    $('create-guide-form').reset();
    $('create-guide-version').value = 'v1';
    $('create-slug-hint').textContent = '3–80 lowercase letters, numbers, or single hyphens.';
    $('create-validation-summary').replaceChildren();
    $('create-validation-summary').hidden = true;
    createValidationOk = false;
    message('', 'create-guide-status');
    paintEnabled();
    $('create-guide-dialog').showModal();
    $('create-guide-heading').focus();
  });

  $('close-create-guide').addEventListener('click', closeCreateDialog);
  $('cancel-create-guide').addEventListener('click', closeCreateDialog);
  $('create-guide-dialog').addEventListener('cancel', event => {
    event.preventDefault();
    closeCreateDialog();
  });

  for (const id of ['create-guide-slug', 'create-guide-html', 'create-guide-pdf']) {
    $(id).addEventListener(id === 'create-guide-slug' ? 'input' : 'change', () => {
      validateCreateInputs({requireFiles: false});
    });
  }

  $('create-guide-form').addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      const valid = await validateCreateInputs({requireFiles: true});
      if (!valid || !createValidationOk) {
        throw new Error('Fix the study guide validation errors before creating the draft.');
      }
      const slug = validateSlug($('create-guide-slug').value);
      const version = validateVersion($('create-guide-version').value);
      const course_id = cleanText($('create-guide-course').value, 'course', 6, 7);
      const title = cleanText($('create-guide-title').value, 'title', 3, 120);
      const scope = cleanText($('create-guide-scope').value, 'scope', 0, 60);
      const semester = cleanText($('create-guide-semester').value, 'semester', 0, 20);
      const htmlFile = $('create-guide-html').files[0];
      const pdfFile = $('create-guide-pdf').files[0];

      const form = new FormData();
      form.set('create_only', 'true');
      form.set('course_id', course_id);
      form.set('slug', slug);
      form.set('title', title);
      form.set('scope', scope);
      form.set('semester', semester);
      form.set('version', version);
      form.set('html', htmlFile, htmlFile.name);
      form.set('pdf', pdfFile, pdfFile.name);

      const created = await api('/study-guides', {method: 'POST', body: form});
      $('create-guide-dialog').close();
      guideDetail = created;
      paintGuide();
      message('Study guide draft created privately. Inspect and publish when ready.', 'guide-status');
      $('guide-dialog').showModal();
      $('guide-heading').focus();
      await refreshGuidesAfterWrite();
    }, 'create-guide-status');
  });

  $('close-guide').addEventListener('click', closeGuideDialog);
  $('guide-dialog').addEventListener('cancel', event => {
    event.preventDefault();
    closeGuideDialog();
  });

  $('reload-guide').addEventListener('click', () => run(async () => {
    if (isDirty() && !confirm('Reload study guide and discard unsaved metadata or HTML edits?')) return;
    guideDetail = await api(`/study-guides/${encodeURIComponent(guideDetail.guide.id)}`);
    paintGuide();
    message('Study guide reloaded.', 'guide-status');
  }, 'guide-status'));

  $('guide-metadata-form').addEventListener('input', () => {
    guideMetaDirty = true;
    $('guide-review-check').checked = false;
    paintEnabled();
  });

  $('guide-metadata-form').addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      const g = guideDetail.guide;
      const payload = {
        record_version: g.record_version,
        course_id: cleanText($('guide-meta-course').value, 'course', 6, 7),
        title: cleanText($('guide-meta-title').value, 'title', 3, 120),
        scope: cleanText($('guide-meta-scope').value, 'scope', 0, 60),
        semester: cleanText($('guide-meta-semester').value, 'semester', 0, 20),
      };
      if (payload.semester && payload.semester.length < 4) {
        throw new Error('Semester must have 4–20 characters or be empty.');
      }
      guideDetail = await jsonPost(`/study-guides/${encodeURIComponent(g.id)}/metadata`, payload);
      guideMetaDirty = false;
      paintGuide({preserveEditor: true});
      message(
        guideDetail.guide.status === 'published'
          ? 'Metadata saved and live catalog updated immediately.'
          : 'Study guide metadata saved.',
        'guide-status',
      );
      await refreshGuidesAfterWrite();
    }, 'guide-status');
  });

  $('toggle-guide-editor').addEventListener('click', () => run(async () => {
    const panel = $('guide-editor-panel');
    if (!panel.hidden) {
      panel.hidden = true;
      $('toggle-guide-editor').setAttribute('aria-expanded', 'false');
      $('toggle-guide-editor').textContent = 'Open HTML source editor';
      return;
    }
    const g = guideDetail.guide;
    const revId = g.current_revision_id;
    if (!revId) throw new Error('No ready revision is available to edit.');
    if (loadedEditorRevId !== revId || loadedEditorSource === null) {
      const textSource = await fetchGuideHtmlText(g.id, revId);
      loadedEditorSource = textSource;
      loadedEditorRevId = revId;
      $('guide-html-source').value = textSource;
      guideEditorDirty = false;
    }
    panel.hidden = false;
    $('toggle-guide-editor').setAttribute('aria-expanded', 'true');
    $('toggle-guide-editor').textContent = 'Hide HTML source editor';
    await validateEditorHtml($('guide-html-source').value);
    updateCarryForwardNote();
    paintEnabled();
  }, 'guide-status'));

  $('guide-html-source').addEventListener('input', () => {
    guideEditorDirty = loadedEditorSource !== null ? $('guide-html-source').value !== loadedEditorSource : Boolean($('guide-html-source').value);
    $('guide-review-check').checked = false;
    updateCarryForwardNote();
    validateEditorHtml($('guide-html-source').value);
    paintEnabled();
  });

  $('validate-guide-html').addEventListener('click', () => run(async () => {
    await validateEditorHtml($('guide-html-source').value);
  }, 'guide-status'));

  $('download-guide-html-source').addEventListener('click', () => run(async () => {
    const g = guideDetail.guide;
    const blob = new Blob([$('guide-html-source').value], {type: 'text/html; charset=utf-8'});
    saveBlob(blob, `${g.slug}-edited.html`);
    message('Edited HTML source exported locally (plain source download only; local file:// copies do not inherit the Worker HTTP CSP).', 'guide-status');
  }, 'guide-status'));

  $('discard-guide-html-edits').addEventListener('click', () => run(async () => {
    if (loadedEditorSource === null) return;
    $('guide-html-source').value = loadedEditorSource;
    guideEditorDirty = false;
    updateCarryForwardNote();
    await validateEditorHtml($('guide-html-source').value);
    paintEnabled();
    message('Unsaved HTML source edits discarded.', 'guide-status');
  }, 'guide-status'));

  for (const id of ['guide-rev-html', 'guide-rev-pdf']) {
    $(id).addEventListener('change', () => {
      updateCarryForwardNote();
      clearValidation('guide-rev-validation');
    });
  }

  $('guide-revision-form').addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      const g = guideDetail.guide;
      const version = validateVersion($('guide-rev-version').value);
      if (!version) throw new Error('Invalid version. Use e.g. v1 or v1.2.');

      const htmlUpload = $('guide-rev-html').files[0] || null;
      const pdfUpload = $('guide-rev-pdf').files[0] || null;
      const useEditorHtml = !htmlUpload && guideEditorDirty;

      if (!htmlUpload && !useEditorHtml && !pdfUpload) {
        throw new Error('Edit HTML in the source editor, attach an HTML file, or attach a PDF file.');
      }

      let htmlFileToSend = htmlUpload;
      if (htmlUpload) {
        if (htmlUpload.size > MAX_GUIDE_HTML_BYTES) throw new Error('Study guide HTML exceeds 2 MiB.');
        const buf = new Uint8Array(await htmlUpload.arrayBuffer());
        await validateStudyGuideHtml(buf);
      } else if (useEditorHtml) {
        const sourceText = $('guide-html-source').value;
        const info = await validateEditorHtml(sourceText);
        if (!info || !editorValidationOk) {
          throw new Error('Fix HTML validation errors in the source editor before saving.');
        }
        htmlFileToSend = new File([sourceText], `${g.slug}-${version}.html`, {type: 'text/html; charset=utf-8'});
      }

      if (pdfUpload) {
        if (pdfUpload.size > MAX_GUIDE_PDF_BYTES) throw new Error('Study guide PDF exceeds 24 MiB.');
        const buf = new Uint8Array(await pdfUpload.arrayBuffer());
        await validateStudyGuidePdf(buf);
      }

      const form = new FormData();
      form.set('record_version', String(g.record_version));
      form.set('version', version);
      if (htmlFileToSend) form.set('html', htmlFileToSend, htmlFileToSend.name);
      if (pdfUpload) form.set('pdf', pdfUpload, pdfUpload.name);

      guideDetail = await api(`/study-guides/${encodeURIComponent(g.id)}/revisions`, {method: 'POST', body: form});
      guideEditorDirty = false;
      paintGuide({preserveMetadata: guideMetaDirty});
      message('Candidate revision saved privately. Review and publish when ready.', 'guide-status');
      await refreshGuidesAfterWrite();
    }, 'guide-status');
  });

  $('guide-review-check').addEventListener('change', () => paintEnabled());

  $('publish-guide').addEventListener('click', () => run(async () => {
    requireSavedGuideState();
    if (!$('guide-review-check').checked) {
      throw new Error('Inspect and confirm the candidate revision checkbox before publishing.');
    }
    const g = guideDetail.guide;
    guideDetail = await jsonPost(`/study-guides/${encodeURIComponent(g.id)}/publish`, {
      record_version: g.record_version,
      revision_id: g.current_revision_id,
    });
    paintGuide();
    message('Candidate revision published. Public guide reader and PDF download are live.', 'guide-status');
    await refreshGuidesAfterWrite();
  }, 'guide-status'));

  function openGuideDecision(action) {
    if (getSessionState().busy || !getSessionState().authorized) return;
    try {
      requireSavedGuideState();
    } catch (err) {
      message(err.message, 'guide-status');
      return;
    }
    const g = guideDetail.guide;
    const isUnpublish = action === 'unpublish';
    openDecisionDialog({
      title: isUnpublish ? 'Unpublish study guide' : 'Permanently remove study guide',
      explanation: isUnpublish
        ? 'Public access to both the interactive HTML reader and PDF download stops immediately. Private revisions stay intact for editing and later republication.'
        : 'Public access is revoked immediately. All study guide revisions in private storage are queued for permanent deletion and cannot be restored. Previously downloaded copies cannot be recalled.',
      confirmLabel: isUnpublish ? 'Unpublish study guide' : 'Permanently remove study guide',
      isWritable: () => getSessionState().authorized && !getSessionState().busy && Boolean(guideDetail) && guideDetail.guide.status !== 'removed',
      onConfirm: async reason => {
        guideDetail = await jsonPost(`/study-guides/${encodeURIComponent(g.id)}/${action}`, {
          record_version: guideDetail.guide.record_version,
          reason,
        });
        paintGuide();
        message(
          isUnpublish
            ? 'Public access revoked. Study guide revisions remain private.'
            : 'Public access revoked. Study guide files are queued for permanent deletion.',
          'guide-status',
        );
        await refreshGuidesAfterWrite();
      },
    });
  }

  $('unpublish-guide').addEventListener('click', () => openGuideDecision('unpublish'));
  $('remove-guide').addEventListener('click', () => openGuideDecision('remove'));

  $('check-guide-pdf').addEventListener('click', () => run(async () => {
    const url = safeGuidePdfUrl(guideDetail?.public_pdf_url);
    if (!url) throw new Error('Public PDF download link is unavailable.');
    $('guide-pdf-availability').textContent = 'Checking without administrator cookies…';
    const response = await fetch(url, {method: 'HEAD', credentials: 'omit', cache: 'no-store', redirect: 'error'});
    $('guide-pdf-availability').textContent = response.ok
      ? 'Anonymous PDF download is currently available.'
      : [404, 410].includes(response.status)
        ? 'Anonymous PDF download is unavailable.'
        : `Availability check returned ${response.status}; inspect the API configuration.`;
  }, 'guide-status'));

  return {
    setCourses,
    loadGuides,
    paintEnabled,
    isDirty,
    hasOpenDialog,
  };
}
