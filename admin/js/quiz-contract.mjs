/** Shared Web-standard validator for interactive Quiz HTML & declarative JSON packages. */
export const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const VERSION_REGEX = /^v\d+(?:\.\d+)?$/;
export const MAX_QUIZ_HTML_BYTES = 2 * 1024 * 1024;
export const NORMALIZE_OPS = new Set(['trim', 'lowercase', 'collapseWhitespace']);
export const MAX_COMMAND_RULES = 12;
export const MAX_PATTERN_LENGTH = 300;

const COURSE_ID_REGEX = /^\d{6,7}$/;
const IDENTIFIER_REGEX = /^[A-Za-z0-9_-]{1,40}$/;
const MODE_PARAM_REGEX = /^[a-z][a-z0-9_-]{0,23}$/i;
const OPTION_KEY_REGEX = /^[A-Za-z0-9_-]{1,16}$/;
const ENGINE_SRC_REGEX = /^\/quiz-engine\.js(?:\?v=quiz-\d+)?$/;
const META_CONTROL_REGEX = /[\x00-\x1f\x7f-\x9f<>\u202a-\u202e\u2066-\u2069]/u;
const CONTENT_CONTROL_REGEX = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;
const SINGLELINE_CONTENT_CONTROL_REGEX = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;

const LABEL_KEYS = new Set([
  'copyButton',
  'weakSpotsReportHeading',
  'copySuccessToast',
  'reportHeading',
  'perfectSummary',
]);

/** @param {unknown} value */
export function validateSlug(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 3 || trimmed.length > 80 || !SLUG_REGEX.test(trimmed)) return null;
  return trimmed;
}

/** @param {unknown} value */
export function validateVersion(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 2 || trimmed.length > 16 || !VERSION_REGEX.test(trimmed)) return null;
  return trimmed;
}

/** @param {unknown} value */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @param {string} label @param {number} min @param {number} max */
function requireMetaText(value, label, min, max) {
  if (typeof value !== 'string' || META_CONTROL_REGEX.test(value)) {
    throw new Error(`Invalid quiz ${label}.`);
  }
  const cleaned = value.trim().replace(/[ \t]+/g, ' ');
  if (cleaned.length < min || cleaned.length > max) {
    throw new Error(`Invalid quiz ${label}.`);
  }
  return cleaned;
}

/** @param {unknown} value @param {string} label @param {number} min @param {number} max @param {{multiline?: boolean}} [opts] */
function requireContentText(value, label, min, max, {multiline = false} = {}) {
  const controlRegex = multiline ? CONTENT_CONTROL_REGEX : SINGLELINE_CONTENT_CONTROL_REGEX;
  if (typeof value !== 'string' || controlRegex.test(value)) {
    throw new Error(`Invalid quiz ${label}.`);
  }
  const trimmed = multiline ? value.replace(/\r\n/g, '\n') : value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw new Error(`Invalid quiz ${label}.`);
  }
  return trimmed;
}

/** @param {string} pattern */
function hasNestedQuantifier(pattern) {
  let inCharClass = false;
  const groupStack = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      groupStack.push({hasQuantifier: false});
      continue;
    }
    if (ch === ')') {
      const popped = groupStack.pop();
      if (!popped) continue;
      let j = i + 1;
      while (j < pattern.length && /\s/.test(pattern[j])) j++;
      const next = pattern[j];
      const quantified = next === '+' || next === '*' || next === '{';
      if (quantified) {
        if (popped.hasQuantifier) return true;
        if (groupStack.length) groupStack[groupStack.length - 1].hasQuantifier = true;
      } else if (popped.hasQuantifier && groupStack.length) {
        groupStack[groupStack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    if ((ch === '+' || ch === '*' || ch === '{') && groupStack.length) {
      groupStack[groupStack.length - 1].hasQuantifier = true;
    }
  }
  return false;
}

/** @param {unknown} rawRule @param {string} context */
function validateRegexRule(rawRule, context) {
  if (!isPlainObject(rawRule)) {
    throw new Error(`${context}: validation rule must be an object.`);
  }
  for (const key of Object.keys(rawRule)) {
    if (key !== 'pattern' && key !== 'flags') {
      throw new Error(`${context}: unexpected validation rule field (${key}).`);
    }
  }
  if (typeof rawRule.pattern !== 'string' || rawRule.pattern.length < 1 || rawRule.pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`${context}: rule pattern must be 1–${MAX_PATTERN_LENGTH} characters.`);
  }
  if (rawRule.pattern.includes('\0')) {
    throw new Error(`${context}: rule pattern contains an invalid null byte.`);
  }
  const flags = rawRule.flags ?? '';
  if (typeof flags !== 'string' || (flags !== '' && flags !== 'i')) {
    throw new Error(`${context}: rule flags must be empty or "i".`);
  }
  if (hasNestedQuantifier(rawRule.pattern)) {
    throw new Error(`${context}: nested quantifier regex patterns are not permitted.`);
  }
  try {
    new RegExp(rawRule.pattern, flags);
  } catch {
    throw new Error(`${context}: invalid regular expression pattern.`);
  }
}

