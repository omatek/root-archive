import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { access, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, extname, sep } from 'node:path';
import { chromium } from 'playwright';
import { validateQuizHtml } from '../../shared/quiz.mjs';

const siteRoot = resolve(fileURLToPath(new URL('../../site/', import.meta.url)));
const repoRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const axeSource = await readFile(new URL('../../node_modules/axe-core/axe.min.js', import.meta.url), 'utf8');

const QUIZ_CSP = "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

const QUIZ_CANDIDATES = [
  ['/quizzes/template', resolve(repoRoot, 'docs/quiz-template.html'), '0000000'],
  ['/quizzes/ethical-hacking-midterm-simulator', resolve(repoRoot, 'work/quizzes/ethical-hacking-midterm-simulator.html'), '0403375'],
  ['/quizzes/general-physics-1-midterm-quiz', resolve(repoRoot, 'work/quizzes/general-physics-1-midterm-quiz.html'), '0904101'],
];

let server, browser, origin;
const preparedQuizzes = new Map();

function rewriteCourseLinks(html, courseId) {
  return html
    .replaceAll('href="/?course=0000000"', `href="/?course=${courseId}"`)
    .replaceAll('data-quiz-home', 'data-quiz-home')
    .replaceAll('data-quiz-about', 'data-quiz-about');
}

before(async () => {
  for (const [route, filePath, courseId] of QUIZ_CANDIDATES) {
    try {
      await access(filePath);
    } catch {
      continue;
    }
    const raw = await readFile(filePath);
    await validateQuizHtml(raw);
    const rewritten = rewriteCourseLinks(raw.toString('utf8'), courseId);
    preparedQuizzes.set(route, Buffer.from(rewritten, 'utf8'));
  }

  // Add a 1-minute variant of the template quiz for clock-driven timer tests.
  const templateHtml = await readFile(resolve(repoRoot, 'docs/quiz-template.html'), 'utf8');
  const oneMinHtml = templateHtml.replace('"durationMinutes": 15', '"durationMinutes": 1').replace('"warningSeconds": 180', '"warningSeconds": 30');
  await validateQuizHtml(Buffer.from(oneMinHtml, 'utf8'));
  preparedQuizzes.set('/quizzes/timer-test', Buffer.from(oneMinHtml, 'utf8'));

  // Synthetic multi-mode instant practice quiz fixture (always runs in CI).
  const syntheticMultiData = {
    schemaVersion: 1,
    meta: {
      courseId: '0904101',
      title: 'Synthetic Physics Multi-Mode Practice',
      scope: 'Ch 1–4',
      durationMinutes: 0,
      defaultMode: 'quiz',
      modeParam: 'mode',
    },
    modes: [
      {
        id: 'quiz',
        label: 'Quiz',
        badge: '2 Questions • 2 Topics',
        title: 'Quiz: 2 sample questions',
        description: 'Pick an answer for immediate feedback.',
        interaction: 'instant',
        topicFilter: true,
        questions: [
          {
            id: 'Q1',
            topic: 'Measurement',
            marks: 1,
            prompt: 'Which is an SI base unit?',
            subparts: [{
              id: 'syn_quiz_Q1',
              type: 'mcq',
              marks: 1,
              options: [{ key: 'A', text: 'newton' }, { key: 'B', text: 'kilogram' }],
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
              id: 'syn_quiz_Q2',
              type: 'mcq',
              marks: 1,
              options: [{ key: 'A', text: 'k̂' }, { key: 'B', text: '0' }],
              correct: 'A',
              explanation: 'Right-hand rule gives k̂.',
            }],
          },
        ],
      },
      {
        id: 'bank',
        label: 'Test Bank',
        badge: '2 Questions • 2 Topics',
        title: 'Test Bank: 2 sample questions',
        description: 'Topic-filterable bank with source labels.',
        interaction: 'instant',
        topicFilter: true,
        questions: [
          {
            id: 'Q1',
            topic: 'Kinematics',
            source: 'Like past paper Q3',
            marks: 1,
            prompt: 'Slope of an x–t graph gives:',
            subparts: [{
              id: 'syn_bank_Q1',
              type: 'mcq',
              marks: 1,
              options: [{ key: 'A', text: 'velocity' }, { key: 'B', text: 'acceleration' }],
              correct: 'A',
              explanation: 'dx/dt is velocity.',
            }],
          },
          {
            id: 'Q2',
            topic: 'Circular motion',
            source: 'Like class problem P.36',
            marks: 1,
            prompt: 'Centripetal acceleration points:',
            subparts: [{
              id: 'syn_bank_Q2',
              type: 'mcq',
              marks: 1,
              options: [{ key: 'A', text: 'outward' }, { key: 'B', text: 'toward the centre' }],
              correct: 'B',
              explanation: 'Centripetal means centre-seeking.',
            }],
          },
        ],
      },
    ],
  };
  const multiTemplate = rewriteCourseLinks(templateHtml, '0904101').replace(
    /<script type="application\/json" id="quiz-data">[\s\S]*?<\/script>/,
    `<script type="application/json" id="quiz-data">${JSON.stringify(syntheticMultiData).replace(/</g, '\\u003c')}</script>`
  );
  await validateQuizHtml(Buffer.from(multiTemplate, 'utf8'));
  preparedQuizzes.set('/quizzes/multi-mode-synthetic', Buffer.from(multiTemplate, 'utf8'));

  server = createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (preparedQuizzes.has(pathname)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': QUIZ_CSP,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cache-Control': 'private, no-store, max-age=0',
      });
      res.end(preparedQuizzes.get(pathname));
      return;
    }

    const path = resolve(siteRoot, '.' + pathname);
    if (path !== siteRoot && !path.startsWith(siteRoot + sep)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const target = path === siteRoot ? resolve(siteRoot, 'index.html') : path;
      const content = await readFile(target);
      res.setHeader('Content-Type', MIME_TYPES[extname(target)] || 'application/octet-stream');
      res.end(content);
    } catch {
      res.writeHead(404).end();
    }
  });

  await new Promise(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: ['--no-sandbox'],
  });
});

