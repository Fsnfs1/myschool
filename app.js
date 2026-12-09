/**
 * app.js
 * Main orchestrator for the Zero-Server Adaptive Quiz System:
 * - Single-input passkey login (persists per device)
 * - 10-question adaptive quiz + mini-game alternation state machine
 * - 3-channel sync enforcement (Channel 1 Google Form batch, Channel 2 rare Drive photo, Channel 3 low-freq Sheet read)
 * - Diagnostics & Mock mode for safe offline/E2E verification
 */
(function () {
  'use strict';

  const appState = {
    session: null,
    manifest: null,
    gamesCatalog: [],
    currentRoundId: null,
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
    activeGame: null,
    gameStartTs: 0,
    gameEndTs: 0,
    mockMode: new URLSearchParams(window.location.search).get('mock') === '1',
    simulatedOffline: false,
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

  function updateStatusPills() {
    const netPill = document.getElementById('net-pill');
    const isOffline = appState.simulatedOffline || !navigator.onLine;
    if (netPill) {
      netPill.textContent = isOffline ? '🔴 离线缓存中 (Dexie.js)' : '🟢 在线同步';
      netPill.className = 'pill ' + (isOffline ? 'offline' : 'online');
    }
    if (window.AdaptiveDB) {
      window.AdaptiveDB.getPendingOutbox().then(function (list) {
        const outEl = document.getElementById('outbox-pill');
        if (outEl) outEl.textContent = '待同步 ' + list.length + ' 笔';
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

    const res = await window.MathCoreApi.postFormEvents(pending, {
      classID: (appState.session && appState.session.classID) || '小学刷题系统',
      studentID: (appState.session && appState.session.studentID) || 'USER01',
      examId: appState.currentRoundId || 'R1',
      useBeacon: Boolean(opts.useBeacon),
      transportFn: transportFn,
    });

    if (res && res.ok) {
      await window.AdaptiveDB.markOutboxSent(res.syncedSeqs);
      appState.metrics.formBatchesSent += res.batchesSent || 1;
      logDiag('通道 1 (Google Form) 成功批量提交 ' + res.eventsSent + ' 笔（GAS 写调用 0 次）');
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

  async function startNewRound() {
    const subject = document.getElementById('filter-subject').value;
    const grade = document.getElementById('filter-grade').value;
    const pool = await window.BankLoader.loadShardsByFilter({ subject: subject, grade: grade });
    if (!pool || pool.length === 0) {
      alert('当前筛选条件下暂无题目，请切换年级或学科');
      return;
    }

    const sid = appState.session.sid;
    const plan = await window.AdaptiveRecommender.buildNextRound(sid, pool);
    appState.currentRoundId = 'R_' + Date.now();
    appState.roundQuestions = plan.questions;
    appState.roundReasons = plan.reasons;
    appState.roundAttempts = [];
    appState.currentIndex = 0;
    appState.rushedGuessQueue = [];

    const infoEl = document.getElementById('round-compose-info');
    if (infoEl) {
      infoEl.textContent =
        '本轮推题 ' + plan.roundSize + ' 题（能力 θ=' + Number(plan.thetaUsed).toFixed(2) +
        ' · L1热身 ' + plan.composition.warmup +
        ' + FSRS错题变体 ' + plan.composition.fsrsVariantPicked +
        ' + 能力匹配新题 ' + plan.composition.thetaMatchTarget +
        ' + 薄弱知识点 ' + plan.composition.lowestKpPicked + '）';
    }

    document.getElementById('round-complete-card').classList.add('hidden');
    document.getElementById('game-play-card').classList.add('hidden');
    document.getElementById('quiz-stage-card').classList.remove('hidden');

    if (appState.gameEndTs > 0) {
      const delayMs = Date.now() - appState.gameEndTs;
      await enqueueChannel1Event('game_to_next_round', {
        game_id: appState.activeGame ? appState.activeGame.id : '',
        next_round_launch_delay_ms: delayMs,
      });
      appState.gameEndTs = 0;
    }

    renderCurrentQuestion();
  }

  function renderCurrentQuestion() {
    if (appState.timerId) clearInterval(appState.timerId);
    const q = appState.roundQuestions[appState.currentIndex];
    const total = appState.roundQuestions.length;

    document.getElementById('q-progress-text').textContent = '第 ' + (appState.currentIndex + 1) + ' / ' + total + ' 题';
    document.getElementById('q-progress-fill').style.width = Math.round(((appState.currentIndex + 1) / total) * 100) + '%';
    document.getElementById('q-recommend-tag').textContent = appState.roundReasons[q.question_id] || '智能推题';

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
    // Adapter: QuestionTypes checks q.type, while our bank uses q.std_type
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
  }

  async function submitCurrentQuestion() {
    if (appState.currentEvaluated) return;
    const q = appState.roundQuestions[appState.currentIndex];
    const userAnswer = appState.currentWidget ? appState.currentWidget.getAnswer() : {};
    const adaptedQ = Object.assign({}, q, { type: q.std_type });
    const gradeResult = window.QuestionTypes.grade(adaptedQ, userAnswer);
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

    // Enqueue behavioral log to Channel 1 Outbox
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
    });

    if (evalOut.quadrant.isRushedGuess) {
      appState.rushedGuessQueue.push(q);
    }

    const fb = document.getElementById('q-feedback-box');
    fb.classList.remove('hidden', 'ok', 'err', 'guess', 'pending');
    if (gradeResult.status === 'PENDING') {
      fb.classList.add('pending');
      fb.innerHTML = '<strong>⏳ 已提交（AI 老师批改中）</strong><br>状态已记为 <code>PENDING</code>，将在本轮小游戏后自动同步批改得分。';
    } else if (evalOut.quadrant.isRushedGuess) {
      fb.classList.add('guess');
      fb.innerHTML =
        '<strong>⚠️ 检测到赶场瞎猜（用时 ' + evalOut.attempt.actual_seconds + 's）</strong><br>' +
        '本次不会扣减你的能力值 θ，但需要在本轮结束时看解析重答对才能解锁小游戏！<br>' +
        '<div style="margin-top:6px;"><strong>解析：</strong>' + escapeHtml(q.explanation || '请仔细审题') + '</div>';
    } else if (gradeResult.isCorrect) {
      fb.classList.add('ok');
      fb.innerHTML =
        '<strong>✓ 回答正确！</strong> 四象限判定：' + escapeHtml(evalOut.quadrant.label) +
        (gradeResult.geometryResult ? '<br>' + escapeHtml(gradeResult.geometryResult.reason) : '') +
        '<div style="margin-top:6px;"><strong>解析：</strong>' + escapeHtml(q.explanation || '') + '</div>';
    } else {
      fb.classList.add('err');
      fb.innerHTML =
        '<strong>✗ 暂未答对</strong>（正确答案：<code>' + escapeHtml((q.answer && q.answer.machine_key) || '见解析') + '</code>）' +
        (gradeResult.geometryResult ? '<br>' + escapeHtml(gradeResult.geometryResult.reason) : '') +
        '<div style="margin-top:6px;"><strong>解析：</strong>' + escapeHtml(q.explanation || '') + '</div>';
    }

    document.getElementById('submit-answer-btn').classList.add('hidden');
    const nextBtn = document.getElementById('next-question-btn');
    nextBtn.textContent = appState.currentIndex + 1 >= appState.roundQuestions.length ? '完成本轮并结算 →' : '下一题 →';
    nextBtn.classList.remove('hidden');
    updateStatusPills();
  }

  async function finishRoundAndOpenGameGate() {
    document.getElementById('quiz-stage-card').classList.add('hidden');
    const summary = await window.AdaptiveEvaluator.finalizeRound(
      appState.session.sid,
      appState.currentRoundId,
      appState.roundAttempts,
      {}
    );

    await enqueueChannel1Event('round_complete', summary);
    await flushChannel1();

    document.getElementById('round-summary-text').textContent =
      '共完成 ' + summary.total_questions + ' 题 · 客观正确率 ' + summary.accuracy + '% · 平均耗时比 ' + summary.avg_time_ratio +
      (summary.recommended_round_size === 5 ? ' · 已自动切换为 5 题轻节奏保护模式' : '');

    renderRushedGuessGate();
    renderRecommendedGames();
    document.getElementById('round-complete-card').classList.remove('hidden');
    window.AdaptiveDashboard.render(appState.session.sid);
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
      box.style.marginBottom = '12px';
      box.style.padding = '10px';
      box.style.background = '#fff';
      box.style.borderRadius = '10px';
      box.innerHTML =
        '<div><strong>错题重练 ' + (idx + 1) + '：</strong>' + escapeHtml(q.stem) + '</div>' +
        '<div style="font-size:13px;color:var(--muted);margin:4px 0;">解析提示：' + escapeHtml(q.explanation) + '</div>' +
        '<div style="display:flex;gap:8px;margin-top:6px;">' +
          '<input type="text" class="q-direct-input" style="margin:0;flex:1" placeholder="输入正确选项字母或答案（如 ' + escapeHtml((q.answer && q.answer.machine_key) || 'A') + '）" />' +
          '<button type="button" class="btn-primary btn-sm">核验解锁</button>' +
        '</div>';
      const inp = box.querySelector('input');
      const btn = box.querySelector('button');
      btn.addEventListener('click', function () {
        const adaptedQ = Object.assign({}, q, { type: q.std_type });
        const res = window.QuestionTypes.grade(adaptedQ, { value: inp.value });
        if (res.isCorrect) {
          appState.rushedGuessQueue = appState.rushedGuessQueue.filter(function (x) {
            return x.question_id !== q.question_id;
          });
          renderRushedGuessGate();
        } else {
          btn.textContent = '仍不对，再看看解析';
        }
      });
      listEl.appendChild(box);
    });
  }

  function renderGameCardsInto(containerEl, games) {
    if (!containerEl) return;
    containerEl.innerHTML = '';
    games.forEach(function (g) {
      const card = document.createElement('div');
      card.className = 'game-card';
      card.innerHTML =
        '<div>' +
          '<strong>' + escapeHtml(g.title) + '</strong>' +
          '<div style="font-size:12px;color:var(--muted);margin-top:4px;">' +
            escapeHtml(g.subject) + ' · ' + (g.tags || []).join(' / ') +
          '</div>' +
        '</div>' +
        '<button type="button" class="btn-primary btn-sm">开始游玩</button>';
      card.querySelector('button').addEventListener('click', function () {
        launchMiniGame(g);
      });
      containerEl.appendChild(card);
    });
  }

  async function renderRecommendedGames() {
    const subj = document.getElementById('filter-subject').value;
    const kps = await window.AdaptiveDB.getAllKpStates();
    const weakKps = kps.sort(function (a, b) { return a.pKnown - b.pKnown; }).slice(0, 3).map(function (k) { return k.kp; });
    const recs = window.AdaptiveGamesHub.pickRecommendedGames(appState.gamesCatalog, subj, weakKps);
    renderGameCardsInto(document.getElementById('recommended-games-grid'), recs.slice(0, 4));
  }

  function launchMiniGame(g) {
    appState.activeGame = g;
    appState.gameStartTs = Date.now();
    // Switch to quiz tab so overlay shows cleanly
    switchTab('quiz');
    document.getElementById('round-complete-card').classList.add('hidden');
    document.getElementById('game-play-card').classList.remove('hidden');
    document.getElementById('active-game-title').textContent = '🎮 ' + g.title + '（游览/通关中）';
    document.getElementById('game-iframe').src = g.path;
  }

  async function finishMiniGameAndPrepareNext() {
    appState.gameEndTs = Date.now();
    const durationMs = appState.gameEndTs - (appState.gameStartTs || appState.gameEndTs);
    document.getElementById('game-iframe').src = 'about:blank';
    document.getElementById('game-play-card').classList.add('hidden');

    await enqueueChannel1Event('game_session', {
      game_id: appState.activeGame ? appState.activeGame.id : '',
      game_duration_ms: durationMs,
    });
    await flushChannel1();

    // Channel 3: exact 1 low-frequency read on game exit
    if (!appState.simulatedOffline && navigator.onLine) {
      appState.metrics.gasReadsCount++;
      await window.AdaptiveGamesHub.syncSubjectiveScoresLowFreq(appState.session.sid, {
        mockMode: appState.mockMode,
      });
      updateStatusPills();
    }

    await window.AdaptiveDashboard.render(appState.session.sid);
    await startNewRound();
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === tabName);
    });
    ['quiz', 'dashboard', 'games'].forEach(function (name) {
      document.getElementById('tab-' + name).classList.toggle('hidden', name !== tabName);
    });
    if (tabName === 'dashboard' && appState.session) {
      window.AdaptiveDashboard.render(appState.session.sid);
    }
  }

  async function enterApp(session) {
    appState.session = session;
    document.getElementById('auth-screen').classList.add('hidden');
    document.getElementById('app-shell').classList.remove('hidden');
    document.getElementById('user-badge').textContent = session.sid || 'USER01';

    window.AdaptiveQuestionTypes.registerAll();
    appState.manifest = await window.BankLoader.loadManifest();
    populateSelectors(appState.manifest);

    appState.gamesCatalog = await window.AdaptiveGamesHub.loadCatalog();
    renderGameCardsInto(document.getElementById('full-games-grid'), appState.gamesCatalog);

    // Channel 3: 1 low-frequency read on student login
    if (!appState.simulatedOffline && navigator.onLine && !appState.mockMode) {
      appState.metrics.gasReadsCount++;
      await window.AdaptiveGamesHub.syncSubjectiveScoresLowFreq(session.sid, { mockMode: appState.mockMode });
    }

    await window.AdaptiveDashboard.render(session.sid);
    updateStatusPills();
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

    document.getElementById('start-round-btn').addEventListener('click', startNewRound);
    document.getElementById('flush-now-btn').addEventListener('click', function () {
      flushChannel1();
    });
    document.getElementById('submit-answer-btn').addEventListener('click', submitCurrentQuestion);
    document.getElementById('next-question-btn').addEventListener('click', function () {
      if (appState.currentIndex + 1 >= appState.roundQuestions.length) {
        finishRoundAndOpenGameGate();
      } else {
        appState.currentIndex++;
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

    document.getElementById('finish-game-next-btn').addEventListener('click', finishMiniGameAndPrepareNext);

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
      logDiag('已模拟通道 3 拉取并合并 1 条 DONE 主观题成绩（92分）并刷新看板');
      switchTab('dashboard');
    });

    document.getElementById('diag-reset-btn').addEventListener('click', async function () {
      await window.AdaptiveDB.clearAllForReset();
      await window.AdaptiveDashboard.render(appState.session.sid);
      updateStatusPills();
      logDiag('已清空本地测试档案');
    });

    // Online & pagehide auto-flush (Channel 1)
    window.addEventListener('online', function () {
      updateStatusPills();
      flushChannel1();
    });
    window.addEventListener('offline', updateStatusPills);
    window.addEventListener('pagehide', function () {
      flushChannel1({ useBeacon: true });
    });

    // Periodic 60s micro-batch flush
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
