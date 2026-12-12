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

  function init() {
    const dataNode = document.getElementById('quiz-data');
    const appRoot = document.getElementById('quiz-app');
    const controlBar = document.getElementById('quiz-control-bar');
    if (!appRoot) return;

    let data = null;
    try {
      if (!dataNode || !dataNode.textContent) throw new Error('Missing quiz data.');
      data = JSON.parse(dataNode.textContent);
      if (!data || !data.meta || !Array.isArray(data.sections) || !Array.isArray(data.questions)) {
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