after(async () => {
  await browser?.close();
  await new Promise(done => server?.close(done));
});

async function openQuiz(route = '/quizzes/template', { viewport = { width: 1440, height: 900 }, colorScheme = 'light', initScript = null, useClock = false } = {}) {
  const context = await browser.newContext({ viewport, colorScheme, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const assetResponses = new Map();

  if (initScript) {
    await page.addInitScript(initScript);
  }
  if (useClock) {
    await page.clock.install();
  }

  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('console', msg => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('response', res => {
    const url = new URL(res.url());
    if (url.origin === origin) {
      assetResponses.set(url.pathname + url.search, res.status());
    }
  });
  await page.route('**/*', routeHandler => {
    const url = routeHandler.request().url();
    return url.startsWith(origin + '/') ? routeHandler.continue() : routeHandler.abort();
  });

  await page.goto(origin + route);
  await page.evaluate(() => document.fonts.ready);
  return { context, page, pageErrors, consoleErrors, assetResponses };
}

async function assertAccessible(page) {
  await page.evaluate(axeSource);
  const report = await page.evaluate(() => window.axe.run(document, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] },
  }));
  assert.deepEqual(
    report.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) })),
    [],
    'Expected zero automated accessibility violations'
  );
}

test('quiz template loads under strict Worker CSP with Warm Ivory palette, dark terminal contrast, and zero violations', async () => {
  const { context, page, pageErrors, consoleErrors, assetResponses } = await openQuiz('/quizzes/template');
  try {
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
    assert.equal(assetResponses.get('/styles.css?v=ux-2'), 200);
    assert.equal(assetResponses.get('/quiz.css?v=quiz-2'), 200);
    assert.equal(assetResponses.get('/quiz-engine.js?v=quiz-2'), 200);
    assert.equal(assetResponses.get('/assets/brand/archive.svg'), 200);

    // Masthead wordmark matches shared archive chrome with zero duplicate #_ SVG inside header.
    assert.equal(await page.locator('.masthead svg').count(), 0);
    assert.equal(await page.locator('.masthead .wordmark').textContent().then(t => t.replace(/\s+/g, '')), 'root/archive');
    assert.equal(await page.locator('.masthead a[data-quiz-course]').getAttribute('href'), '/?course=0000000');
    assert.equal(await page.locator('main a.back-link[data-quiz-course]').getAttribute('href'), '/?course=0000000');

    // Warm Ivory canvas + dark terminal/command surfaces (zero Tailwind navy).
    const palette = await page.evaluate(() => ({
      bodyBg: getComputedStyle(document.body).backgroundColor,
      terminalBg: getComputedStyle(document.querySelector('.terminal-box')).backgroundColor,
      cmdBg: getComputedStyle(document.querySelector('.quiz-cmd-wrap')).backgroundColor,
      promptColor: getComputedStyle(document.querySelector('.quiz-cmd-prompt')).color,
    }));
    assert.equal(palette.bodyBg, 'rgb(233, 237, 227)');
    assert.equal(palette.terminalBg, 'rgb(38, 34, 41)');
    assert.equal(palette.cmdBg, 'rgb(38, 34, 41)');
    assert.equal(palette.promptColor, 'rgb(197, 214, 190)');

    await assertAccessible(page);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await context.close();
  }
});

