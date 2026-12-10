/**
 * plugins/auth-gate.js
 * Single-input passkey gate ("请输入学习口令").
 * Verifies cloud users strictly against Google Sheet (`小学刷题系统`) records within the
 * configured GAS time window (2026-12-09 22:00-23:00 UTC+8), requiring exact cell value equality.
 * Keeps salted SHA-256 support for legacy USER01 offline/CORS devices.
 * Persists device auth in localStorage + Dexie.js so each device logs in only once.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../core/config.js'),
      require('../core/crypto.js'),
      require('../core/api.js'),
      require('../core/db.js')
    );
  } else {
    root.AuthGate = factory(
      root.MathCoreConfig,
      root.MathCoreCrypto,
      root.MathCoreApi,
      root.AdaptiveDB
    );
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (CONFIG, CRYPTO, API, DB) {
  'use strict';

  const AQ = (CONFIG && CONFIG.adaptiveQuiz) || {
    systemName: '小学刷题系统',
    defaultStudentId: 'USER01',
    passkeySalt: 'AQS_V1_PASSKEY_SALT',
    passkeyHashes: ['ba5b0568d6150391766590c1d05a30857367a62cb07643b541787eedd6f97dbd'],
    passkeyRecordWindow: {
      startIso: '2026-12-09T22:00:00+08:00',
      endIso: '2026-12-09T23:00:00+08:00',
    },
    passkeyFetchTimeoutMs: 45000,
    sessionStorageKey: 'AQS_V1_DEVICE_AUTH',
  };

  let lastCloudRowsCache = null;
  let lastCloudRowsTs = 0;

  function consumeCachedCloudRows(maxAgeMs) {
    const ttl = maxAgeMs || 120000;
    if (!lastCloudRowsCache || Date.now() - lastCloudRowsTs > ttl) {
      lastCloudRowsCache = null;
      lastCloudRowsTs = 0;
      return null;
    }
    const rows = lastCloudRowsCache;
    lastCloudRowsCache = null;
    lastCloudRowsTs = 0;
    return rows;
  }

  function parseRowTimestampMs(row) {
    if (!row || typeof row !== 'object') return NaN;
    const raw =
      row.Timestamp !== undefined
        ? row.Timestamp
        : row.timestamp !== undefined
          ? row.timestamp
          : row['时间戳'] !== undefined
            ? row['时间戳']
            : row['時間戳'];
    if (raw === undefined || raw === null || raw === '') return NaN;
    if (typeof raw === 'number') return raw;
    return Date.parse(String(raw));
  }

  function extractKeyCellValue(row) {
    if (!row || typeof row !== 'object') return '';
    if (row.score !== undefined && row.score !== null && String(row.score).trim() !== '') {
      return String(row.score).trim();
    }
    const fallback = row.key !== undefined ? row.key : row.passkey !== undefined ? row.passkey : row['键值/口令'];
    return fallback !== undefined && fallback !== null ? String(fallback).trim() : '';
  }

  function matchCloudWindowRow(rows, rawKey, windowCfg, systemName) {
    if (!Array.isArray(rows) || !rawKey) return null;
    const targetKey = String(rawKey).trim();
    if (!targetKey) return null;
    const win = windowCfg || AQ.passkeyRecordWindow || {};
    const startMs = win.startIso ? Date.parse(win.startIso) : NaN;
    const endMs = win.endIso ? Date.parse(win.endIso) : NaN;
    const targetSys = String(systemName || AQ.systemName || '').trim();

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r || typeof r !== 'object') continue;
      const cls = String(r.classID || r['班级/系统'] || '').trim();
      if (targetSys && cls !== targetSys) continue;

      const dt = String(r.dateID || '').trim();
      if (dt.indexOf('V2_BATCH') === 0) continue;

      if (!isNaN(startMs) && !isNaN(endMs)) {
        const tsMs = parseRowTimestampMs(r);
        if (isNaN(tsMs) || tsMs < startMs || tsMs > endMs) continue;
      }

      const cellVal = extractKeyCellValue(r);
      if (cellVal !== '' && cellVal === targetKey) {
        return {
          classID: cls || targetSys,
          studentID: String(r.studentID || r['学号'] || AQ.defaultStudentId).trim() || AQ.defaultStudentId,
          timestamp: r.Timestamp || r.timestamp || '',
          dateID: dt,
        };
      }
    }
    return null;
  }

  function getStoredAuth() {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(AQ.sessionStorageKey);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.authenticated && parsed.sid) {
            return parsed;
          }
        }
      }
    } catch (e) {
      // ignore
    }
    return null;
  }

  async function restoreSession() {
    const lsAuth = getStoredAuth();
    if (lsAuth) return lsAuth;
    if (DB && typeof DB.getMeta === 'function') {
      const dbAuth = await DB.getMeta('device_auth', null);
      if (dbAuth && dbAuth.authenticated && dbAuth.sid) {
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(AQ.sessionStorageKey, JSON.stringify(dbAuth));
          }
        } catch (e) {
          // ignore
        }
        return dbAuth;
      }
    }
    return null;
  }

  async function verifyPasskey(rawInput, options) {
    const key = String(rawInput || '').trim();
    if (!key) {
      return { ok: false, error: '请输入学习口令' };
    }
    const opts = options || {};
    const upperKey = key.toUpperCase();

    // 1. Check legacy local salted SHA-256 hash (USER01 offline/CORS support)
    let hashMatched = false;
    if (!opts.cloudOnly && CRYPTO && typeof CRYPTO.sha256Hex === 'function') {
      const digest = await CRYPTO.sha256Hex(AQ.passkeySalt + ':' + upperKey);
      const allowed = Array.isArray(AQ.passkeyHashes) ? AQ.passkeyHashes : [];
      hashMatched = allowed.indexOf(digest) >= 0;
    }

    let remoteVerified = false;
    let verifySource = 'salted_sha256';
    let resolvedClassID = AQ.systemName;
    let resolvedStudentID = AQ.defaultStudentId;
    let cloudFetchFailed = false;

    // 2. Verify against GAS cloud Sheet data within 2026-12-09 22:00-23:00 (UTC+8)
    //    Requires strict cell equality (`cellVal === key`) to pass.
    const shouldQueryCloud =
      !hashMatched &&
      (!opts.mockMode || Boolean(opts.transportFn) || Boolean(opts.snapshotData)) &&
      API &&
      typeof API.fetchSheetData === 'function';

    if (shouldQueryCloud) {
      const win = opts.recordWindow || AQ.passkeyRecordWindow || {};
      try {
        const fetchOpts = {
          timeoutMs: opts.timeoutMs || AQ.passkeyFetchTimeoutMs || 45000,
        };
        if (typeof opts.transportFn === 'function') fetchOpts.transportFn = opts.transportFn;
        if (opts.snapshotData) fetchOpts.snapshotData = opts.snapshotData;

        const res = await API.fetchSheetData(
          {
            action: 'verify_key',
            system: AQ.systemName,
            key: key,
            start_iso: win.startIso || '',
            end_iso: win.endIso || '',
          },
          fetchOpts
        );

        const isTrustedSource =
          res &&
          (res.source === 'live_sheet' ||
            Boolean(opts.transportFn) ||
            Boolean(opts.snapshotData));

        if (!isTrustedSource) {
          cloudFetchFailed = true;
        } else if (res.data && res.data.verified === true) {
          remoteVerified = true;
          verifySource = 'live_sheet_window';
          if (res.data.classID) resolvedClassID = String(res.data.classID).trim();
          if (res.data.studentID) resolvedStudentID = String(res.data.studentID).trim();
        } else {
          const rows = Array.isArray(res.data)
            ? res.data
            : res.data && Array.isArray(res.data.rows)
              ? res.data.rows
              : null;
          if (rows) {
            if (res.source === 'live_sheet') {
              lastCloudRowsCache = rows;
              lastCloudRowsTs = Date.now();
            }
            const matched = matchCloudWindowRow(rows, key, win, AQ.systemName);
            if (matched) {
              remoteVerified = true;
              verifySource = 'live_sheet_window';
              resolvedClassID = matched.classID || AQ.systemName;
              resolvedStudentID = matched.studentID || AQ.defaultStudentId;
            }
          }
        }
      } catch (e) {
        cloudFetchFailed = true;
      }
    }

    if (!remoteVerified && !hashMatched) {
      if (cloudFetchFailed) {
        return { ok: false, error: '无法连接云端 GAS 验证口令，请检查网络后重试' };
      }
      return { ok: false, error: '口令无效，请核对后重试' };
    }

    const session = {
      authenticated: true,
      classID: resolvedClassID,
      studentID: resolvedStudentID,
      sid: resolvedClassID + '_' + resolvedStudentID,
      deviceId: 'DEV_' + Math.random().toString(36).slice(2, 10).toUpperCase(),
      verifySource: remoteVerified ? verifySource : 'salted_sha256',
      verifiedAt: Date.now(),
    };

    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(AQ.sessionStorageKey, JSON.stringify(session));
      }
    } catch (e) {
      // ignore
    }
    if (DB && typeof DB.setMeta === 'function') {
      await DB.setMeta('device_auth', session);
    }

    return { ok: true, session: session };
  }

  async function logout() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(AQ.sessionStorageKey);
      }
    } catch (e) {
      // ignore
    }
    if (DB && typeof DB.setMeta === 'function') {
      await DB.setMeta('device_auth', null);
    }
  }

  return {
    restoreSession: restoreSession,
    verifyPasskey: verifyPasskey,
    consumeCachedCloudRows: consumeCachedCloudRows,
    matchCloudWindowRow: matchCloudWindowRow,
    logout: logout,
  };
});
