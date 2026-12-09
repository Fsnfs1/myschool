/**
 * plugins/games-hub.js
 * Loads games/catalog.json, recommends mini-games by subject & weak knowledge points,
 * embeds selected game in an iframe overlay, tracks game_duration_ms and
 * next_round_launch_delay_ms, and triggers 1 low-frequency GAS Sheet Reader fetch on exit.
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
      return { ok: true, source: 'mock_skipped', mergedCount: 0 };
    }
    if (!API || typeof API.fetchSheetData !== 'function') {
      return { ok: false, mergedCount: 0 };
    }
    const res = await API.fetchSheetData({
      action: 'get_scores',
      student_id: sid,
    });
    const rows = Array.isArray(res && res.data)
      ? res.data
      : res && res.data && Array.isArray(res.data.rows)
        ? res.data.rows
        : [];
    const merged = await DB.mergeDoneSubjectiveGrades(rows);
    return {
      ok: true,
      source: res.source || 'live_sheet',
      mergedCount: merged.mergedCount,
      updated: merged.updated,
    };
  }

  return {
    loadCatalog: loadCatalog,
    pickRecommendedGames: pickRecommendedGames,
    syncSubjectiveScoresLowFreq: syncSubjectiveScoresLowFreq,
  };
});