test('interactive modal, Escape focus return, grading, clipboard writeText & fallback, and perfect-score reset work cleanly', async () => {
  const { context, page, pageErrors, consoleErrors } = await openQuiz('/quizzes/template', {
    initScript: () => {
      window.__copiedTexts = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async text => {
            window.__copiedTexts.push(text);
          },
        },
      });
    },
  });
  try {
    assert.equal(await page.locator('#answered-counter').textContent(), '0 / 2');
    assert.equal(await page.locator('#quiz-progress').getAttribute('max'), '2');

    // Answer only Q1_a -> counter updates to 1 / 2.
    await page.locator('label[for="Q1_a_B"]').click();
    assert.equal(await page.locator('#answered-counter').textContent(), '1 / 2');

    // Open confirm modal -> warns about 1 unanswered item -> Escape restores focus to #submit-exam-btn.
    await page.locator('#submit-exam-btn').click();
    assert.equal(await page.locator('#confirm-modal').evaluate(d => d.open), true);
    assert.match(await page.locator('#confirm-modal-text').innerText(), /1 unanswered item\(s\) out of 2/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#confirm-modal').evaluate(d => d.open), false);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'submit-exam-btn');

    // Answer Q2_a correctly and submit for 2 / 2 perfect score.
    await page.locator('#input_Q2_a').fill('dig example.org -t MX');
    assert.equal(await page.locator('#answered-counter').textContent(), '2 / 2');
    await page.locator('#submit-exam-btn').click();
    assert.match(await page.locator('#confirm-modal-text').innerText(), /All 2 scorable items are answered/);
    await page.locator('#confirm-modal-confirm').click();

    assert.equal(await page.locator('#results-panel').isVisible(), true);
    assert.match(await page.locator('#quiz-score-grid').innerText(), /2 \/ 2[\s\S]*100%/);
    assert.match(await page.locator('#weak-spots-container').innerText(), /Perfect Score \(2 \/ 2\)/i);
    assert.equal(await page.locator('#input_Q2_a').isDisabled(), true);
    assert.equal(await page.locator('#Q1_a_B').isDisabled(), true);
    await assertAccessible(page);

    // Test clipboard copy via navigator.clipboard.writeText.
    await page.locator('#copy-report-btn').click();
    await page.locator('#toast').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#toast').textContent(), 'Diagnostic report copied to clipboard.');
    const copied = await page.evaluate(() => window.__copiedTexts);
    assert.equal(copied.length, 1);
    assert.match(copied[0], /2\/2 \(100%\)/);
    assert.match(copied[0], /Priority weak spots:/);

    // Regression: reset AFTER a perfect score, submit an imperfect score, and verify weak spots rebuild cleanly.
    await page.locator('#results-reset-btn').click();
    assert.equal(await page.locator('#results-panel').isVisible(), false);
    assert.equal(await page.locator('#answered-counter').textContent(), '0 / 2');
    await page.locator('label[for="Q1_a_A"]').click();
    await page.locator('#submit-exam-btn').click();
    await page.locator('#confirm-modal-confirm').click();

    assert.match(await page.locator('#quiz-score-grid').innerText(), /0 \/ 2[\s\S]*0%/);
    assert.match(await page.locator('#weak-spots-container').innerText(), /Priority Weak-Spot Diagnostics/i);
    assert.equal(await page.locator('#weak-spots-container li').count(), 2);
    await assertAccessible(page);

    // Exercise execCommand fallback path when navigator.clipboard is unavailable.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      document.execCommand = () => true;
    });
    await page.locator('#copy-report-btn').click();
    assert.equal(await page.locator('#toast').textContent(), 'Diagnostic report copied to clipboard.');

    // Responsive overflow check across 1440, 900, 600, 375, and 360px.
    for (const width of [1440, 900, 600, 375, 360]) {
      await page.setViewportSize({ width, height: 800 });
      const overflow = await page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
      }));
      assert.ok(overflow.scrollW <= overflow.innerW, `Horizontal overflow at ${width}px: ${overflow.scrollW} > ${overflow.innerW}`);
    }

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await context.close();
  }
});

