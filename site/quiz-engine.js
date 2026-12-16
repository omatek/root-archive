/*
 * Reusable client-side quiz simulator runtime for root/archive.
 * Strict-CSP compliant: zero inline handlers, zero inline style attributes,
 * zero innerHTML with untrusted data, zero eval/new Function.
 */
(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function svgClock() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'quiz-timer-icon');
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', '12');
    circle.setAttribute('cy', '12');
    circle.setAttribute('r', '9');
    const hand = document.createElementNS(SVG_NS, 'path');
    hand.setAttribute('stroke-linecap', 'round');
    hand.setAttribute('stroke-linejoin', 'round');
    hand.setAttribute('d', 'M12 7v5l3 2');
    svg.append(circle, hand);
    return svg;
  }

  function svgWarning() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'quiz-weak-spots-icon');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('d', 'M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z');
    svg.append(path);
    return svg;
  }

  function evaluateCommandValidation(rawValue, validation) {
    let value = typeof rawValue === 'string' ? rawValue : '';
    const normalize = Array.isArray(validation && validation.normalize) ? validation.normalize : [];
    for (let i = 0; i < normalize.length; i++) {
      const op = normalize[i];
      if (op === 'trim') value = value.trim();
      else if (op === 'lowercase') value = value.toLowerCase();
      else if (op === 'collapseWhitespace') value = value.replace(/\s+/g, ' ');
    }
    const matches = function (rule) {
      return new RegExp(rule.pattern, rule.flags || '').test(value);
    };
    if (validation.allMatch && validation.allMatch.length && !validation.allMatch.every(matches)) {
      return false;
    }
    if (validation.anyMatch && validation.anyMatch.length && !validation.anyMatch.some(matches)) {
      return false;
    }
    if (validation.noneMatch && validation.noneMatch.length && validation.noneMatch.some(matches)) {
      return false;
    }
    return true;
  }

  function formatTime(secs) {
    const clamped = Math.max(0, Math.floor(secs));
    const m = Math.floor(clamped / 60);
    const s = clamped % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function prefersReducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function buildCoverSection(meta) {
    const coverSection = el('section', 'editorial-cover');
    coverSection.setAttribute('aria-label', 'Quiz overview');
    const coverSplit = el('div', 'cover-split');
    const coverPrimary = el('div', 'cover-primary');
    const eyebrowParts = [meta.courseId, 'Interactive quiz'];
    if (meta.scopeLabel || meta.scope) eyebrowParts.push(meta.scopeLabel || meta.scope);
    coverPrimary.append(
      el('p', 'eyebrow', eyebrowParts.join(' · ')),
      el('h1', '', meta.title)
    );
    if (meta.subtitle) coverPrimary.append(el('p', 'cover-subtitle', meta.subtitle));
    if (meta.description) coverPrimary.append(el('p', 'cover-desc', meta.description));

    const pubNote = el('aside', 'publisher-note');
    pubNote.append(
      el('strong', '', 'Open to everyone.'),
      document.createTextNode('Built by students, for the next student.')
    );
    coverSplit.append(coverPrimary, pubNote);
    coverSection.append(coverSplit);
    return coverSection;
  }

  function createToastController() {
    const toastEl = el('div', 'quiz-toast');
    toastEl.id = 'toast';
    toastEl.hidden = true;
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');
    let toastTimeout = 0;

    function showToast(msg) {
      if (toastTimeout) clearTimeout(toastTimeout);
      toastEl.textContent = msg;
      toastEl.hidden = false;
      toastTimeout = setTimeout(function () {
        toastEl.hidden = true;
        toastTimeout = 0;
      }, 3500);
    }

    return { toastEl: toastEl, showToast: showToast };
  }

  function initMultiMode(data, appRoot, controlBar) {
    const meta = data.meta;
    const modeParam = typeof meta.modeParam === 'string' && meta.modeParam ? meta.modeParam : 'mode';
    const modes = data.modes;
    const stateByMode = new Map();

    modes.forEach(function (mode) {
      const topics = ['All'];
      const topicCounts = new Map([['All', mode.questions.length]]);
      mode.questions.forEach(function (q) {
        if (!topicCounts.has(q.topic)) {
          topics.push(q.topic);
          topicCounts.set(q.topic, 1);
        } else {
          topicCounts.set(q.topic, topicCounts.get(q.topic) + 1);
        }
      });
      stateByMode.set(mode.id, {
        mode: mode,
        topics: topics,
        topicCounts: topicCounts,
        answers: Object.create(null),
        topic: 'All',
      });
    });

    function resolveInitialModeId() {
      try {
        const paramValue = new URLSearchParams(window.location.search).get(modeParam);
        if (paramValue && stateByMode.has(paramValue)) return paramValue;
      } catch {
        // Ignore URL parsing issues
      }
      if (meta.defaultMode && stateByMode.has(meta.defaultMode)) return meta.defaultMode;
      return modes[0].id;
    }

    let activeModeId = resolveInitialModeId();

    function syncUrlMode(modeId) {
      try {
        const url = new URL(window.location.href);
        url.searchParams.set(modeParam, modeId);
        history.replaceState(history.state, '', url.pathname + url.search + url.hash);
      } catch {
        // Ignore history restrictions
      }
    }

    // 1. Sticky Control Sub-Bar
    let activeModeStatusEl = null;
    let scoreCounterEl = null;
    let answeredCounterEl = null;
    let progressEl = null;
    let modeResetBtn = null;

    if (controlBar) {
      const inner = el('div', 'shell quiz-control-inner');
      const metaWrap = el('div', 'quiz-control-meta');
      metaWrap.append(el('span', 'quiz-control-course', meta.courseId));
      activeModeStatusEl = el('span', 'quiz-control-status', '');
      activeModeStatusEl.id = 'active-mode-status';
      metaWrap.append(activeModeStatusEl);

      const actionsWrap = el('div', 'quiz-control-actions');
      const statPill = el('div', 'quiz-stat-pill');
      scoreCounterEl = el('span', 'quiz-stat-value', '0 / 0');
      scoreCounterEl.id = 'score-counter';
      const sep = el('span', 'quiz-stat-sep', '|');
      sep.setAttribute('aria-hidden', 'true');
      answeredCounterEl = el('span', 'quiz-stat-value', '0 / 0');
      answeredCounterEl.id = 'answered-counter';
      statPill.append(
        scoreCounterEl,
        el('span', 'quiz-stat-label', 'correct'),
        sep,
        el('span', 'quiz-stat-label', 'Answered:'),
        answeredCounterEl
      );

      modeResetBtn = el('button', 'button button-secondary quiz-timer-btn', 'Reset');
      modeResetBtn.type = 'button';
      modeResetBtn.id = 'mode-reset-btn';

      actionsWrap.append(statPill, modeResetBtn);
      inner.append(metaWrap, actionsWrap);

      progressEl = el('progress', 'quiz-progress');
      progressEl.id = 'quiz-progress';
      progressEl.max = 1;
      progressEl.value = 0;
      progressEl.setAttribute('aria-label', 'Answered items progress');

      controlBar.replaceChildren(inner, progressEl);
    }

    // 2. Cover, Mode Switcher, Mode Intro Banner, Topic Filters, Results, Cards, Toast
    const coverSection = buildCoverSection(meta);

    const modeBar = el('section', 'quiz-mode-bar');
    modeBar.setAttribute('aria-label', 'Mode selector');
    const modeSwitcher = el('div', 'quiz-mode-switcher');
    modeSwitcher.id = 'mode-switcher';
    modeSwitcher.setAttribute('role', 'group');
    modeSwitcher.setAttribute('aria-label', 'Practice mode');

    modes.forEach(function (mode) {
      const btn = el('button', 'quiz-mode-tab');
      btn.type = 'button';
      btn.dataset.modeId = mode.id;
      btn.setAttribute('aria-pressed', mode.id === activeModeId ? 'true' : 'false');
      btn.append(
        document.createTextNode(mode.label + ' '),
        el('span', 'quiz-mode-count', String(mode.questions.length))
      );
      modeSwitcher.append(btn);
    });
    modeBar.append(modeSwitcher);

    const bannerSection = el('section', 'quiz-blueprint');
    bannerSection.id = 'instructions-banner';
    const bannerCopy = el('div', 'quiz-blueprint-copy');
    const bannerTitle = el('h2', 'quiz-blueprint-kicker', '');
    bannerTitle.id = 'mode-banner-title';
    const bannerDesc = el('p', 'quiz-blueprint-text', '');
    bannerDesc.id = 'mode-banner-desc';
    bannerCopy.append(bannerTitle, bannerDesc);
    const modeBadgePill = el('div', 'quiz-mode-pill');
    modeBadgePill.id = 'quiz-mode-pill';
    const modeDot = el('span', 'quiz-mode-dot');
    modeDot.setAttribute('aria-hidden', 'true');
    const modeBadgeText = el('span', '', '');
    modeBadgePill.append(modeDot, modeBadgeText);
    bannerSection.append(bannerCopy, modeBadgePill);

    const topicFiltersEl = el('div', 'quiz-topic-filters');
    topicFiltersEl.id = 'topic-filters';
    topicFiltersEl.setAttribute('role', 'group');
    topicFiltersEl.setAttribute('aria-label', 'Filter questions by topic');

    const resultsPanel = el('section', 'quiz-results');
    resultsPanel.id = 'results-panel';
    resultsPanel.hidden = true;
    resultsPanel.setAttribute('aria-labelledby', 'quiz-results-heading');
    const resultsHeader = el('div', 'quiz-results-header');
    const resultsTitleWrap = el('div');
    const resultsKicker = el('span', 'quiz-results-kicker', 'Practice Summary');
    const resultsHeading = el('h2', '', '');
    resultsHeading.id = 'quiz-results-heading';
    resultsHeading.tabIndex = -1;
    resultsTitleWrap.append(resultsKicker, resultsHeading);
    const resultsActions = el('div', 'quiz-results-actions');
    const resultsResetBtn = el('button', 'button button-secondary', 'Reset');
    resultsResetBtn.type = 'button';
    resultsResetBtn.id = 'results-reset-btn';
    resultsActions.append(resultsResetBtn);
    resultsHeader.append(resultsTitleWrap, resultsActions);

    const resultsBody = el('div', 'quiz-results-body');
    const scoreGrid = el('div', 'quiz-score-grid');
    scoreGrid.id = 'quiz-score-grid';
    const topicBreakdownEl = el('div', 'quiz-topic-breakdown');
    topicBreakdownEl.id = 'topic-breakdown';
    resultsBody.append(scoreGrid, topicBreakdownEl);
    resultsPanel.append(resultsHeader, resultsBody);

    const sectionsRoot = el('div', 'quiz-sections');
    sectionsRoot.id = 'quiz-sections-root';

    const toast = createToastController();

    appRoot.replaceChildren(
      coverSection,
      modeBar,
      bannerSection,
      topicFiltersEl,
      resultsPanel,
      sectionsRoot,
      toast.toastEl
    );

    function getActiveState() {
      return stateByMode.get(activeModeId);
    }

    function getVisibleQuestions(state) {
      if (state.topic === 'All') return state.mode.questions;
      return state.mode.questions.filter(function (q) { return q.topic === state.topic; });
    }

    function buildFeedbackElement(sp, pickedKey) {
      const isCorrect = pickedKey === sp.correct;
      const fb = el('div', 'quiz-feedback ' + (isCorrect ? 'is-correct' : 'is-incorrect'));
      fb.id = 'feedback_' + sp.id;
      const head = el('div', 'quiz-feedback-head');
      const verdictText = isCorrect
        ? '✓ Correct'
        : '✗ Not quite — Answer: ' + sp.correct + ')';
      head.append(el('span', 'quiz-verdict', verdictText));
      if (sp.citation) head.append(el('span', 'quiz-citation', sp.citation));
      const expLine = el('p', 'quiz-explanation');
      expLine.append(el('strong', '', 'Why: '), document.createTextNode(sp.explanation));
      fb.append(head, expLine);
      return fb;
    }

    function applyCardAnswerState(card, sp, pickedKey) {
      const isCorrect = pickedKey === sp.correct;
      const buttons = card.querySelectorAll('button.quiz-choice-btn');
      buttons.forEach(function (btn) {
        const key = btn.dataset.key;
        btn.disabled = true;
        btn.classList.add('is-locked');
        btn.setAttribute('aria-pressed', key === pickedKey ? 'true' : 'false');
        if (key === sp.correct) {
          btn.classList.add('is-correct-choice');
        } else if (key === pickedKey) {
          btn.classList.add('is-wrong-choice');
        }
      });
      const statusChip = card.querySelector('.quiz-status-chip');
      if (statusChip) {
        statusChip.hidden = false;
        statusChip.textContent = isCorrect ? '✓ Correct' : '✗ Incorrect';
        statusChip.className = 'quiz-status-chip ' + (isCorrect ? 'is-correct' : 'is-incorrect');
      }
      const existingFb = card.querySelector('.quiz-feedback');
      const nextFb = buildFeedbackElement(sp, pickedKey);
      if (existingFb) {
        existingFb.replaceWith(nextFb);
      } else {
        const cardBody = card.querySelector('.quiz-card-body');
        if (cardBody) cardBody.append(nextFb);
      }
    }

    function updateMetricsAndResults(announceComplete) {
      const state = getActiveState();
      const visible = getVisibleQuestions(state);
      let done = 0;
      let right = 0;
      visible.forEach(function (q) {
        const sp = q.subparts[0];
        const ans = state.answers[q.id];
        if (ans !== undefined) {
          done++;
          if (ans === sp.correct) right++;
        }
      });

      if (activeModeStatusEl) {
        activeModeStatusEl.textContent = state.mode.label + ' (' + state.mode.questions.length + ' Q)';
      }
      if (scoreCounterEl) {
        scoreCounterEl.textContent = right + ' / ' + done;
      }
      if (answeredCounterEl) {
        answeredCounterEl.textContent = done + ' / ' + visible.length;
      }
      if (progressEl) {
        progressEl.max = Math.max(1, visible.length);
        progressEl.value = done;
      }
      if (modeResetBtn) {
        modeResetBtn.textContent = 'Reset ' + state.mode.label;
      }

      if (visible.length > 0 && done === visible.length) {
        const pct = Math.round((right / visible.length) * 100);
        resultsKicker.textContent = state.topic === 'All'
          ? state.mode.label + ' Complete'
          : state.mode.label + ' · ' + state.topic + ' Complete';
        resultsHeading.textContent = right + ' / ' + visible.length + ' Correct (' + pct + '%)';
        resultsResetBtn.textContent = 'Reset ' + state.mode.label;

        const totalCard = el('div', 'quiz-score-card');
        totalCard.append(
          el('div', 'quiz-score-label', 'Score'),
          el('div', 'quiz-score-value', right + ' / ' + visible.length)
        );
        const pctCard = el('div', 'quiz-score-card is-accent');
        pctCard.append(
          el('div', 'quiz-score-label', 'Accuracy'),
          el('div', 'quiz-score-value', pct + '%')
        );
        scoreGrid.replaceChildren(totalCard, pctCard);

        const topicOrder = [];
        const topicStats = new Map();
        visible.forEach(function (q) {
          let entry = topicStats.get(q.topic);
          if (!entry) {
            entry = { total: 0, right: 0 };
            topicStats.set(q.topic, entry);
            topicOrder.push(q.topic);
          }
          entry.total++;
          if (state.answers[q.id] === q.subparts[0].correct) entry.right++;
        });

        const breakdownRows = topicOrder.map(function (topicName) {
          const stats = topicStats.get(topicName);
          const row = el('div', 'quiz-topic-row');
          const prog = el('progress', 'quiz-topic-progress');
          prog.max = Math.max(1, stats.total);
          prog.value = stats.right;
          prog.setAttribute('aria-label', topicName + ': ' + stats.right + ' of ' + stats.total + ' correct');
          row.append(
            el('span', 'quiz-topic-row-name', topicName),
            prog,
            el('span', 'quiz-topic-row-score', stats.right + '/' + stats.total)
          );
          return row;
        });
        topicBreakdownEl.replaceChildren.apply(topicBreakdownEl, breakdownRows);
        resultsPanel.hidden = false;
        if (announceComplete) {
          toast.showToast('Completed ' + visible.length + ' questions: ' + right + ' / ' + visible.length + ' (' + pct + '%).');
        }
      } else {
        resultsPanel.hidden = true;
      }
    }

    function renderActiveMode() {
      const state = getActiveState();
      const mode = state.mode;

      modeSwitcher.querySelectorAll('.quiz-mode-tab').forEach(function (btn) {
        btn.setAttribute('aria-pressed', btn.dataset.modeId === mode.id ? 'true' : 'false');
      });

      bannerTitle.textContent = mode.title || mode.label;
      bannerDesc.textContent = mode.description || '';
      modeBadgeText.textContent = mode.badge || (mode.questions.length + ' Questions');

      if (mode.topicFilter === false || state.topics.length <= 2) {
        topicFiltersEl.hidden = true;
        topicFiltersEl.replaceChildren();
      } else {
        topicFiltersEl.hidden = false;
        const filterBtns = state.topics.map(function (topicName) {
          const btn = el('button', 'quiz-topic-btn');
          btn.type = 'button';
          btn.dataset.topic = topicName;
          btn.setAttribute('aria-pressed', topicName === state.topic ? 'true' : 'false');
          btn.append(
            document.createTextNode(topicName + ' '),
            el('span', 'quiz-topic-count', String(state.topicCounts.get(topicName) || 0))
          );
          return btn;
        });
        topicFiltersEl.replaceChildren.apply(topicFiltersEl, filterBtns);
      }

      const visible = getVisibleQuestions(state);
      const list = el('div', 'quiz-questions-list');
      visible.forEach(function (q) {
        const sp = q.subparts[0];
        const card = el('article', 'quiz-card');
        card.id = 'card-' + mode.id + '-' + q.id;
        card.dataset.qid = q.id;

        const cardHeader = el('div', 'quiz-card-header');
        const titleGroup = el('div', 'quiz-card-title-group');
        titleGroup.append(el('span', 'quiz-qid', q.id), el('span', 'quiz-topic', q.topic));
        if (q.source) titleGroup.append(el('span', 'quiz-source', q.source));

        const statusChip = el('span', 'quiz-status-chip');
        statusChip.hidden = true;
        cardHeader.append(titleGroup, statusChip);

        const cardBody = el('div', 'quiz-card-body');
        cardBody.append(el('p', 'quiz-prompt', q.prompt));

        const optionsList = el('div', 'quiz-options');
        sp.options.forEach(function (opt) {
          const btn = el('button', 'quiz-option quiz-choice-btn');
          btn.type = 'button';
          btn.dataset.qid = q.id;
          btn.dataset.key = opt.key;
          btn.setAttribute('aria-pressed', 'false');
          const textSpan = el('span', 'quiz-option-text');
          textSpan.append(
            el('span', 'quiz-option-key', opt.key + ')'),
            document.createTextNode(' ' + opt.text)
          );
          btn.append(textSpan);
          optionsList.append(btn);
        });
        cardBody.append(optionsList);

        card.append(cardHeader, cardBody);
        const existingAnswer = state.answers[q.id];
        if (existingAnswer !== undefined) {
          applyCardAnswerState(card, sp, existingAnswer);
        }
        list.append(card);
      });

      sectionsRoot.replaceChildren(list);
      updateMetricsAndResults(false);
    }

    function switchMode(nextModeId) {
      if (!stateByMode.has(nextModeId) || nextModeId === activeModeId) return;
      activeModeId = nextModeId;
      syncUrlMode(nextModeId);
      renderActiveMode();
    }

    function resetActiveMode() {
      const state = getActiveState();
      state.answers = Object.create(null);
      state.topic = 'All';
      renderActiveMode();
      window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      toast.showToast(state.mode.label + ' reset.');
    }

    modeSwitcher.addEventListener('click', function (event) {
      const btn = event.target.closest('button.quiz-mode-tab');
      if (!btn || !btn.dataset.modeId) return;
      switchMode(btn.dataset.modeId);
    });

    topicFiltersEl.addEventListener('click', function (event) {
      const btn = event.target.closest('button.quiz-topic-btn');
      if (!btn || btn.dataset.topic === undefined) return;
      const state = getActiveState();
      if (state.topic === btn.dataset.topic) return;
      state.topic = btn.dataset.topic;
      renderActiveMode();
    });

    sectionsRoot.addEventListener('click', function (event) {
      const btn = event.target.closest('button.quiz-choice-btn');
      if (!btn || btn.disabled) return;
      const qid = btn.dataset.qid;
      const key = btn.dataset.key;
      const state = getActiveState();
      if (!qid || !key || state.answers[qid] !== undefined) return;
      const q = state.mode.questions.find(function (item) { return item.id === qid; });
      if (!q) return;
      state.answers[qid] = key;
      const card = btn.closest('.quiz-card');
      if (card) applyCardAnswerState(card, q.subparts[0], key);
      updateMetricsAndResults(true);
    });

    if (modeResetBtn) modeResetBtn.addEventListener('click', resetActiveMode);
    resultsResetBtn.addEventListener('click', resetActiveMode);

    renderActiveMode();
  }

  function init() {
    const dataNode = document.getElementById('quiz-data');
    const appRoot = document.getElementById('quiz-app');
    const controlBar = document.getElementById('quiz-control-bar');
    if (!appRoot) return;

    let data = null;
    try {
      if (!dataNode || !dataNode.textContent) throw new Error('Missing quiz data.');
      data = JSON.parse(dataNode.textContent);
      const isMulti = Boolean(data && data.meta && Array.isArray(data.modes) && data.modes.length >= 2);
      if (!isMulti && (!data || !data.meta || !Array.isArray(data.sections) || !Array.isArray(data.questions))) {
        throw new Error('Malformed quiz data.');
      }
    } catch {
      const notice = el('div', 'notice');
      notice.setAttribute('role', 'alert');
      notice.append(
        el('h1', '', 'Unable to load quiz.'),
        el('p', '', 'This interactive quiz payload is missing or malformed.')
      );
      appRoot.replaceChildren(notice);
      return;
    }

    if (Array.isArray(data.modes)) {
      initMultiMode(data, appRoot, controlBar);
      return;
    }

    const meta = data.meta;
    const labels = Object.assign({
      copyButton: 'Copy diagnostic report',
      weakSpotsReportHeading: 'Priority weak spots:',
      copySuccessToast: 'Diagnostic report copied to clipboard.',
      reportHeading: 'Simulation Results',
      perfectSummary: 'All scorable items answered correctly.',
    }, meta.labels || {});

    const sections = data.sections.map(function (sec) {
      const secQuestions = data.questions.filter(function (q) { return q.section === sec.id; });
      let secMarks = 0;
      let secItems = 0;
      secQuestions.forEach(function (q) {
        secMarks += q.marks;
        secItems += q.subparts.length;
      });
      return {
        id: sec.id,
        kicker: sec.kicker,
        title: sec.title,
        shortLabel: sec.shortLabel || sec.kicker,
        badge: sec.badge || (secQuestions.length + (secQuestions.length === 1 ? ' Question' : ' Questions') + ' • ' + secMarks + ' ' + (secMarks === 1 ? 'Mark' : 'Marks')),
        questions: secQuestions,
        totalMarks: secMarks,
        itemCount: secItems,
      };
    });

    let totalItems = 0;
    let totalMarks = 0;
    data.questions.forEach(function (q) {
      totalMarks += q.marks;
      totalItems += q.subparts.length;
    });

    const durationSeconds = (Number.isSafeInteger(meta.durationMinutes) ? meta.durationMinutes : 0) * 60;
    const warningSeconds = Number.isSafeInteger(meta.warningSeconds)
      ? meta.warningSeconds
      : Math.min(300, durationSeconds);

    let isSubmitted = false;
    let remainingSeconds = durationSeconds;
    let timerRunning = durationSeconds > 0;
    let timerInterval = null;
    let lastReportText = '';
    let toastTimeout = 0;
    let isConfirmingGrade = false;

    // -----------------------------------------------------------------------
    // 1. Build Sticky Control Sub-Bar
    // -----------------------------------------------------------------------
    let controlStatusEl = null;
    let answeredCounterEl = null;
    let progressEl = null;
    let timerDisplayEl = null;
    let timerToggleBtn = null;
    let timerResetBtn = null;

    if (controlBar) {
      const inner = el('div', 'shell quiz-control-inner');
      const metaWrap = el('div', 'quiz-control-meta');
      metaWrap.append(el('span', 'quiz-control-course', meta.courseId));
      controlStatusEl = el('span', 'quiz-control-status', durationSeconds > 0 ? 'Exam Mode' : 'Practice Mode');
      metaWrap.append(controlStatusEl);

      const actionsWrap = el('div', 'quiz-control-actions');
      const statPill = el('div', 'quiz-stat-pill');
      answeredCounterEl = el('span', 'quiz-stat-value', '0 / ' + totalItems);
      answeredCounterEl.id = 'answered-counter';
      const sep = el('span', 'quiz-stat-sep', '|');
      sep.setAttribute('aria-hidden', 'true');
      statPill.append(
        el('span', 'quiz-stat-label', 'Answered:'),
        answeredCounterEl,
        sep,
        el('span', 'quiz-stat-marks', totalMarks + ' ' + (totalMarks === 1 ? 'Mark' : 'Marks'))
      );
      actionsWrap.append(statPill);

      if (durationSeconds > 0) {
        const timerPill = el('div', 'quiz-timer-pill');
        timerDisplayEl = el('span', 'quiz-timer-value', formatTime(durationSeconds));
        timerDisplayEl.id = 'timer-display';

        timerToggleBtn = el('button', 'button button-secondary quiz-timer-btn', 'Pause');
        timerToggleBtn.type = 'button';
        timerToggleBtn.id = 'timer-toggle-btn';
        timerToggleBtn.setAttribute('aria-pressed', 'false');

        timerResetBtn = el('button', 'button button-secondary quiz-timer-btn', 'Reset');
        timerResetBtn.type = 'button';
        timerResetBtn.id = 'timer-reset-btn';
        timerResetBtn.title = 'Reset timer to ' + formatTime(durationSeconds);

        timerPill.append(svgClock(), timerDisplayEl, timerToggleBtn, timerResetBtn);
        actionsWrap.append(timerPill);
      }

      inner.append(metaWrap, actionsWrap);
      progressEl = el('progress', 'quiz-progress');
      progressEl.id = 'quiz-progress';
      progressEl.max = Math.max(1, totalItems);
      progressEl.value = 0;
      progressEl.setAttribute('aria-label', 'Answered items progress');

      controlBar.replaceChildren(inner, progressEl);
    }

    // -----------------------------------------------------------------------
    // 2. Build Main Editorial Cover, Blueprint, Results, Sections & Dialog
    // -----------------------------------------------------------------------
    const coverSection = el('section', 'editorial-cover');
    coverSection.setAttribute('aria-label', 'Quiz overview');
    const coverSplit = el('div', 'cover-split');
    const coverPrimary = el('div', 'cover-primary');
    const eyebrowParts = [meta.courseId, 'Interactive quiz'];
    if (meta.scopeLabel || meta.scope) eyebrowParts.push(meta.scopeLabel || meta.scope);
    coverPrimary.append(
      el('p', 'eyebrow', eyebrowParts.join(' · ')),
      el('h1', '', meta.title)
    );
    if (meta.subtitle) coverPrimary.append(el('p', 'cover-subtitle', meta.subtitle));
    if (meta.description) coverPrimary.append(el('p', 'cover-desc', meta.description));

    const pubNote = el('aside', 'publisher-note');
    pubNote.append(
      el('strong', '', 'Open to everyone.'),
      document.createTextNode('Built by students, for the next student.')
    );
    coverSplit.append(coverPrimary, pubNote);
    coverSection.append(coverSplit);

    // Blueprint banner
    const blueprintSection = el('section', 'quiz-blueprint');
    blueprintSection.id = 'instructions-banner';
    const bpCopy = el('div', 'quiz-blueprint-copy');
    bpCopy.append(el('h2', 'quiz-blueprint-kicker', meta.blueprintHeading || 'Exam Blueprint & Rules'));
    const bpText = el('p', 'quiz-blueprint-text');
    if (Array.isArray(meta.blueprintSegments) && meta.blueprintSegments.length) {
      meta.blueprintSegments.forEach(function (seg, idx) {
        if (idx > 0) bpText.append(document.createTextNode(' • '));
        const label = seg.label.endsWith(':') ? seg.label + ' ' : seg.label + ': ';
        bpText.append(el('strong', '', label), document.createTextNode(seg.text));
      });
    } else {
      bpText.append(document.createTextNode(totalItems + ' scorable items totaling ' + totalMarks + ' marks.'));
    }
    if (meta.rulesNote) {
      bpText.append(document.createTextNode(' ' + meta.rulesNote));
    }
    bpCopy.append(bpText);

    const modePill = el('div', 'quiz-mode-pill');
    modePill.id = 'quiz-mode-pill';
    const modeDot = el('span', 'quiz-mode-dot');
    modeDot.setAttribute('aria-hidden', 'true');
    const modeLabelEl = el('span', '', durationSeconds > 0 ? 'Exam Mode Active' : 'Practice Mode Active');
    modePill.append(modeDot, modeLabelEl);
    blueprintSection.append(bpCopy, modePill);

    // Results scorecard
    const resultsPanel = el('section', 'quiz-results');
    resultsPanel.id = 'results-panel';
    resultsPanel.hidden = true;
    resultsPanel.setAttribute('aria-labelledby', 'quiz-results-heading');

    const resultsHeader = el('div', 'quiz-results-header');
    const resultsTitleWrap = el('div');
    const resultsHeading = el('h2', '', labels.reportHeading);
    resultsHeading.id = 'quiz-results-heading';
    resultsHeading.tabIndex = -1;
    resultsTitleWrap.append(
      el('span', 'quiz-results-kicker', 'Official Grading Report'),
      resultsHeading
    );

    const resultsActions = el('div', 'quiz-results-actions');
    const copyReportBtn = el('button', 'button button-light', labels.copyButton);
    copyReportBtn.type = 'button';
    copyReportBtn.id = 'copy-report-btn';
    const resultsResetBtn = el('button', 'button button-secondary', 'Reset Exam');
    resultsResetBtn.type = 'button';
    resultsResetBtn.id = 'results-reset-btn';
    resultsActions.append(copyReportBtn, resultsResetBtn);
    resultsHeader.append(resultsTitleWrap, resultsActions);

    const resultsBody = el('div', 'quiz-results-body');
    const scoreGrid = el('div', 'quiz-score-grid');
    scoreGrid.id = 'quiz-score-grid';
    const weakSpotsBox = el('div', 'quiz-weak-spots');
    weakSpotsBox.id = 'weak-spots-container';
    resultsBody.append(scoreGrid, weakSpotsBox);
    resultsPanel.append(resultsHeader, resultsBody);

    // Sections mount
    const sectionsRoot = el('div', 'quiz-sections');
    sectionsRoot.id = 'quiz-sections-root';

    // Bottom submit bar
    const submitBar = el('div', 'quiz-submit-bar');
    submitBar.id = 'submit-bar';
    const defaultNote = 'Review all ' + totalItems + ' scorable items before submitting. Blank command inputs count as 0 marks.';
    submitBar.append(el('div', 'quiz-submit-note', meta.submitSummaryNote || defaultNote));
    const submitActions = el('div', 'quiz-submit-actions');
    const clearExamBtn = el('button', 'button button-secondary', 'Clear All');
    clearExamBtn.type = 'button';
    clearExamBtn.id = 'clear-exam-btn';
    const submitExamBtn = el('button', 'button', 'Submit Exam for Grading');
    submitExamBtn.type = 'button';
    submitExamBtn.id = 'submit-exam-btn';
    submitActions.append(clearExamBtn, submitExamBtn);
    submitBar.append(submitActions);

    // Native confirmation modal
    const confirmDialog = el('dialog', 'quiz-dialog');
    confirmDialog.id = 'confirm-modal';
    confirmDialog.setAttribute('aria-labelledby', 'confirm-modal-title');
    confirmDialog.setAttribute('aria-describedby', 'confirm-modal-text');

    const dialogHeader = el('div', 'dialog-header');
    const dialogHeadingWrap = el('div');
    const dialogTitle = el('h2', '', 'Submit Exam?');
    dialogTitle.id = 'confirm-modal-title';
    dialogHeadingWrap.append(dialogTitle);
    const dialogCloseX = el('button', 'close-button', '×');
    dialogCloseX.type = 'button';
    dialogCloseX.id = 'confirm-modal-close';
    dialogCloseX.setAttribute('aria-label', 'Close confirmation dialog');
    dialogHeader.append(dialogHeadingWrap, dialogCloseX);

    const dialogContent = el('div', 'dialog-content');
    const confirmTextEl = el('p', 'quiz-dialog-text');
    confirmTextEl.id = 'confirm-modal-text';
    const dialogActions = el('div', 'quiz-dialog-actions');
    const dialogCancelBtn = el('button', 'button button-secondary', 'Continue Working');
    dialogCancelBtn.type = 'button';
    dialogCancelBtn.id = 'confirm-modal-cancel';
    const dialogConfirmBtn = el('button', 'button', 'Yes, Grade Now');
    dialogConfirmBtn.type = 'button';
    dialogConfirmBtn.id = 'confirm-modal-confirm';
    dialogActions.append(dialogCancelBtn, dialogConfirmBtn);
    dialogContent.append(confirmTextEl, dialogActions);
    confirmDialog.append(dialogHeader, dialogContent);

    // Toast
    const toastEl = el('div', 'quiz-toast');
    toastEl.id = 'toast';
    toastEl.hidden = true;
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');

    appRoot.replaceChildren(
      coverSection,
      blueprintSection,
      resultsPanel,
      sectionsRoot,
      submitBar,
      confirmDialog,
      toastEl
    );

    // -----------------------------------------------------------------------
    // 3. Render Questions & Subparts
    // -----------------------------------------------------------------------
    function renderQuestions() {
      const fragment = document.createDocumentFragment();

      sections.forEach(function (sec) {
        const sectionEl = el('section', 'quiz-section');
        sectionEl.setAttribute('aria-labelledby', 'section-heading-' + sec.id);

        const header = el('div', 'quiz-section-header');
        const headText = el('div');
        headText.append(el('span', 'quiz-section-kicker', sec.kicker));
        const h2 = el('h2', '', sec.title);
        h2.id = 'section-heading-' + sec.id;
        headText.append(h2);
        header.append(headText, el('span', 'quiz-section-badge', sec.badge));

        const list = el('div', 'quiz-questions-list');
        sec.questions.forEach(function (q) {
          const card = el('article', 'quiz-card');
          card.id = 'card-' + q.id;

          const cardHeader = el('div', 'quiz-card-header');
          const titleGroup = el('div', 'quiz-card-title-group');
          titleGroup.append(el('span', 'quiz-qid', q.id), el('span', 'quiz-topic', q.topic));
          const marksChip = el('span', 'quiz-marks-chip', q.marks + ' ' + (q.marks === 1 ? 'Mark' : 'Marks'));
          cardHeader.append(titleGroup, marksChip);

          const cardBody = el('div', 'quiz-card-body');
          cardBody.append(el('p', 'quiz-prompt', q.prompt));

          if (q.terminal) {
            const pre = el('pre', 'terminal-box', q.terminal);
            pre.tabIndex = 0;
            cardBody.append(pre);
          }

          q.subparts.forEach(function (sp, idx) {
            const spWrap = el('div', 'quiz-subpart' + (q.subparts.length > 1 && idx > 0 ? ' has-divider' : ''));
            spWrap.id = 'subpart-' + sp.id;

            if (sp.prompt) {
              const head = el('div', 'quiz-subpart-head');
              const promptP = el('p', 'quiz-subpart-prompt');
              if (sp.label) {
                promptP.append(el('span', 'quiz-subpart-label', '[' + sp.label + ']'));
              }
              promptP.append(document.createTextNode(sp.prompt));
              head.append(promptP);
              if (q.subparts.length > 1) {
                head.append(el('span', 'quiz-subpart-marks', '[' + sp.marks + ' ' + (sp.marks === 1 ? 'Mark' : 'Marks') + ']'));
              }
              spWrap.append(head);
            }

            if (sp.type === 'mcq') {
              const fieldset = el('fieldset', 'quiz-fieldset');
              fieldset.append(el('legend', 'sr-only', sp.prompt || q.prompt));
              const optionsList = el('div', 'quiz-options');

              sp.options.forEach(function (opt) {
                const inputId = sp.id + '_' + opt.key;
                const label = el('label', 'quiz-option');
                label.htmlFor = inputId;

                const radio = document.createElement('input');
                radio.type = 'radio';
                radio.className = 'quiz-option-radio';
                radio.id = inputId;
                radio.name = sp.id;
                radio.value = opt.key;

                const textSpan = el('span', 'quiz-option-text');
                textSpan.append(
                  el('span', 'quiz-option-key', opt.key + ')'),
                  document.createTextNode(' ' + opt.text)
                );

                label.append(radio, textSpan);
                optionsList.append(label);
              });

              fieldset.append(optionsList);
              spWrap.append(fieldset);
            } else if (sp.type === 'command') {
              const field = el('div', 'quiz-cmd-field');
              const inputId = 'input_' + sp.id;
              const cmdLabel = el('label', 'quiz-cmd-label', 'Enter Exact Query / Command:');
              cmdLabel.htmlFor = inputId;

              const cmdWrap = el('div', 'quiz-cmd-wrap');
              cmdWrap.id = 'cmd_wrap_' + sp.id;
              const promptSym = el('span', 'quiz-cmd-prompt', '$');
              promptSym.setAttribute('aria-hidden', 'true');

              const input = document.createElement('input');
              input.type = 'text';
              input.id = inputId;
              input.name = sp.id;
              input.className = 'quiz-cmd-input';
              input.setAttribute('autocomplete', 'off');
              input.setAttribute('autocorrect', 'off');
              input.setAttribute('autocapitalize', 'off');
              input.spellcheck = false;
              if (sp.placeholder) input.placeholder = sp.placeholder;

              cmdWrap.append(promptSym, input);
              field.append(cmdLabel, cmdWrap);
              spWrap.append(field);
            }

            const feedbackEl = el('div', 'quiz-feedback');
            feedbackEl.id = 'feedback_' + sp.id;
            feedbackEl.hidden = true;
            spWrap.append(feedbackEl);

            cardBody.append(spWrap);
          });

          card.append(cardHeader, cardBody);
          list.append(card);
        });

        sectionEl.append(header, list);
        fragment.append(sectionEl);
      });

      sectionsRoot.replaceChildren(fragment);
      updateProgress();
    }

    // -----------------------------------------------------------------------
    // 4. Progress, Timer & Modal Helpers
    // -----------------------------------------------------------------------
    function getAnsweredCount() {
      let count = 0;
      data.questions.forEach(function (q) {
        q.subparts.forEach(function (sp) {
          if (sp.type === 'mcq') {
            const radios = document.querySelectorAll('input[type="radio"][name="' + sp.id + '"]');
            for (let i = 0; i < radios.length; i++) {
              if (radios[i].checked) {
                count++;
                break;
              }
            }
          } else if (sp.type === 'command') {
            const inp = document.getElementById('input_' + sp.id);
            if (inp && inp.value.trim().length > 0) count++;
          }
        });
      });
      return count;
    }

    function syncSelectedOptionClasses(name) {
      const radios = document.querySelectorAll('input[type="radio"][name="' + name + '"]');
      radios.forEach(function (radio) {
        if (radio.parentElement) {
          radio.parentElement.classList.toggle('is-selected', radio.checked);
        }
      });
    }

    function updateProgress() {
      const answered = getAnsweredCount();
      if (answeredCounterEl) answeredCounterEl.textContent = answered + ' / ' + totalItems;
      if (progressEl) progressEl.value = answered;
    }

    function renderTimer() {
      if (!timerDisplayEl) return;
      timerDisplayEl.textContent = formatTime(remainingSeconds);
      timerDisplayEl.classList.toggle('is-urgent', remainingSeconds <= warningSeconds);
    }

    function startTimer() {
      if (durationSeconds <= 0) return;
      if (timerInterval) clearInterval(timerInterval);
      timerInterval = setInterval(function () {
        if (!timerRunning || isSubmitted) return;
        if (remainingSeconds > 0) {
          remainingSeconds--;
          renderTimer();
        } else {
          clearInterval(timerInterval);
          timerInterval = null;
          showToast('Time expired! Auto-submitting exam for grading...');
          gradeExam();
        }
      }, 1000);
    }

    function toggleTimer() {
      if (isSubmitted || durationSeconds <= 0) return;
      timerRunning = !timerRunning;
      if (timerToggleBtn) {
        timerToggleBtn.textContent = timerRunning ? 'Pause' : 'Resume';
        timerToggleBtn.setAttribute('aria-pressed', timerRunning ? 'false' : 'true');
      }
    }

    function resetTimer() {
      if (isSubmitted || durationSeconds <= 0) return;
      remainingSeconds = durationSeconds;
      timerRunning = true;
      renderTimer();
      if (timerToggleBtn) {
        timerToggleBtn.disabled = false;
        timerToggleBtn.textContent = 'Pause';
        timerToggleBtn.setAttribute('aria-pressed', 'false');
      }
      if (timerResetBtn) timerResetBtn.disabled = false;
    }

    function showToast(msg) {
      if (toastTimeout) clearTimeout(toastTimeout);
      toastEl.textContent = msg;
      toastEl.hidden = false;
      toastTimeout = setTimeout(function () {
        toastEl.hidden = true;
        toastTimeout = 0;
      }, 3500);
    }

    function openSubmitModal() {
      if (isSubmitted) return;
      const answered = getAnsweredCount();
      const unanswered = totalItems - answered;
      confirmTextEl.replaceChildren();
      if (unanswered > 0) {
        confirmTextEl.append(
          document.createTextNode('You have '),
          el('strong', 'quiz-unanswered-warn', unanswered + ' unanswered item(s)'),
          document.createTextNode(' out of ' + totalItems + '. Unanswered items will receive 0 marks. Submit anyway?')
        );
      } else {
        confirmTextEl.textContent = 'All ' + totalItems + ' scorable items are answered! Ready to stop the timer and generate your graded score report?';
      }
      if (typeof confirmDialog.showModal === 'function') {
        confirmDialog.showModal();
      } else {
        confirmDialog.setAttribute('open', '');
      }
    }

    function closeSubmitModal() {
      if (confirmDialog.open) {
        if (typeof confirmDialog.close === 'function') confirmDialog.close();
        else confirmDialog.removeAttribute('open');
      }
    }

    // -----------------------------------------------------------------------
    // 5. Grading & Diagnostic Report
    // -----------------------------------------------------------------------
    function gradeExam() {
      isConfirmingGrade = true;
      closeSubmitModal();
      isConfirmingGrade = false;

      if (isSubmitted) return;
      isSubmitted = true;
      timerRunning = false;
      if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
      }
      if (timerToggleBtn) timerToggleBtn.disabled = true;
      if (timerResetBtn) timerResetBtn.disabled = true;
      if (controlStatusEl) {
        controlStatusEl.textContent = 'Graded';
        controlStatusEl.classList.add('is-graded');
      }
      modePill.classList.add('is-graded');
      modeLabelEl.textContent = 'Graded — Inputs Locked';

      let totalScore = 0;
      const sectionScores = new Map();
      sections.forEach(function (sec) {
        sectionScores.set(sec.id, 0);
      });
      const missedItems = [];

      data.questions.forEach(function (q) {
        q.subparts.forEach(function (sp) {
          let isCorrect = false;
          let studentDisplay = 'No answer submitted';

          if (sp.type === 'mcq') {
            const radios = document.querySelectorAll('input[type="radio"][name="' + sp.id + '"]');
            let checkedRadio = null;
            radios.forEach(function (r) {
              r.disabled = true;
              if (r.parentElement) r.parentElement.classList.add('is-locked');
              if (r.checked) checkedRadio = r;
            });
            if (checkedRadio) {
              const selectedOpt = sp.options.find(function (o) { return o.key === checkedRadio.value; });
              studentDisplay = checkedRadio.value + ') ' + (selectedOpt ? selectedOpt.text : '');
              if (checkedRadio.value === sp.correct) {
                isCorrect = true;
                if (checkedRadio.parentElement) checkedRadio.parentElement.classList.add('is-correct-choice');
              } else if (checkedRadio.parentElement) {
                checkedRadio.parentElement.classList.add('is-wrong-choice');
              }
            }
          } else if (sp.type === 'command') {
            const inp = document.getElementById('input_' + sp.id);
            const cmdWrap = document.getElementById('cmd_wrap_' + sp.id);
            if (inp) {
              inp.disabled = true;
              if (cmdWrap) cmdWrap.classList.add('is-locked');
              const rawVal = inp.value.trim();
              if (rawVal.length > 0) {
                studentDisplay = rawVal;
                isCorrect = evaluateCommandValidation(rawVal, sp.validation);
              }
            }
          }

          if (isCorrect) {
            totalScore += sp.marks;
            sectionScores.set(q.section, (sectionScores.get(q.section) || 0) + sp.marks);
          } else {
            missedItems.push({
              qid: sp.label ? q.id + ' (' + sp.label + ')' : q.id,
              topic: q.topic,
              citation: sp.citation,
            });
          }

          const fbEl = document.getElementById('feedback_' + sp.id);
          if (fbEl) {
            fbEl.hidden = false;
            fbEl.className = 'quiz-feedback ' + (isCorrect ? 'is-correct' : 'is-incorrect');

            const head = el('div', 'quiz-feedback-head');
            const markLabel = sp.marks === 1 ? 'Mark' : 'Marks';
            const verdict = el(
              'span',
              'quiz-verdict',
              isCorrect ? '✓ Correct (+' + sp.marks + ' ' + markLabel + ')' : '✗ Incorrect (0 Marks)'
            );
            head.append(verdict, el('span', 'quiz-citation', sp.citation));

            const yourLine = el('div', 'quiz-feedback-line');
            yourLine.append(
              el('strong', '', 'Your Answer: '),
              el('span', 'quiz-feedback-code', studentDisplay)
            );

            const parts = [head, yourLine];
            if (!isCorrect) {
              const winLine = el('div', 'quiz-feedback-line');
              winLine.append(
                el('span', 'quiz-winning-label', 'Winning Answer: '),
                el('span', 'quiz-winning-value', sp.winningText)
              );
              parts.push(winLine);
            }

            const expLine = el('p', 'quiz-explanation');
            expLine.append(el('strong', '', 'Why: '), document.createTextNode(sp.explanation));
            parts.push(expLine);

            fbEl.replaceChildren.apply(fbEl, parts);
          }
        });
      });

      const pct = totalMarks > 0 ? Math.round((totalScore / totalMarks) * 100) : 0;

      // Build scorecard cards cleanly
      const totalCard = el('div', 'quiz-score-card');
      totalCard.append(
        el('div', 'quiz-score-label', 'Total Score'),
        el('div', 'quiz-score-value', totalScore + ' / ' + totalMarks)
      );
      const pctCard = el('div', 'quiz-score-card is-accent');
      pctCard.append(
        el('div', 'quiz-score-label', 'Percentage'),
        el('div', 'quiz-score-value', pct + '%')
      );
      const scoreCards = [totalCard, pctCard];
      sections.forEach(function (sec) {
        const card = el('div', 'quiz-score-card');
        const earned = sectionScores.get(sec.id) || 0;
        card.append(
          el('div', 'quiz-score-label', sec.shortLabel),
          el('div', 'quiz-score-value', earned + ' / ' + sec.totalMarks)
        );
        scoreCards.push(card);
      });
      scoreGrid.replaceChildren.apply(scoreGrid, scoreCards);

      // Rebuild weak spots box safely (preserving container node across resets)
      if (missedItems.length === 0) {
        weakSpotsBox.className = 'quiz-weak-spots is-perfect';
        weakSpotsBox.replaceChildren(
          el('div', 'quiz-weak-spots-title', 'Perfect Score (' + totalMarks + ' / ' + totalMarks + ') — Zero Weak Spots Detected!'),
          el('p', '', labels.perfectSummary)
        );
      } else {
        weakSpotsBox.className = 'quiz-weak-spots';
        const title = el('h3', 'quiz-weak-spots-title');
        title.append(svgWarning(), document.createTextNode('Priority Weak-Spot Diagnostics'));
        const ul = el('ul', 'quiz-weak-spots-list');
        missedItems.forEach(function (m) {
          const li = el('li');
          li.append(
            el('strong', '', m.qid + ' — ' + m.topic),
            el('span', 'quiz-weak-cite', m.citation)
          );
          ul.append(li);
        });
        weakSpotsBox.replaceChildren(title, ul);
      }

      const sectionSummaryLine = sections.map(function (sec) {
        return sec.shortLabel + ': ' + (sectionScores.get(sec.id) || 0) + '/' + sec.totalMarks;
      }).join(' | ');
      const weakSummaryLines = missedItems.length === 0
        ? ['None (' + totalMarks + '/' + totalMarks + ' Perfect Score)']
        : missedItems.map(function (m) { return '- ' + m.qid + ': ' + m.topic + ' ' + m.citation; });

      lastReportText = [
        'Course ' + meta.courseId + ' ' + meta.title + ' Results: ' + totalScore + '/' + totalMarks + ' (' + pct + '%)',
        sectionSummaryLine,
        labels.weakSpotsReportHeading,
      ].concat(weakSummaryLines).join('\n');

      resultsPanel.hidden = false;
      submitBar.hidden = true;
      resultsHeading.focus({preventScroll: true});
      window.scrollTo({top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth'});
    }

    function resetExam() {
      isSubmitted = false;
      lastReportText = '';
      resultsPanel.hidden = true;
      submitBar.hidden = false;
      if (controlStatusEl) {
        controlStatusEl.textContent = durationSeconds > 0 ? 'Exam Mode' : 'Practice Mode';
        controlStatusEl.classList.remove('is-graded');
      }
      modePill.classList.remove('is-graded');
      modeLabelEl.textContent = durationSeconds > 0 ? 'Exam Mode Active' : 'Practice Mode Active';
      resetTimer();
      startTimer();
      renderQuestions();
      window.scrollTo({top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth'});
      showToast(durationSeconds > 0
        ? 'Exam reset. Timer restarted at ' + formatTime(durationSeconds) + '.'
        : 'Quiz reset.');
    }

    async function copyDiagnosticReport() {
      if (!lastReportText) return;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
          await navigator.clipboard.writeText(lastReportText);
          showToast(labels.copySuccessToast);
          return;
        } catch {
          // Fall through to execCommand fallback
        }
      }
      const textarea = el('textarea', 'sr-only');
      textarea.value = lastReportText;
      textarea.setAttribute('readonly', '');
      document.body.append(textarea);
      textarea.select();
      try {
        const copied = typeof document.execCommand === 'function' && document.execCommand('copy');
        showToast(copied
          ? labels.copySuccessToast
          : 'Unable to copy automatically — please select and copy from the results box.');
      } catch {
        showToast('Unable to copy automatically — please select and copy from the results box.');
      } finally {
        textarea.remove();
      }
    }

    // -----------------------------------------------------------------------
    // 6. Event Wiring (Zero inline handlers)
    // -----------------------------------------------------------------------
    sectionsRoot.addEventListener('change', function (event) {
      const target = event.target;
      if (target && target.matches && target.matches('input[type="radio"]')) {
        syncSelectedOptionClasses(target.name);
        updateProgress();
      }
    });

    sectionsRoot.addEventListener('input', function (event) {
      const target = event.target;
      if (target && target.matches && target.matches('input.quiz-cmd-input')) {
        updateProgress();
      }
    });

    if (timerToggleBtn) timerToggleBtn.addEventListener('click', toggleTimer);
    if (timerResetBtn) timerResetBtn.addEventListener('click', resetTimer);
    submitExamBtn.addEventListener('click', openSubmitModal);
    clearExamBtn.addEventListener('click', resetExam);
    resultsResetBtn.addEventListener('click', resetExam);
    copyReportBtn.addEventListener('click', function () {
      void copyDiagnosticReport();
    });

    dialogCloseX.addEventListener('click', closeSubmitModal);
    dialogCancelBtn.addEventListener('click', closeSubmitModal);
    dialogConfirmBtn.addEventListener('click', gradeExam);
    confirmDialog.addEventListener('click', function (event) {
      if (event.target === confirmDialog) closeSubmitModal();
    });
    confirmDialog.addEventListener('close', function () {
      if (!isConfirmingGrade && !isSubmitted) {
        submitExamBtn.focus({preventScroll: true});
      }
    });

    renderQuestions();
    startTimer();
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
