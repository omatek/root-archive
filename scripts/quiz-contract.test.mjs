import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import * as sharedContract from '../shared/quiz.mjs';
import * as adminContract from '../admin/js/quiz-contract.mjs';

const {
  validateSlug,
  validateVersion,
  validateQuizData,
  validateQuizHtml,
  evaluateCommandValidation,
} = sharedContract;

function makeQuizData(patch = {}) {
  return {
    schemaVersion: 1,
    meta: {
      courseId: '0403375',
      title: 'Ethical Hacking Midterm Simulator',
      scope: 'Ch 1–3',
      durationMinutes: 45,
      warningSeconds: 300,
    },
    sections: [
      {id: 'A', kicker: 'Section A', title: 'Foundations'},
      {id: 'B', kicker: 'Section B', title: 'Applied Commands'},
    ],
    questions: [
      {
        id: 'Q1',
        section: 'A',
        topic: 'Authorization',
        marks: 1,
        prompt: 'Which requires written permission?',
        subparts: [
          {
            id: 'Q1_a',
            type: 'mcq',
            marks: 1,
            options: [
              {key: 'A', text: 'Never'},
              {key: 'B', text: 'Always'},
            ],
            correct: 'B',
            winningText: 'B) Always',
            citation: '[Ch 1, Slide 12]',
            explanation: 'Written authorization is always required.',
          },
        ],
      },
      {
        id: 'Q2',
        section: 'B',
        topic: 'Google Dorks',
        marks: 1,
        prompt: 'Construct a targeted query.',
        terminal: '$ nslookup www.targetlab.org\nAddress: 192.168.63.2#53',
        subparts: [
          {
            id: 'Q2_a',
            label: '2a',
            type: 'command',
            marks: 1,
            prompt: 'Query rootamman.com xlsx excluding /students/.',
            placeholder: 'e.g., site:...',
            validation: {
              normalize: ['trim', 'lowercase'],
              allMatch: [
                {pattern: 'site:\\s*rootamman\\.com\\b'},
                {pattern: 'filetype:\\s*xlsx\\b'},
                {pattern: '-inurl:\\s*\\/?students\\/?'},
              ],
            },
            winningText: 'site:rootamman.com filetype:xlsx -inurl:/students/',
            citation: '[Ch 2, Slides 10–14]',
            explanation: 'Combines site:, filetype:, and -inurl:.',
          },
        ],
      },
    ],
    ...patch,
  };
}

