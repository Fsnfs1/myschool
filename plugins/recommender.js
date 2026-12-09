/**
 * plugins/recommender.js
 * Assessment-Driven Adaptive Question Recommender (ts-fsrs + BKT + 8-Dim Profile Policy):
 * Uses explicit & hidden assessment dimensions from AdaptiveEvaluator.computeComprehensiveProfile:
 * - Patience low (<70)           -> short-stem calm-down mode (est_seconds <= 45, +L1 warmup, fewer long subjective)
 * - Fluency low (<70) & Acc>=70  -> speed-fluency drill on 'slow_correct' KPs with fast objective types
 * - Stamina low (<70)            -> sandwich cognitive-load ordering (easy start -> core middle -> confidence finish)
 * - Independence low (<70)       -> scaffolded difficulty (theta - 0.5, prefer 识记/理解)
 * - Retention low (<70)          -> boost FSRS due wrong-item variant_group recall quota (up to 45%)
 * - High flow (quiz>=85,pat>=80) -> challenge boost (theta + 0.4, prefer 应用/分析/创造 & L3/L4/geometry)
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
    return quadrant === 'mastered' ? 4 : 3;
  }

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

    const prevS = (prevCard && prevCard.stability) || 1.0;
    const prevD = (prevCard && prevCard.difficulty) || 5.0;
    let nextS = prevS;
    let nextD = prevD;
    let state = 2;
    let intervalDays = 1;

    if (rating === 1) {
      nextS = Math.max(0.4, prevS * 0.5);
      nextD = Math.min(10, prevD + 0.8);
      state = 3;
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

  /**
   * Translates the 8-dimension assessment profile into concrete next-round recommendation policy.
   */
  function deriveRecommendationPolicy(profile) {
    const dims = {};
    ((profile && profile.dimensions) || []).forEach(function (d) {
      dims[d.key] = d.score;
    });
    const hasHistory = profile && Array.isArray(profile.attempts) && profile.attempts.length >= 3;

    const policy = {
      targetThetaOffset: 0,
      preferShortEstSec: null,
      avoidLongSubjective: false,
      boostFluencyDrill: false,
      sandwichOrdering: false,
      preferCognitiveLevels: null,
      preferChallengeTypes: false,
      fsrsRatio: 0.30,
      warmupCount: 1,
      lowestKpRatio: 0.25,
      activeStrategies: [],
    };

    if (!hasHistory) {
      policy.activeStrategies.push({
        dim: '初始摸底',
        label: '均衡定位推题',
        detail: '首次练习，按标准梯度均衡探索能力值 θ 与各知识点掌握度',
      });
      return policy;
    }

    const patience = dims.patience !== undefined ? dims.patience : 80;
    const fluency = dims.fluency !== undefined ? dims.fluency : 80;
    const accuracy = dims.accuracy !== undefined ? dims.accuracy : 80;
    const stamina = dims.stamina !== undefined ? dims.stamina : 80;
    const independence = dims.independence !== undefined ? dims.independence : 80;
    const retention = dims.retention !== undefined ? dims.retention : 80;
    const quizScore = dims.quizScore !== undefined ? dims.quizScore : 80;

    // 1. Low patience -> calm short-stem items, extra warmup, avoid long subjective
    if (patience < 70) {
      policy.preferShortEstSec = 45;
      policy.avoidLongSubjective = true;
      policy.warmupCount = 2;
      policy.targetThetaOffset -= 0.3;
      policy.activeStrategies.push({
        dim: '耐心指数 (' + patience + '分)',
        label: '短题稳心态护航',
        detail: '优先推 ≤45s 短题干与基础热身题，暂避超长主观大题，重建审题耐心',
      });
    }

    // 2. Low fluency but decent accuracy ("会但不熟") -> speed-fluency drills on slow_correct KPs
    if (fluency < 70 && accuracy >= 70) {
      policy.boostFluencyDrill = true;
      policy.activeStrategies.push({
        dim: '流畅度 (' + fluency + '分)',
        label: '会但不熟提速专项',
        detail: '重点抽取「做对但偏慢」知识点的快节奏客观变体题，提升解题熟练度',
      });
    }

    // 3. Low stamina -> sandwich cognitive load ordering
    if (stamina < 70) {
      policy.sandwichOrdering = true;
      policy.activeStrategies.push({
        dim: '专注续航 (' + stamina + '分)',
        label: '三明治心流编排',
        detail: '首题轻松热身、中段攻克核心、末题信心收尾，防止后半程注意力下滑',
      });
    }

    // 4. Low independence -> scaffolded lower-jump items (识记/理解)
    if (independence < 70) {
      policy.targetThetaOffset -= 0.4;
      policy.preferCognitiveLevels = ['识记', '理解'];
      policy.activeStrategies.push({
        dim: '独立思考 (' + independence + '分)',
        label: '阶梯支架独立练',
        detail: '适度下调跨度（θ-0.4），优先推送识记/理解层级题目，鼓励不看提示独立完成',
      });
    }

    // 5. Low retention -> boost FSRS variant_group recall quota
    if (retention < 70) {
      policy.fsrsRatio = 0.45;
      policy.activeStrategies.push({
        dim: '记忆保持 (' + retention + '分)',
        label: 'FSRS 错题变体强化',
        detail: '将到期错题同变体组复测占比提升至 45%，强化抗遗忘巩固',
      });
    }

    // 6. High flow mastery -> challenge boost (higher theta + 应用/分析/创造 + geometry/L3-L4)
    if (quizScore >= 85 && accuracy >= 85 && patience >= 80 && fluency >= 80) {
      policy.targetThetaOffset += 0.45;
      policy.preferCognitiveLevels = ['应用', '分析', '创造'];
      policy.preferChallengeTypes = true;
      policy.activeStrategies.push({
        dim: '高分心流 (' + quizScore + '分)',
        label: '拔高拓展挑战',
        detail: '能力与耐心俱佳，上浮目标难度（θ+0.45），优先推送应用/分析与几何作图挑战题',
      });
    }

    if (policy.activeStrategies.length === 0) {
      policy.activeStrategies.push({
        dim: '综合稳健',
        label: '均衡进阶推题',
        detail: '各显性与隐藏维度表现均衡，按标准比例稳步推进新知识与薄弱点巩固',
      });
    }

    return policy;
  }

  /**
   * Scores a candidate question against the derived assessment policy (higher = better fit).
   */
  function scoreCandidateForPolicy(q, targetTheta, policy, slowCorrectKps) {
    let score = 0;
    const diff = EVALUATOR.parseDifficultyLevel(q.difficulty);
    // Closer to targetTheta is better
    score -= Math.abs(diff - targetTheta) * 20;

    const est = Number(q.est_seconds || 45);
    if (policy.preferShortEstSec && est <= policy.preferShortEstSec) {
      score += 22;
    }
    if (policy.avoidLongSubjective && q.std_type === 'llm_subjective' && q.triage_tier !== 'jsxgraph_geometry') {
      score -= 35;
    }
    if (policy.preferCognitiveLevels && policy.preferCognitiveLevels.indexOf(q.cognitive_level) >= 0) {
      score += 18;
    }
    if (policy.preferChallengeTypes) {
      if (diff >= 3) score += 16;
      if (q.triage_tier === 'jsxgraph_geometry') score += 14;
    }
    if (policy.boostFluencyDrill) {
      const kp0 = q.knowledge_points && q.knowledge_points[0];
      if (kp0 && slowCorrectKps.has(kp0)) score += 26;
      if (q.std_type === 'single_choice' || q.std_type === 'multi_choice_cloze') score += 12;
    }
    return score;
  }

  function allocateQuotas(targetSize, policy) {
    const warmup = Math.min(policy.warmupCount || 1, Math.max(1, targetSize - 2));
    const remaining = Math.max(1, targetSize - warmup);
    const fsrsVariant = Math.max(1, Math.round(remaining * (policy.fsrsRatio || 0.30)));
    const lowestKp = Math.max(1, Math.round(remaining * (policy.lowestKpRatio || 0.25)));
    const thetaMatch = Math.max(1, targetSize - warmup - fsrsVariant - lowestKp);
    return { warmup: warmup, fsrsVariant: fsrsVariant, thetaMatch: thetaMatch, lowestKp: lowestKp };
  }

  async function buildNextRound(sid, poolQuestions, options) {
    const opts = options || {};
    const pool = (Array.isArray(poolQuestions) ? poolQuestions : []).filter(function (q) {
      const stem = String((q && q.stem) || '').replace(/\s+/g, '');
      const hasImg = (Array.isArray(q && q.all_images) && q.all_images.length > 0) ||
        (Array.isArray(q && q.media_files) && q.media_files.length > 0);
      if ((stem.indexOf('请结合下方图片作答') >= 0 || stem.length < 4) && !hasImg) {
        return false;
      }
      return true;
    });
    if (pool.length === 0) {
      return { questions: [], composition: {}, roundSize: 0, roundSizeReason: '', policy: null };
    }

    const profile = await EVALUATOR.computeComprehensiveProfile(sid);
    const st = profile.studentState;
    const recentRounds = profile.rounds || [];
    const policy = deriveRecommendationPolicy(profile);

    const dyn = EVALUATOR.computeDynamicRoundSize({
      grade: opts.grade || '',
      studentState: st,
      recentRounds: recentRounds,
      pool: pool,
    });
    const targetSize = opts.roundSize || dyn.roundSize;
    const baseTheta = st.theta || 1.5;
    const targetTheta = Math.max(1.0, Math.min(4.0, Number((baseTheta + policy.targetThetaOffset).toFixed(2))));
    const quotas = allocateQuotas(targetSize, policy);

    const attempts = profile.attempts || [];
    const seenIds = new Set(attempts.map(function (a) { return a.question_id; }));
    // Hard cooldown: never repeat any question answered in the last 30 attempts (3-5 rounds) unless pool is exhausted
    const recentIds = new Set(attempts.slice(-30).map(function (a) { return a.question_id; }));
    const slowCorrectKps = new Set(
      attempts
        .filter(function (a) { return a.quadrant === 'slow_correct'; })
        .map(function (a) { return a.primary_kp; })
    );
    const fsrsCards = await DB.getAllFsrsCards();
    const kpStates = profile.kpDetails || [];

    const selected = [];
    const selectedIds = new Set();
    const reasons = {};

    function sortByPolicy(arr) {
      // Pre-compute slight deterministic-safe jitter so equal-score items don't always pick the exact same question
      const scored = arr.map(function (q) {
        return {
          q: q,
          s: scoreCandidateForPolicy(q, targetTheta, policy, slowCorrectKps) + Math.random() * 5,
        };
      });
      scored.sort(function (a, b) { return b.s - a.s; });
      return scored.map(function (x) { return x.q; });
    }

    function prioritizeFresh(arr) {
      const unseen = arr.filter(function (q) { return !seenIds.has(q.question_id) && !selectedIds.has(q.question_id); });
      if (unseen.length > 0) return sortByPolicy(unseen);
      const nonRecent = arr.filter(function (q) { return !recentIds.has(q.question_id) && !selectedIds.has(q.question_id); });
      if (nonRecent.length > 0) return sortByPolicy(nonRecent);
      return sortByPolicy(arr.filter(function (q) { return !selectedIds.has(q.question_id); }));
    }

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

    // 1. L1 Warmup (strictly prefer unseen -> non-recent)
    const l1Pool = pool.filter(function (q) {
      return String(q.difficulty || '').indexOf('L1') >= 0;
    });
    const warmupTag = policy.preferShortEstSec ? '耐心护航 · L1 短题热身' : 'L1 收心热身';
    for (let i = 0; i < quotas.warmup; i++) {
      pickQuestion(prioritizeFresh(l1Pool), warmupTag);
    }

    // 2. Due ts-fsrs wrong items -> same variant_group variant (strictly excluding recentIds)
    const now = Date.now();
    const dueCards = fsrsCards
      .filter(function (c) {
        return (c.rating === 1 || c.rating === 2 || (c.lastScore !== null && c.lastScore < 80)) &&
          (c.due <= now || c.rating === 1);
      })
      .sort(function (a, b) { return (a.due || 0) - (b.due || 0); });

    let fsrsPicked = 0;
    const fsrsTag = policy.fsrsRatio > 0.35 ? '记忆强化 · FSRS 错题变体' : 'FSRS 错题变体召回';
    for (let i = 0; i < dueCards.length && fsrsPicked < quotas.fsrsVariant; i++) {
      const card = dueCards[i];
      if (card.variant_group) {
        const variants = pool.filter(function (q) {
          return q.variant_group === card.variant_group &&
            q.question_id !== card.question_id &&
            !recentIds.has(q.question_id) &&
            !selectedIds.has(q.question_id);
        });
        if (variants.length > 0) {
          if (pickQuestion(prioritizeFresh(variants), fsrsTag)) {
            fsrsPicked++;
          }
        }
      }
    }

    // 3. Policy-scored & Theta-matched items (unseen -> non-recent)
    let mainTag = '能力值 θ 精准匹配';
    if (policy.boostFluencyDrill) mainTag = '提速熟练 · 会但不熟专项';
    else if (policy.preferChallengeTypes) mainTag = '高分拔高 · 挑战进阶';
    else if (policy.preferCognitiveLevels && policy.preferCognitiveLevels[0] === '识记') mainTag = '独立支架 · 阶梯巩固';

    for (let i = 0; i < quotas.thetaMatch; i++) {
      pickQuestion(prioritizeFresh(pool), mainTag);
    }

    // 4. Lowest-P knowledge point reinforcement (strictly prefer unseen -> non-recent, never repeat recent!)
    const weakKps = kpStates
      .slice()
      .sort(function (a, b) { return (a.pKnown || 0.35) - (b.pKnown || 0.35); })
      .map(function (k) { return k.kp; });

    let kpPicked = 0;
    for (let i = 0; i < weakKps.length && kpPicked < quotas.lowestKp; i++) {
      const kp = weakKps[i];
      const matches = pool.filter(function (q) {
        return q.knowledge_points && q.knowledge_points[0] === kp && !recentIds.has(q.question_id) && !selectedIds.has(q.question_id);
      });
      if (matches.length > 0 && pickQuestion(prioritizeFresh(matches), '薄弱知识点巩固 (' + kp + ')')) {
        kpPicked++;
      }
    }

    // 5. Fill remaining slots up to targetSize (unseen -> non-recent -> fallback)
    if (selected.length < targetSize) {
      while (selected.length < targetSize) {
        const picked = pickQuestion(prioritizeFresh(pool), '多维策略补充');
        if (!picked) break;
      }
    }

    let ordered = selected.slice(0, targetSize);

    // 6. Sandwich cognitive-load ordering when stamina is low (easy start + easy finish)
    if (policy.sandwichOrdering && ordered.length >= 4) {
      const first = ordered[0];
      const rest = ordered.slice(1);
      // Pick easiest remaining item as confidence-building final question
      rest.sort(function (a, b) {
        return EVALUATOR.parseDifficultyLevel(a.difficulty) - EVALUATOR.parseDifficultyLevel(b.difficulty);
      });
      const easyFinish = rest.shift();
      ordered = [first].concat(rest, [easyFinish]);
      reasons[easyFinish.question_id] = '续航护航 · 信心收尾题';
    }

    return {
      questions: ordered,
      reasons: reasons,
      roundSize: ordered.length,
      roundSizeReason: dyn.reason,
      thetaUsed: targetTheta,
      baseTheta: baseTheta,
      policy: policy,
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
    deriveRecommendationPolicy: deriveRecommendationPolicy,
    buildNextRound: buildNextRound,
  };
});
