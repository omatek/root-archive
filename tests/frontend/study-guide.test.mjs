import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, extname, sep } from 'node:path';
import { chromium } from 'playwright';
import { validateStudyGuideHtml } from '../../shared/study-guide.mjs';

const siteRoot = resolve(fileURLToPath(new URL('../../site/', import.meta.url)));
const repoRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const axeSource = await readFile(new URL('../../node_modules/axe-core/axe.min.js', import.meta.url), 'utf8');

const GUIDE_ROUTES = new Map([
  ['/guides/data-security-analytics-midterm', resolve(repoRoot, 'docs/study-guide-example.html')],
  ['/guides/template', resolve(repoRoot, 'docs/study-guide-template.html')],
]);
const PHYSICS_GUIDE_PATH = resolve(repoRoot, 'work/guides/general-physics-1-midterm-study-guide.html');
if (existsSync(PHYSICS_GUIDE_PATH)) {
  GUIDE_ROUTES.set('/guides/general-physics-1-midterm-study-guide', PHYSICS_GUIDE_PATH);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

let server, browser, origin;

before(async () => {
  const preparedGuides = new Map();
  for (const [route, filePath] of GUIDE_ROUTES) {
    const raw = await readFile(filePath);
    const info = await validateStudyGuideHtml(raw);
    const scriptSrc = info.scriptSha256 ? `'sha256-${info.scriptSha256}'` : "'none'";
    const csp = `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src ${scriptSrc}; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`;
    preparedGuides.set(route, { html: raw, csp });
  }

  server = createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (preparedGuides.has(pathname)) {
      const { html, csp } = preparedGuides.get(pathname);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': csp,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cache-Control': 'private, no-store, max-age=0',
      });
      res.end(html);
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

async function openGuide(route = '/guides/data-security-analytics-midterm', viewport = { width: 1440, height: 900 }, { colorScheme = 'light' } = {}) {
  const context = await browser.newContext({ viewport, colorScheme });
  const page = await context.newPage();
  const pageErrors = [];
  const cspViolations = [];
  const assetResponses = new Map();

  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('console', msg => {
    if (msg.type() === 'error') {
      cspViolations.push(msg.text());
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
  return { context, page, pageErrors, cspViolations, assetResponses };
}

test('migrated study guide loads shared assets under Worker CSP with zero violations and exact styles', async () => {
  const { context, page, pageErrors, cspViolations, assetResponses } = await openGuide();
  try {
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(cspViolations, []);
    assert.equal(assetResponses.get('/styles.css?v=ux-2'), 200);
    assert.equal(assetResponses.get('/guide.css?v=guide-2'), 200);
    assert.equal(assetResponses.get('/assets/brand/archive.svg'), 200);

    // Masthead light CTA keeps dark ink text and no underline on hover.
    const exportBtn = page.locator('.masthead nav a[data-export-pdf]');
    await exportBtn.hover();
    const hoverStyles = await exportBtn.evaluate(el => {
      const s = getComputedStyle(el);
      return { color: s.color, textDecorationLine: s.textDecorationLine };
    });
    assert.equal(hoverStyles.color, 'rgb(38, 34, 41)');
    assert.equal(hoverStyles.textDecorationLine, 'none');

    // Sidebar search input preserves compact styling instead of directory 58px search box.
    const searchMetrics = await page.locator('#guideSearch').evaluate(el => {
      const s = getComputedStyle(el);
      return { height: Math.round(el.getBoundingClientRect().height), fontSize: s.fontSize };
    });
    assert.ok(searchMetrics.height <= 48, `Expected compact sidebar search input, got ${searchMetrics.height}px`);
    assert.equal(searchMetrics.fontSize, '15px');

    // main padding-block is 0 while .guide-shell owns editorial padding.
    const mainPadding = await page.locator('main').evaluate(el => getComputedStyle(el).paddingBlock);
    assert.equal(mainPadding, '0px');
  } finally {
    await context.close();
  }
});

test('interactive filter, scroll-spy, recall toggle, mobile drawer, and responsive bounds work under CSP', async () => {
  const { context, page, pageErrors, cspViolations } = await openGuide('/guides/data-security-analytics-midterm', { width: 1440, height: 900 });
  try {
    // Keyword filter
    await page.locator('#guideSearch').fill('SimpleImputer');
    assert.equal(await page.locator('#searchStatus').textContent(), 'Matched 1 of 6 modules');
    assert.equal(await page.locator('#module-1').evaluate(el => getComputedStyle(el).display), 'none');
    assert.notEqual(await page.locator('#module-6').evaluate(el => getComputedStyle(el).display), 'none');

    await page.locator('#clearSearch').click();
    assert.equal(await page.locator('#searchStatus').textContent(), 'Showing all 6 modules');
    assert.notEqual(await page.locator('#module-1').evaluate(el => getComputedStyle(el).display), 'none');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'guideSearch');

    // Scroll-spy updates aria-current="location".
    // Target #module-5 (~2690px tall): reference v4.html uses threshold: 0.05 inside a 17% rootMargin band
    // (153px at 900px height), so taller modules (5027-7444px) intersect < 5% at 900px viewport height.
    await page.evaluate(() => {
      const target = document.getElementById('module-5');
      window.scrollTo({ top: target.getBoundingClientRect().top + window.scrollY - 80, behavior: 'instant' });
    });
    await page.waitForFunction(
      () => document.querySelector('.nav-link[href="#module-5"]')?.getAttribute('aria-current') === 'location',
      undefined,
      { timeout: 3000 }
    );
    const activeLinks = await page.locator('.nav-link[aria-current="location"]').count();
    assert.equal(activeLinks, 1);

    // Expand / Collapse all recall answers
    const toggleAll = page.locator('#toggleAllDetails');
    await toggleAll.click();
    assert.equal(await toggleAll.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('details.recall-card:not([open])').count(), 0);
    await toggleAll.click();
    assert.equal(await toggleAll.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('details.recall-card[open]').count(), 0);

    // Responsive checks across 1440, 900, 600, 375, and 360px
    for (const width of [1440, 900, 600, 375, 360]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
      }));
      assert.ok(overflow.scrollW <= overflow.innerW, `Horizontal overflow at ${width}px: ${overflow.scrollW} > ${overflow.innerW}`);
    }

    // At 360px, all 3 masthead controls sit inside viewport and TOC drawer opens/closes properly.
    await page.setViewportSize({ width: 360, height: 800 });
    const mastheadCheck = await page.evaluate(() => {
      const vw = window.innerWidth;
      const controls = [
        document.querySelector('.masthead a[data-guide-course]'),
        document.querySelector('.masthead a[data-guide-about]'),
        document.querySelector('.masthead a[data-export-pdf]'),
      ];
      return controls.map(el => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent.trim(), width: r.width, left: r.left, right: r.right, fits: r.left >= 0 && r.right <= vw };
      });
    });
    assert.equal(mastheadCheck.length, 3);
    for (const c of mastheadCheck) {
      assert.ok(c.fits && c.width > 0, `Masthead control overflowed at 360px: ${JSON.stringify(c)}`);
    }
    assert.equal(await page.locator('.masthead #tocToggle').count(), 0, 'TOC toggle must live inside .guide-shell, not masthead');
    assert.ok(await page.locator('.guide-shell #tocToggle').isVisible());

    // Mobile drawer toggle + Escape focus return + link click close
    const tocToggle = page.locator('#tocToggle');
    await tocToggle.click();
    assert.equal(await tocToggle.getAttribute('aria-expanded'), 'true');
    assert.ok(await page.locator('#tocDrawer.is-open').isVisible());
    await page.keyboard.press('Escape');
    assert.equal(await tocToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'tocToggle');

    await tocToggle.click();
    await page.locator('#tocDrawer .nav-link[href="#module-2"]').click();
    assert.equal(await tocToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('#tocDrawer.is-open').count(), 0);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(cspViolations, []);
  } finally {
    await context.close();
  }
});

