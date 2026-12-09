/**
 * plugins/evaluator.js
 * Three-time-scale multi-dimensional evaluation + Dynamic Round-Size Adaptation
 * + 8-Dimension (Explicit + Hidden) Comprehensive Assessment Profile:
 *   Explicit:
 *     1. 答题综合得分 (quizScore)
 *     2. 有效正确率 (accuracy)
 *     3. 小游戏表现得分 (gameScore)
 *   Hidden:
 *     4. 答题时间与流畅度 (fluency)
 *     5. 耐心指数 (patience)
 *     6. 专注与续航力 (stamina)
 *     7. 独立思考力 (independence)
 *     8. 错题纠偏与记忆保持 (retention)
 * Routing fields (variant_group, input_protocol, has_media_dependency, answer_complexity, source_file, grade)
 * are strictly excluded from all ability/mastery scoring formulas.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../core/db.js'));
  } else {
    root.AdaptiveEvaluator = factory(root.AdaptiveDB);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (DB) {
  'use strict';

  const DEFAULT_BKT = {
    pInit: 0.35,
    pTransit: 0.15,
    pSlip: 0.10,
    pGuess: 0.20,
  };

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function scoreToLetter(score) {
    if (score >= 90) return 'S';
    if (score >= 80) return 'A';
    if (score >= 70) return 'B';
    if (score >= 60) return 'C';
    return 'D';
  }

  function parseDifficultyLevel(diffStr) {
    const s = String(diffStr || '');
    if (s.indexOf('L1') >= 0) return 1;
    if (s.indexOf('L2') >= 0) return 2;
    if (s.indexOf('L3') >= 0) return 3;
    if (s.indexOf('L4') >= 0) return 4;
    return 2;
  }

  function parseDiscriminationWeight(discStr) {
    const s = String(discStr || '');
    if (s.indexOf('高') >= 0) return 1.35;
    if (s.indexOf('低') >= 0) return 0.70;
    return 1.0;
  }

  /**
   * Four-quadrant classification & anti-guessing filter.
   */
  function classifyQuadrant(params) {
    const isCorrect = params.isCorrect;
    const score = params.score;
    const actualSec = Number(params.actualSeconds || 0);
    const estSec = Math.max(1, Number(params.estSeconds || 45));
    const timeRatio = actualSec / estSec;

    if (params.status === 'PENDING' || isCorrect === null) {
      return {
        quadrant: 'pending_ai',
        label: 'AI 批改中',
        timeRatio: Number(timeRatio.toFixed(2)),
        isRushedGuess: false,
      };
    }

    const passed = isCorrect === true || (typeof score === 'number' && score >= 60);
    if (passed) {
      if (timeRatio <= 1.0) {
        return { quadrant: 'mastered', label: '已掌握（快且准）', timeRatio: Number(timeRatio.toFixed(2)), isRushedGuess: false };
      }
      if (timeRatio <= 1.5) {
        return { quadrant: 'steady', label: '稳健掌握', timeRatio: Number(timeRatio.toFixed(2)), isRushedGuess: false };
      }
      return { quadrant: 'slow_correct', label: '会但不熟（偏慢）', timeRatio: Number(timeRatio.toFixed(2)), isRushedGuess: false };
    }

    if (timeRatio < 0.3 || actualSec < 3.0) {
      return { quadrant: 'rushed_guess', label: '赶场瞎猜（免扣能力）', timeRatio: Number(timeRatio.toFixed(2)), isRushedGuess: true };
    }
    if (timeRatio > 1.5) {
      return { quadrant: 'stuck', label: '真卡关（需重点巩固）', timeRatio: Number(timeRatio.toFixed(2)), isRushedGuess: false };
    }
    return { quadrant: 'normal_wrong', label: '常规待巩固', timeRatio: Number(timeRatio.toFixed(2)), isRushedGuess: false };
  }

  function updateBkt(prevP, isCorrect, bktParams) {
    const p = bktParams || DEFAULT_BKT;
    const pL = typeof prevP === 'number' ? prevP : p.pInit;
    let pLGivenObs;
    if (isCorrect) {
      const num = pL * (1 - p.pSlip);
      const den = num + (1 - pL) * p.pGuess;
      pLGivenObs = den > 0 ? num / den : pL;
    } else {
      const num = pL * p.pSlip;
      const den = num + (1 - pL) * (1 - p.pGuess);
      pLGivenObs = den > 0 ? num / den : pL;
    }
    const nextP = pLGivenObs + (1 - pLGivenObs) * p.pTransit;
    return Math.max(0.05, Math.min(0.99, Number(nextP.toFixed(4))));
  }

  function updateTheta(currentTheta, q, isCorrect, isRushedGuess) {
    if (isRushedGuess || isCorrect === null) {
      return currentTheta;
    }
    const diff = parseDifficultyLevel(q.difficulty);
    const disc = parseDiscriminationWeight(q.discrimination);
    const z = disc * (currentTheta - diff);
    const pExpected = 1 / (1 + Math.exp(-z));
    const actual = isCorrect ? 1 : 0;
    const lr = 0.25 * disc;
    const nextTheta = currentTheta + lr * (actual - pExpected);
    return Math.max(1.0, Math.min(4.0, Number(nextTheta.toFixed(3))));
  }

  /**
   * Dynamic round-size adaptation (4..12 questions, never fixed at 10).
   * Adjusts by grade baseline, fatigue/rushed-guess protection, stuck protection,
   * flow streak expansion, and heavy subjective time-budget.
   */
  function computeDynamicRoundSize(params) {
    const p = params || {};
    const grade = String(p.grade || '');
    const st = p.studentState || {};
    const recentRounds = Array.isArray(p.recentRounds) ? p.recentRounds : [];
    const lastRound = recentRounds.length > 0 ? recentRounds[recentRounds.length - 1] : null;
    const pool = Array.isArray(p.pool) ? p.pool : [];

    // 1. Grade-appropriate baseline
    let size = 8;
    let reasons = [];
    if (grade.indexOf('一年级') >= 0 || grade.indexOf('二年级') >= 0) {
      size = 6;
      reasons.push('低年级专注基准 6 题');
    } else if (grade.indexOf('三年级') >= 0) {
      size = 7;
      reasons.push('中年级专注基准 7 题');
    } else {
      size = 8;
      reasons.push('高年级标准基准 8 题');
    }

    // 2. Fatigue / rushed-guess protection
    if ((st.fatigueConsecutiveCount || 0) >= 1 || (lastRound && (lastRound.is_fatigued || (lastRound.rushed_guess_count || 0) >= 2))) {
      size -= 2;
      reasons.push('检测到疲惫/急躁，减量 -2 护航');
    } else if (lastRound && lastRound.accuracy < 60 && (lastRound.avg_time_ratio || 1) > 1.4) {
      // 3. Stuck protection
      size -= 2;
      reasons.push('上轮难度偏高卡关，减量 -2 防挫败');
    } else if ((st.flowStreakCount || 0) >= 2) {
      // 4. Flow streak expansion
      size += 3;
      reasons.push('连续高专注连胜，扩容 +3 趁热打铁');
    } else if (lastRound && lastRound.accuracy >= 85 && (lastRound.avg_time_ratio || 1) <= 1.15 && (lastRound.patience_score || 80) >= 80) {
      size += 2;
      reasons.push('上轮心流表现优异，增量 +2');
    }

    // 5. Subjective / long-question time budget cap
    if (pool.length > 0) {
      const avgEst = pool.slice(0, 60).reduce(function (s, q) { return s + (q.est_seconds || 45); }, 0) / Math.min(60, pool.length);
      if (avgEst >= 95 && size > 6) {
        size = Math.max(5, size - 2);
        reasons.push('大题/作图耗时较长，按 6 分钟心流预算压减');
      }
    }

    size = clamp(Math.round(size), 4, 12);
    if (pool.length > 0 && pool.length < size) {
      size = pool.length;
    }

    return {
      roundSize: size,
      reason: reasons.join('；'),
    };
  }

  async function evaluateAttempt(sid, q, gradeResult, behavior) {
    const b = behavior || {};
    const primaryKp =
      Array.isArray(q.knowledge_points) && q.knowledge_points.length > 0
        ? q.knowledge_points[0]
        : '综合知识点';

    const quad = classifyQuadrant({
      isCorrect: gradeResult.isCorrect,
      score: gradeResult.score,
      status: gradeResult.status,
      actualSeconds: b.actualSeconds || 0,
      estSeconds: q.est_seconds || 45,
    });

    const studentState = await DB.getStudentState(sid);
    let kpRow = await DB.getKpState(primaryKp);
    if (!kpRow) {
      kpRow = { kp: primaryKp, subject: q.subject || '', pKnown: DEFAULT_BKT.pInit, attempts: 0, correctCount: 0, totalTimeRatio: 0 };
    }

    let nextTheta = studentState.theta;
    let nextPKnown = kpRow.pKnown;

    if (gradeResult.status !== 'PENDING' && gradeResult.isCorrect !== null) {
      if (!quad.isRushedGuess) {
        nextTheta = updateTheta(studentState.theta, q, gradeResult.isCorrect, false);
        nextPKnown = updateBkt(kpRow.pKnown, gradeResult.isCorrect);
      }
      kpRow.attempts = (kpRow.attempts || 0) + 1;
      if (gradeResult.isCorrect) kpRow.correctCount = (kpRow.correctCount || 0) + 1;
      kpRow.totalTimeRatio = Number(((kpRow.totalTimeRatio || 0) + quad.timeRatio).toFixed(2));
      kpRow.subject = kpRow.subject || q.subject || '';
      kpRow.pKnown = nextPKnown;
      await DB.saveKpState(kpRow);

      studentState.theta = nextTheta;
      studentState.totalAnswered = (studentState.totalAnswered || 0) + 1;
      if (gradeResult.isCorrect) {
        studentState.totalCorrect = (studentState.totalCorrect || 0) + 1;
      }
      await DB.saveStudentState(studentState);
    }

    const attemptRecord = {
      attempt_uid: 'ATT_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      round_id: b.roundId || 'R1',
      round_index: b.roundIndex || 1,
      question_id: q.question_id,
      subject: q.subject || '',
      std_type: q.std_type,
      primary_kp: primaryKp,
      difficulty: q.difficulty,
      est_seconds: q.est_seconds || 45,
      actual_seconds: Number((b.actualSeconds || 0).toFixed(2)),
      time_ratio: quad.timeRatio,
      quadrant: quad.quadrant,
      quadrant_label: quad.label,
      is_rushed_guess: quad.isRushedGuess,
      status: gradeResult.status,
      isCorrect: gradeResult.isCorrect,
      score: gradeResult.score,
      selected_distractor: gradeResult.selectedDistractor || null,
      change_count: b.changeCount || 0,
      hint_clicks: b.hintClicks || 0,
      undo_count: gradeResult.undoCount || b.undoCount || 0,
      skipped_or_retried: Boolean(b.retried),
      drive_file_id: gradeResult.drive_file_id || '',
      answer_text: gradeResult.answerText || gradeResult.coordText || '',
      structured_answers: gradeResult.structuredAnswers || null,
      theta_after: nextTheta,
      p_known_after: nextPKnown,
      ts: Date.now(),
    };

    await DB.saveAttempt(attemptRecord);
    if (gradeResult.status === 'PENDING') {
      await DB.savePendingSubjective({
        attempt_uid: attemptRecord.attempt_uid,
        question_id: q.question_id,
        subject: q.subject || '',
        variant_group: q.variant_group || '',
        knowledge_points: Array.isArray(q.knowledge_points) ? q.knowledge_points.slice() : [primaryKp],
        stem: q.stem,
        primary_kp: primaryKp,
        reference_answer:
          (q.llm_grading_bundle && q.llm_grading_bundle.reference_answer) || q.explanation || '',
        answer_text: attemptRecord.answer_text,
        structured_answers: attemptRecord.structured_answers,
        drive_file_id: attemptRecord.drive_file_id,
        status: 'PENDING',
        archived: false,
        ts: attemptRecord.ts,
      });
    }

    return {
      attempt: attemptRecord,
      quadrant: quad,
      theta: nextTheta,
      pKnown: nextPKnown,
    };
  }

  function computePatienceScore(attempts) {
    if (!attempts || attempts.length === 0) return 80;
    const total = attempts.length;
    const rushed = attempts.filter(function (a) { return a.is_rushed_guess; }).length;
    const nonRushedRate = 1 - rushed / total;
    // Reward thoughtful time on wrong items (not clicking blindly in < 4s)
    const wrongs = attempts.filter(function (a) { return a.isCorrect === false; });
    const thoughtfulWrongs = wrongs.filter(function (a) { return (a.actual_seconds || 0) >= 6; }).length;
    const wrongThoughtRate = wrongs.length > 0 ? thoughtfulWrongs / wrongs.length : 1;
    // Penalize excessive frantic option clicking (change_count >= 4)
    const frantic = attempts.filter(function (a) { return (a.change_count || 0) >= 4; }).length;
    const calmRate = 1 - frantic / total;
    return Math.round(clamp((nonRushedRate * 0.55 + wrongThoughtRate * 0.3 + calmRate * 0.15) * 100, 10, 100));
  }

  async function finalizeRound(sid, roundId, roundAttempts, meta) {
    const m = meta || {};
    const graded = roundAttempts.filter(function (a) {
      return a.status !== 'PENDING' && a.isCorrect !== null;
    });
    const correctCount = graded.filter(function (a) { return a.isCorrect; }).length;
    const accuracy = graded.length > 0 ? Number(((correctCount / graded.length) * 100).toFixed(1)) : 100;
    const quizScore = graded.length > 0
      ? Math.round(graded.reduce(function (s, a) { return s + (typeof a.score === 'number' ? a.score : (a.isCorrect ? 100 : 0)); }, 0) / graded.length)
      : 100;
    const avgTimeRatio = roundAttempts.length > 0
      ? Number((roundAttempts.reduce(function (s, a) { return s + (a.time_ratio || 1); }, 0) / roundAttempts.length).toFixed(2))
      : 1.0;
    const avgSeconds = roundAttempts.length > 0
      ? Number((roundAttempts.reduce(function (s, a) { return s + (a.actual_seconds || 0); }, 0) / roundAttempts.length).toFixed(1))
      : 0;
    const rushedGuessCount = roundAttempts.filter(function (a) { return a.is_rushed_guess; }).length;
    const patienceScore = computePatienceScore(roundAttempts);

    // Front-half vs back-half stamina & fatigue check
    let isFatigued = false;
    let staminaDrop = 0;
    if (roundAttempts.length >= 4) {
      const mid = Math.floor(roundAttempts.length / 2);
      const front = roundAttempts.slice(0, mid).filter(function (a) { return a.isCorrect !== null; });
      const back = roundAttempts.slice(mid).filter(function (a) { return a.isCorrect !== null; });
      if (front.length >= 2 && back.length >= 2) {
        const frontAcc = front.filter(function (a) { return a.isCorrect; }).length / front.length;
        const backAcc = back.filter(function (a) { return a.isCorrect; }).length / back.length;
        const frontTime = front.reduce(function (s, a) { return s + (a.actual_seconds || 0); }, 0) / front.length;
        const backTime = back.reduce(function (s, a) { return s + (a.actual_seconds || 0); }, 0) / back.length;
        staminaDrop = Number(((frontAcc - backAcc) * 100).toFixed(1));
        if (frontAcc - backAcc >= 0.15 && backTime < frontTime * 0.9) {
          isFatigued = true;
        }
      }
    }

    const st = await DB.getStudentState(sid);
    st.roundCount = (st.roundCount || 0) + 1;
    st.fatigueConsecutiveCount = (isFatigued || rushedGuessCount >= 2) ? (st.fatigueConsecutiveCount || 0) + 1 : 0;
    st.flowStreakCount = (!isFatigued && accuracy >= 85 && patienceScore >= 80) ? (st.flowStreakCount || 0) + 1 : 0;

    const roundRec = {
      round_id: roundId,
      total_questions: roundAttempts.length,
      graded_count: graded.length,
      correct_count: correctCount,
      quiz_score: quizScore,
      accuracy: accuracy,
      avg_seconds: avgSeconds,
      avg_time_ratio: avgTimeRatio,
      patience_score: patienceScore,
      rushed_guess_count: rushedGuessCount,
      stamina_drop: staminaDrop,
      is_fatigued: isFatigued,
      game_id: m.gameId || '',
      game_title: m.gameTitle || '',
      game_score: m.gameScore || 0,
      game_duration_ms: m.gameDurationMs || 0,
      next_round_launch_delay_ms: m.launchDelayMs || 0,
      ts: Date.now(),
    };

    const prevRounds = await DB.getRounds(10);
    const dyn = computeDynamicRoundSize({
      grade: m.grade || '',
      studentState: st,
      recentRounds: prevRounds.concat([roundRec]),
    });
    st.recommendedRoundSize = dyn.roundSize;
    st.roundSizeReason = dyn.reason;
    roundRec.recommended_next_size = dyn.roundSize;
    roundRec.round_size_reason = dyn.reason;

    await DB.saveStudentState(st);
    await DB.saveRoundSummary(roundRec);
    return roundRec;
  }

  /**
   * Computes the full 8-Dimension (Explicit + Hidden) Comprehensive Assessment Ledger.
   */
  async function computeComprehensiveProfile(sid) {
    const st = await DB.getStudentState(sid);
    const attempts = await DB.getAttempts(500);
    const rounds = await DB.getRounds(20);
    const kps = await DB.getAllKpStates();
    const games = await DB.getGameSessions(50);
    const fsrsCards = await DB.getAllFsrsCards();
    const subjRows = await DB.getSubjectiveRecords();

    const graded = attempts.filter(function (a) { return a.status !== 'PENDING' && a.isCorrect !== null; });
    const nonGuessGraded = graded.filter(function (a) { return !a.is_rushed_guess; });

    // 1. Explicit: Quiz Score (0-100)
    const quizScore = graded.length > 0
      ? Math.round(graded.reduce(function (s, a) { return s + (typeof a.score === 'number' ? a.score : (a.isCorrect ? 100 : 0)); }, 0) / graded.length)
      : 0;

    // 2. Explicit: Effective Accuracy (0-100)
    const rawAcc = graded.length > 0
      ? Math.round((graded.filter(function (a) { return a.isCorrect; }).length / graded.length) * 100)
      : 0;
    const effAcc = nonGuessGraded.length > 0
      ? Math.round((nonGuessGraded.filter(function (a) { return a.isCorrect; }).length / nonGuessGraded.length) * 100)
      : rawAcc;

    // 3. Explicit: Game Score (0-100 normalized + raw points)
    const totalGamePoints = games.reduce(function (s, g) { return s + (Number(g.score) || 0); }, 0);
    const avgGamePoints = games.length > 0 ? Math.round(totalGamePoints / games.length) : 0;
    const avgGameSec = games.length > 0
      ? Math.round(games.reduce(function (s, g) { return s + (Number(g.duration_ms) || 0); }, 0) / games.length / 1000)
      : 0;
    const gameScoreNorm = games.length > 0 ? clamp(Math.round(Math.min(100, 40 + avgGamePoints * 0.6)), 0, 100) : 0;

    // 4. Hidden: Time & Fluency (0-100)
    const avgTimeRatio = attempts.length > 0
      ? Number((attempts.reduce(function (s, a) { return s + (a.time_ratio || 1); }, 0) / attempts.length).toFixed(2))
      : 0;
    const avgSec = attempts.length > 0
      ? Number((attempts.reduce(function (s, a) { return s + (a.actual_seconds || 0); }, 0) / attempts.length).toFixed(1))
      : 0;
    const masteredCnt = attempts.filter(function (a) { return a.quadrant === 'mastered' || a.quadrant === 'steady'; }).length;
    const masteredRatio = attempts.length > 0 ? masteredCnt / attempts.length : 0;
    // Ideal timeRatio is around 0.6..1.1
    const ratioPenalty = avgTimeRatio === 0 ? 0 : (avgTimeRatio < 0.35 ? 30 : Math.max(0, (avgTimeRatio - 1.1) * 35));
    const fluencyScore = attempts.length > 0
      ? Math.round(clamp(masteredRatio * 65 + Math.max(0, 35 - ratioPenalty), 15, 100))
      : 0;

    // 5. Hidden: Patience Index (0-100)
    const rushedCount = attempts.filter(function (a) { return a.is_rushed_guess; }).length;
    const patienceScore = attempts.length > 0 ? computePatienceScore(attempts) : 0;

    // 6. Hidden: Stamina & Focus (0-100)
    const avgDrop = rounds.length > 0
      ? rounds.reduce(function (s, r) { return s + Math.max(0, Number(r.stamina_drop) || 0); }, 0) / rounds.length
      : 0;
    const launchDelays = games.map(function (g) { return Number(g.launch_delay_ms) || 0; }).filter(function (x) { return x > 0; });
    const avgLaunchSec = launchDelays.length > 0
      ? Number((launchDelays.reduce(function (s, x) { return s + x; }, 0) / launchDelays.length / 1000).toFixed(1))
      : 0;
    const staminaScore = rounds.length > 0
      ? Math.round(clamp(100 - avgDrop * 1.5 - Math.max(0, avgLaunchSec - 15) * 1.2, 20, 100))
      : (attempts.length > 0 ? 80 : 0);

    // 7. Hidden: Independent Thinking (0-100)
    const totalHints = attempts.reduce(function (s, a) { return s + (a.hint_clicks || 0); }, 0);
    const totalUndos = attempts.reduce(function (s, a) { return s + (a.undo_count || 0); }, 0);
    const hintRate = attempts.length > 0 ? totalHints / attempts.length : 0;
    const undoRate = attempts.length > 0 ? totalUndos / attempts.length : 0;
    const independenceScore = attempts.length > 0
      ? Math.round(clamp(100 - hintRate * 45 - Math.max(0, undoRate - 1) * 12, 20, 100))
      : 0;

    // 8. Hidden: Error Correction & Memory Retention (0-100)
    const reviewedGood = fsrsCards.filter(function (c) { return c.rating >= 3; }).length;
    const retentionScore = fsrsCards.length > 0
      ? Math.round(clamp((reviewedGood / fsrsCards.length) * 100, 15, 100))
      : (effAcc || 0);

    const dimensions = [
      {
        key: 'quizScore',
        name: '答题综合得分',
        category: '显性维度',
        score: quizScore,
        grade: scoreToLetter(quizScore),
        metricSummary: '均分 ' + quizScore + ' 分（有效作答 ' + graded.length + ' 题）',
        insight: quizScore >= 85 ? '基础扎实，解题得分稳定' : '建议结合错题解析强化核心步骤',
      },
      {
        key: 'accuracy',
        name: '有效正确率',
        category: '显性维度',
        score: effAcc,
        grade: scoreToLetter(effAcc),
        metricSummary: '有效 ' + effAcc + '% / 原始 ' + rawAcc + '%',
        insight: effAcc - rawAcc >= 5 ? '剔除赶场瞎猜后真实实力高于表面正确率' : '正确率真实反映当前掌握水平',
      },
      {
        key: 'gameScore',
        name: '小游戏表现得分',
        category: '显性维度',
        score: gameScoreNorm,
        grade: scoreToLetter(gameScoreNorm),
        metricSummary: '累计 ' + totalGamePoints + ' 分（' + games.length + ' 局，均局 ' + avgGameSec + 's）',
        insight: games.length > 0 ? '刷题后劳逸结合状态良好' : '完成一轮刷题即可解锁首场小游戏',
      },
      {
        key: 'fluency',
        name: '答题时间与流畅度',
        category: '隐藏维度',
        score: fluencyScore,
        grade: scoreToLetter(fluencyScore),
        metricSummary: '均耗时 ' + avgSec + 's · 耗时比 ' + avgTimeRatio + ' · 熟练占比 ' + Math.round(masteredRatio * 100) + '%',
        insight: avgTimeRatio > 1.5 ? '解题正确但偏慢，属于「会但不熟」，需练熟练度' : '节奏紧凑流畅，反应敏捷',
      },
      {
        key: 'patience',
        name: '耐心指数',
        category: '隐藏维度',
        score: patienceScore,
        grade: scoreToLetter(patienceScore),
        metricSummary: '赶场瞎猜 ' + rushedCount + ' 次（反瞎猜率 ' + (attempts.length ? Math.round((1 - rushedCount / attempts.length) * 100) : 100) + '%）',
        insight: rushedCount > 0 ? '遇到难题有急躁秒点倾向，系统已自动触发重答门禁与减量护航' : '审题沉稳，极少盲目乱点',
      },
      {
        key: 'stamina',
        name: '专注与续航力',
        category: '隐藏维度',
        score: staminaScore,
        grade: scoreToLetter(staminaScore),
        metricSummary: '后半段正确率衰减 ' + avgDrop.toFixed(1) + '% · 游戏后回归 ' + avgLaunchSec + 's',
        insight: avgDrop >= 15 ? '后半程注意力易下滑，动态题量引擎已自动缩减单轮题量' : '整轮专注度保持稳定，游戏后能快速收心',
      },
      {
        key: 'independence',
        name: '独立思考力',
        category: '隐藏维度',
        score: independenceScore,
        grade: scoreToLetter(independenceScore),
        metricSummary: '求助提示 ' + totalHints + ' 次 · 画板撤回 ' + totalUndos + ' 次',
        insight: hintRate > 0.3 ? '较依赖解析提示，建议先独立思考 15 秒再看提示' : '独立审题与自我纠错习惯优秀',
      },
      {
        key: 'retention',
        name: '错题纠偏与记忆保持',
        category: '隐藏维度',
        score: retentionScore,
        grade: scoreToLetter(retentionScore),
        metricSummary: 'FSRS 良好/掌握卡片 ' + reviewedGood + ' / ' + fsrsCards.length,
        insight: '系统正基于 FSRS 遗忘曲线自动安排同变体组变体题复测',
      },
    ];

    const compositeIndex = attempts.length > 0
      ? Math.round(
          quizScore * 0.20 +
          effAcc * 0.18 +
          gameScoreNorm * 0.08 +
          fluencyScore * 0.14 +
          patienceScore * 0.14 +
          staminaScore * 0.10 +
          independenceScore * 0.08 +
          retentionScore * 0.08
        )
      : 0;

    return {
      studentState: st,
      compositeIndex: compositeIndex,
      quizScore: quizScore,
      effAccuracy: effAcc,
      rawAccuracy: rawAcc,
      totalGamePoints: totalGamePoints,
      avgGamePoints: avgGamePoints,
      gameCount: games.length,
      dimensions: dimensions,
      kpDetails: kps.slice().sort(function (a, b) { return (a.pKnown || 0) - (b.pKnown || 0); }),
      rounds: rounds,
      games: games,
      attempts: attempts,
      subjectiveRecords: subjRows,
    };
  }

  return {
    classifyQuadrant: classifyQuadrant,
    updateBkt: updateBkt,
    updateTheta: updateTheta,
    computeDynamicRoundSize: computeDynamicRoundSize,
    computePatienceScore: computePatienceScore,
    evaluateAttempt: evaluateAttempt,
    finalizeRound: finalizeRound,
    computeComprehensiveProfile: computeComprehensiveProfile,
    parseDifficultyLevel: parseDifficultyLevel,
  };
});
