/**
 * plugins/games-hub.js
 * Loads games/catalog.json, recommends mini-games by subject & weak knowledge points,
 * manages 1-5 star game ratings (5-star games enter "我的最爱的游戏"),
 * computes & persists dynamically adjusted unlock thresholds for "我的最爱的游戏",
 * and triggers 1 low-frequency GAS Sheet Reader fetch on exit.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../core/config.js'), require('../core/api.js'), require('../core/db.js'));
  } else {
    root.AdaptiveGamesHub = factory(root.MathCoreConfig, root.MathCoreApi, root.AdaptiveDB);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (CONFIG, API, DB) {
  'use strict';

  let catalogCache = null;

  const DEFAULT_THRESHOLD = {
    minAccuracy: 75,
    minPatience: 65,
    unlockStreak: 0,
    missStreak: 0,
    totalUnlocked: 0,
    totalEvaluated: 0,
    lastAdjustment: '初始动态基准门槛（正确率 ≥ 75%、耐心 ≥ 65 且无赶场瞎猜）',
    direction: 'same',
  };

  const THRESHOLD_BOUNDS = {
    minAccuracy: 60,
    maxAccuracy: 95,
    minPatience: 55,
    maxPatience: 88,
  };

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function favStorageKey(sid) {
    return 'adaptive_fav_games_v2_' + (sid || 'USER01');
  }

  function legacyFavStorageKey(sid) {
    return 'adaptive_fav_games_v1_' + (sid || 'USER01');
  }

  function normalizeThreshold(th) {
    const src = th && typeof th === 'object' ? th : {};
    return {
      minAccuracy: clamp(Math.round(Number(src.minAccuracy) || DEFAULT_THRESHOLD.minAccuracy), THRESHOLD_BOUNDS.minAccuracy, THRESHOLD_BOUNDS.maxAccuracy),
      minPatience: clamp(Math.round(Number(src.minPatience) || DEFAULT_THRESHOLD.minPatience), THRESHOLD_BOUNDS.minPatience, THRESHOLD_BOUNDS.maxPatience),
      unlockStreak: Math.max(0, Math.floor(Number(src.unlockStreak) || 0)),
      missStreak: Math.max(0, Math.floor(Number(src.missStreak) || 0)),
      totalUnlocked: Math.max(0, Math.floor(Number(src.totalUnlocked) || 0)),
      totalEvaluated: Math.max(0, Math.floor(Number(src.totalEvaluated) || 0)),
      lastAdjustment: String(src.lastAdjustment || DEFAULT_THRESHOLD.lastAdjustment),
      direction: src.direction === 'up' || src.direction === 'down' ? src.direction : 'same',
    };
  }

  function getFavoriteState(sid) {
    try {
      const raw = localStorage.getItem(favStorageKey(sid));
      if (raw) {
        const parsed = JSON.parse(raw);
        const ratings = parsed && parsed.ratings && typeof parsed.ratings === 'object' ? parsed.ratings : {};
        const favs = Array.isArray(parsed && parsed.favorites) ? parsed.favorites.filter(Boolean) : [];
        const threshold = normalizeThreshold(parsed && parsed.threshold);
        return {
          favorites: favs,
          ratings: ratings,
          threshold: threshold,
        };
      }
      // Migrate v1 state if present (preserve any non-empty ratings/favorites cleanly)
      const legacyRaw = localStorage.getItem(legacyFavStorageKey(sid));
      if (legacyRaw) {
        const legacy = JSON.parse(legacyRaw);
        const legacyFavs = Array.isArray(legacy && legacy.favorites) ? legacy.favorites.filter(Boolean) : [];
        const migratedRatings = {};
        legacyFavs.forEach(function (id) {
          migratedRatings[id] = { score: 5, count: 1, updatedAt: Date.now() };
        });
        return {
          favorites: legacyFavs,
          ratings: migratedRatings,
          threshold: normalizeThreshold(null),
        };
      }
      return {
        favorites: [],
        ratings: {},
        threshold: normalizeThreshold(null),
      };
    } catch (_) {
      return {
        favorites: [],
        ratings: {},
        threshold: normalizeThreshold(null),
      };
    }
  }

  function saveFavoriteState(sid, state) {
    try {
      localStorage.setItem(favStorageKey(sid), JSON.stringify({
        favorites: Array.isArray(state.favorites) ? state.favorites : [],
        ratings: state.ratings && typeof state.ratings === 'object' ? state.ratings : {},
        threshold: normalizeThreshold(state.threshold),
      }));
    } catch (_) {}
  }

  function getGameRating(sid, gameId) {
    if (!gameId) return null;
    const st = getFavoriteState(sid);
    return st.ratings[gameId] || null;
  }

  /**
   * Records a 1-5 star rating for a game.
   * Strictly adds to "我的最爱的游戏" when score === 5, and removes if rated < 5.
   */
  function rateGame(sid, gameId, stars) {
    const score = clamp(Math.round(Number(stars) || 0), 1, 5);
    const st = getFavoriteState(sid);
    if (!gameId) return { state: st, score: score, isFavorite: false };

    const prev = st.ratings[gameId];
    const history = prev && Array.isArray(prev.history) ? prev.history.slice(-19) : [];
    history.push({ score: score, ts: Date.now() });

    st.ratings[gameId] = {
      score: score,
      count: (prev && Number(prev.count) ? Number(prev.count) : 0) + 1,
      history: history,
      updatedAt: Date.now(),
    };

    const existingIdx = st.favorites.indexOf(gameId);
    if (score === 5) {
      if (existingIdx >= 0) {
        st.favorites.splice(existingIdx, 1);
      }
      st.favorites.unshift(gameId);
    } else if (existingIdx >= 0) {
      st.favorites.splice(existingIdx, 1);
    }

    saveFavoriteState(sid, st);
    return {
      state: st,
      score: score,
      isFavorite: score === 5,
    };
  }

  function isFavoriteGame(sid, gameId) {
    if (!gameId) return false;
    return getFavoriteState(sid).favorites.indexOf(gameId) >= 0;
  }

  function addFavoriteGame(sid, gameId) {
    return rateGame(sid, gameId, 5).state;
  }

  function removeFavoriteGame(sid, gameId) {
    const st = getFavoriteState(sid);
    st.favorites = st.favorites.filter(function (id) { return id !== gameId; });
    if (st.ratings[gameId] && st.ratings[gameId].score === 5) {
      st.ratings[gameId].score = 4;
      st.ratings[gameId].updatedAt = Date.now();
    }
    saveFavoriteState(sid, st);
    return st;
  }

  function getDynamicThreshold(sid) {
    return getFavoriteState(sid).threshold;
  }

  /**
   * Evaluates whether the completed round meets the current dynamic threshold to unlock
   * the "我的最爱的游戏" row, then dynamically adapts the threshold for the next round.
   */
  function evaluateFavoriteGate(sid, summary, rushedGuessCount, recentRounds) {
    const st = getFavoriteState(sid);
    const current = normalizeThreshold(st.threshold);

    if (!summary) {
      return {
        unlocked: false,
        currentThreshold: { minAccuracy: current.minAccuracy, minPatience: current.minPatience },
        nextThreshold: current,
        actual: { accuracy: 0, patience: 0, rushed: Number(rushedGuessCount) || 0 },
        reason: '本轮需达到正确率 ≥ ' + current.minAccuracy + '%、耐心 ≥ ' + current.minPatience + ' 且无赶场瞎猜，即可解锁「我的最爱的游戏」',
      };
    }

    const acc = Number(summary.accuracy) || 0;
    const patience = Number(summary.patience_score) || 0;
    const rushed = Number(rushedGuessCount !== undefined ? rushedGuessCount : summary.rushed_guess_count) || 0;
    const isFatigued = Boolean(summary.is_fatigued);

    const unlocked = rushed === 0 && acc >= current.minAccuracy && patience >= current.minPatience;

    // Compute recent average accuracy for smoother adaptive anchoring
    const roundsArr = Array.isArray(recentRounds) ? recentRounds.slice(-5) : [];
    const recentAvgAcc = roundsArr.length > 0
      ? roundsArr.reduce(function (s, r) { return s + (Number(r.accuracy) || 0); }, 0) / roundsArr.length
      : acc;

    const next = Object.assign({}, current);
    next.totalEvaluated = (current.totalEvaluated || 0) + 1;

    if (unlocked) {
      next.unlockStreak = (current.unlockStreak || 0) + 1;
      next.missStreak = 0;
      next.totalUnlocked = (current.totalUnlocked || 0) + 1;

      if (acc >= current.minAccuracy + 12 && patience >= current.minPatience + 10) {
        next.minAccuracy = clamp(current.minAccuracy + 5, THRESHOLD_BOUNDS.minAccuracy, THRESHOLD_BOUNDS.maxAccuracy);
        next.minPatience = clamp(current.minPatience + 4, THRESHOLD_BOUNDS.minPatience, THRESHOLD_BOUNDS.maxPatience);
        next.direction = (next.minAccuracy > current.minAccuracy || next.minPatience > current.minPatience) ? 'up' : 'same';
        next.lastAdjustment = next.direction === 'up'
          ? '本轮大幅超额达标，下轮门槛小幅上调以持续挑战（正确率 ≥ ' + next.minAccuracy + '%、耐心 ≥ ' + next.minPatience + '）'
          : '已达最高荣誉门槛，保持高水准即可继续畅玩最爱！';
      } else if (next.unlockStreak >= 2) {
        next.minAccuracy = clamp(current.minAccuracy + 4, THRESHOLD_BOUNDS.minAccuracy, THRESHOLD_BOUNDS.maxAccuracy);
        next.minPatience = clamp(current.minPatience + 3, THRESHOLD_BOUNDS.minPatience, THRESHOLD_BOUNDS.maxPatience);
        next.direction = (next.minAccuracy > current.minAccuracy || next.minPatience > current.minPatience) ? 'up' : 'same';
        next.lastAdjustment = next.direction === 'up'
          ? '连续 ' + next.unlockStreak + ' 轮解锁成功，下轮门槛动态提升（正确率 ≥ ' + next.minAccuracy + '%、耐心 ≥ ' + next.minPatience + '）'
          : '已达最高荣誉门槛，表现非常出色！';
      } else {
        next.direction = 'same';
        next.lastAdjustment = '本轮稳健达标，下轮维持当前动态门槛（正确率 ≥ ' + next.minAccuracy + '%、耐心 ≥ ' + next.minPatience + '）';
      }
    } else {
      next.missStreak = (current.missStreak || 0) + 1;
      next.unlockStreak = 0;

      if (isFatigued || next.missStreak >= 2 || (recentAvgAcc < current.minAccuracy - 15 && acc < current.minAccuracy - 10)) {
        const accDrop = (next.missStreak >= 3 || isFatigued) ? 6 : 5;
        const patDrop = isFatigued ? 5 : 4;
        next.minAccuracy = clamp(current.minAccuracy - accDrop, THRESHOLD_BOUNDS.minAccuracy, THRESHOLD_BOUNDS.maxAccuracy);
        next.minPatience = clamp(current.minPatience - patDrop, THRESHOLD_BOUNDS.minPatience, THRESHOLD_BOUNDS.maxPatience);
        next.direction = (next.minAccuracy < current.minAccuracy || next.minPatience < current.minPatience) ? 'down' : 'same';
        next.lastAdjustment = next.direction === 'down'
          ? '系统已根据近期状态温柔下调下轮门槛（正确率 ≥ ' + next.minAccuracy + '%、耐心 ≥ ' + next.minPatience + '），稳住节奏就能解锁！'
          : '已处于最宽松保护门槛（正确率 ≥ ' + next.minAccuracy + '%、耐心 ≥ ' + next.minPatience + '），认真审题即可解锁！';
      } else {
        next.direction = 'same';
        next.lastAdjustment = '离门槛很近啦！下轮保持当前门槛（正确率 ≥ ' + next.minAccuracy + '%、耐心 ≥ ' + next.minPatience + '），再冲一次就能解锁！';
      }
    }

    st.threshold = normalizeThreshold(next);
    saveFavoriteState(sid, st);

    let reason = '';
    if (unlocked) {
      reason = '🎉 本轮正确率 ' + acc + '%（门槛 ≥ ' + current.minAccuracy + '%）、耐心 ' + patience + '（门槛 ≥ ' + current.minPatience + '），成功解锁「我的最爱的游戏」！';
    } else {
      const gaps = [];
      if (rushed > 0) gaps.push('需消除赶场瞎猜（本轮 ' + rushed + ' 题）');
      if (acc < current.minAccuracy) gaps.push('正确率需 ≥ ' + current.minAccuracy + '%（本轮 ' + acc + '%）');
      if (patience < current.minPatience) gaps.push('耐心指数需 ≥ ' + current.minPatience + '（本轮 ' + patience + '）');
      reason = '🔒 暂未达到本轮动态门槛：' + gaps.join('，') + '。';
    }

    return {
      unlocked: unlocked,
      currentThreshold: {
        minAccuracy: current.minAccuracy,
        minPatience: current.minPatience,
      },
      nextThreshold: st.threshold,
      actual: {
        accuracy: acc,
        patience: patience,
        rushed: rushed,
      },
      reason: reason,
    };
  }

  function resetFavoriteState(sid) {
    try {
      localStorage.removeItem(favStorageKey(sid));
      localStorage.removeItem(legacyFavStorageKey(sid));
    } catch (_) {}
  }

  async function loadCatalog() {
    if (catalogCache) return catalogCache;
    const url = (CONFIG && CONFIG.adaptiveQuiz && CONFIG.adaptiveQuiz.gamesCatalogUrl) || 'games/catalog.json';
    const resp = await fetch(url, { cache: 'default' });
    if (!resp.ok) throw new Error('Failed to load games catalog');
    catalogCache = await resp.json();
    return catalogCache;
  }

  function pickRecommendedGames(catalog, subject, weakKps) {
    const subjMatch = catalog.filter(function (g) {
      return !subject || subject === 'ALL' || g.subject === subject;
    });
    const list = subjMatch.length > 0 ? subjMatch : catalog;
    return list.slice().sort(function (a, b) {
      const aHit = (weakKps || []).some(function (kp) {
        return (a.tags || []).some(function (t) { return kp.indexOf(t) >= 0; });
      });
      const bHit = (weakKps || []).some(function (kp) {
        return (b.tags || []).some(function (t) { return kp.indexOf(t) >= 0; });
      });
      return Number(bHit) - Number(aHit);
    });
  }

  async function syncSubjectiveScoresLowFreq(sid, options) {
    const opts = options || {};
    if (opts.mockMode) {
      return { ok: true, source: 'mock_skipped', mergedCount: 0, attemptsAdded: 0, roundsSynced: 0, gamesAdded: 0, newlyGraded: [] };
    }
    if (!API || typeof API.fetchSheetData !== 'function') {
      return { ok: false, mergedCount: 0, attemptsAdded: 0, roundsSynced: 0, gamesAdded: 0, newlyGraded: [] };
    }
    const timeoutMs =
      opts.timeoutMs ||
      (CONFIG && CONFIG.adaptiveQuiz && CONFIG.adaptiveQuiz.passkeyFetchTimeoutMs) ||
      45000;
    const res = await API.fetchSheetData(
      {
        action: 'get_scores',
        student_id: sid,
      },
      { timeoutMs: timeoutMs }
    );
    const rows = Array.isArray(res && res.data)
      ? res.data
      : res && res.data && Array.isArray(res.data.rows)
        ? res.data.rows
        : [];
    if (DB && typeof DB.hydrateFromCloudSheetRows === 'function') {
      const hydrated = await DB.hydrateFromCloudSheetRows(sid, rows);
      return {
        ok: true,
        source: res.source || 'live_sheet',
        mergedCount: hydrated.doneMerged,
        attemptsAdded: hydrated.attemptsAdded,
        roundsSynced: hydrated.roundsSynced,
        gamesAdded: hydrated.gamesAdded,
        newlyGraded: hydrated.newlyGraded || [],
        updated: hydrated.updated || [],
      };
    }
    const merged = await DB.mergeDoneSubjectiveGrades(rows);
    return {
      ok: true,
      source: res.source || 'live_sheet',
      mergedCount: merged.mergedCount,
      attemptsAdded: 0,
      roundsSynced: 0,
      gamesAdded: 0,
      newlyGraded: merged.newlyGraded || [],
      updated: merged.updated || [],
    };
  }

  return {
    DEFAULT_THRESHOLD: DEFAULT_THRESHOLD,
    THRESHOLD_BOUNDS: THRESHOLD_BOUNDS,
    loadCatalog: loadCatalog,
    pickRecommendedGames: pickRecommendedGames,
    syncSubjectiveScoresLowFreq: syncSubjectiveScoresLowFreq,
    getFavoriteState: getFavoriteState,
    getGameRating: getGameRating,
    rateGame: rateGame,
    isFavoriteGame: isFavoriteGame,
    addFavoriteGame: addFavoriteGame,
    removeFavoriteGame: removeFavoriteGame,
    getDynamicThreshold: getDynamicThreshold,
    evaluateFavoriteGate: evaluateFavoriteGate,
    resetFavoriteState: resetFavoriteState,
  };
});
