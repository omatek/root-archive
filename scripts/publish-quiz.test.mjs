import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {inspectQuizPackage, runUploadMode} from './publish-quiz.mjs';

function makeQuizHtml(courseId = '0403375') {
  const data = {
    schemaVersion: 1,
    meta: {
      courseId,
      title: 'Ethical Hacking Midterm Simulator',
      scope: 'Ch 1–3',
      durationMinutes: 45,
      warningSeconds: 300,
    },
    sections: [
      {id: 'A', kicker: 'Section A', title: 'Foundations'},
    ],
    questions: [
      {
        id: 'Q1',
        section: 'A',
        topic: 'Authorization',
        marks: 1,
        prompt: 'What is mandatory before testing?',
        subparts: [
          {
            id: 'Q1_a',
            type: 'mcq',
            marks: 1,
            options: [{key: 'A', text: 'Permission'}, {key: 'B', text: 'Guessing'}],
            correct: 'A',
            winningText: 'A) Permission',
            citation: '[Ch 1, Slide 12]',
            explanation: 'Written authorization is mandatory.',
          },
        ],
      },
    ],
  };
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Quiz</title><link rel="stylesheet" href="/styles.css?v=ux-2"><link rel="stylesheet" href="/quiz.css?v=quiz-1"></head>
<body class="quiz-page"><div id="quiz-control-bar"></div><main id="quiz-app"></main><script type="application/json" id="quiz-data">${JSON.stringify(data)}</script><script src="/quiz-engine.js?v=quiz-1" defer></script></body>
</html>`;
}

test('inspectQuizPackage validates local quiz HTML against site/courses.json without network', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quiz-pkg-'));
  try {
    const htmlPath = join(dir, 'quiz.html');
    await writeFile(htmlPath, makeQuizHtml('0403375'));
    const pkg = await inspectQuizPackage({
      htmlPath,
      course: '0403375',
      slug: 'ethical-hacking-midterm-simulator',
      title: 'Ethical Hacking & Cybersecurity Ethics Midterm Simulator',
      scope: 'Ch 1–3 (Slide 40 Cutoff)',
      version: 'v1',
    });
    assert.equal(pkg.metadata.course_id, '0403375');
    assert.equal(pkg.html.item_count, 1);
    assert.equal(pkg.html.total_marks, 1);
    assert.equal(pkg.html.duration_minutes, 45);
    assert.equal(
      pkg.csp_preview,
      "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"
    );

    await assert.rejects(inspectQuizPackage({
      htmlPath,
      course: '9999999',
      slug: 'ethical-hacking-midterm-simulator',
      title: 'Unknown course',
    }), /Unknown course/);

    await assert.rejects(inspectQuizPackage({
      htmlPath,
      course: '0403272',
      slug: 'ethical-hacking-midterm-simulator',
      title: 'Course mismatch',
    }), /does not match --course/);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('runUploadMode creates quizzes with create_only=true and updates metadata + revisions cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quiz-upload-'));
  const origin = 'https://moderation.example.invalid';
  const quizId = '11111111-1111-4111-8111-111111111111';
  const rev1 = '22222222-2222-4222-8222-222222222222';
  const rev2 = '33333333-3333-4333-8333-333333333333';
  try {
    const htmlPath = join(dir, 'quiz.html');
    await writeFile(htmlPath, makeQuizHtml('0403375'));

    // 1. Create new quiz + publish.
    const createPkg = await inspectQuizPackage({
      htmlPath,
      course: '0403375',
      slug: 'ethical-hacking-midterm-simulator',
      title: 'Initial Title',
      scope: 'Ch 1–3',
      version: 'v1',
      allowMetadataOnly: true,
    });
    const createOut = await runUploadMode({
      pkg: createPkg,
      origin,
      publish: true,
      token: 'header.payload.sig',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/admin/api/session')) return Response.json({email: 'root@example.invalid'});
        if (url.includes('/admin/api/quizzes?search=')) return Response.json({quizzes: []});
        if (url.endsWith('/admin/api/quizzes')) {
          assert.equal(init.body.get('create_only'), 'true');
          return Response.json({quiz: {id: quizId, record_version: 1, current_revision_id: rev1, status: 'draft'}});
        }
        if (url.endsWith(`/admin/api/quizzes/${quizId}/publish`)) {
          assert.deepEqual(JSON.parse(init.body), {record_version: 1, revision_id: rev1});
          return Response.json({quiz: {id: quizId, record_version: 2, current_revision_id: rev1, status: 'published'}});
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    assert.equal(createOut.quiz.record_version, 2);

    // 2. Existing quiz: metadata update + HTML revision update + publish.
    const updateCalls = [];
    const updatePkg = await inspectQuizPackage({
      htmlPath,
      course: '0403375',
      slug: 'ethical-hacking-midterm-simulator',
      title: 'Updated Title',
      scope: 'Ch 1–4',
      version: 'v2',
      allowMetadataOnly: true,
    });
    const updateOut = await runUploadMode({
      pkg: updatePkg,
      origin,
      publish: true,
      token: 'header.payload.sig',
      fetchImpl: async (url, init) => {
        updateCalls.push(new URL(url).pathname);
        if (url.endsWith('/admin/api/session')) return Response.json({email: 'root@example.invalid'});
        if (url.includes('/admin/api/quizzes?search=')) {
          return Response.json({
            quizzes: [{
              id: quizId, slug: 'ethical-hacking-midterm-simulator', course_id: '0403375',
              title: 'Initial Title', scope: 'Ch 1–3', semester: '', status: 'published',
              record_version: 2, current_revision_id: rev1,
            }],
          });
        }
        if (url.endsWith(`/admin/api/quizzes/${quizId}/metadata`)) {
          assert.deepEqual(JSON.parse(init.body), {
            record_version: 2, course_id: '0403375', title: 'Updated Title', scope: 'Ch 1–4', semester: '',
          });
          return Response.json({quiz: {id: quizId, record_version: 3, current_revision_id: rev1, status: 'published'}});
        }
        if (url.endsWith(`/admin/api/quizzes/${quizId}/revisions`)) {
          assert.equal(init.body.get('record_version'), '3');
          assert.equal(init.body.get('version'), 'v2');
          assert.ok(init.body.get('html') instanceof File);
          return Response.json({quiz: {id: quizId, record_version: 4, current_revision_id: rev2, status: 'published'}});
        }
        if (url.endsWith(`/admin/api/quizzes/${quizId}/publish`)) {
          assert.deepEqual(JSON.parse(init.body), {record_version: 4, revision_id: rev2});
          return Response.json({quiz: {id: quizId, record_version: 5, current_revision_id: rev2, status: 'published'}});
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    assert.equal(updateOut.quiz.record_version, 5);
    assert.deepEqual(updateCalls, [
      '/admin/api/session',
      '/admin/api/quizzes',
      `/admin/api/quizzes/${quizId}/metadata`,
      `/admin/api/quizzes/${quizId}/revisions`,
      `/admin/api/quizzes/${quizId}/publish`,
    ]);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
