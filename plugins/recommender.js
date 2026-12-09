/**
 * plugins/recommender.js
 * Spaced repetition (ts-fsrs) + dynamic round composition engine:
 * - Maps score & 4-quadrant state to FSRS 4-level rating (Again=1, Hard=2, Good=3, Easy=4)
 * - Next 10-question dynamic composition:
 *   1 L1 warmup
 * + 3 due ts-fsrs wrong items' same variant_group variants (avoiding verbatim memorization)
 * + 4 ability-matched (theta) new items
 * + 2 lowest-P knowledge point reinforcement items
 *   (Scales proportionally to 5 items when fatigue pacing protection triggers.)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../core/db.js'), require('./evaluator.js'));
  } else {
    root.AdaptiveRecommender = factory(root.AdaptiveDB, root.AdaptiveEvaluator);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (DB, EVALUATOR) {
  'use strict';

  function mapToFsrsRating(score, quadrant) {
    if (quadrant === 'pending_ai' || score === null || score === undefined) {
      return null;
    }
    if (score < 60) return 1; // Again
    if (score < 80 || quadrant === 'slow_correct') return 2; // Hard
    if (score < 95) return 3; // Good
    return quadrant === 'mastered' ? 4 : 3; // Easy if fast, Good otherwise
  }

  /**
   * Uses CDN ts-fsrs when loaded (`window.tsfsrs` / `window.FSRS`),
   * with a deterministic FSRS-compatible interval scheduler fallback.
   */
  function scheduleWithFsrs(prevCard, rating, nowDate) {
    const now = nowDate instanceof Date ? nowDate : new Date();
    const scope = typeof globalThis !== 'undefined' ? globalThis : {};
    const lib = scope.tsfsrs || scope.FSRS;

    if (lib && typeof lib.fsrs === 'function') {
      try {
        const f = lib.fsrs();
        const card = prevCard && prevCard.card ? prevCard.card : lib.createEmptyCard(now);
        const rec = f.repeat(card, now);
        const selected = rec[rating] || rec[3];
        return {
          card: selected.card,
          due: new Date(selected.card.due).getTime(),
          state: selected.card.state,
          stability: selected.card.stability,
          difficulty: selected.card.difficulty,
        };
      } catch (e) {
        // fallback below
      }
    }

    // Spec-faithful FSRS-style fallback
    const prevS = (prevCard && prevCard.stability) || 1.0;
    const prevD = (prevCard && prevCard.difficulty) || 5.0;
    let nextS = prevS;
    let nextD = prevD;
    let state = 2; // Review
    let intervalDays = 1;

    if (rating === 1) {
      // Again: short relearning interval (1 minute so immediate next round can recall variant)
      nextS = Math.max(0.4, prevS * 0.5);
      nextD = Math.min(10, prevD + 0.8);
      state = 3; // Relearning
      return {
        card: { due: new Date(now.getTime() + 60 * 1000).toISOString(), stability: nextS, difficulty: nextD, state: state },
        due: now.getTime() + 60 * 1000,
        state: state,
        stability: nextS,
        difficulty: nextD,
      };
    } else if (rating === 2) {
      intervalDays = Math.max(1, Math.round(prevS * 1.2));
      nextS = prevS * 1.3;
      nextD = Math.min(10, prevD + 0.2);
    } else if (rating === 3) {
      intervalDays = Math.max(2, Math.round(prevS * 2.2));
      nextS = prevS * 2.1;
    } else {
      intervalDays = Math.max(4, Math.round(prevS * 3.2));
      nextS = prevS * 3.0;
      nextD = Math.max(1, prevD - 0.3);
    }

    const dueMs = now.getTime() + intervalDays * 24 * 60 * 60 * 1000;
    return {
      card: { due: new Date(dueMs).toISOString(), stability: nextS, difficulty: nextD, state: state },
      due: dueMs,
      state: state,
      stability: nextS,
      difficulty: nextD,
    };
  }

  async function recordFsrsOutcome(q, score, quadrant) {
    const rating = mapToFsrsRating(score, quadrant);
    if (!rating) return null;
    const cardKey = q.question_id;
    const existing = await DB.getFsrsCard(cardKey);
    const scheduled = scheduleWithFsrs(existing, rating, new Date());
    const cardRecord = {
      key: cardKey,
      question_id: q.question_id,
      variant_group: q.variant_group || '',
      primary_kp: (q.knowledge_points && q.knowledge_points[0]) || '',
      rating: rating,
      lastScore: score,
      lastQuadrant: quadrant,
      due: scheduled.due,
      state: scheduled.state,
      stability: scheduled.stability,
      difficulty: scheduled.difficulty,
      card: scheduled.card,
      updatedAt: Date.now(),
    };
    await DB.saveFsrsCard(cardRecord);
    return cardRecord;
  }

  async function buildNextRound(sid, poolQuestions, options) {
    const opts = options || {};
    const pool = Array.isArray(poolQuestions) ? poolQuestions.slice() : [];
    if (pool.length === 0) return { questions: [], composition: {}, roundSize: 0 };

    const st = await DB.getStudentState(sid);
    const targetSize = opts.roundSize || st.recommendedRoundSize || 10;
    const theta = st.theta || 1.5;

    const quotas = targetSize <= 5
      ? { warmup: 1, fsrsVariant: 1, thetaMatch: 2, lowestKp: 1 }
      : { warmup: 1, fsrsVariant: 3, thetaMatch: 4, lowestKp: 2 };

    const attempts = await DB.getAttempts(400);
    const seenIds = new Set(attempts.map(function (a) { return a.question_id; }));
    const fsrsCards = await DB.getAllFsrsCards();
    const kpStates = await DB.getAllKpStates();

    const selected = [];
    const selectedIds = new Set();
    const reasons = {};

    function pickQuestion(candidates, tag) {
      for (let i = 0; i < candidates.length; i++) {
        const q = candidates[i];
        if (!selectedIds.has(q.question_id)) {
          selected.push(q);
          selectedIds.add(q.question_id);
          reasons[q.question_id] = tag;
          return q;
        }
      }
      return null;
    }

    // 1. L1 Warmup (1 item)
    const l1Unseen = pool.filter(function (q) {
      return String(q.difficulty || '').indexOf('L1') >= 0 && !seenIds.has(q.question_id);
    });
    const l1Any = pool.filter(function (q) {
      return String(q.difficulty || '').indexOf('L1') >= 0;
    });
    for (let i = 0; i < quotas.warmup; i++) {
      pickQuestion(l1Unseen.length ? l1Unseen : l1Any, 'L1 热身');
    }

    // 2. Due ts-fsrs wrong items -> same variant_group variant
    const now = Date.now();
    const dueCards = fsrsCards
      .filter(function (c) {
        return (c.rating === 1 || c.rating === 2 || (c.lastScore !== null && c.lastScore < 80)) &&
          (c.due <= now || c.rating === 1);
      })
      .sort(function (a, b) {
        return (a.due || 0) - (b.due || 0);
      });

    let fsrsPicked = 0;
    for (let i = 0; i < dueCards.length && fsrsPicked < quotas.fsrsVariant; i++) {
      const card = dueCards[i];
      if (card.variant_group) {
        const variants = pool.filter(function (q) {
          return q.variant_group === card.variant_group &&
            q.question_id !== card.question_id &&
            !selectedIds.has(q.question_id);
        });
        if (variants.length > 0) {
          // Prefer unseen variant first
          const unseenVar = variants.filter(function (v) { return !seenIds.has(v.question_id); });
          if (pickQuestion(unseenVar.length ? unseenVar : variants, 'FSRS 错题变体召回')) {
            fsrsPicked++;
          }
        }
      }
    }

    // 3. Theta-matched new items (4 items)
    const unseenByTheta = pool
      .filter(function (q) { return !seenIds.has(q.question_id) && !selectedIds.has(q.question_id); })
      .sort(function (a, b) {
        const da = Math.abs(EVALUATOR.parseDifficultyLevel(a.difficulty) - theta);
        const db = Math.abs(EVALUATOR.parseDifficultyLevel(b.difficulty) - theta);
        return da - db;
      });
    for (let i = 0; i < quotas.thetaMatch; i++) {
      pickQuestion(unseenByTheta, '能力值 θ 精准匹配');
    }

    // 4. Lowest-P knowledge point reinforcement (2 items)
    const weakKps = kpStates
      .slice()
      .sort(function (a, b) { return (a.pKnown || 0.35) - (b.pKnown || 0.35); })
      .map(function (k) { return k.kp; });

    let kpPicked = 0;
    for (let i = 0; i < weakKps.length && kpPicked < quotas.lowestKp; i++) {
      const kp = weakKps[i];
      const matches = pool.filter(function (q) {
        return q.knowledge_points && q.knowledge_points[0] === kp && !selectedIds.has(q.question_id);
      });
      if (pickQuestion(matches, '薄弱知识点巩固 (' + kp + ')')) {
        kpPicked++;
      }
    }

    // 5. Fill remaining slots up to targetSize
    if (selected.length < targetSize) {
      const remainder = pool.filter(function (q) { return !selectedIds.has(q.question_id); });
      while (selected.length < targetSize && remainder.length > 0) {
        pickQuestion(remainder, '综合补充推荐');
      }
    }

    return {
      questions: selected.slice(0, targetSize),
      reasons: reasons,
      roundSize: Math.min(targetSize, selected.length),
      thetaUsed: theta,
      composition: {
        warmup: quotas.warmup,
        fsrsVariantPicked: fsrsPicked,
        thetaMatchTarget: quotas.thetaMatch,
        lowestKpPicked: kpPicked,
      },
    };
  }

  return {
    mapToFsrsRating: mapToFsrsRating,
    scheduleWithFsrs: scheduleWithFsrs,
    recordFsrsOutcome: recordFsrsOutcome,
    buildNextRound: buildNextRound,
  };
});
