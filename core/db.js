/**
 * core/db.js
 * Dexie.js IndexedDB persistence layer for Adaptive Quiz System.
 * Stores 4-dimension behavioral logs, FSRS card states, BKT KP states,
 * Student_State snapshot, offline outbox queue, and pending subjective items.
 * Falls back cleanly to localStorage if IndexedDB/Dexie is unavailable.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./config.js'), require('./storage.js'));
  } else {
    root.AdaptiveDB = factory(root.MathCoreConfig, root.MathCoreStorage);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (CONFIG, STORAGE) {
  'use strict';

  const DB_NAME = 'AdaptiveQuizDB';
  const LS_PREFIX = 'AQS_V1_FALLBACK_';
  let dexieInstance = null;
  let memoryFallback = {
    meta: {},
    attempts: [],
    fsrsCards: {},
    kpState: {},
    studentState: {},
    outbox: [],
    pendingSubjective: {},
    rounds: [],
    gameSessions: [],
  };

  function loadFallback() {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(LS_PREFIX + 'STORE');
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            memoryFallback = Object.assign(memoryFallback, parsed);
          }
        }
      }
    } catch (e) {
      // ignore
    }
  }

  function saveFallback() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(LS_PREFIX + 'STORE', JSON.stringify(memoryFallback));
      }
    } catch (e) {
      // ignore
    }
  }

  function getDb() {
    if (dexieInstance) return dexieInstance;
    const DexieCtor = typeof globalThis !== 'undefined' ? globalThis.Dexie : null;
    if (typeof DexieCtor === 'function') {
      try {
        const db = new DexieCtor(DB_NAME);
        db.version(1).stores({
          meta: 'key',
          attempts: '++id, question_id, round_id, std_type, primary_kp, status, ts',
          fsrsCards: 'key, due, state, question_id, variant_group',
          kpState: 'kp, pKnown, updatedAt',
          studentState: 'sid',
          outbox: '++id, seq, status, ts',
          pendingSubjective: 'attempt_uid, question_id, status, ts',
          rounds: 'round_id, ts',
        });
        db.version(2).stores({
          meta: 'key',
          attempts: '++id, question_id, round_id, std_type, primary_kp, status, ts',
          fsrsCards: 'key, due, state, question_id, variant_group',
          kpState: 'kp, pKnown, updatedAt',
          studentState: 'sid',
          outbox: '++id, seq, status, ts',
          pendingSubjective: 'attempt_uid, question_id, status, ts',
          rounds: 'round_id, ts',
          gameSessions: '++id, game_id, round_id, ts',
        });
        dexieInstance = db;
        return db;
      } catch (e) {
        loadFallback();
        return null;
      }
    }
    loadFallback();
    return null;
  }

  async function getMeta(key, defaultValue) {
    const db = getDb();
    if (db) {
      try {
        const row = await db.meta.get(key);
        return row ? row.value : defaultValue;
      } catch (e) {
        // fallthrough
      }
    }
    return memoryFallback.meta[key] !== undefined ? memoryFallback.meta[key] : defaultValue;
  }

  async function setMeta(key, value) {
    const db = getDb();
    if (db) {
      try {
        await db.meta.put({ key: key, value: value, updatedAt: Date.now() });
        return value;
      } catch (e) {
        // fallthrough
      }
    }
    memoryFallback.meta[key] = value;
    saveFallback();
    return value;
  }

  async function getStudentState(sid) {
    const db = getDb();
    let st = null;
    if (db) {
      try {
        st = await db.studentState.get(sid);
      } catch (e) {
        st = null;
      }
    } else {
      st = memoryFallback.studentState[sid] || null;
    }
    if (!st) {
      st = {
        sid: sid,
        theta: 1.5,
        totalAnswered: 0,
        totalCorrect: 0,
        roundCount: 0,
        fatigueConsecutiveCount: 0,
        flowStreakCount: 0,
        recommendedRoundSize: 8,
        roundSizeReason: '初始智能基准题量',
        updatedAt: Date.now(),
      };
    }
    return st;
  }

  async function saveStudentState(state) {
    const next = Object.assign({}, state, { updatedAt: Date.now() });
    const db = getDb();
    if (db) {
      try {
        await db.studentState.put(next);
        return next;
      } catch (e) {
        // fallthrough
      }
    }
    memoryFallback.studentState[next.sid] = next;
    saveFallback();
    return next;
  }

  async function saveAttempt(attempt) {
    const rec = Object.assign({ ts: Date.now() }, attempt);
    const db = getDb();
    if (db) {
      try {
        const id = await db.attempts.add(rec);
        rec.id = id;
        return rec;
      } catch (e) {
        // fallthrough
      }
    }
    rec.id = memoryFallback.attempts.length + 1;
    memoryFallback.attempts.push(rec);
    saveFallback();
    return rec;
  }

  async function getAttempts(limit) {
    const db = getDb();
    let rows = [];
    if (db) {
      try {
        rows = await db.attempts.orderBy('ts').reverse().limit(limit || 500).toArray();
        return rows.reverse();
      } catch (e) {
        // fallthrough
      }
    }
    rows = memoryFallback.attempts.slice(-(limit || 500));
    return rows;
  }

  async function updateAttemptByUid(attemptUid, patch) {
    const db = getDb();
    if (db) {
      try {
        const matches = await db.attempts.filter(function (a) {
          return a.attempt_uid === attemptUid;
        }).toArray();
        for (let i = 0; i < matches.length; i++) {
          await db.attempts.update(matches[i].id, patch);
        }
        return matches.length;
      } catch (e) {
        // fallthrough
      }
    }
    let count = 0;
    for (let i = 0; i < memoryFallback.attempts.length; i++) {
      if (memoryFallback.attempts[i].attempt_uid === attemptUid) {
        Object.assign(memoryFallback.attempts[i], patch);
        count++;
      }
    }
    saveFallback();
    return count;
  }

  async function getKpState(kp) {
    const db = getDb();
    if (db) {
      try {
        const row = await db.kpState.get(kp);
        if (row) return row;
      } catch (e) {
        // fallthrough
      }
    }
    return memoryFallback.kpState[kp] || null;
  }

  async function saveKpState(kpObj) {
    const next = Object.assign({}, kpObj, { updatedAt: Date.now() });
    const db = getDb();
    if (db) {
      try {
        await db.kpState.put(next);
        return next;
      } catch (e) {
        // fallthrough
      }
    }
    memoryFallback.kpState[next.kp] = next;
    saveFallback();
    return next;
  }

  async function getAllKpStates() {
    const db = getDb();
    if (db) {
      try {
        return await db.kpState.toArray();
      } catch (e) {
        // fallthrough
      }
    }
    return Object.keys(memoryFallback.kpState).map(function (k) {
      return memoryFallback.kpState[k];
    });
  }

  async function getFsrsCard(key) {
    const db = getDb();
    if (db) {
      try {
        return await db.fsrsCards.get(key);
      } catch (e) {
        // fallthrough
      }
    }
    return memoryFallback.fsrsCards[key] || null;
  }

  async function saveFsrsCard(cardObj) {
    const db = getDb();
    if (db) {
      try {
        await db.fsrsCards.put(cardObj);
        return cardObj;
      } catch (e) {
        // fallthrough
      }
    }
    memoryFallback.fsrsCards[cardObj.key] = cardObj;
    saveFallback();
    return cardObj;
  }

  async function getAllFsrsCards() {
    const db = getDb();
    if (db) {
      try {
        return await db.fsrsCards.toArray();
      } catch (e) {
        // fallthrough
      }
    }
    return Object.keys(memoryFallback.fsrsCards).map(function (k) {
      return memoryFallback.fsrsCards[k];
    });
  }

  async function enqueueOutbox(eventObj) {
    const seq = eventObj.seq || (STORAGE && STORAGE.nextSeq ? STORAGE.nextSeq() : Date.now());
    const rec = Object.assign({ seq: seq, status: 'pending', ts: Date.now() }, eventObj);
    const db = getDb();
    if (db) {
      try {
        const id = await db.outbox.add(rec);
        rec.id = id;
        return rec;
      } catch (e) {
        // fallthrough
      }
    }
    rec.id = memoryFallback.outbox.length + 1;
    memoryFallback.outbox.push(rec);
    saveFallback();
    return rec;
  }

  async function getPendingOutbox() {
    const db = getDb();
    if (db) {
      try {
        return await db.outbox.where('status').equals('pending').toArray();
      } catch (e) {
        // fallthrough
      }
    }
    return memoryFallback.outbox.filter(function (x) {
      return x.status === 'pending';
    });
  }

  async function markOutboxSent(seqs) {
    const seqSet = new Set((seqs || []).map(Number));
    const db = getDb();
    if (db) {
      try {
        const pending = await db.outbox.where('status').equals('pending').toArray();
        for (let i = 0; i < pending.length; i++) {
          if (seqSet.has(Number(pending[i].seq))) {
            await db.outbox.update(pending[i].id, { status: 'sent', sentAt: Date.now() });
          }
        }
        return seqSet.size;
      } catch (e) {
        // fallthrough
      }
    }
    memoryFallback.outbox.forEach(function (x) {
      if (seqSet.has(Number(x.seq))) {
        x.status = 'sent';
        x.sentAt = Date.now();
      }
    });
    saveFallback();
    return seqSet.size;
  }

  async function savePendingSubjective(item) {
    const rec = Object.assign({ status: 'PENDING', ts: Date.now() }, item);
    const db = getDb();
    if (db) {
      try {
        await db.pendingSubjective.put(rec);
        return rec;
      } catch (e) {
        // fallthrough
      }
    }
    memoryFallback.pendingSubjective[rec.attempt_uid] = rec;
    saveFallback();
    return rec;
  }

  async function getSubjectiveRecords() {
    const db = getDb();
    if (db) {
      try {
        return await db.pendingSubjective.orderBy('ts').reverse().toArray();
      } catch (e) {
        // fallthrough
      }
    }
    return Object.keys(memoryFallback.pendingSubjective)
      .map(function (k) {
        return memoryFallback.pendingSubjective[k];
      })
      .sort(function (a, b) {
        return (b.ts || 0) - (a.ts || 0);
      });
  }

  async function mergeDoneSubjectiveGrades(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return { mergedCount: 0, updated: [] };
    const updated = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r || String(r.status || '').toUpperCase() !== 'DONE') continue;
      const uid = r.attempt_uid || r.attemptUid || r.id;
      const score = Number(r.total_score !== undefined ? r.total_score : r.score);
      const patch = {
        status: 'DONE',
        score: isNaN(score) ? 0 : score,
        rubric_scores: r.rubric_scores || r.dimensions || null,
        comment: r.comment || r.feedback || '',
        confidence: r.confidence !== undefined ? Number(r.confidence) : 0.9,
        gradedAt: Date.now(),
      };
      const db = getDb();
      let existing = null;
      if (db && uid) {
        try {
          existing = await db.pendingSubjective.get(uid);
        } catch (e) {
          existing = null;
        }
      } else if (uid) {
        existing = memoryFallback.pendingSubjective[uid] || null;
      }

      const merged = Object.assign(
        {
          attempt_uid: uid || 'SUBJ_' + Date.now() + '_' + i,
          question_id: r.question_id || (existing && existing.question_id) || '',
          stem: r.stem || (existing && existing.stem) || '',
          primary_kp: r.primary_kp || (existing && existing.primary_kp) || '',
          ts: (existing && existing.ts) || Date.now(),
        },
        existing || {},
        patch
      );

      if (db) {
        try {
          await db.pendingSubjective.put(merged);
        } catch (e) {
          memoryFallback.pendingSubjective[merged.attempt_uid] = merged;
          saveFallback();
        }
      } else {
        memoryFallback.pendingSubjective[merged.attempt_uid] = merged;
        saveFallback();
      }
      if (uid) {
        await updateAttemptByUid(uid, {
          status: 'DONE',
          score: merged.score,
          isCorrect: merged.score >= 60,
          rubric_scores: merged.rubric_scores,
          comment: merged.comment,
          confidence: merged.confidence,
        });
      }
      updated.push(merged);
    }
    return { mergedCount: updated.length, updated: updated };
  }

  async function saveRoundSummary(roundObj) {
    const rec = Object.assign({ ts: Date.now() }, roundObj);
    const db = getDb();
    if (db) {
      try {
        await db.rounds.put(rec);
        return rec;
      } catch (e) {
        // fallthrough
      }
    }
    const idx = memoryFallback.rounds.findIndex(function (x) {
      return x.round_id === rec.round_id;
    });
    if (idx >= 0) memoryFallback.rounds[idx] = rec;
    else memoryFallback.rounds.push(rec);
    saveFallback();
    return rec;
  }

  async function getRounds(limit) {
    const db = getDb();
    if (db) {
      try {
        const arr = await db.rounds.orderBy('ts').toArray();
        return limit ? arr.slice(-limit) : arr;
      } catch (e) {
        // fallthrough
      }
    }
    const arr = memoryFallback.rounds.slice();
    return limit ? arr.slice(-limit) : arr;
  }

  async function saveGameSession(sessionObj) {
    const rec = Object.assign({ ts: Date.now() }, sessionObj);
    const db = getDb();
    if (db && db.gameSessions) {
      try {
        const id = await db.gameSessions.add(rec);
        rec.id = id;
        return rec;
      } catch (e) {
        // fallthrough
      }
    }
    if (!Array.isArray(memoryFallback.gameSessions)) memoryFallback.gameSessions = [];
    rec.id = memoryFallback.gameSessions.length + 1;
    memoryFallback.gameSessions.push(rec);
    saveFallback();
    return rec;
  }

  async function getGameSessions(limit) {
    const db = getDb();
    if (db && db.gameSessions) {
      try {
        const arr = await db.gameSessions.orderBy('ts').toArray();
        return limit ? arr.slice(-limit) : arr;
      } catch (e) {
        // fallthrough
      }
    }
    const arr = Array.isArray(memoryFallback.gameSessions) ? memoryFallback.gameSessions.slice() : [];
    return limit ? arr.slice(-limit) : arr;
  }

  async function clearAllForReset() {
    const db = getDb();
    if (db) {
      try {
        await Promise.all([
          db.attempts.clear(),
          db.fsrsCards.clear(),
          db.kpState.clear(),
          db.studentState.clear(),
          db.outbox.clear(),
          db.pendingSubjective.clear(),
          db.rounds.clear(),
          db.gameSessions ? db.gameSessions.clear() : Promise.resolve(),
        ]);
      } catch (e) {
        // fallthrough
      }
    }
    memoryFallback = {
      meta: memoryFallback.meta,
      attempts: [],
      fsrsCards: {},
      kpState: {},
      studentState: {},
      outbox: [],
      pendingSubjective: {},
      rounds: [],
      gameSessions: [],
    };
    saveFallback();
  }

  return {
    getDb: getDb,
    getMeta: getMeta,
    setMeta: setMeta,
    getStudentState: getStudentState,
    saveStudentState: saveStudentState,
    saveAttempt: saveAttempt,
    getAttempts: getAttempts,
    updateAttemptByUid: updateAttemptByUid,
    getKpState: getKpState,
    saveKpState: saveKpState,
    getAllKpStates: getAllKpStates,
    getFsrsCard: getFsrsCard,
    saveFsrsCard: saveFsrsCard,
    getAllFsrsCards: getAllFsrsCards,
    enqueueOutbox: enqueueOutbox,
    getPendingOutbox: getPendingOutbox,
    markOutboxSent: markOutboxSent,
    savePendingSubjective: savePendingSubjective,
    getSubjectiveRecords: getSubjectiveRecords,
    mergeDoneSubjectiveGrades: mergeDoneSubjectiveGrades,
    saveRoundSummary: saveRoundSummary,
    getRounds: getRounds,
    saveGameSession: saveGameSession,
    getGameSessions: getGameSessions,
    clearAllForReset: clearAllForReset,
  };
});
