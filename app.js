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
          return e.action === 'question_attempt' || e.action === 'round_complete';
        }).length;
        const gamePending = list.filter(function (e) {
          return e.action === 'game_session' || e.action === 'game_to_next_round';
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
    return String(str || '')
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
    timerEl.textContent = '用时 0s';
    appState.timerId = setInterval(function () {
      const sec = Math.floor((Date.now() - appState.questionStartTs) / 1000);
      timerEl.textContent = '用时 ' + sec + 's';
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

    await enqueueChannel1Event('question_attempt', {
      attempt_uid: evalOut.attempt.attempt_uid,
      question_id: q.question_id,
      std_type: q.std_type,
      primary_kp: evalOut.attempt.primary_kp,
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
    });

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
      fb.innerHTML =
        (hlHtml ? '<div style="margin-bottom:8px;padding-bottom:8px;border-bottom:1px dashed #cbd5e1;"><strong>⚡ 划线部分已当场机判：</strong>' + hlHtml + '</div>' : '') +
        '<strong>⏳ 已提交（文字部分由 AI 老师异步批改）</strong><br>状态已记为 <code>PENDING</code>，已按题号/空号分项记录，将在本轮小游戏后自动同步批改得分。';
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

    showOnlyScreen('fullscreen-game-overlay');
    document.getElementById('active-game-title').textContent = '🎮 ' + g.title;
    document.getElementById('active-game-score-pill').textContent = '当前得分: ' + appState.activeGameScore;
    const initSec = Math.max(0, Math.floor((Date.now() - appState.gameStartTs) / 1000));
    document.getElementById('active-game-timer-pill').textContent = '游玩 ' + initSec + 's';
    const finBtn = document.getElementById('finish-game-next-btn');
    if (finBtn) finBtn.textContent = '结束游戏 · 同步得分并开启下一轮刷题 →';
    document.getElementById('game-iframe').src = g.path + '?v=20261209m';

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

  async function finishMiniGameAndPrepareNext() {
    if (appState.finishingGame) return;
    appState.finishingGame = true;
    try {
      if (appState.gameAutoFinishTimer) {
        clearTimeout(appState.gameAutoFinishTimer);
        appState.gameAutoFinishTimer = null;
      }
      const finBtn = document.getElementById('finish-game-next-btn');
      if (finBtn) {
        finBtn.disabled = true;
        finBtn.textContent = '⏳ 正在保存得分并加载下一轮…';
      }

      await persistActiveGameSessionOnce();

      document.getElementById('game-iframe').src = 'about:blank';

      // Start next fullscreen quiz round IMMEDIATELY (never block UI on cloud network calls!)
      await startNewRound();

      if (finBtn) {
        finBtn.disabled = false;
        finBtn.textContent = '结束游戏 · 同步得分并开启下一轮刷题 →';
      }

      // Channel 3: 1 low-frequency read in background (non-blocking)
      if (!appState.simulatedOffline && navigator.onLine) {
        appState.metrics.gasReadsCount++;
        window.AdaptiveGamesHub.syncSubjectiveScoresLowFreq(appState.session.sid, {
          mockMode: appState.mockMode,
        }).then(function () {
          updateStatusPills();
          if (appState.session) window.AdaptiveDashboard.render(appState.session.sid);
        }).catch(function () {});
      } else if (appState.session) {
        window.AdaptiveDashboard.render(appState.session.sid);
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

  async function enterApp(session) {
    appState.session = session;
    showOnlyScreen('app-shell');
    document.getElementById('user-badge').textContent = session.sid || 'USER01';

    window.AdaptiveQuestionTypes.registerAll();
    appState.manifest = await window.BankLoader.loadManifest();
    populateSelectors(appState.manifest);

    appState.gamesCatalog = await window.AdaptiveGamesHub.loadCatalog();

    // Channel 3: 1 low-frequency read on student login (non-blocking so UI opens immediately)
    if (!appState.simulatedOffline && navigator.onLine && !appState.mockMode) {
      appState.metrics.gasReadsCount++;
      window.AdaptiveGamesHub.syncSubjectiveScoresLowFreq(session.sid, { mockMode: appState.mockMode })
        .then(function () {
          window.AdaptiveDashboard.render(session.sid);
          updateStatusPills();
        })
        .catch(function () {});
    }

    await window.AdaptiveDashboard.render(session.sid);
    await previewDynamicRoundInfo();
    updateStatusPills();
    probeCloudConnection();
    await tryResumeCheckpoint();
  }

  function bindEvents() {
    document.getElementById('auth-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      const val = document.getElementById('passkey-input').value;
      const errEl = document.getElementById('auth-error');
      errEl.textContent = '';
      const res = await window.AuthGate.verifyPasskey(val, { mockMode: appState.mockMode });
      if (!res.ok) {
        errEl.textContent = res.error || '验证失败';
        return;
      }
      await enterApp(res.session);
    });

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
        primary_kp: target ? target.primary_kp : '古诗主旨情感',
        status: 'DONE',
        total_score: 92,
        rubric_scores: { '要点完整度': 38, '表达清晰度': 28, '规范与书写': 26 },
        comment: '画面意象抓得很准，情感表达真挚（Gemini 模拟批改回写）。',
        confidence: 0.96,
      };
      appState.metrics.gasReadsCount++;
      await window.AdaptiveDB.mergeDoneSubjectiveGrades([row]);
      await window.AdaptiveDashboard.render(appState.session.sid);
      updateStatusPills();
      logDiag('已模拟通道 3 拉取并合并 1 条 DONE 主观题成绩（92分）并刷新总表');
      switchTab('dashboard');
    });

    document.getElementById('diag-reset-btn').addEventListener('click', async function () {
      clearCheckpoint();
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
