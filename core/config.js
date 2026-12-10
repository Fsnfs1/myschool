/**
 * core/config.js
 * Single source of truth for endpoints, sync intervals, security parameters,
 * arena schedules, game anti-addiction, and default bonus rules.
 * Works as both ES Module and UMD/window global (`window.MathCoreConfig`).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MathCoreConfig = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  const CONFIG = {
    version: '2.0.0-20261106',

    // === Single Backend Endpoints (replaces 32 hardcoded occurrences) ===
    endpoints: {
      googleFormUrl:
        'https://docs.google.com/forms/u/0/d/e/1FAIpQLSdx3FtrgG-797z1E1CV_QwjNHt6cg2In1XEAg_uExSvWnnktA/formResponse',
      formFields: {
        classID: 'entry.36224366',
        studentID: 'entry.600557645',
        dateID: 'entry.1143025062',
        score: 'entry.330929545',
      },
      gasDriveUploaderUrl:
        'https://script.google.com/macros/s/AKfycbxHiDywZdukQyqlvKbNzs-1eFSR7I8cXLSJwbai184WUPhJhL0fUWNM_dIXLNKXQSTL/exec',
      gasSheetReaderUrl:
        'https://script.google.com/macros/s/AKfycbyYkHKdrDMimF5G9V_ofGdNKBr4qH2hSV5D3405tvygBdiC_JFQo-3x-tSsW7Tzxfxm/exec',
      driveFolderId: '1rfQ5Wib8lciLYFTGUkSRDWqKpOuPiY6J',
    },

    // === Sync Policy (D1) ===
    sync: {
      practiceIntervalMs: 24 * 60 * 60 * 1000, // >= 24 hours for offline practice
      onlineBatchIntervalMs: 60 * 1000,        // 1 minute micro-batch for online/exam/game
      maxEventsPerFormPost: 40,                // split large 1-min batches safely under Form URL limits
      networkProbeTimeoutMs: 3500,
      netwatchIntervalMs: 30 * 1000,           // probe every 30s
    },

    // === Crypto Parameters (S1, S2, S4, D6) ===
    crypto: {
      pbkdf2Iterations: 100000,
      saltPrefix: 'MATHPLATFORM_V2_SALT',
      consentVersion: '2026-11-v1',
    },

    // === Adaptive Engine Defaults (D4, D8 — shared across all question banks) ===
    adaptiveDefaults: {
      baseQuota: 25,
      maxQuota: 60,
      hastyThresholdMs: 3000,
      hastyAddCount: 5,
      wrongStreakTrigger: 3,
      wrongStreakAddCount: 3,
      maliciousAllSelectedStreak: 3,
      maliciousHastyCount: 5,
      maliciousSamePatternStreak: 4,
      maliciousTargetQuota: 60,
      prioritizePrevRoundWrong: true,
      tierOrder: [
        [4, 0.5],
        [6, 0.2],
        [8, 0.3],
      ],
    },

    // === Bonus Cap Defaults (D5) ===
    bonusDefaults: {
      drillThresholdScore: 80, // >80 gets +1 quiz score per 1 pt above 80
      pointsPerExtraScore: 1,
      defaultCapScore: 60,     // teacher-configurable per quiz
    },

    // === 1204 大測三強化訓練動態閾值加分 & 30 分鐘限時 ===
    bonus1204: {
      capScore: 60,
      drillStepBase: 60,
      drillStepInc: 20,
      gameStepBase: 1500,
      gameStepInc: 500,
      gameMinQualifyingScore: 500,
    },
    drill1204: {
      dailyFreeLimitMs: 30 * 60 * 1000,
      warnRemainingMs: 5 * 60 * 1000,
      pointsPer10MinExtra: 20,
      maxExtraMinutesPerDay: 60,
    },

    // === Math Games & Anti-Addiction (A11, D10) ===
    games: {
      dailyFreeLimitMs: 30 * 60 * 1000, // 30 minutes per day
      warnRemainingMs: 5 * 60 * 1000,   // warn when 5 minutes left
      pointsPer10MinExtra: 20,          // 20 points -> +10 minutes
      maxExtraMinutesPerDay: 60,
      catalog: [
        {
          id: 'trig-ratio',
          title: '三角比極速挑戰',
          path: 'games/328.HTML',
          mobilePath: 'games/328-mobile.html',
          scoringMode: 'native',
        },
        {
          id: 'bash-nim',
          title: '高級巴什博弈挑戰',
          path: 'games/2.HTML',
          mobilePath: 'games/2-mobile.html',
          scoringMode: 'win_speed', // Win = 100 + max(0, 60 - durationSec)
        },
        {
          id: 'ring-nim',
          title: '高級套圈博弈挑戰',
          path: 'games/4.html',
          mobilePath: 'games/4-mobile.html',
          scoringMode: 'win_speed', // Win = 100 + max(0, 60 - durationSec)
        },
        {
          id: 'drill3-4cd',
          title: '指對秘境：高一大測三過三關',
          path: 'games/1204-4cd.html',
          scoringMode: 'native',
          classes: ['4C', '4D', '高階數學建模'],
          is1204Game: true,
        },
        {
          id: 'drill3-5bc',
          title: '數列排陣：高二文大測三過三關',
          path: 'games/1204-5bc.html',
          scoringMode: 'native',
          classes: ['5B', '5C', '高階數學建模'],
          is1204Game: true,
        },
      ],
    },

    // === Online Arena Schedule (A12, D7 — Macau UTC+8) ===
    arena: {
      timezoneOffsetMinutes: 480, // UTC+8 (Macau)
      weekdayWindow: { start: '17:00', end: '19:30' },
      weekendHolidayWindow: { start: '08:00', end: '19:30' },
      pairConfirmWindowMs: 60 * 1000, // 1 minute mutual accept window
      pollIntervalMs: 5000,
      maxLobbyWaitMs: 120 * 1000,
      // Teacher can update Macau public holidays in Teacher Console (YYYY-MM-DD)
      macauHolidays: [
        '2026-11-02',
        '2026-12-08',
        '2026-12-20',
        '2026-12-21',
        '2026-12-22',
        '2026-12-24',
        '2026-12-25',
        '2027-01-01',
      ],
    },

    // === A11 5-Game Anonymous Online PVP (08:00–20:00 Macau UTC+8) ===
    multiplayer: {
      timezoneOffsetMinutes: 480, // UTC+8 (Macau)
      openStartHour: 8,           // 08:00 inclusive
      openEndHour: 20,            // 20:00 exclusive (08:00–20:00)
      acceptCountdownSec: 5,      // 5s match confirmation countdown (default accept)
      turnTimeoutSec: 10,         // 10s max wait per turn in turn-based games (auto random move)
      peerSlotCount: 20,          // PeerJS deterministic matchmaking lobby slots
      p2pFallbackMs: 10000,       // Fallback to WebSocket relay after 10s
      wsRelayUrl: '',             // Optional Cloudflare Worker WebSocket relay URL
    },

    // === Points Economy Rules (A13) ===
    pointsRules: {
      practiceCorrect: 1,
      drillCorrect: 2,
      adaptiveExtraCorrect: 3,
      reviewRetestCorrect: 1,
      arenaWin: 10,
      arenaLoss: 2,
      gameTop10Daily: 5,
      game1204Play: 5,
      streak7Days: 10,
      dailyEarnCap: 150,
    },

    // === Adaptive Quiz System v1 Config ===
    adaptiveQuiz: {
      systemName: '小学刷题系统',
      defaultStudentId: 'USER01',
      passkeySalt: 'AQS_V1_PASSKEY_SALT',
      passkeyHashes: [
        'ba5b0568d6150391766590c1d05a30857367a62cb07643b541787eedd6f97dbd',
      ],
      passkeyRecordWindow: {
        startIso: '2026-12-09T22:00:00+08:00',
        endIso: '2026-12-09T23:00:00+08:00',
      },
      passkeyFetchTimeoutMs: 90000,
      banksManifestUrl: 'banks/manifest.json',
      gamesCatalogUrl: 'games/catalog.json',
      defaultRoundSize: 10,
      fatigueRoundSize: 5,
      sessionStorageKey: 'AQS_V1_DEVICE_AUTH',
    },

    // === Cross-Platform TTS Engine Config (Android / iOS / Desktop) ===
    tts: {
      enabled: true,
      defaultLang: 'zh-CN',
      defaultRate: 0.95,
      defaultAutoRead: true,
      engineMode: 'auto', // 'auto' | 'system' | 'cloud'
      cloudEndpoint: '',  // Optional HTTPS proxy (e.g. Cloudflare Worker -> Azure/Edge/OpenAI TTS) returning audio/mpeg
      cloudMethod: 'POST',
      cloudVoice: 'zh-CN-XiaoxiaoNeural',
      cloudTimeoutMs: 4500,
    },

    // === Storage Keys ===
    storageKeys: {
      dbName: 'MathPlatformV2DB',
      eventLogStore: 'interaction_events',
      outboxKey: 'MP_V2_OUTBOX',
      lastPracticeSyncKey: 'MP_V2_LAST_PRACTICE_SYNC_TS',
      lastOnlineSyncKey: 'MP_V2_LAST_ONLINE_SYNC_TS',
      sessionKey: 'MP_V2_SESSION',
      consentKeyPrefix: 'MP_V2_CONSENT_',
      gamePlaytimePrefix: 'MP_V2_GAME_TIME_',
      drill1204TimePrefix: 'MP_V2_DRILL1204_TIME_',
      pointsCachePrefix: 'MP_V2_POINTS_',
      seqCounterKey: 'MP_V2_SEQ_COUNTER',
    },
  };

  return CONFIG;
});
