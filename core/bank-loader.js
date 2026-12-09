/**
 * core/bank-loader.js
 * Lazy-loads banks/manifest.json and individual JSON shards on demand,
 * caching loaded shards in memory to keep initial load lightweight on GitHub Pages.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./config.js'));
  } else {
    root.BankLoader = factory(root.MathCoreConfig);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (CONFIG) {
  'use strict';

  let manifestCache = null;
  const shardCache = {};

  async function loadManifest() {
    if (manifestCache) return manifestCache;
    const url =
      (CONFIG && CONFIG.adaptiveQuiz && CONFIG.adaptiveQuiz.banksManifestUrl) ||
      'banks/manifest.json';
    const resp = await fetch(url, { cache: 'default' });
    if (!resp.ok) {
      throw new Error('Failed to load question bank manifest: ' + resp.status);
    }
    manifestCache = await resp.json();
    return manifestCache;
  }

  async function loadShard(shardId) {
    if (shardCache[shardId]) return shardCache[shardId];
    const manifest = await loadManifest();
    const entry = (manifest.shards || []).find(function (s) {
      return s.id === shardId;
    });
    if (!entry) {
      throw new Error('Unknown shard id: ' + shardId);
    }
    const resp = await fetch(entry.file, { cache: 'default' });
    if (!resp.ok) {
      throw new Error('Failed to load shard ' + entry.file + ': ' + resp.status);
    }
    const questions = await resp.json();
    shardCache[shardId] = questions;
    return questions;
  }

  async function loadShardsByFilter(options) {
    const opts = options || {};
    const manifest = await loadManifest();
    const matched = (manifest.shards || []).filter(function (s) {
      if (opts.shardId && opts.shardId !== 'ALL' && s.id !== opts.shardId) return false;
      if (opts.subject && opts.subject !== 'ALL' && s.subject !== opts.subject) return false;
      if (opts.grade && opts.grade !== 'ALL' && s.grade !== opts.grade) return false;
      return true;
    });
    const loaded = await Promise.all(
      matched.map(function (s) {
        return loadShard(s.id);
      })
    );
    const merged = [];
    for (let i = 0; i < loaded.length; i++) {
      for (let j = 0; j < loaded[i].length; j++) {
        merged.push(loaded[i][j]);
      }
    }
    return merged;
  }

  return {
    loadManifest: loadManifest,
    loadShard: loadShard,
    loadShardsByFilter: loadShardsByFilter,
  };
});