/** @param {unknown} validation @param {string} context */
function validateCommandValidation(validation, context) {
  if (!isPlainObject(validation)) {
    throw new Error(`${context}: command validation object is required.`);
  }
  for (const key of Object.keys(validation)) {
    if (!['normalize', 'allMatch', 'anyMatch', 'noneMatch'].includes(key)) {
      throw new Error(`${context}: unexpected validation field (${key}).`);
    }
  }
  if (validation.normalize !== undefined) {
    if (!Array.isArray(validation.normalize)) {
      throw new Error(`${context}: normalize must be an array.`);
    }
    const seenOps = new Set();
    for (const op of validation.normalize) {
      if (typeof op !== 'string' || !NORMALIZE_OPS.has(op) || seenOps.has(op)) {
        throw new Error(`${context}: invalid or duplicate normalize operation.`);
      }
      seenOps.add(op);
    }
  }
  let totalRules = 0;
  let positiveRules = 0;
  for (const bucket of ['allMatch', 'anyMatch', 'noneMatch']) {
    const list = validation[bucket];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      throw new Error(`${context}: ${bucket} must be an array.`);
    }
    for (let i = 0; i < list.length; i++) {
      validateRegexRule(list[i], `${context}.${bucket}[${i}]`);
      totalRules++;
      if (bucket !== 'noneMatch') positiveRules++;
    }
  }
  if (positiveRules < 1) {
    throw new Error(`${context}: command validation requires at least one allMatch or anyMatch rule.`);
  }
  if (totalRules > MAX_COMMAND_RULES) {
    throw new Error(`${context}: command validation cannot exceed ${MAX_COMMAND_RULES} rules.`);
  }
}

/** @param {string} rawValue @param {{normalize?: string[], allMatch?: Array<{pattern: string, flags?: string}>, anyMatch?: Array<{pattern: string, flags?: string}>, noneMatch?: Array<{pattern: string, flags?: string}>}} validation */
export function evaluateCommandValidation(rawValue, validation) {
  let value = typeof rawValue === 'string' ? rawValue : '';
  for (const op of validation.normalize ?? []) {
    if (op === 'trim') value = value.trim();
    else if (op === 'lowercase') value = value.toLowerCase();
    else if (op === 'collapseWhitespace') value = value.replace(/\s+/g, ' ');
  }
  const matches = rule => new RegExp(rule.pattern, rule.flags || '').test(value);
  if (validation.allMatch?.length && !validation.allMatch.every(matches)) return false;
  if (validation.anyMatch?.length && !validation.anyMatch.some(matches)) return false;
  if (validation.noneMatch?.length && validation.noneMatch.some(matches)) return false;
  return true;
}