test('print media and PDF export expand all recall answers, hide chrome, and validate guide template', async () => {
  const { context, page, pageErrors, cspViolations } = await openGuide('/guides/data-security-analytics-midterm', { width: 1280, height: 900 });
  try {
    // Open just the first recall card to verify afterprint restores selective state.
    await page.locator('details.recall-card summary').first().click();
    assert.equal(await page.locator('details.recall-card[open]').count(), 1);

    await page.emulateMedia({ media: 'print' });
    await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));

    const printState = await page.evaluate(() => ({
      mastheadDisplay: getComputedStyle(document.querySelector('.masthead')).display,
      sidebarDisplay: getComputedStyle(document.querySelector('.sidebar')).display,
      footerDisplay: getComputedStyle(document.querySelector('.site-footer')).display,
      printMastheadDisplay: getComputedStyle(document.querySelector('.print-masthead')).display,
      totalRecall: document.querySelectorAll('details.recall-card').length,
      openRecall: document.querySelectorAll('details.recall-card[open]').length,
      allAnswersVisible: Array.from(document.querySelectorAll('details.recall-card .recall-answer')).every(
        el => getComputedStyle(el).display === 'block'
      ),
    }));

    assert.equal(printState.mastheadDisplay, 'none');
    assert.equal(printState.sidebarDisplay, 'none');
    assert.equal(printState.footerDisplay, 'none');
    assert.equal(printState.printMastheadDisplay, 'flex');
    assert.ok(printState.totalRecall > 0);
    assert.equal(printState.openRecall, printState.totalRecall);
    assert.equal(printState.allAnswersVisible, true);

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    await page.emulateMedia({ media: null });
    assert.equal(await page.locator('details.recall-card[open]').count(), 1);

    // Real page.pdf() triggers Chromium native beforeprint/afterprint automatically with @media print.
    const pdfBytes = await page.pdf({ format: 'A4', printBackground: true });
    assert.ok(pdfBytes.subarray(0, 5).equals(Buffer.from('%PDF-')), 'Expected valid A4 PDF signature');
    assert.equal(await page.locator('details.recall-card[open]').count(), 1);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(cspViolations, []);
  } finally {
    await context.close();
  }

  // Also smoke-test the authoring template under the same Worker CSP.
  const tpl = await openGuide('/guides/template', { width: 360, height: 800 });
  try {
    assert.deepEqual(tpl.pageErrors, []);
    assert.deepEqual(tpl.cspViolations, []);
    assert.equal(await tpl.page.locator('#searchStatus').textContent(), 'Showing all 1 module');
    const overflow = await tpl.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(overflow, true);
  } finally {
    await tpl.context.close();
  }
});