test('timer counts down, pauses/resumes, resets, marks urgent threshold, and auto-submits on expiry', async () => {
  const { context, page, pageErrors, consoleErrors } = await openQuiz('/quizzes/timer-test', { useClock: true });
  try {
    assert.equal(await page.locator('#timer-display').textContent(), '01:00');
    await page.clock.runFor(31000);
    assert.equal(await page.locator('#timer-display').textContent(), '00:29');
    assert.equal(await page.locator('#timer-display').evaluate(el => el.classList.contains('is-urgent')), true);

    // Pause freezes countdown.
    await page.locator('#timer-toggle-btn').click();
    assert.equal(await page.locator('#timer-toggle-btn').textContent(), 'Resume');
    assert.equal(await page.locator('#timer-toggle-btn').getAttribute('aria-pressed'), 'true');
    await page.clock.runFor(5000);
    assert.equal(await page.locator('#timer-display').textContent(), '00:29');

    // Reset restores 01:00 and clears urgent class.
    await page.locator('#timer-reset-btn').click();
    assert.equal(await page.locator('#timer-display').textContent(), '01:00');
    assert.equal(await page.locator('#timer-display').evaluate(el => el.classList.contains('is-urgent')), false);

    // Let timer expire -> auto-submits exam cleanly.
    await page.clock.runFor(61000);
    assert.equal(await page.locator('#results-panel').isVisible(), true);
    assert.equal(await page.locator('#timer-toggle-btn').isDisabled(), true);
    assert.equal(await page.locator('#timer-reset-btn').isDisabled(), true);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await context.close();
  }
});