/** @param {unknown} sp @param {string} qId @param {number} si @param {Set<string>} subpartIds @param {{allowCommand?: boolean, requireWinningAndCitation?: boolean}} [opts] */
function validateSubpart(sp, qId, si, subpartIds, {allowCommand = true, requireWinningAndCitation = true} = {}) {
  if (!isPlainObject(sp)) throw new Error(`Quiz question ${qId} subpart[${si}] must be an object.`);
  if (typeof sp.id !== 'string' || !IDENTIFIER_REGEX.test(sp.id) || subpartIds.has(sp.id)) {
    throw new Error(`Quiz subpart[${si}] in ${qId} has an invalid or duplicate id.`);
  }
  subpartIds.add(sp.id);
  if (sp.label !== undefined) {
    requireContentText(sp.label, `subpart ${sp.id} label`, 1, 20);
  }
  if (sp.type !== 'mcq' && (!allowCommand || sp.type !== 'command')) {
    throw new Error(`Quiz subpart ${sp.id} has unsupported type.`);
  }
  if (!Number.isSafeInteger(sp.marks) || sp.marks < 1 || sp.marks > 100) {
    throw new Error(`Quiz subpart ${sp.id} marks must be an integer between 1 and 100.`);
  }
  if (sp.prompt !== undefined) {
    requireContentText(sp.prompt, `subpart ${sp.id} prompt`, 1, 4000, {multiline: true});
  }
  if (requireWinningAndCitation || sp.winningText !== undefined) {
    requireContentText(sp.winningText, `subpart ${sp.id} winningText`, 1, 1000, {multiline: true});
  }
  if (requireWinningAndCitation || sp.citation !== undefined) {
    requireContentText(sp.citation, `subpart ${sp.id} citation`, 1, 200);
  }
  requireContentText(sp.explanation, `subpart ${sp.id} explanation`, 1, 2000, {multiline: true});

  if (sp.type === 'mcq') {
    if (sp.validation !== undefined) {
      throw new Error(`Quiz MCQ subpart ${sp.id} cannot define command validation.`);
    }
    if (!Array.isArray(sp.options) || sp.options.length < 2 || sp.options.length > 8) {
      throw new Error(`Quiz MCQ subpart ${sp.id} must have 2–8 options.`);
    }
    const optionKeys = new Set();
    for (let oi = 0; oi < sp.options.length; oi++) {
      const opt = sp.options[oi];
      if (!isPlainObject(opt) || typeof opt.key !== 'string' || !OPTION_KEY_REGEX.test(opt.key) || optionKeys.has(opt.key)) {
        throw new Error(`Quiz MCQ subpart ${sp.id} option[${oi}] has an invalid or duplicate key.`);
      }
      optionKeys.add(opt.key);
      requireContentText(opt.text, `subpart ${sp.id} option ${opt.key}`, 1, 1000);
    }
    if (typeof sp.correct !== 'string' || !optionKeys.has(sp.correct)) {
      throw new Error(`Quiz MCQ subpart ${sp.id} correct key does not match any option.`);
    }
  } else {
    if (sp.options !== undefined || sp.correct !== undefined) {
      throw new Error(`Quiz command subpart ${sp.id} cannot define MCQ options or correct key.`);
    }
    if (sp.placeholder !== undefined) {
      requireContentText(sp.placeholder, `subpart ${sp.id} placeholder`, 0, 200);
    }
    validateCommandValidation(sp.validation, `subpart ${sp.id}`);
  }
  return sp.marks;
}