if (existsSync(PHYSICS_GUIDE_PATH)) {
  test('Physics study guide renders all 7 sections, both SVGs, 27 recall cards, and passes WCAG checks in light and dark mode', async () => {
    for (const colorScheme of ['light', 'dark']) {
      const { context, page, pageErrors, cspViolations, assetResponses } = await openGuide(
        '/guides/general-physics-1-midterm-study-guide',
        { width: 1440, height: 900 },
        { colorScheme }
      );
      try {
        assert.deepEqual(pageErrors, []);
        assert.deepEqual(cspViolations, []);
        assert.equal(assetResponses.get('/styles.css?v=ux-2'), 200);
        assert.equal(assetResponses.get('/guide.css?v=guide-2'), 200);

        for (const id of ['focus', 'measurement', 'vectors', 'kin1', 'kin2', 'exam', 'formulas']) {
          assert.equal(await page.locator(`section#${id}`).count(), 1, `Missing section #${id}`);
        }
        assert.equal(await page.locator('#quiz').count(), 0);
        assert.equal(await page.locator('a.guide-chip', { hasText: 'Take the quiz' }).getAttribute('href'), '/quizzes/general-physics-1-midterm-quiz');
        assert.equal(await page.locator('details.recall-card').count(), 27);

        // Both content SVGs have positive rendered bounding boxes.
        const svgBoxes = await page.locator('.editorial-cover svg, #exam svg').evaluateAll(els =>
          els.map(el => {
            const r = el.getBoundingClientRect();
            return { width: r.width, height: r.height };
          })
        );
        assert.equal(svgBoxes.length, 2);
        for (const box of svgBoxes) {
          assert.ok(box.width > 100 && box.height > 80, `Unexpected SVG box: ${JSON.stringify(box)}`);
        }

        // Toggle all 27 solutions & check print expansion.
        await page.locator('#toggleAllDetails').click();
        assert.equal(await page.locator('details.recall-card[open]').count(), 27);
        await page.locator('#toggleAllDetails').click();
        assert.equal(await page.locator('details.recall-card[open]').count(), 0);
        await page.emulateMedia({ media: 'print' });
        await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));
        assert.equal(await page.locator('details.recall-card[open]').count(), 27);
        await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
        await page.emulateMedia({ media: null });

        await page.evaluate(axeSource);
        const report = await page.evaluate(() => window.axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] },
        }));
        assert.deepEqual(
          report.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) })),
          [],
          `Expected zero axe violations in ${colorScheme} mode`
        );

        for (const width of [1440, 900, 600, 375, 360]) {
          await page.setViewportSize({ width, height: 900 });
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
          assert.equal(overflow, true, `Horizontal overflow at ${width}px (${colorScheme})`);
        }
      } finally {
        await context.close();
      }
    }
  });
}