if (existsSync(resolve(repoRoot, 'work/quizzes/ethical-hacking-midterm-simulator.html'))) {
  test('Course 0403375 migrated simulator scores 20/20 cleanly and flags Q8_b (rootamman.com) + Nmap mistakes on reset', async () => {
    const { context, page, pageErrors, consoleErrors } = await openQuiz('/quizzes/ethical-hacking-midterm-simulator');
    try {
      assert.equal(await page.locator('#answered-counter').textContent(), '0 / 20');
      assert.equal(await page.locator('#timer-display').textContent(), '45:00');
      assert.equal(await page.locator('main a.back-link[data-quiz-course]').getAttribute('href'), '/?course=0403375');

      const correctMcqs = {
        Q1_a: 'B', Q2_a: 'B', Q3_a: 'C', Q4_a: 'B', Q5_a: 'B', Q6_a: 'B', Q7_a: 'B',
        Q8_a: 'B', Q9_a: 'B', Q9_b: 'B', Q10_a: 'B', Q10_b: 'B', Q10_c: 'C',
        Q11_a: 'B', Q12_a: 'B', Q12_b: 'B',
      };
      for (const [id, key] of Object.entries(correctMcqs)) {
        await page.locator(`label[for="${id}_${key}"]`).click();
      }
      await page.locator('#input_Q8_b').fill('site:rootamman.com filetype:xlsx -inurl:/students/');
      await page.locator('#input_Q9_c').fill('dig targetlab.org -t MX');
      await page.locator('#input_Q11_b').fill('nmap -sn -oN hosts.txt 192.168.56.0/24');
      await page.locator('#input_Q11_c').fill('nmap -sV -p 80 -D RND:10 192.168.56.128');

      assert.equal(await page.locator('#answered-counter').textContent(), '20 / 20');
      await page.locator('#submit-exam-btn').click();
      await page.locator('#confirm-modal-confirm').click();

      const gridText = await page.locator('#quiz-score-grid').innerText();
      assert.match(gridText, /20 \/ 20[\s\S]*100%[\s\S]*7 \/ 7[\s\S]*13 \/ 13/);
      assert.match(await page.locator('#weak-spots-container').innerText(), /Perfect Score \(20 \/ 20\)/i);
      await assertAccessible(page);

      // Reset and submit wrong domain (example.edu) in Q8_b + wrong case flag (-SN) in Q11_b.
      await page.locator('#results-reset-btn').click();
      for (const [id, key] of Object.entries(correctMcqs)) {
        await page.locator(`label[for="${id}_${key}"]`).click();
      }
      await page.locator('#input_Q8_b').fill('site:example.edu filetype:xlsx -inurl:/students/');
      await page.locator('#input_Q9_c').fill('set type=AAAA');
      await page.locator('#input_Q11_b').fill('nmap -SN -oN hosts.txt 192.168.56.0/24');
      await page.locator('#input_Q11_c').fill('nmap -sV -p 80 -D RND:10 192.168.56.128');

      await page.locator('#submit-exam-btn').click();
      await page.locator('#confirm-modal-confirm').click();
      assert.match(await page.locator('#quiz-score-grid').innerText(), /18 \/ 20[\s\S]*90%[\s\S]*7 \/ 7[\s\S]*11 \/ 13/);
      const weakText = await page.locator('#weak-spots-container').innerText();
      assert.match(weakText, /Q8 \(8b\)/);
      assert.match(weakText, /Q11 \(11b\)/);
      assert.match(await page.locator('#feedback_Q8_b').innerText(), /site:rootamman\.com filetype:xlsx -inurl:\/students\//);
      await assertAccessible(page);

      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await context.close();
    }
  });
}

test('multi-mode quiz supports mode toggle, URL deep-linking, topic filtering, independent resets, and light/dark accessibility', async () => {
  for (const colorScheme of ['light', 'dark']) {
    const { context, page, pageErrors, consoleErrors } = await openQuiz('/quizzes/multi-mode-synthetic', { colorScheme });
    try {
      assert.equal(await page.locator('#mode-switcher .quiz-mode-tab[aria-pressed="true"]').dataset?.modeId || await page.locator('#mode-switcher .quiz-mode-tab[aria-pressed="true"]').getAttribute('data-mode-id'), 'quiz');
      assert.equal(await page.locator('.quiz-card').count(), 2);
      assert.equal(await page.locator('#score-counter').textContent(), '0 / 0');
      assert.equal(await page.locator('#answered-counter').textContent(), '0 / 2');

      // Answer Q1 in Quiz mode -> instant feedback & live counters update.
      await page.locator('#card-quiz-Q1 button.quiz-choice-btn[data-key="B"]').click();
      assert.equal(await page.locator('#score-counter').textContent(), '1 / 1');
      assert.equal(await page.locator('#answered-counter').textContent(), '1 / 2');
      assert.match(await page.locator('#card-quiz-Q1 .quiz-feedback').innerText(), /Kilogram is an SI base unit\./);

      // Filter Quiz by topic Vectors -> 1 card.
      await page.locator('#topic-filters button[data-topic="Vectors"]').click();
      assert.equal(await page.locator('.quiz-card').count(), 1);
      await page.locator('#topic-filters button[data-topic="All"]').click();
      assert.equal(await page.locator('.quiz-card').count(), 2);

      // Switch to Test Bank -> URL updates via replaceState, independent empty state, source tags visible.
      await page.locator('#mode-switcher button[data-mode-id="bank"]').click();
      assert.equal(new URL(page.url()).searchParams.get('mode'), 'bank');
      assert.equal(await page.locator('.quiz-card').count(), 2);
      assert.equal(await page.locator('#score-counter').textContent(), '0 / 0');
      assert.match(await page.locator('#card-bank-Q1 .quiz-source').textContent(), /Like past paper Q3/);

      // Answer Q1 in Test Bank wrongly, then reset ONLY Test Bank -> Quiz mode keeps its answer!
      await page.locator('#card-bank-Q1 button.quiz-choice-btn[data-key="B"]').click();
      assert.equal(await page.locator('#score-counter').textContent(), '0 / 1');
      await page.locator('#mode-reset-btn').click();
      assert.equal(await page.locator('#score-counter').textContent(), '0 / 0');
      await page.locator('#mode-switcher button[data-mode-id="quiz"]').click();
      assert.equal(new URL(page.url()).searchParams.get('mode'), 'quiz');
      assert.equal(await page.locator('#score-counter').textContent(), '1 / 1');

      await assertAccessible(page);
      for (const width of [1440, 900, 600, 375, 360]) {
        await page.setViewportSize({ width, height: 800 });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
        assert.equal(overflow, true, `Horizontal overflow at ${width}px (${colorScheme})`);
      }

      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await context.close();
    }
  }

  // Deep-link ?mode=bank opens directly in Test Bank mode.
  const deep = await openQuiz('/quizzes/multi-mode-synthetic?mode=bank');
  try {
    assert.equal(await deep.page.locator('#mode-switcher .quiz-mode-tab[aria-pressed="true"]').getAttribute('data-mode-id'), 'bank');
    assert.match(await deep.page.locator('#card-bank-Q1 .quiz-source').textContent(), /Like past paper Q3/);
    assert.deepEqual(deep.pageErrors, []);
    assert.deepEqual(deep.consoleErrors, []);
  } finally {
    await deep.context.close();
  }
});

if (existsSync(resolve(repoRoot, 'work/quizzes/general-physics-1-midterm-quiz.html'))) {
  test('Course 0904101 Physics Quiz (29 Q) + Test Bank (100 Q) modes, filters, scoring, deep-linking, and light/dark checks pass', async () => {
    for (const colorScheme of ['light', 'dark']) {
      const { context, page, pageErrors, consoleErrors } = await openQuiz('/quizzes/general-physics-1-midterm-quiz', { colorScheme });
      try {
        assert.equal(await page.locator('#mode-switcher .quiz-mode-tab[aria-pressed="true"]').getAttribute('data-mode-id'), 'quiz');
        assert.equal(await page.locator('.quiz-card').count(), 29);
        assert.deepEqual(
          await page.locator('#topic-filters .quiz-topic-btn').allInnerTexts().then(xs => xs.map(t => t.replace(/\s+\d+$/, '').trim())),
          ['All', 'Measurement', 'Vectors', 'Kinematics 1D', 'Kinematics 2D']
        );

        await page.locator('#topic-filters button[data-topic="Kinematics 2D"]').click();
        assert.equal(await page.locator('.quiz-card').count(), 3);
        await page.locator('#topic-filters button[data-topic="All"]').click();
        assert.equal(await page.locator('.quiz-card').count(), 29);

        await page.locator('#card-quiz-Q1 button.quiz-choice-btn[data-key="C"]').click();
        assert.equal(await page.locator('#score-counter').textContent(), '1 / 1');
        assert.equal(await page.locator('#answered-counter').textContent(), '1 / 29');
        await assertAccessible(page);

        // Switch to Test Bank (100 questions, no Random 20 mode).
        await page.locator('#mode-switcher button[data-mode-id="bank"]').click();
        assert.equal(new URL(page.url()).searchParams.get('mode'), 'bank');
        assert.equal(await page.locator('.quiz-card').count(), 100);
        assert.deepEqual(
          await page.locator('#topic-filters .quiz-topic-btn').allInnerTexts().then(xs => xs.map(t => t.replace(/\s+\d+$/, '').trim())),
          ['All', 'Measurement', 'Vectors', 'Kinematics', 'Circular motion']
        );
        assert.equal(await page.locator('.quiz-source').count(), 100);
        assert.equal(await page.getByText(/Random 20/i).count(), 0);

        await page.locator('#topic-filters button[data-topic="Circular motion"]').click();
        assert.equal(await page.locator('.quiz-card').count(), 6);
        await page.locator('#topic-filters button[data-topic="All"]').click();

        await page.locator('#card-bank-Q1 button.quiz-choice-btn[data-key="C"]').click();
        assert.equal(await page.locator('#score-counter').textContent(), '1 / 1');
        assert.equal(await page.locator('#answered-counter').textContent(), '1 / 100');
        await assertAccessible(page);

        // Reset Test Bank only -> Quiz mode retains its 1 / 1 answer.
        await page.locator('#mode-reset-btn').click();
        assert.equal(await page.locator('#score-counter').textContent(), '0 / 0');
        await page.locator('#mode-switcher button[data-mode-id="quiz"]').click();
        assert.equal(await page.locator('#score-counter').textContent(), '1 / 1');

        for (const width of [1440, 900, 600, 375, 360]) {
          await page.setViewportSize({ width, height: 800 });
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
          assert.equal(overflow, true, `Physics quiz overflow at ${width}px (${colorScheme})`);
        }

        assert.deepEqual(pageErrors, []);
        assert.deepEqual(consoleErrors, []);
      } finally {
        await context.close();
      }
    }

    const bankDeep = await openQuiz('/quizzes/general-physics-1-midterm-quiz?mode=bank');
    try {
      assert.equal(await bankDeep.page.locator('#mode-switcher .quiz-mode-tab[aria-pressed="true"]').getAttribute('data-mode-id'), 'bank');
      assert.equal(await bankDeep.page.locator('.quiz-card').count(), 100);
      assert.deepEqual(bankDeep.pageErrors, []);
      assert.deepEqual(bankDeep.consoleErrors, []);
    } finally {
      await bankDeep.context.close();
    }
  });
}