/** @param {unknown} data */
export function validateQuizData(data) {
  if (!isPlainObject(data)) {
    throw new Error('Quiz data must be a JSON object.');
  }
  if (data.schemaVersion !== 1) {
    throw new Error('Quiz data schemaVersion must be 1.');
  }

  const meta = data.meta;
  if (!isPlainObject(meta)) {
    throw new Error('Quiz meta object is required.');
  }
  if (typeof meta.courseId !== 'string' || !COURSE_ID_REGEX.test(meta.courseId.trim())) {
    throw new Error('Quiz meta.courseId must be a 6–7 digit course code.');
  }
  requireMetaText(meta.title, 'meta.title', 3, 120);
  if (meta.scope !== undefined) {
    requireMetaText(meta.scope, 'meta.scope', 0, 60);
  }
  if (meta.scopeLabel !== undefined) {
    requireMetaText(meta.scopeLabel, 'meta.scopeLabel', 1, 120);
  }
  if (meta.subtitle !== undefined) {
    requireMetaText(meta.subtitle, 'meta.subtitle', 1, 200);
  }
  if (meta.description !== undefined) {
    requireMetaText(meta.description, 'meta.description', 1, 500);
  }
  if (meta.defaultMode !== undefined) {
    if (typeof meta.defaultMode !== 'string' || !IDENTIFIER_REGEX.test(meta.defaultMode)) {
      throw new Error('Quiz meta.defaultMode is invalid.');
    }
  }
  if (meta.modeParam !== undefined) {
    if (typeof meta.modeParam !== 'string' || !MODE_PARAM_REGEX.test(meta.modeParam)) {
      throw new Error('Quiz meta.modeParam is invalid.');
    }
  }
  if (!Number.isSafeInteger(meta.durationMinutes) || meta.durationMinutes < 0 || meta.durationMinutes > 360) {
    throw new Error('Quiz meta.durationMinutes must be an integer between 0 and 360.');
  }
  if (meta.warningSeconds !== undefined) {
    if (!Number.isSafeInteger(meta.warningSeconds) || meta.warningSeconds < 0 || meta.warningSeconds > meta.durationMinutes * 60) {
      throw new Error('Quiz meta.warningSeconds must be an integer within the exam duration.');
    }
  }
  if (meta.blueprintHeading !== undefined) {
    requireMetaText(meta.blueprintHeading, 'meta.blueprintHeading', 1, 120);
  }
  if (meta.blueprintSegments !== undefined) {
    if (!Array.isArray(meta.blueprintSegments) || meta.blueprintSegments.length > 10) {
      throw new Error('Quiz meta.blueprintSegments must be an array of at most 10 segments.');
    }
    for (let i = 0; i < meta.blueprintSegments.length; i++) {
      const seg = meta.blueprintSegments[i];
      if (!isPlainObject(seg)) throw new Error(`Quiz meta.blueprintSegments[${i}] must be an object.`);
      requireContentText(seg.label, `meta.blueprintSegments[${i}].label`, 1, 80);
      requireContentText(seg.text, `meta.blueprintSegments[${i}].text`, 1, 300);
    }
  }
  if (meta.rulesNote !== undefined) {
    requireContentText(meta.rulesNote, 'meta.rulesNote', 1, 400);
  }
  if (meta.submitSummaryNote !== undefined) {
    requireContentText(meta.submitSummaryNote, 'meta.submitSummaryNote', 1, 400);
  }
  if (meta.labels !== undefined) {
    if (!isPlainObject(meta.labels)) {
      throw new Error('Quiz meta.labels must be an object.');
    }
    for (const [key, val] of Object.entries(meta.labels)) {
      if (!LABEL_KEYS.has(key)) {
        throw new Error(`Quiz meta.labels contains unsupported key (${key}).`);
      }
      requireMetaText(val, `meta.labels.${key}`, 1, 200);
    }
  }

  const subpartIds = new Set();
  let itemCount = 0;
  let totalMarks = 0;

  if (data.modes !== undefined) {
    if (data.sections !== undefined || data.questions !== undefined) {
      throw new Error('Multi-mode quiz cannot define top-level sections or questions.');
    }
    if (!Array.isArray(data.modes) || data.modes.length < 2 || data.modes.length > 6) {
      throw new Error('Quiz modes must contain 2–6 mode entries.');
    }
    const modeIds = new Set();
    for (let mi = 0; mi < data.modes.length; mi++) {
      const mode = data.modes[mi];
      if (!isPlainObject(mode)) throw new Error(`Quiz mode[${mi}] must be an object.`);
      if (typeof mode.id !== 'string' || !IDENTIFIER_REGEX.test(mode.id) || modeIds.has(mode.id)) {
        throw new Error(`Quiz mode[${mi}] has an invalid or duplicate id.`);
      }
      modeIds.add(mode.id);
      requireMetaText(mode.label, `modes[${mi}].label`, 1, 60);
      if (mode.badge !== undefined) requireContentText(mode.badge, `modes[${mi}].badge`, 1, 60);
      if (mode.title !== undefined) requireContentText(mode.title, `modes[${mi}].title`, 1, 160);
      if (mode.description !== undefined) requireContentText(mode.description, `modes[${mi}].description`, 1, 500);
      const interaction = mode.interaction ?? 'instant';
      if (interaction !== 'instant') {
        throw new Error(`Quiz mode ${mode.id} has unsupported interaction (${interaction}).`);
      }
      if (mode.topicFilter !== undefined && typeof mode.topicFilter !== 'boolean') {
        throw new Error(`Quiz mode ${mode.id} topicFilter must be a boolean.`);
      }
      if (!Array.isArray(mode.questions) || mode.questions.length < 1 || mode.questions.length > 200) {
        throw new Error(`Quiz mode ${mode.id} questions must contain 1–200 items.`);
      }
      const modeQuestionIds = new Set();
      for (let qi = 0; qi < mode.questions.length; qi++) {
        const q = mode.questions[qi];
        if (!isPlainObject(q)) throw new Error(`Quiz mode ${mode.id} question[${qi}] must be an object.`);
        if (typeof q.id !== 'string' || !IDENTIFIER_REGEX.test(q.id) || modeQuestionIds.has(q.id)) {
          throw new Error(`Quiz mode ${mode.id} question[${qi}] has an invalid or duplicate id.`);
        }
        modeQuestionIds.add(q.id);
        requireContentText(q.topic, `mode ${mode.id} question ${q.id} topic`, 1, 160);
        if (q.source !== undefined) {
          requireContentText(q.source, `mode ${mode.id} question ${q.id} source`, 1, 160);
        }
        if (!Number.isSafeInteger(q.marks) || q.marks < 1 || q.marks > 100) {
          throw new Error(`Quiz mode ${mode.id} question ${q.id} marks must be an integer between 1 and 100.`);
        }
        requireContentText(q.prompt, `mode ${mode.id} question ${q.id} prompt`, 1, 4000, {multiline: true});
        if (!Array.isArray(q.subparts) || q.subparts.length !== 1) {
          throw new Error(`Quiz mode ${mode.id} question ${q.id} must have exactly 1 subpart.`);
        }
        const spMarks = validateSubpart(q.subparts[0], `${mode.id}:${q.id}`, 0, subpartIds, {
          allowCommand: false,
          requireWinningAndCitation: false,
        });
        if (spMarks !== q.marks) {
          throw new Error(`Quiz mode ${mode.id} question ${q.id} marks (${q.marks}) must equal its subpart marks (${spMarks}).`);
        }
        itemCount++;
        totalMarks += spMarks;
      }
    }
    if (meta.defaultMode !== undefined && !modeIds.has(meta.defaultMode)) {
      throw new Error('Quiz meta.defaultMode does not match any defined mode.');
    }
    if (itemCount < 1 || itemCount > 500 || totalMarks < 1 || totalMarks > 1000) {
      throw new Error('Multi-mode quiz totals exceed supported bounds (500 items / 1000 marks).');
    }
    return {
      itemCount,
      totalMarks,
      durationMinutes: meta.durationMinutes,
    };
  }

  if (meta.defaultMode !== undefined) {
    throw new Error('Quiz meta.defaultMode requires modes.');
  }

  if (!Array.isArray(data.sections) || data.sections.length < 1 || data.sections.length > 10) {
    throw new Error('Quiz sections must contain 1–10 items.');
  }
  const sectionIds = new Set();
  for (let i = 0; i < data.sections.length; i++) {
    const sec = data.sections[i];
    if (!isPlainObject(sec)) throw new Error(`Quiz section[${i}] must be an object.`);
    if (typeof sec.id !== 'string' || !IDENTIFIER_REGEX.test(sec.id) || sectionIds.has(sec.id)) {
      throw new Error(`Quiz section[${i}] has an invalid or duplicate id.`);
    }
    sectionIds.add(sec.id);
    requireContentText(sec.kicker, `sections[${i}].kicker`, 1, 80);
    requireContentText(sec.title, `sections[${i}].title`, 1, 160);
    if (sec.shortLabel !== undefined) requireContentText(sec.shortLabel, `sections[${i}].shortLabel`, 1, 80);
    if (sec.badge !== undefined) requireContentText(sec.badge, `sections[${i}].badge`, 1, 80);
  }

  if (!Array.isArray(data.questions) || data.questions.length < 1 || data.questions.length > 100) {
    throw new Error('Quiz questions must contain 1–100 items.');
  }
  const questionIds = new Set();

  for (let qi = 0; qi < data.questions.length; qi++) {
    const q = data.questions[qi];
    if (!isPlainObject(q)) throw new Error(`Quiz question[${qi}] must be an object.`);
    if (typeof q.id !== 'string' || !IDENTIFIER_REGEX.test(q.id) || questionIds.has(q.id)) {
      throw new Error(`Quiz question[${qi}] has an invalid or duplicate id.`);
    }
    questionIds.add(q.id);
    if (typeof q.section !== 'string' || !sectionIds.has(q.section)) {
      throw new Error(`Quiz question ${q.id} references unknown section.`);
    }
    requireContentText(q.topic, `question ${q.id} topic`, 1, 160);
    if (q.source !== undefined) {
      requireContentText(q.source, `question ${q.id} source`, 1, 160);
    }
    if (!Number.isSafeInteger(q.marks) || q.marks < 1 || q.marks > 100) {
      throw new Error(`Quiz question ${q.id} marks must be an integer between 1 and 100.`);
    }
    requireContentText(q.prompt, `question ${q.id} prompt`, 1, 4000, {multiline: true});
    if (q.terminal !== undefined) {
      requireContentText(q.terminal, `question ${q.id} terminal`, 1, 20000, {multiline: true});
    }
    if (!Array.isArray(q.subparts) || q.subparts.length < 1 || q.subparts.length > 20) {
      throw new Error(`Quiz question ${q.id} must have 1–20 subparts.`);
    }

    let subpartMarksSum = 0;
    for (let si = 0; si < q.subparts.length; si++) {
      const spMarks = validateSubpart(q.subparts[si], q.id, si, subpartIds);
      subpartMarksSum += spMarks;
      itemCount++;
      totalMarks += spMarks;
    }

    if (subpartMarksSum !== q.marks) {
      throw new Error(`Quiz question ${q.id} marks (${q.marks}) must equal the sum of its subparts (${subpartMarksSum}).`);
    }
  }

  return {
    itemCount,
    totalMarks,
    durationMinutes: meta.durationMinutes,
  };
}

