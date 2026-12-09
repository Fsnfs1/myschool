/**
 * plugins/evaluator.js
 * Three-time-scale multi-dimensional evaluation module:
 * - Immediate layer (per 10-question round):
 *   1. Primary KP BKT mastery P(L) using knowledge_points[0]
 *   2. Single ability ladder theta in [1.0, 4.0] via difficulty (L1-L4) & discrimination
 *   3. 4-Quadrant fluency & anti-rushed-guess filter
 *      (rushed_guess does NOT penalize theta or P(L), and triggers mandatory explain-retry gate)
 * - Routing fields (variant_group, input_protocol, has_media_dependency, answer_complexity, source_file, grade)
 *   are strictly excluded from all scoring formulas.
 * - Fatigue pacing detector: if 2 consecutive rounds show back-5 accuracy significantly lower than front-5
 *   with shorter time, switches next round size to 5 (5 + light game + 5).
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
   * Only uses objective correctness/score + actual_seconds + est_seconds.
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

    // Wrong answer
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
    // Anti-guessing protection: rushed guess MUST NOT lower ability theta
    if (isRushedGuess || isCorrect === null) {
      return currentTheta;
    }
    const diff = parseDifficultyLevel(q.difficulty); // 1..4
    const disc = parseDiscriminationWeight(q.discrimination);
    // Expected probability via 2PL-like logistic curve
    const z = disc * (currentTheta - diff);
    const pExpected = 1 / (1 + Math.exp(-z));
    const actual = isCorrect ? 1 : 0;
    const lr = 0.25 * disc;
    const nextTheta = currentTheta + lr * (actual - pExpected);
    return Math.max(1.0, Math.min(4.0, Number(nextTheta.toFixed(3))));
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
      kpRow = { kp: primaryKp, pKnown: DEFAULT_BKT.pInit, attempts: 0, correctCount: 0 };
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
      std_type: q.std_type,
      primary_kp: primaryKp,
      difficulty: q.difficulty,
      est_seconds: q.est_seconds || 45,
      actual_seconds: Number((b.actualSeconds || 0).toFixed(2)),
      time_ratio: quad.timeRatio,
      quadrant: quad.quadrant,
      quadrant_label: quad.quadrant_label || quad.label,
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
      theta_after: nextTheta,
      p_known_after: nextPKnown,
      ts: Date.now(),
    };

    await DB.saveAttempt(attemptRecord);
    if (gradeResult.status === 'PENDING') {
      await DB.savePendingSubjective({
        attempt_uid: attemptRecord.attempt_uid,
        question_id: q.question_id,
        stem: q.stem,
        primary_kp: primaryKp,
        answer_text: attemptRecord.answer_text,
        drive_file_id: attemptRecord.drive_file_id,
        status: 'PENDING',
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

  /**
   * Detect fatigue across front-half vs back-half of a 10-question round.
   * Updates studentState.recommendedRoundSize to 5 after 2 consecutive fatigued rounds.
   */
  async function finalizeRound(sid, roundId, roundAttempts, gameMeta) {
    const graded = roundAttempts.filter(function (a) {
      return a.status !== 'PENDING' && a.isCorrect !== null;
    });
    const correctCount = graded.filter(function (a) {
      return a.isCorrect;
    }).length;
    const accuracy = graded.length > 0 ? Number(((correctCount / graded.length) * 100).toFixed(1)) : 100;
    const avgTimeRatio = roundAttempts.length > 0
      ? Number((roundAttempts.reduce(function (s, a) { return s + (a.time_ratio || 1); }, 0) / roundAttempts.length).toFixed(2))
      : 1.0;

    let isFatigued = false;
    if (roundAttempts.length >= 8) {
      const mid = Math.floor(roundAttempts.length / 2);
      const front = roundAttempts.slice(0, mid).filter(function (a) { return a.isCorrect !== null; });
      const back = roundAttempts.slice(mid).filter(function (a) { return a.isCorrect !== null; });
      if (front.length >= 3 && back.length >= 3) {
        const frontAcc = front.filter(function (a) { return a.isCorrect; }).length / front.length;
        const backAcc = back.filter(function (a) { return a.isCorrect; }).length / back.length;
        const frontTime = front.reduce(function (s, a) { return s + (a.actual_seconds || 0); }, 0) / front.length;
        const backTime = back.reduce(function (s, a) { return s + (a.actual_seconds || 0); }, 0) / back.length;
        if (frontAcc - backAcc >= 0.2 && backTime < frontTime * 0.85) {
          isFatigued = true;
        }
      }
    }

    const st = await DB.getStudentState(sid);
    st.roundCount = (st.roundCount || 0) + 1;
    st.fatigueConsecutiveCount = isFatigued ? (st.fatigueConsecutiveCount || 0) + 1 : 0;
    st.recommendedRoundSize = st.fatigueConsecutiveCount >= 2 ? 5 : 10;
    await DB.saveStudentState(st);

    const summary = {
      round_id: roundId,
      total_questions: roundAttempts.length,
      graded_count: graded.length,
      correct_count: correctCount,
      accuracy: accuracy,
      avg_time_ratio: avgTimeRatio,
      is_fatigued: isFatigued,
      recommended_round_size: st.recommendedRoundSize,
      game_id: (gameMeta && gameMeta.gameId) || '',
      game_duration_ms: (gameMeta && gameMeta.gameDurationMs) || 0,
      next_round_launch_delay_ms: (gameMeta && gameMeta.launchDelayMs) || 0,
      ts: Date.now(),
    };
    await DB.saveRoundSummary(summary);
    return summary;
  }

  return {
    classifyQuadrant: classifyQuadrant,
    updateBkt: updateBkt,
    updateTheta: updateTheta,
    evaluateAttempt: evaluateAttempt,
    finalizeRound: finalizeRound,
    parseDifficultyLevel: parseDifficultyLevel,
  };
});