function wrapQuizHtml(data, {headExtra = '', bodyExtra = '', engineSrc = '/quiz-engine.js?v=quiz-1'} = {}) {
  const jsonText = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Quiz Template</title>
  <link rel="stylesheet" href="/styles.css?v=ux-2">
  <link rel="stylesheet" href="/quiz.css?v=quiz-1">
  ${headExtra}
</head>
<body class="quiz-page">
  <div id="quiz-control-bar"></div>
  <main id="quiz-app"></main>
  ${bodyExtra}
  <script type="application/json" id="quiz-data">${jsonText}</script>
  <script src="${engineSrc}" defer></script>
</body>
</html>`;
}

test('shared/quiz.mjs re-exports exact canonical contract from admin/js/quiz-contract.mjs', () => {
  const expectedKeys = [
    'MAX_COMMAND_RULES',
    'MAX_PATTERN_LENGTH',
    'MAX_QUIZ_HTML_BYTES',
    'NORMALIZE_OPS',
    'SLUG_REGEX',
    'VERSION_REGEX',
    'evaluateCommandValidation',
    'validateQuizData',
    'validateQuizHtml',
    'validateSlug',
    'validateVersion',
  ];
  assert.deepEqual(Object.keys(sharedContract).sort(), expectedKeys);
  assert.deepEqual(Object.keys(adminContract).sort(), expectedKeys);
  for (const key of expectedKeys) {
    assert.equal(sharedContract[key], adminContract[key], `Expected identical binding for ${key}`);
  }
});

test('quiz slug, version, HTML shell, and JSON schema validate cleanly', async () => {
  assert.equal(validateSlug('ethical-hacking-midterm-simulator'), 'ethical-hacking-midterm-simulator');
  for (const bad of ['ab', 'Upper', 'bad_slug', '-lead', 'trail-', 'two--dash', 'x'.repeat(81)]) {
    assert.equal(validateSlug(bad), null);
  }
  assert.equal(validateVersion('v1'), 'v1');
  assert.equal(validateVersion('v2.1'), 'v2.1');
  for (const bad of ['1', 'v', 'draft', 'v1.2.3']) {
    assert.equal(validateVersion(bad), null);
  }

  const html = wrapQuizHtml(makeQuizData(), {
    bodyExtra: '<a href="https://example.org" data-quiz-course>Course</a>',
  });
  const validated = await validateQuizHtml(new TextEncoder().encode(html));
  assert.equal(validated.itemCount, 2);
  assert.equal(validated.totalMarks, 2);
  assert.equal(validated.durationMinutes, 45);
  assert.equal(validated.htmlSha256, createHash('sha256').update(html).digest('hex'));
});

test('quiz HTML sanitizer rejects inline scripts, inline styles, event handlers, forms, and external subresources', async () => {
  const data = makeQuizData();
  const baseHtml = wrapQuizHtml(data);
  const badSamples = [
    '<html><body>missing doctype</body></html>',
    baseHtml.replace('<main id="quiz-app"></main>', '<main id="quiz-app" onclick="x()"></main>'),
    baseHtml.replace('<main id="quiz-app"></main>', '<main id="quiz-app" style="color:red"></main>'),
    wrapQuizHtml(data, {headExtra: '<style>body{color:red}</style>'}),
    wrapQuizHtml(data, {headExtra: '<link rel="stylesheet" href="https://cdn.tailwindcss.com">'}),
    wrapQuizHtml(data, {engineSrc: 'https://evil.invalid/quiz-engine.js'}),
    wrapQuizHtml(data, {bodyExtra: '<script>alert(1)</script>'}),
    wrapQuizHtml(data, {bodyExtra: '<form action="/steal"></form>'}),
    wrapQuizHtml(data, {bodyExtra: '<iframe src="/"></iframe>'}),
    wrapQuizHtml(data, {bodyExtra: '<a href="javascript:alert(1)">bad</a>'}),
    wrapQuizHtml(data, {headExtra: '<meta http-equiv="refresh" content="0;url=https://evil.invalid">'}),
    wrapQuizHtml(data).replace('type="application/json" id="quiz-data"', 'type="application/json" id="quiz-data" data-extra="1"'),
    wrapQuizHtml(data).replace('defer></script>', 'async></script>'),
    wrapQuizHtml(data).replace('Quiz Template', 'Quiz</title><script>1</script><title>'),
  ];

  for (const badHtml of badSamples) {
    await assert.rejects(validateQuizHtml(new TextEncoder().encode(badHtml)));
  }

  // Nested </script> inside #quiz-data literal must be rejected when unescaped
  const unescapedScriptInData = baseHtml.replace('Construct a targeted query.', 'Bad </script><script>alert(1)</script>');
  await assert.rejects(validateQuizHtml(new TextEncoder().encode(unescapedScriptInData)));
});

test('validateQuizData rejects duplicate IDs, bad marks sums, bad MCQ keys, and unsafe regex rules', () => {
  const dupSub = makeQuizData();
  dupSub.questions[1].subparts[0].id = 'Q1_a';
  assert.throws(() => validateQuizData(dupSub), /duplicate id/i);

  const badMarks = makeQuizData();
  badMarks.questions[0].marks = 2;
  assert.throws(() => validateQuizData(badMarks), /sum of its subparts/i);

  const badCorrect = makeQuizData();
  badCorrect.questions[0].subparts[0].correct = 'Z';
  assert.throws(() => validateQuizData(badCorrect), /correct key/i);

  const gFlag = makeQuizData();
  gFlag.questions[1].subparts[0].validation.allMatch = [{pattern: 'nmap', flags: 'g'}];
  assert.throws(() => validateQuizData(gFlag), /flags/i);

  const badRegex = makeQuizData();
  badRegex.questions[1].subparts[0].validation.allMatch = [{pattern: '[unclosed'}];
  assert.throws(() => validateQuizData(badRegex), /invalid regular expression/i);

  const redos = makeQuizData();
  redos.questions[1].subparts[0].validation.allMatch = [{pattern: '(a+)+'}];
  assert.throws(() => validateQuizData(redos), /nested quantifier/i);

  const emptyRules = makeQuizData();
  emptyRules.questions[1].subparts[0].validation = {normalize: ['trim'], noneMatch: [{pattern: 'bad'}]};
  assert.throws(() => validateQuizData(emptyRules), /at least one allMatch or anyMatch/i);
});

test('evaluateCommandValidation enforces all 4 Course 0403375 declarative command patterns identically', () => {
  const q8b = {
    normalize: ['trim', 'lowercase'],
    allMatch: [
      {pattern: 'site:\\s*rootamman\\.com\\b'},
      {pattern: 'filetype:\\s*xlsx\\b'},
      {pattern: '-inurl:\\s*\\/?students\\/?'},
    ],
  };
  assert.equal(evaluateCommandValidation('site:rootamman.com filetype:xlsx -inurl:/students/', q8b), true);
  assert.equal(evaluateCommandValidation('FILETYPE:XLSX site: RootAmman.com -inurl:students', q8b), true);
  assert.equal(evaluateCommandValidation('site:example.edu filetype:xlsx -inurl:/students/', q8b), false);
  assert.equal(evaluateCommandValidation('site:rootamman.com filetype:pdf -inurl:/students/', q8b), false);

  const q9c = {
    normalize: ['trim', 'lowercase', 'collapseWhitespace'],
    anyMatch: [
      {pattern: '^dig targetlab\\.org -t mx$'},
      {pattern: '^dig -t mx targetlab\\.org$'},
      {pattern: '^dig targetlab\\.org mx$'},
      {pattern: '^set type\\s*=\\s*aaaa$'},
    ],
  };
  assert.equal(evaluateCommandValidation('  DIG   targetlab.org  -t   MX ', q9c), true);
  assert.equal(evaluateCommandValidation('set   type = AAAA', q9c), true);
  assert.equal(evaluateCommandValidation('dig targetlab.org -t A', q9c), false);

  const q11b = {
    normalize: ['trim', 'collapseWhitespace'],
    allMatch: [
      {pattern: '^nmap\\b', flags: 'i'},
      {pattern: '(?:^|\\s)-sn(?:\\s|$)'},
      {pattern: '(?:^|\\s)192\\.168\\.56\\.0\\/24(?:\\s|$)'},
      {pattern: '(?:^|\\s)-oN\\s+hosts\\.txt(?:\\s|$)'},
    ],
  };
  assert.equal(evaluateCommandValidation('Nmap -sn -oN hosts.txt 192.168.56.0/24', q11b), true);
  assert.equal(evaluateCommandValidation('nmap -SN -oN hosts.txt 192.168.56.0/24', q11b), false);
  assert.equal(evaluateCommandValidation('nmap -sn -on hosts.txt 192.168.56.0/24', q11b), false);

  const q11c = {
    normalize: ['trim', 'collapseWhitespace'],
    allMatch: [
      {pattern: '^nmap\\b', flags: 'i'},
      {pattern: '(?:^|\\s)-sV(?:\\s|$)'},
      {pattern: '(?:^|\\s)-p\\s*80(?:\\s|$)'},
      {pattern: '(?:^|\\s)-D\\s*RND:10(?:\\s|$)', flags: 'i'},
      {pattern: '(?:^|\\s)192\\.168\\.56\\.128(?:\\s|$)'},
    ],
  };
  assert.equal(evaluateCommandValidation('nmap -sV -p 80 -D RND:10 192.168.56.128', q11c), true);
  assert.equal(evaluateCommandValidation('nmap -sV -p80 -d rnd:10 192.168.56.128', q11c), true);
  assert.equal(evaluateCommandValidation('nmap -sv -p 80 -D RND:10 192.168.56.128', q11c), false);
});

test('quiz template and docs match site/index.html styles.css version and validate cleanly', async () => {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const indexHtml = await readFile(resolve(repoRoot, 'site/index.html'), 'utf8');
  const siteCssHref = /href="\.\/(styles\.css\?v=[^"]+)"/.exec(indexHtml)?.[1];
  assert.ok(siteCssHref, 'Expected versioned styles.css link in site/index.html');

  const quizDoc = await readFile(resolve(repoRoot, 'docs/quizzes.md'), 'utf8');
  const quizCssHref = /`?\/(quiz\.css\?v=quiz-\d+)`?/.exec(quizDoc)?.[1];
  const quizJsHref = /`?\/(quiz-engine\.js\?v=quiz-\d+)`?/.exec(quizDoc)?.[1];
  assert.ok(quizCssHref, 'Expected documented ?v=quiz-N CSS version in docs/quizzes.md');
  assert.ok(quizJsHref, 'Expected documented ?v=quiz-N JS version in docs/quizzes.md');
  assert.ok(quizDoc.includes(`/${siteCssHref}`), 'docs/quizzes.md should match site/index.html styles.css version');

  const templateHtml = await readFile(resolve(repoRoot, 'docs/quiz-template.html'), 'utf8');
  const validated = await validateQuizHtml(new TextEncoder().encode(templateHtml));
  assert.equal(validated.itemCount, 2);
  assert.equal(validated.totalMarks, 2);

  const stylesIdx = templateHtml.indexOf(`<link rel="stylesheet" href="/${siteCssHref}">`);
  const quizCssIdx = templateHtml.indexOf(`<link rel="stylesheet" href="/${quizCssHref}">`);
  assert.ok(stylesIdx !== -1, `docs/quiz-template.html must link /${siteCssHref}`);
  assert.ok(quizCssIdx !== -1, `docs/quiz-template.html must link /${quizCssHref}`);
  assert.ok(stylesIdx < quizCssIdx, 'docs/quiz-template.html must load /styles.css before /quiz.css');
  assert.ok(
    templateHtml.includes(`<script src="/${quizJsHref}" defer></script>`),
    `docs/quiz-template.html must load /${quizJsHref} with defer`,
  );
});

function makeMultiModeQuizData(patch = {}) {
  return {
    schemaVersion: 1,
    meta: {
      courseId: '0904101',
      title: 'Physics Multi-Mode Quiz & Test Bank',
      scope: 'Ch 1–4',
      durationMinutes: 0,
      defaultMode: 'quiz',
      modeParam: 'mode',
    },
    modes: [
      {
        id: 'quiz',
        label: 'Quiz',
        badge: '2 Questions',
        title: 'Quiz: 2 questions',
        description: 'Practice quiz questions.',
        interaction: 'instant',
        topicFilter: true,
        questions: [
          {
            id: 'Q1',
            topic: 'Measurement',
            marks: 1,
            prompt: 'Which is an SI base unit?',
            subparts: [{
              id: 'quiz_Q1',
              type: 'mcq',
              marks: 1,
              options: [{key: 'A', text: 'newton'}, {key: 'B', text: 'kilogram'}],
              correct: 'B',
              explanation: 'Kilogram is an SI base unit.',
            }],
          },
          {
            id: 'Q2',
            topic: 'Vectors',
            marks: 1,
            prompt: 'What is î × ĵ?',
            subparts: [{
              id: 'quiz_Q2',
              type: 'mcq',
              marks: 1,
              options: [{key: 'A', text: 'k̂'}, {key: 'B', text: '0'}],
              correct: 'A',
              explanation: 'Right-hand rule gives k̂.',
            }],
          },
        ],
      },
      {
        id: 'bank',
        label: 'Test Bank',
        badge: '1 Question',
        title: 'Midterm Test Bank',
        description: 'Topic-filterable bank.',
        interaction: 'instant',
        topicFilter: true,
        questions: [
          {
            id: 'Q1',
            topic: 'Circular motion',
            source: 'Like class problem P.36',
            marks: 1,
            prompt: 'Centripetal acceleration formula?',
            subparts: [{
              id: 'bank_Q1',
              type: 'mcq',
              marks: 1,
              options: [{key: 'A', text: 'v²/r'}, {key: 'B', text: 'vr'}],
              correct: 'A',
              explanation: 'a_c = v²/r.',
            }],
          },
        ],
      },
    ],
    ...patch,
  };
}

test('multi-mode quiz payloads validate cleanly and reject malformed multi-mode schemas', async () => {
  const data = makeMultiModeQuizData();
  const summary = validateQuizData(data);
  assert.deepEqual(summary, {itemCount: 3, totalMarks: 3, durationMinutes: 0});

  const html = wrapQuizHtml(data, {engineSrc: '/quiz-engine.js?v=quiz-2'});
  const validated = await validateQuizHtml(new TextEncoder().encode(html));
  assert.equal(validated.itemCount, 3);
  assert.equal(validated.totalMarks, 3);
  assert.equal(validated.durationMinutes, 0);

  assert.throws(() => validateQuizData(makeMultiModeQuizData({sections: [{id: 'A', kicker: 'A', title: 'A'}]})), /cannot define top-level sections/i);
  assert.throws(() => validateQuizData(makeMultiModeQuizData({questions: []})), /cannot define top-level sections or questions/i);

  const singleWithDefault = makeQuizData();
  singleWithDefault.meta.defaultMode = 'quiz';
  assert.throws(() => validateQuizData(singleWithDefault), /defaultMode requires modes/i);

  const badDefault = makeMultiModeQuizData();
  badDefault.meta.defaultMode = 'missing';
  assert.throws(() => validateQuizData(badDefault), /does not match any defined mode/i);

  const badParam = makeMultiModeQuizData();
  badParam.meta.modeParam = '123bad';
  assert.throws(() => validateQuizData(badParam), /modeParam is invalid/i);

  const tooFewModes = makeMultiModeQuizData();
  tooFewModes.modes = [tooFewModes.modes[0]];
  assert.throws(() => validateQuizData(tooFewModes), /2–6 mode entries/i);

  const dupModeId = makeMultiModeQuizData();
  dupModeId.modes[1].id = 'quiz';
  assert.throws(() => validateQuizData(dupModeId), /duplicate id/i);

  const dupSubpartAcrossModes = makeMultiModeQuizData();
  dupSubpartAcrossModes.modes[1].questions[0].subparts[0].id = 'quiz_Q1';
  assert.throws(() => validateQuizData(dupSubpartAcrossModes), /duplicate id/i);

  const badInteraction = makeMultiModeQuizData();
  badInteraction.modes[0].interaction = 'exam';
  assert.throws(() => validateQuizData(badInteraction), /unsupported interaction/i);
});