/** @param {Uint8Array} bytes */
async function sha256Hex(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** @param {Uint8Array | ArrayBuffer} input */
function toBytes(input) {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

/** @param {string} rawAttrs */
function parseTagAttrs(rawAttrs) {
  const attrRegex = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const attrs = [];
  for (const [, rawName, dq, sq, uq] of rawAttrs.matchAll(attrRegex)) {
    const name = rawName.toLowerCase();
    if (name === '/') continue;
    const hasValue = dq !== undefined || sq !== undefined || uq !== undefined;
    const value = dq ?? sq ?? uq ?? '';
    attrs.push({name, value, hasValue});
  }
  return attrs;
}

/** @param {Uint8Array | ArrayBuffer} input */
export async function validateQuizHtml(input) {
  const bytes = toBytes(input);
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_QUIZ_HTML_BYTES) {
    throw new Error('Quiz HTML must be between 1 byte and 2 MiB.');
  }
  let html;
  try {
    html = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    throw new Error('Quiz HTML must be valid UTF-8.');
  }
  if (html.includes('\0')) throw new Error('Quiz HTML contains an invalid null byte.');
  if (!/^\s*<!doctype\s+html>/i.test(html)) {
    throw new Error('Quiz HTML must start with a <!DOCTYPE html> declaration.');
  }

  const openScripts = html.match(/<script\b/gi) ?? [];
  const closeScripts = html.match(/<\/script\s*>/gi) ?? [];
  if (openScripts.length !== closeScripts.length) {
    throw new Error('Quiz HTML contains malformed or unclosed <script> tags.');
  }
  const scriptRegex = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi;
  const matchedScripts = [...html.matchAll(scriptRegex)];
  if (matchedScripts.length !== openScripts.length) {
    throw new Error('Quiz HTML contains unsupported <script> markup.');
  }
  if (matchedScripts.length !== 2) {
    throw new Error('Quiz HTML must include exactly two <script> tags: /quiz-engine.js and #quiz-data JSON.');
  }

  let engineScriptCount = 0;
  let dataScriptCount = 0;
  let parsedData = null;

  for (const [, rawAttrs, scriptBody] of matchedScripts) {
    const attrs = parseTagAttrs(rawAttrs);
    const attrNames = new Set(attrs.map(a => a.name));
    if (attrNames.size !== attrs.length) {
      throw new Error('Quiz <script> tags must not repeat attributes.');
    }

    if (attrNames.has('src')) {
      for (const name of attrNames) {
        if (name !== 'src' && name !== 'defer') {
          throw new Error(`Quiz engine <script> may not declare attribute (${name}).`);
        }
      }
      const srcAttr = attrs.find(a => a.name === 'src');
      const deferAttr = attrs.find(a => a.name === 'defer');
      if (!srcAttr || !ENGINE_SRC_REGEX.test(srcAttr.value.trim())) {
        throw new Error('Quiz engine <script> src must be /quiz-engine.js (with optional ?v=quiz-N).');
      }
      if (deferAttr && deferAttr.hasValue && deferAttr.value !== 'defer' && deferAttr.value !== '') {
        throw new Error('Quiz engine <script> has invalid defer attribute.');
      }
      if (scriptBody.trim() !== '') {
        throw new Error('Quiz engine <script> must have an empty body.');
      }
      engineScriptCount++;
    } else {
      if (attrNames.size !== 2 || !attrNames.has('type') || !attrNames.has('id')) {
        throw new Error('Quiz data <script> must declare only type="application/json" and id="quiz-data".');
      }
      const typeAttr = attrs.find(a => a.name === 'type');
      const idAttr = attrs.find(a => a.name === 'id');
      if (typeAttr?.value.trim().toLowerCase() !== 'application/json' || idAttr?.value.trim() !== 'quiz-data') {
        throw new Error('Quiz data <script> must declare type="application/json" and id="quiz-data".');
      }
      if (/<script\b|<\/script/i.test(scriptBody)) {
        throw new Error('Quiz data block must not contain nested script tags.');
      }
      try {
        parsedData = JSON.parse(scriptBody);
      } catch {
        throw new Error('Quiz data block must contain valid JSON.');
      }
      dataScriptCount++;
    }
  }

  if (engineScriptCount !== 1 || dataScriptCount !== 1 || !parsedData) {
    throw new Error('Quiz HTML must include exactly one /quiz-engine.js script and one #quiz-data JSON block.');
  }

  const summary = validateQuizData(parsedData);

  const withoutScripts = html.replace(scriptRegex, '');
  if (/<style\b|<\/style\s*>/i.test(withoutScripts)) {
    throw new Error('Quiz HTML must not contain inline <style> blocks; link /quiz.css instead.');
  }
  if ((withoutScripts.match(/<!--/g)?.length ?? 0) !== (withoutScripts.match(/-->/g)?.length ?? 0)) {
    throw new Error('Quiz HTML contains unclosed HTML comments.');
  }
  const markupOnly = withoutScripts.replace(/<!--[\s\S]*?-->/g, '');
  if (/<(?:iframe|object|embed|applet|base|form)\b/i.test(markupOnly)) {
    throw new Error('Quiz HTML contains forbidden embedded or form tags.');
  }
  if (/<meta\b[^>]*http-equiv\s*=\s*['"]?\s*refresh/i.test(markupOnly)) {
    throw new Error('Quiz HTML must not contain meta refresh directives.');
  }

  const tagRegex = /<([a-z][a-z0-9:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  for (const [, rawTag, rawAttrs] of markupOnly.matchAll(tagRegex)) {
    const tag = rawTag.toLowerCase();
    for (const {name, value} of parseTagAttrs(rawAttrs)) {
      if (/^on[a-z0-9_-]*$/i.test(name)) {
        throw new Error(`Quiz HTML must not contain inline event handler (${name}).`);
      }
      if (name === 'style') {
        throw new Error('Quiz HTML must not contain inline style attributes.');
      }
      if (['href', 'src', 'xlink:href', 'srcset', 'poster', 'data', 'action', 'formaction'].includes(name)) {
        if (/(?:javascript|vbscript)\s*:/i.test(value)) {
          throw new Error(`Quiz HTML contains disallowed script URI in ${name}.`);
        }
        const trimmedVal = value.trim();
        const isExternal = /^(?:https?:|\/\/)/i.test(trimmedVal) || (name === 'srcset' && /(?:https?:|\/\/)/i.test(trimmedVal));
        if (isExternal && !(tag === 'a' && name === 'href')) {
          throw new Error(`Quiz HTML must not load external subresources via ${tag}[${name}].`);
        }
      }
    }
  }

  return {
    html,
    data: parsedData,
    byteLength: bytes.byteLength,
    htmlSha256: await sha256Hex(bytes),
    ...summary,
  };
}
