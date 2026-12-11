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
    if (!Array.isArray(rows) || rows.length === 0) return { mergedCount: 0, updated: [], newlyGraded: [] };
    const updated = [];
    const newlyGraded = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r || String(r.status || '').toUpperCase() !== 'DONE') continue;
      const uid = r.attempt_uid || r.attemptUid || r.id;
      const score = Number(r.total_score !== undefined ? r.total_score : r.score);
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

      const wasDone = existing && String(existing.status || '').toUpperCase() === 'DONE';
      const patch = {
        status: 'DONE',
        score: isNaN(score) ? 0 : score,
        rubric_scores: r.rubric_scores || r.dimensions || (existing && existing.rubric_scores) || null,
        comment: r.comment || r.feedback || (existing && existing.comment) || '',
        confidence: r.confidence !== undefined && r.confidence !== '' ? Number(r.confidence) : ((existing && existing.confidence) || 0.9),
        step_by_step_explanation:
          r.step_by_step_explanation !== undefined && r.step_by_step_explanation !== ''
            ? r.step_by_step_explanation
            : ((existing && existing.step_by_step_explanation) || null),
        explanation_detail_level:
          r.explanation_detail_level || (existing && existing.explanation_detail_level) || '',
        needs_more_detail:
          r.needs_more_detail !== undefined && r.needs_more_detail !== ''
            ? (r.needs_more_detail === true || String(r.needs_more_detail).toLowerCase() === 'true')
            : Boolean(existing && existing.needs_more_detail),
        needs_new_analogy:
          r.needs_new_analogy !== undefined && r.needs_new_analogy !== ''
            ? (r.needs_new_analogy === true || String(r.needs_new_analogy).toLowerCase() === 'true')
            : Boolean(existing && existing.needs_new_analogy),
        analogy_theme: r.analogy_theme || (existing && existing.analogy_theme) || '',
        reference_answer: r.reference_answer || (existing && existing.reference_answer) || '',
        gradedAt: (existing && existing.gradedAt) || Date.now(),
        // Preserve archive & comprehension rating if student already reviewed this item
        archived: Boolean(existing && existing.archived),
        archivedAt: (existing && existing.archivedAt) || null,
        comprehension_rating: (existing && existing.comprehension_rating) || null,
        comprehension_label: (existing && existing.comprehension_label) || '',
      };

      const merged = Object.assign(
        {
          attempt_uid: uid || 'SUBJ_' + Date.now() + '_' + i,
          question_id: r.question_id || (existing && existing.question_id) || '',
          subject: r.subject || (existing && existing.subject) || '',
          variant_group: r.variant_group || (existing && existing.variant_group) || '',
          knowledge_points: r.knowledge_points || (existing && existing.knowledge_points) || [],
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
          step_by_step_explanation: merged.step_by_step_explanation,
          explanation_detail_level: merged.explanation_detail_level,
        });
      }
      updated.push(merged);
      if (!wasDone && !merged.archived) {
        newlyGraded.push(merged);
      }
    }
    return { mergedCount: updated.length, updated: updated, newlyGraded: newlyGraded };
  }

  async function archiveSubjectiveFeedback(attemptUid, ratingInfo) {
    if (!attemptUid) return null;
    const info = ratingInfo || {};
    const rating = Math.max(1, Math.min(5, Math.round(Number(info.rating) || 0)));
    const now = Date.now();
    const db = getDb();
    let existing = null;
    if (db) {
      try {
        existing = await db.pendingSubjective.get(attemptUid);
      } catch (e) {
        existing = null;
      }
    } else {
      existing = memoryFallback.pendingSubjective[attemptUid] || null;
    }
    if (!existing) return null;

    const archivedRec = Object.assign({}, existing, {
      archived: true,
      archivedAt: now,
      reviewedAt: now,
      comprehension_rating: rating,
      comprehension_label: String(info.label || ''),
    });

    if (db) {
      try {
        await db.pendingSubjective.put(archivedRec);
      } catch (e) {
        memoryFallback.pendingSubjective[attemptUid] = archivedRec;
        saveFallback();
      }
    } else {
      memoryFallback.pendingSubjective[attemptUid] = archivedRec;
      saveFallback();
    }

    await updateAttemptByUid(attemptUid, {
      comprehension_rating: rating,
      feedback_archived: true,
      feedback_archived_at: now,
    });

    return archivedRec;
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

  async function clearUserLearningData() {
    const db = getDb();
    if (db) {
      try {
        await Promise.all([
          db.attempts.clear(),
          db.fsrsCards.clear(),
          db.kpState.clear(),
          db.studentState.clear(),
          db.pendingSubjective.clear(),
          db.rounds.clear(),
          db.gameSessions ? db.gameSessions.clear() : Promise.resolve(),
        ]);
      } catch (e) {
        // fallthrough
      }
    }
    memoryFallback.attempts = [];
    memoryFallback.fsrsCards = {};
    memoryFallback.kpState = {};
    memoryFallback.studentState = {};
    memoryFallback.pendingSubjective = {};
    memoryFallback.rounds = [];
    memoryFallback.gameSessions = [];
    saveFallback();
  }

  function rowMatchesSid(row, sid) {
    if (!row || typeof row !== 'object' || !sid) return false;
    const targetSid = String(sid).trim();
    const parts = targetSid.split('_');
    const targetClass = parts.length > 1 ? parts.slice(0, -1).join('_') : '';
    const targetStu = parts.length > 1 ? parts[parts.length - 1] : targetSid;

    const rSid = String(row.sid || row.student_id || '').trim();
    if (rSid && rSid === targetSid) return true;

    const rCls = String(row.classID || row['班级/系统'] || '').trim();
    const rStu = String(row.studentID || row['学号'] || '').trim();
    if (targetClass) {
      return rCls === targetClass && rStu.toUpperCase() === targetStu.toUpperCase();
    }
    return rStu.toUpperCase() === targetStu.toUpperCase();
  }

  function updateBktLocal(prevP, isCorrect) {
    const pL = typeof prevP === 'number' && !isNaN(prevP) ? prevP : 0.35;
    const pT = 0.15;
    const pG = 0.2;
    const pS = 0.1;
    let pPost = pL;
    if (isCorrect) {
      const num = pL * (1 - pS);
      const den = num + (1 - pL) * pG;
      pPost = den > 0 ? num / den : pL;
    } else {
      const num = pL * pS;
      const den = num + (1 - pL) * (1 - pG);
      pPost = den > 0 ? num / den : pL;
    }
    const nextP = pPost + (1 - pPost) * pT;
    return Math.max(0.05, Math.min(0.99, Number(nextP.toFixed(4))));
  }

  /**
   * Hydrates local IndexedDB (attempts, rounds, gameSessions, kpState, studentState,
   * pendingSubjective) from cloud Form_Responses rows (V2_BATCH_* + DONE subjective rows)
   * so logging into a second device seamlessly restores all progress.
   */
  async function hydrateFromCloudSheetRows(sid, rows) {
    if (!sid || !Array.isArray(rows) || rows.length === 0) {
      return { attemptsAdded: 0, roundsSynced: 0, gamesAdded: 0, doneMerged: 0, newlyGraded: [] };
    }

    const userRows = rows.filter(function (r) {
      return rowMatchesSid(r, sid);
    });
    if (userRows.length === 0) {
      return { attemptsAdded: 0, roundsSynced: 0, gamesAdded: 0, doneMerged: 0, newlyGraded: [] };
    }

    // Extract all V2_BATCH events for this student
    const cloudAttempts = [];
    const cloudRounds = [];
    const cloudGames = [];
    const doneRows = [];
    const cloudArchives = {};

    for (let i = 0; i < userRows.length; i++) {
      const r = userRows[i];
      if (String(r.status || '').trim().toUpperCase() === 'DONE') {
        doneRows.push(r);
      }
      const rawScore = typeof r.score === 'string' ? r.score.trim() : '';
      if (!rawScore || rawScore[0] !== '{') continue;
      let batch = null;
      try {
        batch = JSON.parse(rawScore);
      } catch (e) {
        continue;
      }
      if (!batch || !Array.isArray(batch.events)) continue;
      for (let j = 0; j < batch.events.length; j++) {
        const ev = batch.events[j];
        if (!ev || typeof ev !== 'object') continue;
        const p = ev.payload || {};
        const evTs = Number(p.ts || ev.clientTs || ev.ts || batch.ts || Date.now());
        if (ev.action === 'question_attempt' && p.question_id) {
          cloudAttempts.push({
            attempt_uid: p.attempt_uid || ('CLOUD_' + evTs + '_' + p.question_id),
            round_id: p.round_id || ev.examId || batch.examId || '',
            question_id: p.question_id,
            std_type: p.std_type || 'single_choice',
            primary_kp: p.primary_kp || '综合知识点',
            status: p.status || 'GRADED',
            score: Number(p.score) || 0,
            isCorrect: Boolean(p.isCorrect),
            selected_distractor: p.selected_distractor || '',
            actual_seconds: Number(p.actual_seconds) || 0,
            time_ratio: Number(p.time_ratio) || 1,
            quadrant: p.quadrant || (p.isCorrect ? 'steady' : 'normal_wrong'),
            change_count: Number(p.change_count) || 0,
            hint_clicks: Number(p.hint_clicks) || 0,
            undo_count: Number(p.undo_count) || 0,
            drive_file_id: p.drive_file_id || '',
            answer_text: p.answer_text || '',
            ts: evTs,
          });
        } else if (ev.action === 'round_complete' && p.round_id) {
          cloudRounds.push(Object.assign({}, p, { ts: evTs }));
        } else if (ev.action === 'subjective_comprehension_archive' && p.attempt_uid) {
          cloudArchives[p.attempt_uid] = Object.assign({}, p, { ts: evTs });
        } else if (ev.action === 'game_session' && p.game_id) {
          cloudGames.push(Object.assign({}, p, { ts: evTs }));
        }
      }
    }

    cloudAttempts.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    cloudRounds.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    cloudGames.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });

    // 1. Merge attempts deduplicated by attempt_uid
    const existingAttempts = await getAttempts(5000);
    const seenAttemptUids = new Set();
    existingAttempts.forEach(function (a) {
      if (a && a.attempt_uid) seenAttemptUids.add(a.attempt_uid);
    });

    let attemptsAdded = 0;
    for (let i = 0; i < cloudAttempts.length; i++) {
      const att = cloudAttempts[i];
      if (seenAttemptUids.has(att.attempt_uid)) continue;
      seenAttemptUids.add(att.attempt_uid);
      await saveAttempt(att);
      attemptsAdded++;
      if (String(att.status || '').toUpperCase() === 'PENDING') {
        await savePendingSubjective({
          attempt_uid: att.attempt_uid,
          question_id: att.question_id,
          primary_kp: att.primary_kp,
          answer_text: att.answer_text || '',
          drive_file_id: att.drive_file_id || '',
          status: 'PENDING',
          ts: att.ts,
        });
      }
    }

    // 2. Merge rounds (keyed by round_id, idempotent)
    const existingRounds = await getRounds(500);
    const seenRoundIds = new Set();
    existingRounds.forEach(function (r) {
      if (r && r.round_id) seenRoundIds.add(r.round_id);
    });
    let roundsSynced = 0;
    for (let i = 0; i < cloudRounds.length; i++) {
      const rd = cloudRounds[i];
      if (seenRoundIds.has(rd.round_id)) continue;
      seenRoundIds.add(rd.round_id);
      await saveRoundSummary(rd);
      roundsSynced++;
    }

    // 3. Merge game sessions deduplicated by round_id|game_id|ts
    const existingGames = await getGameSessions(500);
    const seenGameKeys = new Set();
    existingGames.forEach(function (g) {
      if (g) seenGameKeys.add(String(g.round_id || '') + '|' + String(g.game_id || '') + '|' + String(g.ts || ''));
    });
    let gamesAdded = 0;
    for (let i = 0; i < cloudGames.length; i++) {
      const gs = cloudGames[i];
      const key = String(gs.round_id || '') + '|' + String(gs.game_id || '') + '|' + String(gs.ts || '');
      if (seenGameKeys.has(key)) continue;
      seenGameKeys.add(key);
      await saveGameSession(gs);
      gamesAdded++;
    }

    // 4. Rebuild kpState & studentState if new cloud progress was hydrated
    if (attemptsAdded > 0 || roundsSynced > 0) {
      const allAttempts = await getAttempts(5000);
      const allRounds = await getRounds(500);
      const kpMap = {};
      let effAnswered = 0;
      let effCorrect = 0;
      let theta = 1.5;

      for (let i = 0; i < allAttempts.length; i++) {
        const a = allAttempts[i];
        if (!a || String(a.status || '').toUpperCase() === 'PENDING') continue;
        if (a.quadrant === 'rushed_guess') continue;
        effAnswered++;
        if (a.isCorrect) effCorrect++;
        theta = Math.max(1.0, Math.min(4.0, Number((theta + (a.isCorrect ? 0.06 : -0.05)).toFixed(3))));
        const kp = a.primary_kp || '综合知识点';
        if (!kpMap[kp]) {
          kpMap[kp] = { kp: kp, pKnown: 0.35, attempts: 0, correct: 0 };
        }
        kpMap[kp].attempts += 1;
        if (a.isCorrect) kpMap[kp].correct += 1;
        kpMap[kp].pKnown = updateBktLocal(kpMap[kp].pKnown, Boolean(a.isCorrect));
      }

      const kpKeys = Object.keys(kpMap);
      for (let i = 0; i < kpKeys.length; i++) {
        await saveKpState(kpMap[kpKeys[i]]);
      }

      const prevState = await getStudentState(sid);
      const latestRound = allRounds.length > 0 ? allRounds[allRounds.length - 1] : null;
      await saveStudentState(
        Object.assign({}, prevState, {
          sid: sid,
          theta: theta,
          totalAnswered: effAnswered,
          totalCorrect: effCorrect,
          roundCount: Math.max(Number(prevState.roundCount) || 0, allRounds.length),
          recommendedRoundSize:
            (latestRound && latestRound.recommended_next_size) || prevState.recommendedRoundSize || 8,
          roundSizeReason:
            (latestRound && latestRound.round_size_reason) || prevState.roundSizeReason || '云端同步恢复',
        })
      );
    }

    // 5. Merge DONE subjective grades for this student
    const mergedDone = await mergeDoneSubjectiveGrades(doneRows);

    // 6. Apply archive (read + rated) state posted from another device so it is not shown as unread again
    const archivedUids = new Set();
    const archUids = Object.keys(cloudArchives);
    for (let i = 0; i < archUids.length; i++) {
      const uid = archUids[i];
      const a = cloudArchives[uid];
      const rating = Math.max(1, Math.min(5, Math.round(Number(a.comprehension_rating) || 0)));
      const dbx = getDb();
      let rec = null;
      try {
        rec = dbx ? await dbx.pendingSubjective.get(uid) : (memoryFallback.pendingSubjective[uid] || null);
      } catch (e) {
        rec = null;
      }
      if (!rec) continue;
      archivedUids.add(uid);
      if (rec.archived) continue;
      const next = Object.assign({}, rec, {
        archived: true,
        archivedAt: a.archived_at ? (Date.parse(a.archived_at) || a.ts) : a.ts,
        comprehension_rating: rating || rec.comprehension_rating || null,
        comprehension_label: a.comprehension_label || rec.comprehension_label || '',
      });
      try {
        if (dbx) await dbx.pendingSubjective.put(next);
        else { memoryFallback.pendingSubjective[uid] = next; saveFallback(); }
      } catch (e) {
        memoryFallback.pendingSubjective[uid] = next;
        saveFallback();
      }
    }
    const newlyGradedFiltered = (mergedDone.newlyGraded || []).filter(function (m) {
      return !archivedUids.has(m.attempt_uid);
    });
    return {
      attemptsAdded: attemptsAdded,
      roundsSynced: roundsSynced,
      gamesAdded: gamesAdded,
      doneMerged: mergedDone.mergedCount,
      newlyGraded: newlyGradedFiltered,
      updated: mergedDone.updated || [],
    };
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
    archiveSubjectiveFeedback: archiveSubjectiveFeedback,
    saveRoundSummary: saveRoundSummary,
    getRounds: getRounds,
    saveGameSession: saveGameSession,
    getGameSessions: getGameSessions,
    clearUserLearningData: clearUserLearningData,
    hydrateFromCloudSheetRows: hydrateFromCloudSheetRows,
    clearAllForReset: clearAllForReset,
  };
});
