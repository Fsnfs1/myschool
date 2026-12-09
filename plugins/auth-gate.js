/**
 * plugins/auth-gate.js
 * Single-input passkey gate ("请输入学习口令").
 * Verifies against Google Sheet (`小学刷题系统` / `USER01` / key entered on 2026-12-09 16:00-17:00)
 * via MathCoreApi.fetchSheetData, with salted SHA-256 fallback so offline/CORS devices work seamlessly.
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
    sessionStorageKey: 'AQS_V1_DEVICE_AUTH',
  };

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

    // 1. Check remote Sheet via low-frequency GAS Sheet Reader (unless mock/offline)
    let remoteVerified = false;
    let verifySource = 'local_hash';
    if (!opts.mockMode && API && typeof API.fetchSheetData === 'function') {
      try {
        const res = await API.fetchSheetData({
          action: 'verify_key',
          system: AQ.systemName,
          student_id: AQ.defaultStudentId,
          key: upperKey,
        });
        const rows = Array.isArray(res && res.data)
          ? res.data
          : res && res.data && Array.isArray(res.data.rows)
            ? res.data.rows
            : null;
        if (res && res.data && res.data.verified === true) {
          remoteVerified = true;
          verifySource = 'live_sheet';
        } else if (rows && rows.length > 0) {
          const match = rows.some(function (r) {
            const k = String(r.key || r.passkey || r.score || '').trim().toUpperCase();
            return k === upperKey || k.indexOf(upperKey) >= 0;
          });
          if (match) {
            remoteVerified = true;
            verifySource = 'live_sheet';
          }
        }
      } catch (e) {
        // Fallback to local salted SHA-256 verification
      }
    }

    // 2. Salted SHA-256 verification (supports live offline / CORS-restricted fallback)
    let hashMatched = false;
    if (CRYPTO && typeof CRYPTO.sha256Hex === 'function') {
      const digest = await CRYPTO.sha256Hex(AQ.passkeySalt + ':' + upperKey);
      const allowed = Array.isArray(AQ.passkeyHashes) ? AQ.passkeyHashes : [];
      hashMatched = allowed.indexOf(digest) >= 0;
    }

    if (!remoteVerified && !hashMatched) {
      return { ok: false, error: '口令无效，请核对后重试' };
    }

    const session = {
      authenticated: true,
      classID: AQ.systemName,
      studentID: AQ.defaultStudentId,
      sid: AQ.systemName + '_' + AQ.defaultStudentId,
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
    logout: logout,
  };
});
