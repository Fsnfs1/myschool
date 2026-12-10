/**
 * app.js
 * Main orchestrator for the Zero-Server Adaptive Quiz System:
 * - Single-input passkey login (persists per device)
 * - Distraction-free Fullscreen Quiz Overlay -> Post-Quiz 2/3-Choose-1 (+ Random) Reward Picker -> Fullscreen Game Overlay -> Next Quiz Round
 * - Dynamic round-size adaptation (4..12 questions)
 * - 3-channel sync enforcement (Channel 1 Google Form batch, Channel 2 rare Drive photo, Channel 3 low-freq Sheet read)
 * - 8-Dimension Explicit + Hidden Assessment Ledger
 */
(function () {
  'use strict';

  const appState = {
    session: null,
    manifest: null,
    gamesCatalog: [],
    currentRoundId: null,
    currentRoundSummary: null,
    roundQuestions: [],
    roundReasons: {},
    roundAttempts: [],
    currentIndex: 0,
    currentWidget: null,
    questionStartTs: 0,
    timerId: null,
    hintClicks: 0,
    currentEvaluated: false,
    rushedGuessQueue: [],
    rewardCandidates: [],
    activeGame: null,
    activeGameScore: 0,
    gameStartTs: 0,
    gameTimerId: null,
    gameEndTs: 0,
    gameFinalized: false,
    finishingGame: false,
    gameAutoFinishTimer: null,
    lastGameSessionId: null,
    lastFavoriteGate: null,
    favoritePromptOpen: false,
    pendingGameRating: 0,
    reviewModalOpen: false,
    reviewModalOnComplete: null,
    reviewPendingSubjCount: 0,
    reviewTotalSubjCount: 0,
    cloudHydrating: false,
    reviewPassedWrongCount: 0,
    reviewTotalWrongCount: 0,
    mockMode: new URLSearchParams(window.location.search).get('mock') === '1',
    simulatedOffline: false,
    cloudStatus: 'checking', // 'online' | 'unreachable' | 'offline' | 'checking'
    lastSyncTs: 0,
    metrics: {
      formBatchesSent: 0,
      gasReadsCount: 0,
      gasWritesCount: 0,
    },
  };

  function logDiag(msg) {
    const el = document.getElementById('diag-log');
    if (el) {
      el.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
    }
  }

  const TOP_SCREENS = [
    'auth-screen',
    'app-shell',
    'fullscreen-quiz-overlay',
    'fullscreen-reward-overlay',
    'fullscreen-game-overlay',
  ];

  const CHECKPOINT_KEY = 'AQS_V1_ACTIVE_CHECKPOINT';

  function saveCheckpoint(stage, overrideIndex) {
    try {
      if (typeof localStorage === 'undefined') return;
      const isGameStage = stage === 'game' && appState.activeGame;
      if (!isGameStage && (!appState.roundQuestions || appState.roundQuestions.length === 0)) return;
      const idx = overrideIndex !== undefined ? overrideIndex : appState.currentIndex;
      const payload = {
        stage: stage || 'quiz',
        subject: (document.getElementById('filter-subject') && document.getElementById('filter-subject').value) || 'ALL',
        grade: (document.getElementById('filter-grade') && document.getElementById('filter-grade').value) || '四年级上册',
        roundId: appState.currentRoundId,
        questionIds: (appState.roundQuestions || []).map(function (q) { return q.question_id; }),
        roundReasons: appState.roundReasons || {},
        currentIndex: idx,
        roundAttempts: appState.roundAttempts || [],
        rushedGuessIds: (appState.rushedGuessQueue || []).map(function (q) { return q.question_id; }),
        currentRoundSummary: appState.currentRoundSummary || null,
        lastFavoriteGate: appState.lastFavoriteGate || null,
        activeGame: appState.activeGame ? {
          id: appState.activeGame.id,
          title: appState.activeGame.title,
          subject: appState.activeGame.subject,
          path: appState.activeGame.path,
          tags: appState.activeGame.tags || [],
        } : null,
        activeGameScore: appState.activeGameScore || 0,
        gameStartTs: appState.gameStartTs || 0,
        savedAt: Date.now(),
      };
      localStorage.setItem(CHECKPOINT_KEY, JSON.stringify(payload));
    } catch (e) {
      // ignore storage quota errors
    }
  }

  function clearCheckpoint() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(CHECKPOINT_KEY);
      }
    } catch (e) {
      // ignore
    }
  }

  async function tryResumeCheckpoint() {
    try {
      if (typeof localStorage === 'undefined') return false;
      const raw = localStorage.getItem(CHECKPOINT_KEY);
      if (!raw) return false;
      const cp = JSON.parse(raw);
      // Expire checkpoints older than 12 hours
      if (!cp || Date.now() - (cp.savedAt || 0) > 12 * 3600 * 1000) {
        clearCheckpoint();
        return false;
      }

      const subjSel = document.getElementById('filter-subject');
      const gradeSel = document.getElementById('filter-grade');
      if (subjSel && cp.subject) subjSel.value = cp.subject;
      if (gradeSel && cp.grade) gradeSel.value = cp.grade;

      // Resume in-progress reward mini-game after accidental refresh or force exit
      if (cp.stage === 'game' && cp.activeGame && cp.activeGame.path) {
        appState.currentRoundId = cp.roundId || ('R_' + Date.now());
        appState.currentRoundSummary = cp.currentRoundSummary || null;
        launchMiniGameFullscreen(cp.activeGame, {
          resumeScore: Number(cp.activeGameScore) || 0,
          resumeStartTs: Number(cp.gameStartTs) || Date.now(),
        });
        logDiag('已自动恢复退出前的小游戏进度：' + (cp.activeGame.title || cp.activeGame.id));
        return true;
      }

      if (!Array.isArray(cp.questionIds) || cp.questionIds.length === 0) {
        clearCheckpoint();
        return false;
      }

      const pool = await window.BankLoader.loadShardsByFilter({
        subject: cp.subject || 'ALL',
        grade: cp.grade || 'ALL',
      });
      const byId = {};
      pool.forEach(function (q) { byId[q.question_id] = q; });

      const restoredQs = cp.questionIds.map(function (id) { return byId[id]; }).filter(Boolean);
      if (restoredQs.length === 0) {
        clearCheckpoint();
        return false;
      }

      appState.currentRoundId = cp.roundId || ('R_' + Date.now());
      appState.roundQuestions = restoredQs;
      appState.roundReasons = cp.roundReasons || {};
      appState.roundAttempts = Array.isArray(cp.roundAttempts) ? cp.roundAttempts : [];
      appState.rushedGuessQueue = (cp.rushedGuessIds || []).map(function (id) { return byId[id]; }).filter(Boolean);
      appState.currentRoundSummary = cp.currentRoundSummary || null;
      appState.lastFavoriteGate = cp.lastFavoriteGate || null;

      if (cp.stage === 'reward' || cp.currentIndex >= restoredQs.length) {
        if (appState.currentRoundSummary) {
          document.getElementById('round-summary-text').textContent =
            '✓ 已恢复刷新前的结算进度 · 本轮完成 ' + appState.currentRoundSummary.total_questions +
            ' 题 · 答题得分 ' + appState.currentRoundSummary.quiz_score + ' 分 · 正确率 ' + appState.currentRoundSummary.accuracy + '%';
          renderRushedGuessGate();
          await renderRewardGamePicker();
          showOnlyScreen('fullscreen-reward-overlay');
          return true;
        }
        await finishRoundAndOpenGameGate();
        return true;
      }

      appState.currentIndex = Math.max(0, Math.min(restoredQs.length - 1, Number(cp.currentIndex) || 0));
      showOnlyScreen('fullscreen-quiz-overlay');
      renderCurrentQuestion();
      const tagEl = document.getElementById('q-recommend-tag');
      if (tagEl) tagEl.textContent = '✓ 已恢复进度 · ' + tagEl.textContent;
      logDiag('已自动恢复刷新前的第 ' + (appState.currentIndex + 1) + ' / ' + restoredQs.length + ' 题进度');
      return true;
    } catch (e) {
      clearCheckpoint();
      return false;
    }
  }

  function showOnlyScreen(activeId) {
    TOP_SCREENS.forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('hidden', id !== activeId);
    });
    if (typeof window !== 'undefined' && window.scrollTo) {
      window.scrollTo(0, 0);
    }
  }

  function tryEnterFullscreen() {
    try {
      const target = document.documentElement;
      if (target && typeof target.requestFullscreen === 'function' && !document.fullscreenElement) {
        const p = target.requestFullscreen();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
    } catch (e) {
      // Browser policy fallback: CSS fixed inset:0 fullscreen overlay still active
    }
  }

  function tryExitFullscreen() {
    try {
      if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
        const p = document.exitFullscreen();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
    } catch (e) {
      // ignore
    }
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) {
      tryExitFullscreen();
    } else {
      tryEnterFullscreen();
    }
  }

  async function probeCloudConnection() {
    if (appState.simulatedOffline || !navigator.onLine) {
      appState.cloudStatus = 'offline';
      updateStatusPills();
      return false;
    }
    if (appState.mockMode) {
      appState.cloudStatus = 'online';
      updateStatusPills();
      return true;
    }
    appState.cloudStatus = 'checking';
    updateStatusPills();
    try {
      const url = (window.MathCoreConfig && window.MathCoreConfig.endpoints && window.MathCoreConfig.endpoints.googleFormUrl) || 'https://docs.google.com/forms/';
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const tid = ctrl ? setTimeout(function () { ctrl.abort(); }, 3500) : null;
      await fetch(url, { method: 'HEAD', mode: 'no-cors', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
      if (tid) clearTimeout(tid);
      appState.cloudStatus = 'online';
      updateStatusPills();
      return true;
    } catch (e) {
      appState.cloudStatus = 'unreachable';
      updateStatusPills();
      return false;
    }
  }

  function updateStatusPills() {
    const netPill = document.getElementById('net-pill');
    const lobbyCloudPill = document.getElementById('lobby-cloud-pill');
    const isOffline = appState.simulatedOffline || !navigator.onLine;
    let statusText = '🟢 已连上云端';
    let statusCls = 'pill online';
    if (isOffline || appState.cloudStatus === 'offline') {
      statusText = '🔴 设备离线（本地安全缓存中）';
      statusCls = 'pill offline';
    } else if (appState.cloudHydrating) {
      statusText = '🔄 正在同步云端历史数据...';
      statusCls = 'pill';
    } else if (appState.cloudStatus === 'unreachable') {
      statusText = '🟡 未连上云端（Google 端点不可达，已本地缓存）';
      statusCls = 'pill offline';
    } else if (appState.cloudStatus === 'checking') {
      statusText = '⏳ 正在检测云端连接...';
      statusCls = 'pill';
    }

    if (netPill) {
      netPill.textContent = statusText;
      netPill.className = statusCls;
    }
    if (lobbyCloudPill) {
      lobbyCloudPill.textContent = statusText;
      lobbyCloudPill.className = statusCls;
    }

    if (window.AdaptiveDB) {
      window.AdaptiveDB.getPendingOutbox().then(function (list) {
        const quizPending = list.filter(function (e) {
          return (
            e.action === 'question_attempt' ||
            e.action === 'round_complete' ||
            e.action === 'subjective_comprehension_archive' ||
            e.action === 'wrong_question_consolidation'
          );
        }).length;
        const gamePending = list.filter(function (e) {
          return e.action === 'game_session' || e.action === 'game_to_next_round' || e.action === 'game_rating';
        }).length;
        const totalPending = list.length;

        const outEl = document.getElementById('outbox-pill');
        if (outEl) outEl.textContent = '待上传 ' + totalPending + ' 笔';

        const detailEl = document.getElementById('lobby-pending-detail');
        if (detailEl) {
          const syncStr = appState.lastSyncTs
            ? new Date(appState.lastSyncTs).toLocaleTimeString()
            : '尚未同步';
          detailEl.innerHTML =
            '待上传：刷题记录 <strong>' + quizPending + '</strong> 笔 · 游戏记录 <strong>' + gamePending +
            '</strong> 笔（共 <strong>' + totalPending + '</strong> 笔待上传）｜最近同步：<span>' + syncStr + '</span>';
        }
      });
    }
    const gw = document.getElementById('gas-write-pill');
    if (gw) gw.textContent = 'GAS 写入: ' + appState.metrics.gasWritesCount + ' 次';
    const fb = document.getElementById('diag-form-batches');
    if (fb) fb.textContent = 'Form 通道1批量次数: ' + appState.metrics.formBatchesSent;
    const gr = document.getElementById('diag-gas-reads');
    if (gr) gr.textContent = 'GAS 低频读分次数: ' + appState.metrics.gasReadsCount;
    const gw2 = document.getElementById('diag-gas-writes');
    if (gw2) gw2.textContent = 'GAS 写调用次数: ' + appState.metrics.gasWritesCount;
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function enqueueChannel1Event(action, payload) {
    const sid = (appState.session && appState.session.sid) || '小学刷题系统_USER01';
    const evt = {
      classID: (appState.session && appState.session.classID) || '小学刷题系统',
      studentID: (appState.session && appState.session.studentID) || 'USER01',
      sid: sid,
      examId: appState.currentRoundId || 'R1',
      mode: 'adaptive_quiz',
      action: action,
      payload: payload,
      clientTs: Date.now(),
      seq: window.MathCoreStorage ? window.MathCoreStorage.nextSeq() : Date.now(),
    };
    await window.AdaptiveDB.enqueueOutbox(evt);
    updateStatusPills();
  }

  async function flushChannel1(options) {
    const opts = options || {};
    if (appState.simulatedOffline || !navigator.onLine) {
      logDiag('当前处于断网状态，数据已安全保留在 Dexie.js Outbox');
      updateStatusPills();
      return { ok: false, offline: true };
    }
    const pending = await window.AdaptiveDB.getPendingOutbox();
    if (pending.length === 0) {
      updateStatusPills();
      return { ok: true, eventsSent: 0 };
    }

    const transportFn = appState.mockMode
      ? async function (batch) {
          return { ok: true, mocked: true, count: batch.signedBatch.count };
        }
      : undefined;

    let res = null;
    try {
      res = await window.MathCoreApi.postFormEvents(pending, {
        classID: (appState.session && appState.session.classID) || '小学刷题系统',
        studentID: (appState.session && appState.session.studentID) || 'USER01',
        examId: appState.currentRoundId || 'R1',
        useBeacon: Boolean(opts.useBeacon),
        transportFn: transportFn,
      });
    } catch (e) {
      res = { ok: false, error: (e && e.message) || 'network_error' };
    }

    if (res && res.ok) {
      await window.AdaptiveDB.markOutboxSent(res.syncedSeqs);
      appState.metrics.formBatchesSent += res.batchesSent || 1;
      appState.lastSyncTs = Date.now();
      appState.cloudStatus = 'online';
      logDiag('通道 1 (Google Form) 成功批量提交 ' + res.eventsSent + ' 笔（GAS 写调用 0 次）');
    } else if (!appState.mockMode) {
      appState.cloudStatus = 'unreachable';
      logDiag('云端暂时不可达，数据已安全缓存在本地 Outbox，待联网自动补传');
    }
    updateStatusPills();
    return res;
  }

  function populateSelectors(manifest) {
    const gradeSel = document.getElementById('filter-grade');
    if (!gradeSel || !manifest || !Array.isArray(manifest.shards)) return;
    const grades = [];
    manifest.shards.forEach(function (s) {
      if (grades.indexOf(s.grade) === -1) grades.push(s.grade);
    });
    gradeSel.innerHTML = '';
    const optAll = document.createElement('option');
    optAll.value = 'ALL';
    optAll.textContent = '全部年级（共 ' + manifest.totalQuestions + ' 题）';
    gradeSel.appendChild(optAll);
    grades.forEach(function (g) {
      const opt = document.createElement('option');
      opt.value = g;
      if (g === '四年级上册') opt.selected = true;
      opt.textContent = g;
      gradeSel.appendChild(opt);
    });
  }

  async function previewDynamicRoundInfo() {
    if (!appState.session) return;
    const grade = document.getElementById('filter-grade').value;
    const profile = await window.AdaptiveEvaluator.computeComprehensiveProfile(appState.session.sid);
    const st = profile.studentState;
    const dyn = window.AdaptiveEvaluator.computeDynamicRoundSize({
      grade: grade,
      studentState: st,
      recentRounds: profile.rounds,
    });
    const policy = window.AdaptiveRecommender.deriveRecommendationPolicy(profile);
    const stratLabels = (policy.activeStrategies || []).map(function (s) { return s.label; }).join(' + ');
    const infoEl = document.getElementById('round-compose-info');
    if (infoEl) {
      infoEl.textContent =
        '✨ 下轮动态适配：' + dyn.roundSize + ' 题（' + dyn.reason + '）｜评估驱动策略：' + stratLabels +
        ' · 目标难度 θ=' + Number((st.theta || 1.5) + policy.targetThetaOffset).toFixed(2);
    }
  }

  async function startNewRound() {
    const subject = document.getElementById('filter-subject').value;
    const grade = document.getElementById('filter-grade').value;
    const pool = await window.BankLoader.loadShardsByFilter({ subject: subject, grade: grade });
    if (!pool || pool.length === 0) {
      alert('当前筛选条件下暂无题目，请切换年级或学科');
      return;
    }

    const sid = appState.session.sid;
    const plan = await window.AdaptiveRecommender.buildNextRound(sid, pool, { grade: grade });
    appState.currentRoundId = 'R_' + Date.now();
    appState.roundQuestions = plan.questions;
    appState.roundReasons = plan.reasons;
    appState.roundAttempts = [];
    appState.currentIndex = 0;
    appState.rushedGuessQueue = [];

    const infoEl = document.getElementById('round-compose-info');
    if (infoEl) {
      infoEl.textContent =
        '本轮动态推题 ' + plan.roundSize + ' 题（' + plan.roundSizeReason + ' · 能力 θ=' + Number(plan.thetaUsed).toFixed(2) + '）';
    }

    // Hide lobby completely and open distraction-free Fullscreen Quiz Overlay
    showOnlyScreen('fullscreen-quiz-overlay');
    tryEnterFullscreen();

    if (appState.gameEndTs > 0) {
      const delayMs = Date.now() - appState.gameEndTs;
      await enqueueChannel1Event('game_to_next_round', {
        game_id: appState.activeGame ? appState.activeGame.id : '',
        next_round_launch_delay_ms: delayMs,
      });
      appState.gameEndTs = 0;
    }

    renderCurrentQuestion();
    saveCheckpoint('quiz', 0);
  }

  function renderCurrentQuestion() {
    if (appState.timerId) clearInterval(appState.timerId);
    const q = appState.roundQuestions[appState.currentIndex];
    const total = appState.roundQuestions.length;

    document.getElementById('q-progress-text').textContent = '第 ' + (appState.currentIndex + 1) + ' / ' + total + ' 题';
    document.getElementById('q-progress-fill').style.width = Math.round(((appState.currentIndex + 1) / total) * 100) + '%';
    document.getElementById('q-recommend-tag').textContent = appState.roundReasons[q.question_id] || '动态推题';

    appState.questionStartTs = Date.now();
    appState.hintClicks = 0;
    appState.currentEvaluated = false;

    const timerEl = document.getElementById('q-timer-pill');
    let lastTimerSec = 0;
    timerEl.textContent = '用时 0s';
    appState.timerId = setInterval(function () {
      const sec = Math.floor((Date.now() - appState.questionStartTs) / 1000);
      if (sec !== lastTimerSec) {
        lastTimerSec = sec;
        timerEl.textContent = '用时 ' + sec + 's';
      }
    }, 500);

    const mount = document.getElementById('q-render-mount');
    const adaptedQ = Object.assign({}, q, { type: q.std_type });
    appState.currentWidget = window.QuestionTypes.render(adaptedQ, mount, {
      session: appState.session,
      roundId: appState.currentRoundId,
      mockMode: appState.mockMode,
    });

    document.getElementById('submit-answer-btn').classList.remove('hidden');
    document.getElementById('next-question-btn').classList.add('hidden');
    const fb = document.getElementById('q-feedback-box');
    fb.classList.add('hidden');
    fb.innerHTML = '';

    const overlay = document.getElementById('fullscreen-quiz-overlay');
    if (overlay) overlay.scrollTop = 0;
  }

  async function submitCurrentQuestion() {
    if (appState.currentEvaluated) return;
    const q = appState.roundQuestions[appState.currentIndex];
    const userAnswer = appState.currentWidget ? appState.currentWidget.getAnswer() : {};

    // Prevent accidental premature submission when a multi-blank subjective question still has unfilled slots
    if (
      q &&
      q.std_type === 'llm_subjective' &&
      userAnswer &&
      Array.isArray(userAnswer.structured) &&
      !userAnswer.hasPhoto
    ) {
      const requiredItems = userAnswer.structured.filter(function (it) { return it && it.kind !== 'note'; });
      if (requiredItems.length > 1) {
        const filledCount = requiredItems.filter(function (it) {
          return String(it.value || '').trim().length > 0;
        }).length;
        const missingCount = requiredItems.length - filledCount;
        if (missingCount > 0 && typeof window.confirm === 'function') {
          const okToSubmit = window.confirm(
            '本题共有 ' + requiredItems.length + ' 项，目前还有 ' + missingCount + ' 项未填写（已填 ' +
            filledCount + ' / ' + requiredItems.length + ' 项）。\n\n确定现在就提交整道题吗？点「取消」可继续填写剩余空格。'
          );
          if (!okToSubmit) return;
        }
      }
    }

    const adaptedQ = Object.assign({}, q, { type: q.std_type });
    const gradeResult = window.QuestionTypes.grade(adaptedQ, userAnswer);
    if (appState.currentWidget && typeof appState.currentWidget.showReview === 'function') {
      appState.currentWidget.showReview(gradeResult);
    }
    const actualSeconds = Math.max(0.5, (Date.now() - appState.questionStartTs) / 1000);

    if (appState.timerId) clearInterval(appState.timerId);
    appState.currentEvaluated = true;

    const evalOut = await window.AdaptiveEvaluator.evaluateAttempt(appState.session.sid, q, gradeResult, {
      roundId: appState.currentRoundId,
      roundIndex: appState.currentIndex + 1,
      actualSeconds: actualSeconds,
      changeCount: userAnswer && userAnswer.changeCount ? userAnswer.changeCount : 0,
      hintClicks: appState.hintClicks,
      retried: false,
    });

    appState.roundAttempts.push(evalOut.attempt);
    await window.AdaptiveRecommender.recordFsrsOutcome(q, gradeResult.score, evalOut.quadrant.quadrant);

    let subjectivePkg = null;
    if (gradeResult.status === 'PENDING' && window.SubjectiveFeedback) {
      const allSubjRecords = await window.AdaptiveDB.getSubjectiveRecords();
      subjectivePkg = window.SubjectiveFeedback.buildSubjectiveSubmissionPackage(q, allSubjRecords);
    }

    const attemptPayload = {
      attempt_uid: evalOut.attempt.attempt_uid,
      question_id: q.question_id,
      std_type: q.std_type,
      primary_kp: evalOut.attempt.primary_kp,
      variant_group: q.variant_group || undefined,
      status: gradeResult.status,
      score: gradeResult.score,
      isCorrect: gradeResult.isCorrect,
      selected_distractor: gradeResult.selectedDistractor,
      actual_seconds: evalOut.attempt.actual_seconds,
      time_ratio: evalOut.attempt.time_ratio,
      quadrant: evalOut.quadrant.quadrant,
      change_count: evalOut.attempt.change_count,
      hint_clicks: appState.hintClicks,
      undo_count: evalOut.attempt.undo_count,
      drive_file_id: evalOut.attempt.drive_file_id,
      answer_text: evalOut.attempt.answer_text,
      structured_answers: evalOut.attempt.structured_answers || undefined,
    };

    if (subjectivePkg) {
      attemptPayload.grading_rubric_pack = subjectivePkg.grading_rubric_pack;
      attemptPayload.similar_comprehension_scale = subjectivePkg.similar_comprehension_scale;
      attemptPayload.adaptive_explanation_prompt = subjectivePkg.adaptive_explanation_prompt;
    }

    await enqueueChannel1Event('question_attempt', attemptPayload);

    if (evalOut.quadrant.isRushedGuess) {
      appState.rushedGuessQueue.push(q);
    }

    const fb = document.getElementById('q-feedback-box');
    fb.classList.remove('hidden', 'ok', 'err', 'guess', 'pending');

    function renderHighlightFeedbackHtml(hlRes) {
      if (!hlRes || !Array.isArray(hlRes.details) || hlRes.details.length === 0) return '';
      return hlRes.details.map(function (d) {
        const icon = d.isCorrect ? '✓' : '✗';
        const color = d.isCorrect ? 'var(--success)' : 'var(--danger)';
        const refStr = (d.expectedSpans || []).join('；');
        return (
          '<div style="margin-top:4px;font-size:13.5px;color:' + color + ';">' +
            '<strong>' + icon + ' [' + escapeHtml(d.id) + '] 当场机判：' + d.score + '分</strong>（' + escapeHtml(d.reason) + '）' +
            (refStr ? '<div style="color:var(--text);font-size:13px;margin-top:2px;">参考划线：<u>' + escapeHtml(refStr) + '</u></div>' : '') +
          '</div>'
        );
      }).join('');
    }

    if (gradeResult.status === 'PENDING') {
      fb.classList.add('pending');
      const hlHtml = renderHighlightFeedbackHtml(gradeResult.highlightResult);
      const scaleInfo = subjectivePkg && subjectivePkg.similar_comprehension_scale;
      const scaleHint = scaleInfo && scaleInfo.matched_count > 0
        ? '<div style="margin-top:6px;font-size:12.5px;color:#1d4ed8;">📊 已同步打包评分规则与同类题听懂量表（近 ' +
          scaleInfo.matched_count + ' 题均分 ' + scaleInfo.avg_rating + '/5），AI 老师将按需调整讲解详细度' +
          (scaleInfo.needs_new_analogy ? '并更换新的生活比喻' : '') + '。</div>'
        : '<div style="margin-top:6px;font-size:12.5px;color:#1d4ed8;">📦 已同步打包评分规则与自适应讲解 Prompt，批改完成后将在游戏结束弹窗中一步步展示讲解。</div>';
      fb.innerHTML =
        (hlHtml ? '<div style="margin-bottom:8px;padding-bottom:8px;border-bottom:1px dashed #cbd5e1;"><strong>⚡ 划线部分已当场机判：</strong>' + hlHtml + '</div>' : '') +
        '<strong>⏳ 已提交（文字部分由 AI 老师异步批改）</strong><br>状态已记为 <code>PENDING</code>，已按题号/空号分项记录，将在本轮小游戏后自动同步并弹出一步步讲解。' +
        scaleHint;
    } else if (evalOut.quadrant.isRushedGuess) {
      fb.classList.add('guess');
      fb.innerHTML =
        '<strong>⚠️ 检测到赶场瞎猜（用时 ' + evalOut.attempt.actual_seconds + 's）</strong><br>' +
        '本次不会扣减你的能力值 θ，但需要在本轮结束时看解析重答对才能解锁奖励小游戏！<br>' +
        '<div style="margin-top:6px;"><strong>解析：</strong>' + escapeHtml(q.explanation || '请仔细审题') + '</div>';
    } else if (gradeResult.isCorrect) {
      fb.classList.add('ok');
      fb.innerHTML =
        '<strong>✓ 回答正确！</strong> 四象限判定：' + escapeHtml(evalOut.quadrant.label) +
        (gradeResult.geometryResult ? '<br>' + escapeHtml(gradeResult.geometryResult.reason) : '') +
        renderHighlightFeedbackHtml(gradeResult.highlightResult) +
        '<div style="margin-top:6px;"><strong>解析：</strong>' + escapeHtml(q.explanation || '') + '</div>';
    } else {
      fb.classList.add('err');
      fb.innerHTML =
        '<strong>✗ 暂未答对</strong>' +
        (gradeResult.highlightResult ? '' : '（正确答案：<code>' + escapeHtml((q.answer && q.answer.machine_key) || '见解析') + '</code>）') +
        (gradeResult.geometryResult ? '<br>' + escapeHtml(gradeResult.geometryResult.reason) : '') +
        renderHighlightFeedbackHtml(gradeResult.highlightResult) +
        '<div style="margin-top:6px;"><strong>解析：</strong>' + escapeHtml(q.explanation || '') + '</div>';
    }

    document.getElementById('submit-answer-btn').classList.add('hidden');
    const nextBtn = document.getElementById('next-question-btn');
    nextBtn.textContent = appState.currentIndex + 1 >= appState.roundQuestions.length ? '完成本轮 · 解锁游戏奖励 →' : '下一题 →';
    nextBtn.classList.remove('hidden');
    if (typeof fb.scrollIntoView === 'function') {
      fb.scrollIntoView({ behavior: 'auto', block: 'nearest' });
    }
    // Save checkpoint at next index so refreshing right after submit won't make the child redo this question
    saveCheckpoint('quiz', appState.currentIndex + 1);
    updateStatusPills();
  }

  async function finishRoundAndOpenGameGate() {
    if (appState.timerId) clearInterval(appState.timerId);
    document.getElementById('fullscreen-quiz-overlay').classList.add('hidden');

    const grade = document.getElementById('filter-grade').value;
    const summary = await window.AdaptiveEvaluator.finalizeRound(
      appState.session.sid,
      appState.currentRoundId,
      appState.roundAttempts,
      { grade: grade }
    );
    appState.currentRoundSummary = summary;

    await enqueueChannel1Event('round_complete', summary);
    // Flush Channel 1 in background so unreachable cloud endpoints never block reward screen
    flushChannel1().catch(function () {});

    document.getElementById('round-summary-text').textContent =
      '本轮完成 ' + summary.total_questions + ' 题 · 答题得分 ' + summary.quiz_score + ' 分 · 正确率 ' + summary.accuracy +
      '% · 耐心指数 ' + summary.patience_score + ' 分 · 下轮动态适配为 ' + summary.recommended_next_size + ' 题（' + summary.round_size_reason + '）';

    const recentRounds = await window.AdaptiveDB.getRounds(10);
    const favGate = window.AdaptiveGamesHub.evaluateFavoriteGate(
      appState.session ? appState.session.sid : 'USER01',
      summary,
      appState.rushedGuessQueue.length,
      recentRounds
    );
    appState.lastFavoriteGate = favGate;

    renderRushedGuessGate();
    await renderRewardGamePicker();
    showOnlyScreen('fullscreen-reward-overlay');
    saveCheckpoint('reward', appState.roundQuestions.length);
    window.AdaptiveDashboard.render(appState.session.sid);
    previewDynamicRoundInfo();
  }

  function renderRushedGuessGate() {
    const gateEl = document.getElementById('rushed-guess-gate');
    const listEl = document.getElementById('guess-retry-list');
    const gameArea = document.getElementById('game-unlock-area');

    if (appState.rushedGuessQueue.length === 0) {
      gateEl.classList.add('hidden');
      gameArea.classList.remove('hidden');
      return;
    }

    gateEl.classList.remove('hidden');
    gameArea.classList.add('hidden');
    listEl.innerHTML = '';

    appState.rushedGuessQueue.forEach(function (q, idx) {
      const box = document.createElement('div');
      box.style.marginBottom = '16px';
      box.style.padding = '16px';
      box.style.background = '#fff';
      box.style.borderRadius = '14px';
      box.style.border = '1px solid var(--border)';

      const hdr = document.createElement('div');
      hdr.style.marginBottom = '8px';
      hdr.innerHTML =
        '<div style="font-weight:800;color:var(--warning);margin-bottom:6px;">🔄 错题重练 ' + (idx + 1) + ' / ' + appState.rushedGuessQueue.length + '</div>' +
        '<div style="font-size:13px;color:var(--muted);background:#fffbeb;padding:8px 12px;border-radius:10px;border:1px solid #fde68a;">' +
          '<strong>💡 解析提示：</strong>' + escapeHtml(q.explanation || '请仔细审题后重新作答') +
        '</div>';
      box.appendChild(hdr);

      const qMount = document.createElement('div');
      box.appendChild(qMount);

      const adaptedQ = Object.assign({}, q, { type: q.std_type });
      const widget = window.QuestionTypes.render(adaptedQ, qMount, {
        session: appState.session,
        roundId: appState.currentRoundId,
        mockMode: appState.mockMode,
      });

      const actionRow = document.createElement('div');
      actionRow.style.display = 'flex';
      actionRow.style.alignItems = 'center';
      actionRow.style.justifyContent = 'space-between';
      actionRow.style.marginTop = '12px';
      actionRow.style.gap = '10px';

      const msgEl = document.createElement('span');
      msgEl.style.fontSize = '13px';
      msgEl.style.fontWeight = '700';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-primary';
      btn.textContent = '提交重答并核验';
      btn.addEventListener('click', function () {
        const userAns = widget ? widget.getAnswer() : {};
        const res = window.QuestionTypes.grade(adaptedQ, userAns);
        if (res.isCorrect || res.status === 'PENDING') {
          appState.rushedGuessQueue = appState.rushedGuessQueue.filter(function (x) {
            return x.question_id !== q.question_id;
          });
          saveCheckpoint('reward', appState.roundQuestions.length);
          renderRushedGuessGate();
        } else {
          msgEl.style.color = 'var(--danger)';
          msgEl.textContent = '✗ 还没答对哦，对照上方解析再选一次！';
        }
      });

      actionRow.appendChild(msgEl);
      actionRow.appendChild(btn);
      box.appendChild(actionRow);
      listEl.appendChild(box);
    });
  }

  /**
   * Offers 2-choose-1 or 3-choose-1 recommended games (never the entire distracting catalog),
   * plus a 1-click "Randomly Pick One" button.
   */
  async function renderRewardGamePicker() {
    const subj = document.getElementById('filter-subject').value;
    const kps = await window.AdaptiveDB.getAllKpStates();
    const weakKps = kps.sort(function (a, b) { return a.pKnown - b.pKnown; }).slice(0, 3).map(function (k) { return k.kp; });
    const recs = window.AdaptiveGamesHub.pickRecommendedGames(appState.gamesCatalog, subj, weakKps);

    // Shuffle top 6 recommended games slightly, then present 2 or 3 choices (2-choose-1 or 3-choose-1)
    const choiceCount = recs.length >= 3 ? (Math.random() < 0.5 ? 2 : 3) : Math.min(2, recs.length);
    const topPool = recs.slice(0, Math.min(6, recs.length)).sort(function () { return Math.random() - 0.5; });
    appState.rewardCandidates = topPool.slice(0, choiceCount);

    const titleEl = document.getElementById('game-picker-title');
    if (titleEl) {
      titleEl.textContent = '🎁 奖励时刻：' + (choiceCount === 2 ? '二选一' : '三选一') + '（或点随机选一），点击立即全屏开玩！';
    }

    // Render extra row: "我的最爱的游戏" (5-star games with dynamic unlock threshold)
    const favSection = document.getElementById('favorite-games-section');
    if (favSection && window.AdaptiveGamesHub && typeof window.AdaptiveGamesHub.getFavoriteState === 'function') {
      const sid = appState.session ? appState.session.sid : 'USER01';
      const favState = window.AdaptiveGamesHub.getFavoriteState(sid);
      const favGames = (favState.favorites || [])
        .map(function (id) {
          return appState.gamesCatalog.find(function (g) { return g.id === id; });
        })
        .filter(Boolean);

      const gate = appState.lastFavoriteGate || {
        unlocked: false,
        currentThreshold: {
          minAccuracy: favState.threshold.minAccuracy,
          minPatience: favState.threshold.minPatience,
        },
        nextThreshold: favState.threshold,
        actual: appState.currentRoundSummary ? {
          accuracy: appState.currentRoundSummary.accuracy,
          patience: appState.currentRoundSummary.patience_score,
          rushed: appState.rushedGuessQueue.length,
        } : null,
        reason: '本轮需达到动态门槛（正确率 ≥ ' + favState.threshold.minAccuracy + '%、耐心 ≥ ' + favState.threshold.minPatience + ' 且无赶场瞎猜）即可进入「我的最爱的游戏」',
      };

      const isUnlocked = Boolean(gate.unlocked);
      const curTh = gate.currentThreshold || favState.threshold;
      const nextTh = gate.nextThreshold || favState.threshold;
      const dirIcon = nextTh.direction === 'up' ? '📈' : (nextTh.direction === 'down' ? '📉' : '⚖️');

      favSection.classList.remove('hidden', 'locked');
      if (!isUnlocked || favGames.length === 0) {
        favSection.classList.add('locked');
      }
      favSection.innerHTML = '';

      const hdr = document.createElement('div');
      hdr.innerHTML =
        '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">' +
          '<strong style="font-size:16px;color:' + (isUnlocked ? '#b45309' : 'var(--text)') + ';">⭐ 我的最爱的游戏（5 星收藏 · 共 ' + favGames.length + ' 款）</strong>' +
          (isUnlocked
            ? '<span class="pill" style="background:#fef08a;color:#854d0e;border-color:#f59e0b;font-weight:700;">🔓 已达动态门槛 · 本轮已解锁</span>'
            : '<span class="pill" style="background:#e2e8f0;color:#475569;border-color:#cbd5e1;font-weight:700;">🔒 未达动态门槛 · 暂不可进入</span>') +
        '</div>' +
        '<div class="favorite-threshold-bar">' +
          '<div><strong>' + escapeHtml(gate.reason) + '</strong></div>' +
          '<div style="margin-top:3px;">🎯 本轮动态门槛：正确率 ≥ <strong>' + curTh.minAccuracy + '%</strong> · 耐心 ≥ <strong>' + curTh.minPatience + '</strong> · 无赶场瞎猜' +
            (gate.actual ? ' ｜ 本轮实测：正确率 <strong>' + gate.actual.accuracy + '%</strong> · 耐心 <strong>' + gate.actual.patience + '</strong>' : '') +
          '</div>' +
          '<div style="margin-top:3px;">' + dirIcon + ' 动态调整：' + escapeHtml(nextTh.lastAdjustment || ('下轮门槛：正确率 ≥ ' + nextTh.minAccuracy + '%、耐心 ≥ ' + nextTh.minPatience)) + '</div>' +
        '</div>';
      favSection.appendChild(hdr);

      if (favGames.length > 0) {
        const favGrid = document.createElement('div');
        favGrid.id = 'favorite-games-grid';
        favGrid.className = 'reward-picker-grid';
        favGrid.style.margin = '12px 0 4px';
        favGames.forEach(function (g) {
          const card = document.createElement('div');
          card.className = 'reward-game-card favorite-card' + (isUnlocked ? '' : ' locked-card');
          card.innerHTML =
            '<div>' +
              '<div style="font-size:12px;color:' + (isUnlocked ? '#d97706' : '#64748b') + ';font-weight:700;">⭐⭐⭐⭐⭐ 5星最爱 · ' + escapeHtml(g.subject) + '</div>' +
              '<h4 style="margin:6px 0;font-size:18px;">🎮 ' + escapeHtml(g.title) + '</h4>' +
              '<div style="font-size:12.5px;color:var(--muted);">标签：' + escapeHtml((g.tags || []).join(' / ')) + '</div>' +
            '</div>' +
            (isUnlocked
              ? '<button type="button" class="btn-primary" style="width:100%;background:#d97706;border-color:#d97706;">⭐ 进入我的最爱开玩</button>'
              : '<button type="button" class="btn-secondary" style="width:100%;" disabled>🔒 达到动态门槛后可进入</button>');
          if (isUnlocked) {
            card.querySelector('button').addEventListener('click', function () {
              launchMiniGameFullscreen(g);
            });
          }
          favGrid.appendChild(card);
        });
        favSection.appendChild(favGrid);
      } else {
        const emptyHint = document.createElement('div');
        emptyHint.style.cssText = 'margin-top:10px;font-size:13px;color:var(--muted);';
        emptyHint.textContent = '💡 还没有 5 星收藏游戏哦！游玩下方推荐游戏结束后，在评分弹窗打出 ⭐⭐⭐⭐⭐（5分），就会出现在「我的最爱的游戏」这一列！';
        favSection.appendChild(emptyHint);
      }
    }

    const grid = document.getElementById('recommended-games-grid');
    if (!grid) return;
    grid.innerHTML = '';
    appState.rewardCandidates.forEach(function (g) {
      const card = document.createElement('div');
      card.className = 'reward-game-card';
      card.innerHTML =
        '<div>' +
          '<div style="font-size:12px;color:var(--primary);font-weight:700;">' + escapeHtml(g.subject) + ' · 推荐放松</div>' +
          '<h4 style="margin:6px 0;font-size:18px;">🎮 ' + escapeHtml(g.title) + '</h4>' +
          '<div style="font-size:12.5px;color:var(--muted);">标签：' + escapeHtml((g.tags || []).join(' / ')) + '</div>' +
        '</div>' +
        '<button type="button" class="btn-primary" style="width:100%;">全屏开始这个游戏</button>';
      card.querySelector('button').addEventListener('click', function () {
        launchMiniGameFullscreen(g);
      });
      grid.appendChild(card);
    });
  }

  function launchMiniGameFullscreen(g, opts) {
    const o = opts || {};
    if (appState.gameAutoFinishTimer) {
      clearTimeout(appState.gameAutoFinishTimer);
      appState.gameAutoFinishTimer = null;
    }
    appState.activeGame = g;
    appState.activeGameScore = Number(o.resumeScore) || 0;
    appState.gameStartTs = Number(o.resumeStartTs) || Date.now();
    appState.gameFinalized = false;
    appState.favoritePromptOpen = false;
    const favModal = document.getElementById('game-favorite-modal');
    if (favModal) favModal.classList.add('hidden');

    showOnlyScreen('fullscreen-game-overlay');
    document.getElementById('active-game-title').textContent = '🎮 ' + g.title;
    document.getElementById('active-game-score-pill').textContent = '当前得分: ' + appState.activeGameScore;
    const initSec = Math.max(0, Math.floor((Date.now() - appState.gameStartTs) / 1000));
    document.getElementById('active-game-timer-pill').textContent = '游玩 ' + initSec + 's';
    const finBtn = document.getElementById('finish-game-next-btn');
    if (finBtn) finBtn.textContent = '结束游戏 · 同步得分并开启下一轮刷题 →';
    document.getElementById('game-iframe').src = g.path + '?v=20261209p';

    saveCheckpoint('game');
    tryEnterFullscreen();

    if (appState.gameTimerId) clearInterval(appState.gameTimerId);
    appState.gameTimerId = setInterval(function () {
      const sec = Math.max(0, Math.floor((Date.now() - appState.gameStartTs) / 1000));
      document.getElementById('active-game-timer-pill').textContent = '游玩 ' + sec + 's';
    }, 500);
  }

  async function persistActiveGameSessionOnce(forcedScore) {
    if (appState.gameFinalized || !appState.activeGame) return null;
    appState.gameFinalized = true;
    if (appState.gameTimerId) {
      clearInterval(appState.gameTimerId);
      appState.gameTimerId = null;
    }
    appState.gameEndTs = Date.now();
    const durationMs = Math.max(1000, appState.gameEndTs - (appState.gameStartTs || appState.gameEndTs));
    const durationSec = Math.round(durationMs / 1000);

    if (typeof forcedScore === 'number' && !isNaN(forcedScore)) {
      appState.activeGameScore = Math.max(appState.activeGameScore, Math.round(forcedScore));
    }
    const finalScore = appState.activeGameScore > 0
      ? appState.activeGameScore
      : Math.min(100, Math.max(20, durationSec * 2));

    const gameSession = {
      round_id: appState.currentRoundId || '',
      game_id: appState.activeGame ? appState.activeGame.id : 'unknown',
      game_title: appState.activeGame ? appState.activeGame.title : '奖励小游戏',
      score: finalScore,
      duration_ms: durationMs,
      ts: Date.now(),
    };
    await window.AdaptiveDB.saveGameSession(gameSession);
    await enqueueChannel1Event('game_session', gameSession);
    clearCheckpoint();
    // Flush Channel 1 asynchronously so slow/blocked Google endpoints never freeze game exit
    flushChannel1().catch(function () {});
    return gameSession;
  }

  const RATING_LABELS = {
    1: '1分 · 不太喜欢，下次多推荐其他类型',
    2: '2分 · 一般般，还可以再改进',
    3: '3分 · 还不错，偶尔玩玩挺有趣',
    4: '4分 · 很喜欢，下次还会想玩！',
    5: '5分 · 超喜欢！将加入「我的最爱的游戏」⭐',
  };

  function updateRatingModalSelection(stars) {
    const val = Math.max(0, Math.min(5, Number(stars) || 0));
    appState.pendingGameRating = val;
    document.querySelectorAll('#game-rating-stars .star-rating-btn').forEach(function (btn) {
      const r = Number(btn.getAttribute('data-rating')) || 0;
      btn.classList.toggle('active', r <= val && val > 0);
      btn.setAttribute('aria-checked', r === val ? 'true' : 'false');
    });
    const labelEl = document.getElementById('game-rating-label');
    if (labelEl) {
      labelEl.textContent = val > 0
        ? RATING_LABELS[val]
        : '请点击上方星星打分（打 5 分自动加入「我的最爱的游戏」！）';
    }
    const submitBtn = document.getElementById('game-rating-submit-btn');
    if (submitBtn) {
      submitBtn.disabled = val <= 0;
      submitBtn.textContent = val === 5
        ? '⭐ 提交 5 星并加入「我的最爱」→ 下一轮刷题'
        : (val > 0 ? '提交 ' + val + ' 分并开启下一轮刷题 →' : '请先选择 1~5 分评价');
    }
  }

  async function openPostGameFavoritePrompt() {
    if (appState.favoritePromptOpen || appState.finishingGame) return;
    if (appState.gameAutoFinishTimer) {
      clearTimeout(appState.gameAutoFinishTimer);
      appState.gameAutoFinishTimer = null;
    }
    const saved = await persistActiveGameSessionOnce();
    const g = appState.activeGame;
    const modal = document.getElementById('game-favorite-modal');
    if (!g || !modal || !window.AdaptiveGamesHub) {
      await proceedFromGameToNextRound();
      return;
    }

    appState.favoritePromptOpen = true;
    const sid = appState.session ? appState.session.sid : 'USER01';
    const prevRating = window.AdaptiveGamesHub.getGameRating(sid, g.id);
    const scoreVal = saved ? saved.score : (appState.activeGameScore || 0);

    const iconEl = document.getElementById('game-fav-modal-icon');
    const titleEl = document.getElementById('game-fav-modal-title');
    const descEl = document.getElementById('game-fav-modal-desc');

    if (iconEl) iconEl.textContent = '🎮';
    if (titleEl) titleEl.textContent = '你喜欢《' + g.title + '》吗？';
    if (descEl) {
      const prevHint = prevRating && prevRating.score
        ? '（上次评分：' + prevRating.score + ' 分）'
        : '';
      descEl.textContent = '本局得分 ' + scoreVal + ' 分' + prevHint + '！请给这款游戏打 1~5 分，打 5 星的游戏会自动出现在「我的最爱的游戏」橱窗列哦！';
    }

    updateRatingModalSelection(0);
    modal.classList.remove('hidden');
  }

  function updateReviewModalFooter() {
    const subjCounter = document.getElementById('review-subj-counter');
    if (subjCounter) {
      const doneCnt = Math.max(0, appState.reviewTotalSubjCount - appState.reviewPendingSubjCount);
      subjCounter.textContent = doneCnt + ' / ' + appState.reviewTotalSubjCount + ' 已封存';
    }
    const wrongCounter = document.getElementById('review-wrong-counter');
    if (wrongCounter) {
      wrongCounter.textContent = appState.reviewPassedWrongCount + ' / ' + appState.reviewTotalWrongCount + ' 已巩固';
    }
    const progPill = document.getElementById('review-modal-progress-pill');
    if (progPill) {
      if (appState.reviewPendingSubjCount > 0) {
        progPill.textContent = '待封存主观题 ' + appState.reviewPendingSubjCount + ' 题';
      } else if (appState.reviewTotalWrongCount > appState.reviewPassedWrongCount) {
        progPill.textContent = '高频错题待重做 ' + (appState.reviewTotalWrongCount - appState.reviewPassedWrongCount) + ' 题';
      } else {
        progPill.textContent = '✓ 全部巩固完成';
      }
    }

    const hintEl = document.getElementById('review-footer-hint');
    const contBtn = document.getElementById('post-game-review-continue-btn');
    if (contBtn) {
      updateTopbarSubjectiveReviewButtonCount(appState.reviewPendingSubjCount);
      if (appState.reviewPendingSubjCount > 0) {
        contBtn.disabled = true;
        contBtn.textContent = '请先看完主观题讲解并打分封存（剩余 ' + appState.reviewPendingSubjCount + ' 题）';
        if (hintEl) hintEl.textContent = '💡 看完每道主观题的一步步讲解后，给「听明白了吗」打 1~5 分并封存同步即可继续。';
      } else {
        contBtn.disabled = false;
        contBtn.textContent = appState.reviewModalContinueLabel || '✅ 巩固完成，开启下一轮刷题 →';
        if (hintEl) {
          hintEl.textContent = appState.reviewTotalWrongCount > appState.reviewPassedWrongCount
            ? '🔥 建议先把上面的高频错题重做通过再进入下一轮（也可以直接继续）。'
            : '🎉 太棒了！所有批改反馈与错题均已巩固，准备迎接下一轮挑战吧！';
        }
      }
    }
  }

  function isAppShellActive() {
    const shell = document.getElementById('app-shell');
    return !!(shell && !shell.classList.contains('hidden'));
  }

  function updateTopbarSubjectiveReviewButtonCount(count, opts) {
    const btn = document.getElementById('topbar-subj-review-btn');
    const badge = document.getElementById('topbar-subj-review-badge');
    if (!btn) return;
    const n = Math.max(0, Number(count) || 0);
    const syncing = Boolean(opts && opts.syncing);
    btn.classList.remove('hidden');
    btn.classList.toggle('has-unread', n > 0);
    btn.classList.toggle('is-syncing', syncing && n === 0);
    if (badge) {
      badge.textContent = syncing && n === 0 ? '同步中' : String(n);
    }
    if (n > 0) {
      btn.setAttribute('aria-label', '有 ' + n + ' 条未读的 AI 主观题批改讲解，点击查看');
      btn.title = '有 ' + n + ' 篇未读的 AI 主观题批改讲解，点击查看';
    } else if (syncing) {
      btn.setAttribute('aria-label', '正在从云端同步 AI 主观题批改结果');
      btn.title = '正在从云端同步 AI 主观题批改结果...';
    } else {
      btn.setAttribute('aria-label', '查看 AI 主观题批改讲解（点击可刷新同步）');
      btn.title = '查看 AI 主观题批改讲解（暂无未读，点击可刷新同步）';
    }
  }

  async function refreshTopbarSubjectiveReviewButton(opts) {
    if (!window.AdaptiveDB || !window.SubjectiveFeedback) {
      updateTopbarSubjectiveReviewButtonCount(0, opts);
      return 0;
    }
    try {
      const allSubj = await window.AdaptiveDB.getSubjectiveRecords();
      const unarchivedSubj = window.SubjectiveFeedback.getUnarchivedDoneSubjective(allSubj);
      updateTopbarSubjectiveReviewButtonCount(unarchivedSubj.length, opts);
      return unarchivedSubj.length;
    } catch (_) {
      updateTopbarSubjectiveReviewButtonCount(0, opts);
      return 0;
    }
  }

  async function maybeAutoOpenSubjectiveReviewModal() {
    const unreadCount = await refreshTopbarSubjectiveReviewButton();
    if (appState.reviewModalOpen || !isAppShellActive() || !window.SubjectiveFeedback) return false;
    try {
      if (unreadCount === 0) return false;
      return await openPostGameReviewModal({
        includeWrong: false,
        continueLabel: '✅ 批改讲解已看完，返回学习主页',
        onComplete: function () {
          refreshTopbarSubjectiveReviewButton();
          if (appState.session) window.AdaptiveDashboard.render(appState.session.sid);
        },
      });
    } catch (_) {
      return false;
    }
  }

  function applyReadOnlySnapshotToQuestionMount(qMount, rec) {
    if (!qMount) return;
    const ansText = rec && rec.answer_text ? String(rec.answer_text) : '';
    const structured = rec && rec.structured_answers;

    // Update banner text to read-only review label
    const banner = qMount.querySelector('.q-subj-banner');
    if (banner) {
      banner.textContent = '📋 原题答题画面还原（只读回看）';
    }

    // Hide upload / editing toolbars that are not needed during review
    qMount.querySelectorAll(
      '.q-photo-label, .geom-actions, .q-subj-slot-composer, .q-hl-toolbar, .q-extra-note-toggle, .q-extra-note-input, .q-struct-progress'
    ).forEach(function (el) {
      el.classList.add('hidden');
    });

    let filledAnyTextarea = false;

    // Populate structured answers if available
    if (Array.isArray(structured) && structured.length > 0) {
      const subqMap = {};
      structured.forEach(function (item) {
        if (!item) return;
        const key = String(item.slot_id || item.box_id || item.label || item.subq || '');
        const val = item.value !== undefined ? String(item.value) : (item.answer !== undefined ? String(item.answer) : '');
        if (key && val) subqMap[key] = val;
      });
      qMount.querySelectorAll('.q-subq-textarea').forEach(function (ta) {
        const boxId = ta.getAttribute('data-subq-box-id') || '';
        const subq = ta.getAttribute('data-subq') || '';
        const matched = subqMap[boxId] || subqMap[subq] || '';
        if (matched) {
          ta.value = matched;
          filledAnyTextarea = true;
        }
      });
    }

    // Populate standard open-ended subjective textarea
    const mainTextareas = qMount.querySelectorAll('.q-subj-textarea:not(.q-extra-note-input):not(.q-subj-slot-input)');
    if (mainTextareas.length > 0 && ansText) {
      mainTextareas[0].value = ansText;
      filledAnyTextarea = true;
      const countEl = qMount.querySelector('.q-word-count');
      if (countEl) countEl.textContent = ansText.trim().length + ' 字';
    }

    // Lock all interactive controls (keep textareas readOnly so long answers remain scrollable)
    qMount.querySelectorAll('textarea').forEach(function (ta) {
      ta.readOnly = true;
    });
    qMount.querySelectorAll('input, select, button').forEach(function (el) {
      el.disabled = true;
    });
    qMount.querySelectorAll('.q-inline-blank, .q-inline-choice, .q-hl-sent').forEach(function (el) {
      el.style.pointerEvents = 'none';
    });

    // If structured question didn't map directly into textareas (or answer was text/photo), show student's answer summary clearly
    if (!filledAnyTextarea && (ansText || (rec && rec.drive_file_id))) {
      const ansBox = document.createElement('div');
      ansBox.className = 'review-restored-answer-box';
      ansBox.innerHTML =
        '<strong>✍️ 你的作答：</strong>' +
        (ansText ? '<div style="white-space:pre-wrap;margin-top:4px;">' + escapeHtml(ansText) + '</div>' : '<span>（图片/手写作答）</span>');
      qMount.appendChild(ansBox);
    }

    if (rec && rec.drive_file_id) {
      const photoStatus = qMount.querySelector('.q-photo-status');
      if (photoStatus) {
        photoStatus.textContent = '📷 已提交手写拍照作答';
      }
    }
  }

  function renderSubjectiveReviewCard(rec, index, total, fullQuestion, onArchived) {
    const SF = window.SubjectiveFeedback;
    const steps = SF ? SF.normalizeStepByStepExplanation(rec) : [];
    const card = document.createElement('div');
    card.className = 'review-subj-card';
    card.setAttribute('data-attempt-uid', rec.attempt_uid || '');

    const scoreVal = Number(rec.score);
    const scoreCls = scoreVal >= 85 ? 'high' : (scoreVal < 60 ? 'low' : '');
    const detailLabel = (SF && SF.DETAIL_LEVEL_LABELS && SF.DETAIL_LEVEL_LABELS[rec.explanation_detail_level]) || '';
    const analogyBadge = rec.analogy_theme
      ? '<span class="pill" style="background:#fef3c7;color:#92400e;border-color:#fcd34d;">🌟 生活比喻：' + escapeHtml(rec.analogy_theme) + '</span>'
      : '';
    const detailBadge = detailLabel
      ? '<span class="pill" style="background:#eff6ff;color:#1d4ed8;border-color:#93c5fd;">📖 ' + escapeHtml(detailLabel) + '</span>'
      : '';

    let rubricHtml = '';
    if (rec.rubric_scores) {
      let obj = rec.rubric_scores;
      if (typeof obj === 'string') {
        try { obj = JSON.parse(obj); } catch (_) { obj = null; }
      }
      if (obj && typeof obj === 'object') {
        rubricHtml = '<div class="review-rubric-pills">' +
          Object.keys(obj).map(function (k) {
            return '<span class="pill">' + escapeHtml(k) + '：<strong>' + escapeHtml(obj[k]) + '分</strong></span>';
          }).join('') +
          '</div>';
      }
    }

    const ansPreview = rec.answer_text ? String(rec.answer_text) : '（图片/手写作答）';

    card.innerHTML =
      '<div class="review-subj-meta">' +
        '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
          '<strong>主观题 ' + (index + 1) + ' / ' + total + ' · ' + escapeHtml(rec.question_id || '') + '</strong>' +
          (rec.primary_kp ? '<span class="pill">' + escapeHtml(rec.primary_kp) + '</span>' : '') +
          detailBadge +
          analogyBadge +
        '</div>' +
        '<span class="review-score-badge ' + scoreCls + '">AI 批改：' + (isNaN(scoreVal) ? '-' : scoreVal) + ' / 100 分</span>' +
      '</div>';

    // Restore original question-answering screen so students can recall the full question & context
    const origBox = document.createElement('div');
    origBox.className = 'review-original-q-box';
    const origHdr = document.createElement('div');
    origHdr.className = 'review-original-q-header';
    origHdr.textContent = '📝 原题答题画面还原';
    origBox.appendChild(origHdr);

    const qMount = document.createElement('div');
    qMount.className = 'review-original-q-mount';
    origBox.appendChild(qMount);

    if (fullQuestion && window.QuestionTypes && typeof window.QuestionTypes.render === 'function') {
      try {
        const adaptedQ = Object.assign({}, fullQuestion, { type: fullQuestion.std_type || 'llm_subjective' });
        window.QuestionTypes.render(adaptedQ, qMount, {
          session: appState.session,
          roundId: appState.currentRoundId,
          mockMode: appState.mockMode,
          readOnly: true,
        });
        applyReadOnlySnapshotToQuestionMount(qMount, rec);
      } catch (_) {
        qMount.innerHTML =
          (rec.stem ? '<div class="review-stem-box" style="white-space:pre-wrap;"><strong>题目：</strong>' + escapeHtml(String(rec.stem)) + '</div>' : '') +
          '<div class="review-restored-answer-box"><strong>✍️ 你的作答：</strong><div style="white-space:pre-wrap;margin-top:4px;">' + escapeHtml(ansPreview) + '</div></div>';
      }
    } else {
      qMount.innerHTML =
        (rec.stem ? '<div class="review-stem-box" style="white-space:pre-wrap;"><strong>题目：</strong>' + escapeHtml(String(rec.stem)) + '</div>' : '') +
        '<div class="review-restored-answer-box"><strong>✍️ 你的作答：</strong><div style="white-space:pre-wrap;margin-top:4px;">' + escapeHtml(ansPreview) + '</div></div>';
    }
    card.appendChild(origBox);

    if (rec.comment) {
      const commentEl = document.createElement('div');
      commentEl.className = 'review-comment-box';
      commentEl.style.cssText = 'font-size:13.5px;color:#1e3a8a;background:#eff6ff;padding:8px 10px;border-radius:10px;margin-bottom:8px;';
      commentEl.innerHTML =
        '<div class="review-comment-header">' +
          '<strong>💬 AI 老师总评：</strong>' +
          '<button type="button" class="btn-secondary btn-sm review-comment-tts-btn">🔊 朗读总评</button>' +
        '</div>' +
        '<div class="review-comment-text">' + escapeHtml(rec.comment) + '</div>';
      card.appendChild(commentEl);
    }
    if (rubricHtml) {
      const rubricWrap = document.createElement('div');
      rubricWrap.innerHTML = rubricHtml;
      card.appendChild(rubricWrap);
    }

    // Step-by-step interactive walkthrough box
    const stepBox = document.createElement('div');
    stepBox.className = 'review-step-box';
    const dotsEl = document.createElement('div');
    dotsEl.className = 'review-step-dots';

    const ttsBarEl = document.createElement('div');
    ttsBarEl.className = 'review-tts-bar';
    ttsBarEl.innerHTML =
      '<button type="button" class="btn-secondary btn-sm tts-play-btn">🔊 朗读第 1 步</button>' +
      '<button type="button" class="btn-secondary btn-sm tts-chain-btn">▶ 连播全步</button>' +
      '<button type="button" class="btn-secondary btn-sm tts-auto-toggle">🔄 切步同步朗读</button>' +
      '<button type="button" class="btn-secondary btn-sm tts-rate-btn" title="切换语速">标准 1.0×</button>' +
      '<button type="button" class="btn-secondary btn-sm tts-settings-btn" title="语音设置与平台提示">⚙️</button>';

    const ttsStatusEl = document.createElement('div');
    ttsStatusEl.className = 'review-tts-status hidden';

    const ttsDrawerEl = document.createElement('div');
    ttsDrawerEl.className = 'review-tts-drawer hidden';
    ttsDrawerEl.innerHTML =
      '<div class="tts-drawer-row">' +
        '<span class="tts-support-summary"></span>' +
      '</div>' +
      '<div class="tts-drawer-row">' +
        '<label>音色选择：</label>' +
        '<select class="tts-voice-select"><option value="">自动推荐最佳中文音色</option></select>' +
      '</div>' +
      '<div class="tts-drawer-tip"></div>';

    const titleEl = document.createElement('div');
    titleEl.className = 'review-step-title';
    const contentEl = document.createElement('div');
    contentEl.className = 'review-step-content';
    const analogyEl = document.createElement('div');
    analogyEl.className = 'review-analogy-box hidden';
    const navEl = document.createElement('div');
    navEl.className = 'review-step-nav';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'btn-secondary btn-sm';
    prevBtn.textContent = '← 上一步';

    const stepStatusEl = document.createElement('span');
    stepStatusEl.style.fontSize = '12.5px';
    stepStatusEl.style.color = 'var(--muted)';
    stepStatusEl.style.fontWeight = '700';

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'btn-primary btn-sm';
    nextBtn.textContent = '下一步 →';

    navEl.appendChild(prevBtn);
    navEl.appendChild(stepStatusEl);
    navEl.appendChild(nextBtn);
    stepBox.appendChild(dotsEl);
    stepBox.appendChild(ttsBarEl);
    stepBox.appendChild(ttsStatusEl);
    stepBox.appendChild(ttsDrawerEl);
    stepBox.appendChild(titleEl);
    stepBox.appendChild(contentEl);
    stepBox.appendChild(analogyEl);
    stepBox.appendChild(navEl);
    card.appendChild(stepBox);

    // 1-5 Comprehension Rating & Archive Panel
    const compPanel = document.createElement('div');
    compPanel.className = 'comprehension-panel';
    const shortTags = { 1: '没听懂', 2: '有点晕', 3: '大概懂', 4: '基本懂', 5: '全明白' };
    compPanel.innerHTML =
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
        '<strong style="font-size:14px;">🙋 看完一步步讲解后，你听明白了吗？（1~5分）</strong>' +
        '<span class="comp-unlock-tip" style="font-size:12px;color:var(--muted);">请选择 1~5 分后封存同步</span>' +
      '</div>' +
      '<div class="comprehension-scale-grid">' +
        [1, 2, 3, 4, 5].map(function (n) {
          return (
            '<button type="button" class="comp-rate-btn" data-comp-score="' + n + '">' +
              '<span class="comp-num">' + n + '分</span>' +
              '<span class="comp-tag">' + shortTags[n] + '</span>' +
            '</button>'
          );
        }).join('') +
      '</div>' +
      '<div class="comp-label-desc" style="font-size:13px;color:#1e40af;min-height:20px;margin-bottom:8px;">请点击上方 1~5 分评价（系统将据此自动调整下次同类题的讲解详细度与生活比喻）</div>' +
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">' +
        '<span class="comp-archive-status" style="font-size:12.5px;color:var(--muted);">未封存</span>' +
        '<button type="button" class="btn-success btn-sm comp-archive-btn" disabled>📦 封存本题讲解并同步到 Google Form</button>' +
      '</div>';
    card.appendChild(compPanel);

    let stepIdx = 0;
    const visited = { 0: true };
    let reachedEnd = true;
    let selectedRating = 0;
    let isArchived = false;

    const TTS = window.AdaptiveTTS || null;
    const playBtn = ttsBarEl.querySelector('.tts-play-btn');
    const chainBtn = ttsBarEl.querySelector('.tts-chain-btn');
    const autoToggleBtn = ttsBarEl.querySelector('.tts-auto-toggle');
    const rateBtn = ttsBarEl.querySelector('.tts-rate-btn');
    const settingsBtn = ttsBarEl.querySelector('.tts-settings-btn');
    const voiceSelect = ttsDrawerEl.querySelector('.tts-voice-select');
    const supportSummaryEl = ttsDrawerEl.querySelector('.tts-support-summary');
    const drawerTipEl = ttsDrawerEl.querySelector('.tts-drawer-tip');
    const commentTtsBtn = card.querySelector('.review-comment-tts-btn');

    let stepTtsMode = 'idle'; // 'idle' | 'speaking' | 'paused' | 'blocked'
    let chainPlayActive = false;
    let chainTimer = null;
    let commentTtsActive = false;
    let unsubVoices = null;

    const RATE_PRESETS = [
      { value: 0.85, label: '慢速 0.85×' },
      { value: 0.95, label: '标准 1.0×' },
      { value: 1.15, label: '稍快 1.15×' },
    ];

    function clearChainTimer() {
      if (chainTimer) {
        clearTimeout(chainTimer);
        chainTimer = null;
      }
    }

    function clearHighlights() {
      stepBox.classList.remove('is-speaking');
      titleEl.classList.remove('tts-reading');
      contentEl.classList.remove('tts-reading');
      analogyEl.classList.remove('tts-reading');
    }

    function setTtsStatus(text, tone) {
      if (!text) {
        ttsStatusEl.classList.add('hidden');
        ttsStatusEl.textContent = '';
        ttsStatusEl.classList.remove('warn');
        return;
      }
      ttsStatusEl.classList.remove('hidden');
      ttsStatusEl.textContent = text;
      ttsStatusEl.classList.toggle('warn', tone === 'warn');
    }

    function updatePlayBtnUi() {
      if (!playBtn) return;
      playBtn.classList.remove('is-playing', 'needs-tap');
      if (stepTtsMode === 'speaking') {
        playBtn.classList.add('is-playing');
        playBtn.textContent = '⏸ 暂停';
      } else if (stepTtsMode === 'paused') {
        playBtn.textContent = '▶ 继续朗读';
      } else if (stepTtsMode === 'blocked') {
        playBtn.classList.add('needs-tap');
        playBtn.textContent = '👆 点击朗读第 ' + (stepIdx + 1) + ' 步';
      } else {
        playBtn.textContent = '🔊 朗读第 ' + (stepIdx + 1) + ' 步';
      }
    }

    function updateChainBtnUi() {
      if (!chainBtn) return;
      chainBtn.classList.toggle('active', chainPlayActive);
      chainBtn.textContent = chainPlayActive ? '⏹ 停止连播' : '▶ 连播全步';
    }

    function updateAutoToggleUi() {
      if (!autoToggleBtn) return;
      const on = TTS ? TTS.getPrefs().autoReadOnStep : false;
      autoToggleBtn.classList.toggle('active', on);
      autoToggleBtn.textContent = on ? '🔄 切步同步朗读: 开' : '🔄 切步同步朗读: 关';
    }

    function updateRateBtnUi() {
      if (!rateBtn) return;
      const r = TTS ? TTS.getPrefs().rate : 0.95;
      let label = '标准 1.0×';
      if (r <= 0.89) label = '慢速 0.85×';
      else if (r >= 1.08) label = '稍快 1.15×';
      rateBtn.textContent = label;
    }

    function updateCommentBtnUi() {
      if (!commentTtsBtn) return;
      commentTtsBtn.classList.toggle('is-playing', commentTtsActive);
      commentTtsBtn.textContent = commentTtsActive ? '⏹ 停止朗读' : '🔊 朗读总评';
    }

    function populateVoiceDrawer() {
      if (!TTS) return;
      const info = TTS.getDeviceSupportInfo();
      const prefs = TTS.getPrefs();
      if (supportSummaryEl) {
        supportSummaryEl.textContent =
          '当前系统：' + info.os.toUpperCase() + ' (' + info.browser + ') · 当前引擎：' + info.activeVoiceName;
      }
      if (drawerTipEl) {
        drawerTipEl.textContent = info.tip;
      }
      if (voiceSelect) {
        const voices = TTS.getChineseVoices();
        const prevVal = prefs.voiceURI || '';
        voiceSelect.innerHTML = '<option value="">自动推荐最佳中文音色</option>';
        voices.forEach(function (v) {
          const opt = document.createElement('option');
          opt.value = v.voiceURI || v.name;
          opt.textContent = v.name + (v.lang ? ' (' + v.lang + ')' : '');
          voiceSelect.appendChild(opt);
        });
        voiceSelect.value = prevVal;
      }
    }

    function stopStepTts(keepChain) {
      clearChainTimer();
      if (!keepChain) {
        chainPlayActive = false;
        updateChainBtnUi();
      }
      stepTtsMode = 'idle';
      clearHighlights();
      updatePlayBtnUi();
      setTtsStatus('');
      if (TTS) TTS.stop();
    }

    function stopAllCardTts() {
      commentTtsActive = false;
      updateCommentBtnUi();
      stopStepTts(false);
    }

    function buildCurrentStepSegments(idx, st) {
      const rawTitle = String((st && st.title) || '').trim();
      const spokenTitle = /^第\s*\d+\s*步/.test(rawTitle) ? rawTitle : ('第 ' + (idx + 1) + ' 步，' + rawTitle);
      const segs = [{ section: 'title', text: spokenTitle }];
      if (st && st.content) {
        segs.push({ section: 'content', text: st.content });
      }
      if (st && st.analogy) {
        segs.push({ section: 'analogy', text: '生活小比喻，' + st.analogy });
      }
      return segs;
    }

    function speakCurrentStep(speakOpts) {
      if (!TTS) return;
      const sOpts = speakOpts || {};
      const st = steps[stepIdx] || { step: 1, title: '批改讲解', content: rec.comment || '', analogy: '' };
      const segs = buildCurrentStepSegments(stepIdx, st);
      const targetStepIdx = stepIdx;
      commentTtsActive = false;
      updateCommentBtnUi();
      clearChainTimer();

      TTS.speakSegments(segs, {
        userInitiated: Boolean(sOpts.userInitiated),
        onChunkStart: function (chunk) {
          stepTtsMode = 'speaking';
          updatePlayBtnUi();
          setTtsStatus('🔊 正在朗读第 ' + (targetStepIdx + 1) + ' 步…');
          stepBox.classList.add('is-speaking');
          titleEl.classList.toggle('tts-reading', chunk.section === 'title');
          contentEl.classList.toggle('tts-reading', chunk.section === 'content');
          analogyEl.classList.toggle('tts-reading', chunk.section === 'analogy');
        },
        onPause: function () {
          stepTtsMode = 'paused';
          clearHighlights();
          updatePlayBtnUi();
          setTtsStatus('⏸ 已暂停（第 ' + (targetStepIdx + 1) + ' 步）');
        },
        onStop: function () {
          if (stepTtsMode !== 'blocked') {
            stepTtsMode = 'idle';
            clearHighlights();
            updatePlayBtnUi();
            setTtsStatus('');
          }
        },
        onBlocked: function () {
          chainPlayActive = false;
          updateChainBtnUi();
          stepTtsMode = 'blocked';
          clearHighlights();
          updatePlayBtnUi();
          setTtsStatus('👆 轻触“朗读第 ' + (targetStepIdx + 1) + ' 步”开启老师声音', 'warn');
        },
        onError: function (err) {
          chainPlayActive = false;
          updateChainBtnUi();
          stepTtsMode = 'idle';
          clearHighlights();
          updatePlayBtnUi();
          setTtsStatus('⚠️ ' + ((err && err.tip) || '当前浏览器暂不支持语音朗读'), 'warn');
        },
        onEnd: function (info) {
          clearHighlights();
          stepTtsMode = 'idle';
          updatePlayBtnUi();
          if (chainPlayActive && info && info.completed && !info.empty) {
            if (targetStepIdx < steps.length - 1) {
              setTtsStatus('⏭ 即将自动讲解第 ' + (targetStepIdx + 2) + ' 步…');
              chainTimer = setTimeout(function () {
                if (chainPlayActive && appState.reviewModalOpen) {
                  renderStep(targetStepIdx + 1, { triggerSpeech: true, userInitiated: false, keepChain: true });
                }
              }, 450);
            } else {
              chainPlayActive = false;
              updateChainBtnUi();
              setTtsStatus('✅ 本题全部步骤讲解朗读完毕');
            }
          } else {
            setTtsStatus('');
          }
        },
      });
    }

    function unlockRatingIfReady() {
      if (!reachedEnd || isArchived) return;
      compPanel.classList.remove('locked');
      const tip = compPanel.querySelector('.comp-unlock-tip');
      if (tip) tip.textContent = '✓ 已看完全部步骤，现在可以打 1~5 分并封存！';
      compPanel.querySelectorAll('.comp-rate-btn').forEach(function (b) {
        b.disabled = false;
      });
    }

    function renderStep(idx, opts) {
      const rOpts = opts || {};
      clearChainTimer();
      if (!rOpts.keepChain) {
        chainPlayActive = false;
        updateChainBtnUi();
      }
      stepIdx = Math.max(0, Math.min(steps.length - 1, idx));
      visited[stepIdx] = true;
      if (stepIdx >= steps.length - 1) {
        reachedEnd = true;
        unlockRatingIfReady();
      }
      const st = steps[stepIdx] || { step: 1, title: '批改讲解', content: rec.comment || '', analogy: '' };
      dotsEl.innerHTML = '';
      steps.forEach(function (s, i) {
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.className = 'review-step-dot' + (i === stepIdx ? ' active' : (visited[i] ? ' visited' : ''));
        dot.textContent = '第 ' + (i + 1) + ' 步';
        dot.addEventListener('click', function () {
          renderStep(i, { triggerSpeech: true, userInitiated: true });
        });
        dotsEl.appendChild(dot);
      });

      titleEl.textContent = '第 ' + (stepIdx + 1) + ' 步：' + st.title;
      contentEl.textContent = st.content || '';
      if (st.analogy) {
        analogyEl.classList.remove('hidden');
        analogyEl.innerHTML = '<strong>🌟 生活小比喻：</strong>' + escapeHtml(st.analogy);
      } else {
        analogyEl.classList.add('hidden');
        analogyEl.innerHTML = '';
      }

      stepStatusEl.textContent = '步骤 ' + (stepIdx + 1) + ' / ' + steps.length;
      prevBtn.disabled = stepIdx <= 0;
      nextBtn.disabled = stepIdx >= steps.length - 1;
      nextBtn.textContent = stepIdx >= steps.length - 1 ? '已到最后一步 ✓' : '下一步 →';

      clearHighlights();
      stepTtsMode = 'idle';
      updatePlayBtnUi();
      setTtsStatus('');

      if (rOpts.triggerSpeech && TTS) {
        const autoOn = TTS.getPrefs().autoReadOnStep;
        if (autoOn || rOpts.forceSpeak) {
          speakCurrentStep({ userInitiated: Boolean(rOpts.userInitiated) });
        } else {
          TTS.stop();
        }
      }
    }

    prevBtn.addEventListener('click', function () {
      renderStep(stepIdx - 1, { triggerSpeech: true, userInitiated: true });
    });
    nextBtn.addEventListener('click', function () {
      renderStep(stepIdx + 1, { triggerSpeech: true, userInitiated: true });
    });

    if (TTS) {
      updateAutoToggleUi();
      updateRateBtnUi();
      updateChainBtnUi();
      populateVoiceDrawer();
      unsubVoices = TTS.onVoicesChange(function () {
        populateVoiceDrawer();
      });

      if (playBtn) {
        playBtn.addEventListener('click', function () {
          if (stepTtsMode === 'speaking') {
            chainPlayActive = false;
            updateChainBtnUi();
            TTS.pause();
          } else if (stepTtsMode === 'paused') {
            TTS.resume();
          } else {
            speakCurrentStep({ userInitiated: true });
          }
        });
      }

      if (chainBtn) {
        chainBtn.addEventListener('click', function () {
          if (chainPlayActive) {
            stopStepTts(false);
            return;
          }
          chainPlayActive = true;
          updateChainBtnUi();
          if (stepIdx >= steps.length - 1) {
            renderStep(0, { triggerSpeech: true, forceSpeak: true, userInitiated: true, keepChain: true });
          } else {
            speakCurrentStep({ userInitiated: true });
          }
        });
      }

      if (autoToggleBtn) {
        autoToggleBtn.addEventListener('click', function () {
          const cur = TTS.getPrefs().autoReadOnStep;
          TTS.setPrefs({ autoReadOnStep: !cur });
          updateAutoToggleUi();
        });
      }

      if (rateBtn) {
        rateBtn.addEventListener('click', function () {
          const cur = TTS.getPrefs().rate;
          let idx = 1;
          if (cur <= 0.89) idx = 0;
          else if (cur >= 1.08) idx = 2;
          const next = RATE_PRESETS[(idx + 1) % RATE_PRESETS.length];
          TTS.setPrefs({ rate: next.value });
          updateRateBtnUi();
          if (stepTtsMode === 'speaking') {
            speakCurrentStep({ userInitiated: true });
          }
        });
      }

      if (settingsBtn) {
        settingsBtn.addEventListener('click', function () {
          populateVoiceDrawer();
          ttsDrawerEl.classList.toggle('hidden');
        });
      }

      if (voiceSelect) {
        voiceSelect.addEventListener('change', function () {
          TTS.setPrefs({ voiceURI: voiceSelect.value || '' });
          populateVoiceDrawer();
          if (stepTtsMode === 'speaking') {
            speakCurrentStep({ userInitiated: true });
          }
        });
      }

      if (commentTtsBtn && rec.comment) {
        commentTtsBtn.addEventListener('click', function () {
          if (commentTtsActive) {
            stopAllCardTts();
            return;
          }
          stopStepTts(false);
          commentTtsActive = true;
          updateCommentBtnUi();
          const resetComment = function () {
            commentTtsActive = false;
            updateCommentBtnUi();
          };
          TTS.speakSegments([{ section: 'comment', text: rec.comment }], {
            userInitiated: true,
            onEnd: resetComment,
            onStop: resetComment,
            onError: resetComment,
            onBlocked: resetComment,
          });
        });
      }
    } else {
      ttsBarEl.classList.add('hidden');
      if (commentTtsBtn) commentTtsBtn.classList.add('hidden');
    }

    card._stopTts = function () {
      stopAllCardTts();
    };
    card._disposeTts = function () {
      stopAllCardTts();
      if (typeof unsubVoices === 'function') {
        unsubVoices();
        unsubVoices = null;
      }
    };
    card._onCardShown = function () {
      if (TTS && TTS.getPrefs().autoReadOnStep && !isArchived) {
        speakCurrentStep({ userInitiated: false });
      }
    };

    const rateBtns = compPanel.querySelectorAll('.comp-rate-btn');
    const descEl = compPanel.querySelector('.comp-label-desc');
    const archiveBtn = compPanel.querySelector('.comp-archive-btn');
    const statusEl = compPanel.querySelector('.comp-archive-status');

    rateBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (isArchived || !reachedEnd) return;
        selectedRating = Number(btn.getAttribute('data-comp-score')) || 0;
        rateBtns.forEach(function (b) {
          b.classList.toggle('active', Number(b.getAttribute('data-comp-score')) === selectedRating);
        });
        const label = (SF && SF.COMPREHENSION_SCALE_LABELS && SF.COMPREHENSION_SCALE_LABELS[selectedRating]) || (selectedRating + '分');
        if (descEl) descEl.textContent = label;
        if (archiveBtn) archiveBtn.disabled = selectedRating < 1;
      });
    });

    if (archiveBtn) {
      archiveBtn.addEventListener('click', async function () {
        if (isArchived || selectedRating < 1) return;
        stopAllCardTts();
        archiveBtn.disabled = true;
        archiveBtn.textContent = '⏳ 正在封存并同步…';
        const label = (SF && SF.COMPREHENSION_SCALE_LABELS && SF.COMPREHENSION_SCALE_LABELS[selectedRating]) || (selectedRating + '分');

        const archivedRec = await window.AdaptiveDB.archiveSubjectiveFeedback(rec.attempt_uid, {
          rating: selectedRating,
          label: label,
        });

        await enqueueChannel1Event('subjective_comprehension_archive', {
          attempt_uid: rec.attempt_uid || '',
          question_id: rec.question_id || '',
          subject: (archivedRec && archivedRec.subject) || rec.subject || '',
          primary_kp: (archivedRec && archivedRec.primary_kp) || rec.primary_kp || '',
          knowledge_points: (archivedRec && archivedRec.knowledge_points) || rec.knowledge_points || [],
          variant_group: (archivedRec && archivedRec.variant_group) || rec.variant_group || '',
          score: rec.score !== undefined ? rec.score : null,
          comprehension_rating: selectedRating,
          comprehension_label: label,
          explanation_detail_level: rec.explanation_detail_level || '',
          analogy_theme: rec.analogy_theme || '',
          archived: true,
          archived_at: new Date().toISOString(),
        });
        flushChannel1().catch(function () {});

        isArchived = true;
        card.classList.add('archived');
        rateBtns.forEach(function (b) { b.disabled = true; });
        archiveBtn.textContent = '✓ 已封存并 POST 到 Google Form';
        if (statusEl) {
          statusEl.style.color = 'var(--success)';
          statusEl.textContent = '✓ 已封存（听懂评分 ' + selectedRating + '/5 分），下次同类题将自动参考此量表';
        }
        appState.reviewPendingSubjCount = Math.max(0, appState.reviewPendingSubjCount - 1);
        updateReviewModalFooter();
        if (appState.session) window.AdaptiveDashboard.render(appState.session.sid);
        if (typeof onArchived === 'function') {
          onArchived(index);
        }
      });
    }

    renderStep(0, { triggerSpeech: false });
    return card;
  }

  function renderWrongRedoCard(item, index, total) {
    const q = item.question;
    const card = document.createElement('div');
    card.className = 'review-wrong-card';

    const hdr = document.createElement('div');
    hdr.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px;';
    hdr.innerHTML =
      '<strong>🔥 高频错题 ' + (index + 1) + ' / ' + total + ' · ' + escapeHtml(q.question_id || '') + '</strong>' +
      '<span class="pill" style="background:#ffedd5;color:#9a3412;border-color:#fdba74;">' + escapeHtml(item.reason) + '</span>';
    card.appendChild(hdr);

    const qMount = document.createElement('div');
    card.appendChild(qMount);

    const adaptedQ = Object.assign({}, q, { type: q.std_type });
    const widget = window.QuestionTypes.render(adaptedQ, qMount, {
      session: appState.session,
      roundId: appState.currentRoundId,
      mockMode: appState.mockMode,
    });

    const actionRow = document.createElement('div');
    actionRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:12px;flex-wrap:wrap;';

    const msgEl = document.createElement('div');
    msgEl.style.cssText = 'font-size:13px;font-weight:700;flex:1;';

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'btn-primary btn-sm';
    submitBtn.textContent = '提交巩固重做';

    let passed = false;
    submitBtn.addEventListener('click', async function () {
      if (passed) return;
      const userAns = widget ? widget.getAnswer() : {};
      const res = window.QuestionTypes.grade(adaptedQ, userAns);
      if (res.isCorrect) {
        passed = true;
        card.classList.add('passed');
        submitBtn.disabled = true;
        submitBtn.textContent = '✓ 巩固通过';
        msgEl.style.color = 'var(--success)';
        msgEl.innerHTML = '✓ 太棒了！高频错题巩固通过！' +
          (q.explanation ? '<div style="font-weight:400;color:var(--text);margin-top:4px;">解析：' + escapeHtml(q.explanation) + '</div>' : '');

        const primaryKp = (Array.isArray(q.knowledge_points) && q.knowledge_points[0]) || '综合知识点';
        await window.AdaptiveDB.saveAttempt({
          attempt_uid: 'CONSOL_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
          round_id: appState.currentRoundId || 'CONSOL',
          question_id: q.question_id,
          subject: q.subject || '',
          std_type: q.std_type,
          primary_kp: primaryKp,
          status: 'GRADED',
          isCorrect: true,
          score: 100,
          skipped_or_retried: true,
          ts: Date.now(),
        });
        await enqueueChannel1Event('wrong_question_consolidation', {
          question_id: q.question_id,
          primary_kp: primaryKp,
          wrong_count_before: item.wrongCount,
          passed: true,
          ts: Date.now(),
        });
        flushChannel1().catch(function () {});

        appState.reviewPassedWrongCount++;
        updateReviewModalFooter();
      } else {
        msgEl.style.color = 'var(--danger)';
        msgEl.innerHTML = '✗ 还没做对，先看看提示再试一次！' +
          (q.explanation ? '<div style="font-weight:400;color:var(--text);margin-top:4px;">💡 解析提示：' + escapeHtml(q.explanation) + '</div>' : '');
      }
    });

    actionRow.appendChild(msgEl);
    actionRow.appendChild(submitBtn);
    card.appendChild(actionRow);
    return card;
  }

  function closePostGameReviewModal() {
    if (typeof appState.stopActiveReviewTts === 'function') {
      appState.stopActiveReviewTts();
    } else if (window.AdaptiveTTS) {
      window.AdaptiveTTS.stop();
    }
    const modal = document.getElementById('post-game-review-modal');
    if (modal) modal.classList.add('hidden');
    appState.reviewModalOpen = false;
  }

  async function openPostGameReviewModal(options) {
    const opts = options || {};
    const modal = document.getElementById('post-game-review-modal');
    if (!modal || !window.SubjectiveFeedback) {
      if (typeof opts.onComplete === 'function') await opts.onComplete();
      return false;
    }

    const allSubj = await window.AdaptiveDB.getSubjectiveRecords();
    const unarchivedSubj = window.SubjectiveFeedback.getUnarchivedDoneSubjective(allSubj);

    let highFreqWrongs = [];
    if (opts.includeWrong !== false) {
      try {
        const subject = (document.getElementById('filter-subject') && document.getElementById('filter-subject').value) || 'ALL';
        const grade = (document.getElementById('filter-grade') && document.getElementById('filter-grade').value) || 'ALL';
        const pool = await window.BankLoader.loadShardsByFilter({ subject: subject, grade: grade });
        const allAttempts = await window.AdaptiveDB.getAttempts(500);
        highFreqWrongs = window.SubjectiveFeedback.pickHighFrequencyWrongQuestions(allAttempts, pool, { maxCount: 2 });
      } catch (_) {
        highFreqWrongs = [];
      }
    }

    if (unarchivedSubj.length === 0 && highFreqWrongs.length === 0) {
      if (typeof opts.onComplete === 'function') await opts.onComplete();
      return false;
    }

    appState.reviewModalOpen = true;
    try {
      appState.reviewModalOnComplete = typeof opts.onComplete === 'function' ? opts.onComplete : null;
      appState.reviewModalContinueLabel = opts.continueLabel || '✅ 巩固完成，开启下一轮刷题 →';
      appState.reviewTotalSubjCount = unarchivedSubj.length;
      appState.reviewPendingSubjCount = unarchivedSubj.length;
      appState.reviewTotalWrongCount = highFreqWrongs.length;
      appState.reviewPassedWrongCount = 0;

    const subtitleEl = document.getElementById('review-modal-subtitle');
    if (subtitleEl) {
      const parts = [];
      if (unarchivedSubj.length > 0) parts.push(unarchivedSubj.length + ' 道主观题 AI 批改已完成（请一步步看完讲解并打 1~5 分封存）');
      if (highFreqWrongs.length > 0) parts.push(highFreqWrongs.length + ' 道高频错题待重做巩固');
      subtitleEl.textContent = parts.join(' · ');
    }

    const subjSection = document.getElementById('review-subjective-section');
    const subjList = document.getElementById('review-subjective-list');
    if (subjSection && subjList) {
      subjList.innerHTML = '';
      if (unarchivedSubj.length > 0) {
        const questionById = {};
        try {
          const allBankQuestions = await window.BankLoader.loadShardsByFilter({ subject: 'ALL', grade: 'ALL' });
          allBankQuestions.forEach(function (q) {
            if (q && q.question_id) questionById[q.question_id] = q;
          });
        } catch (_) {}
        subjSection.classList.remove('hidden');

        // One-by-one presentation so students focus on 1 question at a time without scroll anxiety
        const totalSubj = unarchivedSubj.length;
        const archivedFlags = new Array(totalSubj).fill(false);
        const cardCache = new Array(totalSubj).fill(null);
        let currentSubjIdx = 0;

        function stopActiveCardTts() {
          const curCard = cardCache[currentSubjIdx];
          if (curCard && typeof curCard._stopTts === 'function') {
            curCard._stopTts();
          } else if (window.AdaptiveTTS) {
            window.AdaptiveTTS.stop();
          }
        }
        appState.stopActiveReviewTts = function () {
          cardCache.forEach(function (c) {
            if (c && typeof c._disposeTts === 'function') c._disposeTts();
          });
          if (window.AdaptiveTTS) window.AdaptiveTTS.stop();
        };

        const pagerBar = document.createElement('div');
        pagerBar.className = 'review-subj-pager';
        pagerBar.innerHTML =
          '<div class="review-subj-pager-top">' +
            '<span class="review-subj-pager-label"></span>' +
            '<div class="review-subj-pager-btns">' +
              '<button type="button" class="btn-secondary btn-sm review-subj-prev-btn">← 上一题</button>' +
              '<button type="button" class="btn-secondary btn-sm review-subj-next-btn">下一题 →</button>' +
            '</div>' +
          '</div>' +
          '<div class="review-subj-progress-track"><div class="review-subj-progress-fill"></div></div>';

        const doneBanner = document.createElement('div');
        doneBanner.className = 'review-subj-done-banner hidden';
        doneBanner.textContent = '🎉 太棒了！全部主观题批改讲解都已看完并封存，可以点击下方按钮继续啦！';

        const singleSlot = document.createElement('div');
        singleSlot.className = 'review-subj-single-slot';

        subjList.appendChild(pagerBar);
        subjList.appendChild(doneBanner);
        subjList.appendChild(singleSlot);

        const pagerLabel = pagerBar.querySelector('.review-subj-pager-label');
        const prevQBtn = pagerBar.querySelector('.review-subj-prev-btn');
        const nextQBtn = pagerBar.querySelector('.review-subj-next-btn');
        const progressFill = pagerBar.querySelector('.review-subj-progress-fill');

        function scrollModalTop() {
          const modalBody = modal.querySelector('.review-modal-card') || modal;
          if (modalBody && typeof modalBody.scrollTo === 'function') {
            modalBody.scrollTo({ top: 0, behavior: 'smooth' });
          } else if (modalBody) {
            modalBody.scrollTop = 0;
          }
          modal.scrollTop = 0;
        }

        function showSubjectiveIndex(idx) {
          stopActiveCardTts();
          currentSubjIdx = Math.max(0, Math.min(totalSubj - 1, idx));
          if (!cardCache[currentSubjIdx]) {
            const rec = unarchivedSubj[currentSubjIdx];
            const fullQ = rec && rec.question_id ? questionById[rec.question_id] : null;
            cardCache[currentSubjIdx] = renderSubjectiveReviewCard(rec, currentSubjIdx, totalSubj, fullQ, function (doneIdx) {
              archivedFlags[doneIdx] = true;
              const doneCount = archivedFlags.filter(Boolean).length;
              if (progressFill) {
                progressFill.style.width = Math.round((doneCount / totalSubj) * 100) + '%';
              }
              if (doneCount >= totalSubj) {
                doneBanner.classList.remove('hidden');
                return;
              }
              // Find next unarchived question and auto-advance smoothly
              let nextUnarchived = -1;
              for (let i = doneIdx + 1; i < totalSubj; i++) {
                if (!archivedFlags[i]) { nextUnarchived = i; break; }
              }
              if (nextUnarchived === -1) {
                for (let i = 0; i < doneIdx; i++) {
                  if (!archivedFlags[i]) { nextUnarchived = i; break; }
                }
              }
              if (nextUnarchived !== -1) {
                setTimeout(function () {
                  if (appState.reviewModalOpen) {
                    showSubjectiveIndex(nextUnarchived);
                    scrollModalTop();
                  }
                }, 650);
              }
            });
          }

          singleSlot.innerHTML = '';
          singleSlot.appendChild(cardCache[currentSubjIdx]);

          if (!modal.classList.contains('hidden')) {
            const activeCard = cardCache[currentSubjIdx];
            if (activeCard && typeof activeCard._onCardShown === 'function') {
              activeCard._onCardShown();
            }
          }

          const doneCount = archivedFlags.filter(Boolean).length;
          if (pagerLabel) {
            pagerLabel.textContent = '逐题查看：第 ' + (currentSubjIdx + 1) + ' / ' + totalSubj + ' 题（已封存 ' + doneCount + ' 题）';
          }
          if (progressFill) {
            progressFill.style.width = Math.round((doneCount / totalSubj) * 100) + '%';
          }
          if (prevQBtn) prevQBtn.disabled = currentSubjIdx <= 0;
          if (nextQBtn) nextQBtn.disabled = currentSubjIdx >= totalSubj - 1;
          if (totalSubj <= 1) {
            pagerBar.querySelector('.review-subj-pager-btns').classList.add('hidden');
          }
        }

        if (prevQBtn) {
          prevQBtn.addEventListener('click', function () {
            if (currentSubjIdx > 0) {
              showSubjectiveIndex(currentSubjIdx - 1);
              scrollModalTop();
            }
          });
        }
        if (nextQBtn) {
          nextQBtn.addEventListener('click', function () {
            if (currentSubjIdx < totalSubj - 1) {
              showSubjectiveIndex(currentSubjIdx + 1);
              scrollModalTop();
            }
          });
        }

        showSubjectiveIndex(0);
      } else {
        subjSection.classList.add('hidden');
      }
    }

    const wrongSection = document.getElementById('review-wrong-section');
    const wrongList = document.getElementById('review-wrong-list');
    if (wrongSection && wrongList) {
      wrongList.innerHTML = '';
      if (highFreqWrongs.length > 0) {
        wrongSection.classList.remove('hidden');
        highFreqWrongs.forEach(function (item, idx) {
          wrongList.appendChild(renderWrongRedoCard(item, idx, highFreqWrongs.length));
        });
      } else {
        wrongSection.classList.add('hidden');
      }
    }

      updateReviewModalFooter();
      modal.classList.remove('hidden');
      const firstSlotCard = modal.querySelector('.review-subj-single-slot .review-subj-card');
      if (firstSlotCard && typeof firstSlotCard._onCardShown === 'function') {
        firstSlotCard._onCardShown();
      }
      return true;
    } catch (err) {
      appState.reviewModalOpen = false;
      logDiag('打开主观题讲解弹窗异常：' + ((err && err.message) || err));
      return false;
    }
  }

  async function proceedFromGameToNextRound() {
    if (appState.finishingGame) return;
    appState.finishingGame = true;
    appState.favoritePromptOpen = false;
    const favModal = document.getElementById('game-favorite-modal');
    if (favModal) favModal.classList.add('hidden');
    try {
      if (appState.gameAutoFinishTimer) {
        clearTimeout(appState.gameAutoFinishTimer);
        appState.gameAutoFinishTimer = null;
      }
      const finBtn = document.getElementById('finish-game-next-btn');
      if (finBtn) {
        finBtn.disabled = true;
        finBtn.textContent = '⏳ 正在同步 AI 主观题批改结果…';
      }

      await persistActiveGameSessionOnce();
      document.getElementById('game-iframe').src = 'about:blank';

      // Channel 3: 1 low-frequency read BEFORE opening post-game consolidation modal (bounded 3.5s timeout so slow network never blocks UI)
      if (!appState.simulatedOffline && navigator.onLine && appState.session) {
        appState.metrics.gasReadsCount++;
        try {
          await Promise.race([
            window.AdaptiveGamesHub.syncSubjectiveScoresLowFreq(appState.session.sid, {
              mockMode: appState.mockMode,
            }),
            new Promise(function (resolve) { setTimeout(resolve, 3500); }),
          ]);
        } catch (_) {}
        updateStatusPills();
        if (appState.session) window.AdaptiveDashboard.render(appState.session.sid);
      } else if (appState.session) {
        window.AdaptiveDashboard.render(appState.session.sid);
      }

      if (finBtn) {
        finBtn.disabled = false;
        finBtn.textContent = '结束游戏 · 同步得分并开启下一轮刷题 →';
      }

      // Open post-game modal if there are newly DONE unarchived subjective explanations or high-frequency wrong questions
      const opened = await openPostGameReviewModal({
        includeWrong: true,
        continueLabel: '✅ 巩固完成，开启下一轮刷题 →',
        onComplete: async function () {
          await startNewRound();
        },
      });
      if (!opened) {
        // openPostGameReviewModal already called onComplete() -> startNewRound()
      }
    } catch (err) {
      logDiag('退出小游戏时发生异常，已自动返回主界面：' + ((err && err.message) || err));
      showOnlyScreen('app-shell');
      const finBtn = document.getElementById('finish-game-next-btn');
      if (finBtn) {
        finBtn.disabled = false;
        finBtn.textContent = '结束游戏 · 同步得分并开启下一轮刷题 →';
      }
    } finally {
      appState.finishingGame = false;
    }
  }

  async function finishMiniGameAndPrepareNext() {
    await openPostGameFavoritePrompt();
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === tabName);
    });
    ['quiz', 'dashboard'].forEach(function (name) {
      const el = document.getElementById('tab-' + name);
      if (el) el.classList.toggle('hidden', name !== tabName);
    });
    if (tabName === 'dashboard' && appState.session) {
      window.AdaptiveDashboard.render(appState.session.sid);
    }
  }

  async function confirmAndLogout() {
    const label = (appState.session && (appState.session.studentID || appState.session.sid)) || '当前账号';
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      const ok = window.confirm('是否退出当前账号（' + label + '）？');
      if (!ok) return;
    }
    if (typeof appState.stopActiveReviewTts === 'function') {
      appState.stopActiveReviewTts();
    } else if (window.AdaptiveTTS) {
      window.AdaptiveTTS.stop();
    }
    if (appState.timerId) clearInterval(appState.timerId);
    if (typeof clearCheckpoint === 'function') clearCheckpoint();
    await window.AuthGate.logout();
    appState.session = null;
    showOnlyScreen('auth-screen');
  }

  function setHydrationBanner(mode, text) {
    const el = document.getElementById('cloud-hydration-banner');
    if (!el) return;
    if (!mode || mode === 'hidden') {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.classList.remove('hidden');
    el.textContent = text || '';
    if (mode === 'loading') {
      el.style.borderLeftColor = '#2563eb';
      el.style.background = '#eff6ff';
      el.style.color = '#1e3a8a';
    } else if (mode === 'ok') {
      el.style.borderLeftColor = '#16a34a';
      el.style.background = '#f0fdf4';
      el.style.color = '#166534';
    } else {
      el.style.borderLeftColor = '#d97706';
      el.style.background = '#fffbeb';
      el.style.color = '#92400e';
    }
  }

  async function runCloudHistorySync(sid) {
    if (!sid || appState.simulatedOffline || !navigator.onLine || appState.mockMode) return null;
    if (appState.cloudHydrating) return null;
    appState.cloudHydrating = true;
    appState.metrics.gasReadsCount++;
    const syncBtn = document.getElementById('sync-cloud-now-btn');
    if (syncBtn) {
      syncBtn.disabled = true;
      syncBtn.textContent = '同步中...';
    }
    setHydrationBanner('loading', '🔄 正在从云端同步历史刷题与评估数据（约需 15–35 秒，请勿刷新页面）...');
    updateStatusPills();
    await refreshTopbarSubjectiveReviewButton({ syncing: true });
    try {
      const cachedRows =
        window.AuthGate && typeof window.AuthGate.consumeCachedCloudRows === 'function'
          ? window.AuthGate.consumeCachedCloudRows(120000)
          : null;
      let syncRes = null;
      if (cachedRows && window.AdaptiveDB && typeof window.AdaptiveDB.hydrateFromCloudSheetRows === 'function') {
        const hydrated = await window.AdaptiveDB.hydrateFromCloudSheetRows(sid, cachedRows);
        syncRes = {
          ok: true,
          source: 'live_sheet',
          mergedCount: hydrated.doneMerged,
          attemptsAdded: hydrated.attemptsAdded,
          roundsSynced: hydrated.roundsSynced,
          gamesAdded: hydrated.gamesAdded,
          newlyGraded: hydrated.newlyGraded || [],
          updated: hydrated.updated || [],
        };
      } else {
        syncRes = await window.AdaptiveGamesHub.syncSubjectiveScoresLowFreq(sid, {
          mockMode: appState.mockMode,
        });
      }
      if (syncRes && syncRes.ok && syncRes.source === 'live_sheet') {
        appState.lastSyncTs = Date.now();
        appState.cloudStatus = 'online';
        const addedMsg =
          '已从云端同步：' +
          (syncRes.attemptsAdded || 0) + ' 题 · ' +
          (syncRes.roundsSynced || 0) + ' 轮 · ' +
          (syncRes.gamesAdded || 0) + ' 局游戏 · ' +
          (syncRes.mergedCount || 0) + ' 条批改';
        logDiag(addedMsg);
        setHydrationBanner('ok', '✅ ' + addedMsg);
        setTimeout(function () {
          if (!appState.cloudHydrating) setHydrationBanner('hidden');
        }, 6000);
      } else {
        setHydrationBanner('warn', '⚠️ 云端拉取超时或暂时不可达，请点击右上角「☁️ 同步云端」重试');
      }
      await window.AdaptiveDashboard.render(sid);
      await previewDynamicRoundInfo();
      await maybeAutoOpenSubjectiveReviewModal();
      return syncRes;
    } catch (e) {
      setHydrationBanner('warn', '⚠️ 云端同步发生异常，请点击右上角「☁️ 同步云端」重试');
      return null;
    } finally {
      appState.cloudHydrating = false;
      if (syncBtn) {
        syncBtn.disabled = false;
        syncBtn.textContent = '☁️ 同步云端';
      }
      updateStatusPills();
      await refreshTopbarSubjectiveReviewButton({ syncing: false });
    }
  }

  async function enterApp(session) {
    appState.session = session;
    showOnlyScreen('app-shell');
    const badgeEl = document.getElementById('user-badge');
    if (badgeEl) {
      badgeEl.textContent = session.sid || 'USER01';
      badgeEl.title = '点击退出当前账号';
    }

    // Isolate local learning cache when switching accounts on the same device
    if (window.AdaptiveDB && typeof window.AdaptiveDB.getMeta === 'function') {
      const lastSid = await window.AdaptiveDB.getMeta('last_active_sid', '');
      if (lastSid && lastSid !== session.sid && typeof window.AdaptiveDB.clearUserLearningData === 'function') {
        await window.AdaptiveDB.clearUserLearningData();
      }
      await window.AdaptiveDB.setMeta('last_active_sid', session.sid);
    }

    window.AdaptiveQuestionTypes.registerAll();
    appState.manifest = await window.BankLoader.loadManifest();
    populateSelectors(appState.manifest);

    appState.gamesCatalog = await window.AdaptiveGamesHub.loadCatalog();

    // Channel 3: 1 low-frequency read on student login — hydrates cross-device history & DONE grades
    if (!appState.simulatedOffline && navigator.onLine && !appState.mockMode) {
      runCloudHistorySync(session.sid);
    }

    await window.AdaptiveDashboard.render(session.sid);
    await previewDynamicRoundInfo();
    updateStatusPills();
    await refreshTopbarSubjectiveReviewButton({ syncing: appState.cloudHydrating });
    probeCloudConnection();
    const resumed = await tryResumeCheckpoint();
    if (!resumed) {
      await maybeAutoOpenSubjectiveReviewModal();
    }
  }

  function bindEvents() {
    document.getElementById('auth-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      const inputEl = document.getElementById('passkey-input');
      const submitBtn = document.querySelector('#auth-form button[type="submit"]');
      const val = inputEl.value;
      const errEl = document.getElementById('auth-error');
      errEl.style.color = '';
      errEl.textContent = '⏳ 正在向云端验证口令，请稍候...';
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = '云端验证中...';
      }
      try {
        const res = await window.AuthGate.verifyPasskey(val, { mockMode: appState.mockMode });
        if (!res.ok) {
          errEl.textContent = res.error || '验证失败';
          return;
        }
        errEl.textContent = '';
        inputEl.value = '';
        await enterApp(res.session);
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = '验证并进入学习';
        }
      }
    });

    const userBadge = document.getElementById('user-badge');
    if (userBadge) {
      userBadge.addEventListener('click', confirmAndLogout);
    }

    const syncCloudBtn = document.getElementById('sync-cloud-now-btn');
    if (syncCloudBtn) {
      syncCloudBtn.addEventListener('click', function () {
        if (appState.session && appState.session.sid) {
          runCloudHistorySync(appState.session.sid);
        }
      });
    }

    const logoutBtn = document.getElementById('logout-btn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', confirmAndLogout);
    }

    document.querySelectorAll('.tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        switchTab(btn.getAttribute('data-tab'));
      });
    });

    document.getElementById('filter-grade').addEventListener('change', previewDynamicRoundInfo);
    document.getElementById('start-round-btn').addEventListener('click', startNewRound);
    document.getElementById('flush-now-btn').addEventListener('click', function () {
      flushChannel1();
    });
    document.getElementById('probe-cloud-btn').addEventListener('click', probeCloudConnection);
    document.getElementById('lobby-upload-btn').addEventListener('click', function () {
      flushChannel1();
    });

    // Fullscreen quiz controls
    document.getElementById('quiz-fs-toggle-btn').addEventListener('click', function () {
      toggleFullscreen(document.getElementById('fullscreen-quiz-overlay'));
    });
    document.getElementById('quiz-exit-btn').addEventListener('click', function () {
      if (appState.timerId) clearInterval(appState.timerId);
      clearCheckpoint();
      showOnlyScreen('app-shell');
      tryExitFullscreen();
      if (appState.session) window.AdaptiveDashboard.render(appState.session.sid);
      refreshTopbarSubjectiveReviewButton();
    });

    document.getElementById('submit-answer-btn').addEventListener('click', submitCurrentQuestion);
    document.getElementById('next-question-btn').addEventListener('click', function () {
      if (appState.currentIndex + 1 >= appState.roundQuestions.length) {
        finishRoundAndOpenGameGate();
      } else {
        appState.currentIndex++;
        saveCheckpoint('quiz', appState.currentIndex);
        renderCurrentQuestion();
      }
    });
    document.getElementById('show-hint-btn').addEventListener('click', function () {
      appState.hintClicks++;
      const q = appState.roundQuestions[appState.currentIndex];
      const fb = document.getElementById('q-feedback-box');
      fb.classList.remove('hidden', 'ok', 'err', 'guess', 'pending');
      fb.innerHTML = '<strong>💡 解析提示：</strong>' + escapeHtml((q && q.explanation) || '请认真读题后作答');
    });

    // Reward picker controls
    document.getElementById('reward-back-home-btn').addEventListener('click', function () {
      clearCheckpoint();
      showOnlyScreen('app-shell');
      tryExitFullscreen();
      switchTab('dashboard');
      refreshTopbarSubjectiveReviewButton();
    });
    document.getElementById('random-pick-game-btn').addEventListener('click', function () {
      if (appState.rewardCandidates.length > 0) {
        const pick = appState.rewardCandidates[Math.floor(Math.random() * appState.rewardCandidates.length)];
        launchMiniGameFullscreen(pick);
      }
    });

    // Fullscreen game controls
    document.getElementById('game-fs-toggle-btn').addEventListener('click', function () {
      toggleFullscreen(document.getElementById('fullscreen-game-overlay'));
    });
    document.getElementById('finish-game-next-btn').addEventListener('click', finishMiniGameAndPrepareNext);

    // Post-game 1-5 star rating survey modal controls
    document.querySelectorAll('#game-rating-stars .star-rating-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const stars = Number(btn.getAttribute('data-rating')) || 0;
        updateRatingModalSelection(stars);
      });
    });
    const ratingSubmitBtn = document.getElementById('game-rating-submit-btn');
    if (ratingSubmitBtn) {
      ratingSubmitBtn.addEventListener('click', async function () {
        const stars = appState.pendingGameRating;
        if (stars >= 1 && stars <= 5 && appState.activeGame && window.AdaptiveGamesHub) {
          const sid = appState.session ? appState.session.sid : 'USER01';
          const res = window.AdaptiveGamesHub.rateGame(sid, appState.activeGame.id, stars);
          await enqueueChannel1Event('game_rating', {
            round_id: appState.currentRoundId || '',
            game_id: appState.activeGame.id,
            game_title: appState.activeGame.title,
            rating: res.score,
            is_favorite: res.isFavorite,
            game_score: appState.activeGameScore || 0,
            ts: Date.now(),
          });
          flushChannel1().catch(function () {});
        }
        await proceedFromGameToNextRound();
      });
    }
    const favSkipBtn = document.getElementById('game-fav-skip-btn');
    if (favSkipBtn) {
      favSkipBtn.addEventListener('click', function () {
        proceedFromGameToNextRound();
      });
    }

    // Post-game consolidation & subjective step-by-step review modal controls
    const reviewContinueBtn = document.getElementById('post-game-review-continue-btn');
    if (reviewContinueBtn) {
      reviewContinueBtn.addEventListener('click', async function () {
        if (appState.reviewPendingSubjCount > 0) return;
        const cb = appState.reviewModalOnComplete;
        appState.reviewModalOnComplete = null;
        closePostGameReviewModal();
        if (typeof cb === 'function') {
          await cb();
        }
      });
    }

    const reviewCloseBtn = document.getElementById('review-modal-close-btn');
    if (reviewCloseBtn) {
      reviewCloseBtn.addEventListener('click', function () {
        appState.reviewModalOnComplete = null;
        closePostGameReviewModal();
        refreshTopbarSubjectiveReviewButton();
      });
    }

    const topbarSubjReviewBtn = document.getElementById('topbar-subj-review-btn');
    if (topbarSubjReviewBtn) {
      topbarSubjReviewBtn.addEventListener('click', async function () {
        let unreadCount = await refreshTopbarSubjectiveReviewButton({ syncing: appState.cloudHydrating });
        if (unreadCount === 0 && appState.session && appState.session.sid && !appState.cloudHydrating) {
          await runCloudHistorySync(appState.session.sid);
          unreadCount = await refreshTopbarSubjectiveReviewButton();
        }
        if (unreadCount > 0) {
          await openPostGameReviewModal({
            includeWrong: false,
            continueLabel: '✅ 批改讲解已看完，返回学习主页',
            onComplete: function () {
              refreshTopbarSubjectiveReviewButton();
              if (appState.session) window.AdaptiveDashboard.render(appState.session.sid);
            },
          });
        } else if (appState.cloudHydrating) {
          setHydrationBanner('loading', '🔄 正在从云端拉取最新 AI 主观题批改，请稍候...');
        } else {
          setHydrationBanner('ok', '📭 暂无未读的 AI 批改讲解（已同步最新云端数据）');
          setTimeout(function () {
            if (!appState.cloudHydrating) setHydrationBanner('hidden');
          }, 4000);
        }
      });
    }

    // Allow clicking "查看一步步讲解并打分" on Dashboard subjective cards
    const subjCardsContainer = document.getElementById('subjective-cards');
    if (subjCardsContainer) {
      subjCardsContainer.addEventListener('click', function (ev) {
        const btn = ev.target && ev.target.closest ? ev.target.closest('[data-open-subj-review]') : null;
        if (!btn) return;
        openPostGameReviewModal({
          includeWrong: false,
          continueLabel: '完成并返回评估总表',
          onComplete: function () {
            if (appState.session) window.AdaptiveDashboard.render(appState.session.sid);
          },
        });
      });
    }

    // Listen for live score & completion postMessages from embedded games
    window.addEventListener('message', function (ev) {
      const data = ev && ev.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'GAME_SCORE' && typeof data.score === 'number') {
        appState.activeGameScore = Math.max(appState.activeGameScore, Math.round(data.score));
        const pill = document.getElementById('active-game-score-pill');
        if (pill) pill.textContent = '当前得分: ' + appState.activeGameScore;
        if (!appState.gameFinalized && appState.activeGame) {
          saveCheckpoint('game');
        }
      } else if (data.type === 'GAME_COMPLETE') {
        if (typeof data.score === 'number') {
          appState.activeGameScore = Math.max(appState.activeGameScore, Math.round(data.score));
        }
        const pill = document.getElementById('active-game-score-pill');
        if (pill) pill.textContent = '通关得分: ' + appState.activeGameScore + ' ✓';
        const finBtn = document.getElementById('finish-game-next-btn');
        if (finBtn) finBtn.textContent = '🎉 已通关并保存！立即开启下一轮刷题 →';
        // Immediately persist game session so even a force-exit right now keeps the record
        persistActiveGameSessionOnce(data.score).then(function () {
          if (data.immediate) {
            finishMiniGameAndPrepareNext();
          } else if (!appState.gameAutoFinishTimer) {
            appState.gameAutoFinishTimer = setTimeout(function () {
              finishMiniGameAndPrepareNext();
            }, 2000);
          }
        });
      }
    });

    // Diagnostics drawer controls
    document.getElementById('toggle-diag-btn').addEventListener('click', function () {
      document.getElementById('diag-drawer').classList.toggle('hidden');
    });
    const offToggle = document.getElementById('diag-offline-toggle');
    offToggle.addEventListener('change', function () {
      appState.simulatedOffline = offToggle.checked;
      updateStatusPills();
      if (!appState.simulatedOffline) flushChannel1();
    });
    const mockToggle = document.getElementById('diag-mock-toggle');
    mockToggle.checked = appState.mockMode;
    mockToggle.addEventListener('change', function () {
      appState.mockMode = mockToggle.checked;
    });

    document.getElementById('diag-sim-done-btn').addEventListener('click', async function () {
      const pending = await window.AdaptiveDB.getSubjectiveRecords();
      const target = pending.find(function (r) { return r.status === 'PENDING'; });
      const row = {
        attempt_uid: target ? target.attempt_uid : 'SUBJ_SIM_' + Date.now(),
        question_id: target ? target.question_id : 'P04-G4U-CN-0078',
        subject: (target && target.subject) || '语文',
        variant_group: (target && target.variant_group) || 'sim_poem_theme',
        primary_kp: target ? target.primary_kp : '古诗主旨情感',
        stem: (target && target.stem) || '结合全诗内容，说说诗人在最后两句中表达了怎样的思想感情。',
        status: 'DONE',
        total_score: 86,
        rubric_scores: { '要点完整度': 34, '表达清晰度': 26, '规范与书写': 26 },
        comment: '画面意象抓得很准，情感方向正确，但还差一句把诗中景物和思乡之情连起来的过渡说明（Gemini 模拟批改回写）。',
        confidence: 0.95,
        explanation_detail_level: 'detailed',
        needs_more_detail: true,
        needs_new_analogy: true,
        analogy_theme: '拍照片配文字说明',
        step_by_step_explanation: [
          {
            step: 1,
            title: '先圈出诗句里的“景物关键词”',
            content: '读最后两句时，先找出诗人眼睛看到的画面（比如明月、孤舟、秋风等），这是情感的“起点”。',
            analogy: '就像你给家人发朋友圈照片，先要把拍到的风景亮出来，别人才知道你在哪儿。',
          },
          {
            step: 2,
            title: '把“景物”和“心里话”连起来',
            content: '找到景物后，用“看到……想到……”的句式，把眼前的景物和诗人思念家乡/亲人的心情搭一座桥。',
            analogy: '光发照片还不够，配上“看到月亮就想起家里的月饼”这句话，大家一下就懂你的心情了！',
          },
          {
            step: 3,
            title: '对照你的答案补齐最后一步',
            content: '你已经写出了“思念家乡”，下次在前面补上一句“诗人借眼前的明月寄托了……”，就能拿到满分！',
            analogy: '',
          },
        ],
      };
      appState.metrics.gasReadsCount++;
      await window.AdaptiveDB.mergeDoneSubjectiveGrades([row]);
      await window.AdaptiveDashboard.render(appState.session.sid);
      updateStatusPills();
      logDiag('已模拟通道 3 拉取并合并 1 条 DONE 主观题成绩（含一步步讲解），可在赛后弹窗或总表查看并打分封存');
      switchTab('dashboard');
    });

    const diagOpenReviewBtn = document.getElementById('diag-open-review-btn');
    if (diagOpenReviewBtn) {
      diagOpenReviewBtn.addEventListener('click', async function () {
        const opened = await openPostGameReviewModal({
          includeWrong: true,
          continueLabel: '完成并返回当前界面',
          onComplete: function () {
            if (appState.session) window.AdaptiveDashboard.render(appState.session.sid);
          },
        });
        if (!opened) {
          logDiag('当前暂无未封存的 DONE 主观题或高频错题，可先点击「模拟 Sheet 回写 DONE 主观题成绩」');
        }
      });
    }

    document.getElementById('diag-reset-btn').addEventListener('click', async function () {
      clearCheckpoint();
      if (window.AdaptiveGamesHub && typeof window.AdaptiveGamesHub.resetFavoriteState === 'function' && appState.session) {
        window.AdaptiveGamesHub.resetFavoriteState(appState.session.sid);
      }
      await window.AdaptiveDB.clearAllForReset();
      await window.AdaptiveDashboard.render(appState.session.sid);
      await previewDynamicRoundInfo();
      updateStatusPills();
      logDiag('已清空本地测试档案');
    });

    window.addEventListener('online', function () {
      updateStatusPills();
      flushChannel1();
    });
    window.addEventListener('offline', updateStatusPills);
    window.addEventListener('pagehide', function () {
      if (appState.activeGame && !appState.gameFinalized) {
        saveCheckpoint('game');
      }
      flushChannel1({ useBeacon: true });
    });

    setInterval(function () {
      flushChannel1();
    }, 60 * 1000);
  }

  async function init() {
    bindEvents();
    if (appState.mockMode) {
      document.getElementById('diag-drawer').classList.remove('hidden');
    }
    const existing = await window.AuthGate.restoreSession();
    if (existing && existing.authenticated) {
      await enterApp(existing);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
