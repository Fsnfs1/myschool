/**
 * plugins/tts-engine.js
 * Cross-platform synchronized Text-to-Speech (TTS) engine for Android, iOS/iPadOS, and Desktop.
 *
 * Architecture:
 * - Tier 1 (Zero-Server Default): Browser Web Speech API (window.speechSynthesis) with
 *   smart Chinese voice ranking, 65-char sentence chunking (avoids Chrome 15s cutoff & Android truncation),
 *   user-gesture synchronous speak(), start watchdog for blocked autoplay, and chunk-level pause/resume.
 * - Tier 2 (Optional Cloud Neural TTS): HTTPS endpoint returning audio/mpeg (e.g. Cloudflare Worker
 *   proxying Azure / OpenAI TTS) with LRU objectURL cache and automatic fallback to Tier 1 on error/offline.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.AdaptiveTTS = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  const PREFS_STORAGE_KEY = 'AQS_V1_TTS_PREFS';
  const MAX_CACHE_ENTRIES = 40;
  const DEFAULT_CHUNK_MAX_LEN = 65;

  let activeUtterance = null; // Strong module reference prevents premature GC in Chromium/Safari
  let sharedAudioEl = null;
  let gestureUnlocked = false;
  let cachedVoices = [];
  const voiceListeners = [];
  const cloudCache = new Map(); // cacheKey -> objectURL

  const state = {
    playToken: 0,
    status: 'idle', // 'idle' | 'speaking' | 'paused' | 'blocked' | 'error'
    chunks: [],
    currentChunkIdx: 0,
    callbacks: {},
    options: {},
    watchdogTimer: null,
    retryTimer: null,
    abortCtrl: null,
    retriedOnce: false,
    activeTier: 'system', // 'system' | 'cloud'
  };

  function getConfig() {
    const cfg = (typeof globalThis !== 'undefined' && globalThis.MathCoreConfig && globalThis.MathCoreConfig.tts) || {};
    return {
      enabled: cfg.enabled !== false,
      defaultLang: cfg.defaultLang || 'zh-CN',
      defaultRate: Number(cfg.defaultRate) > 0 ? Number(cfg.defaultRate) : 0.95,
      defaultAutoRead: cfg.defaultAutoRead !== false,
      engineMode: cfg.engineMode || 'auto',
      cloudEndpoint: String(cfg.cloudEndpoint || '').trim(),
      cloudMethod: cfg.cloudMethod || 'POST',
      cloudVoice: cfg.cloudVoice || 'zh-CN-XiaoxiaoNeural',
      cloudTimeoutMs: Number(cfg.cloudTimeoutMs) > 0 ? Number(cfg.cloudTimeoutMs) : 4500,
    };
  }

  function getSynth() {
    if (typeof window !== 'undefined' && window.speechSynthesis) return window.speechSynthesis;
    if (typeof globalThis !== 'undefined' && globalThis.speechSynthesis) return globalThis.speechSynthesis;
    return null;
  }

  function clampRate(val) {
    const n = Number(val);
    if (isNaN(n)) return getConfig().defaultRate;
    return Math.min(1.6, Math.max(0.6, Number(n.toFixed(2))));
  }

  function getPrefs() {
    const cfg = getConfig();
    const defaults = {
      autoReadOnStep: cfg.defaultAutoRead,
      rate: clampRate(cfg.defaultRate),
      voiceURI: '',
      engineMode: cfg.engineMode || 'auto',
      cloudEndpointOverride: '',
    };
    try {
      if (typeof localStorage === 'undefined') return defaults;
      const raw = localStorage.getItem(PREFS_STORAGE_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return defaults;
      return {
        autoReadOnStep: parsed.autoReadOnStep !== undefined ? Boolean(parsed.autoReadOnStep) : defaults.autoReadOnStep,
        rate: parsed.rate !== undefined ? clampRate(parsed.rate) : defaults.rate,
        voiceURI: typeof parsed.voiceURI === 'string' ? parsed.voiceURI : '',
        engineMode:
          parsed.engineMode === 'system' || parsed.engineMode === 'cloud' || parsed.engineMode === 'auto'
            ? parsed.engineMode
            : defaults.engineMode,
        cloudEndpointOverride:
          typeof parsed.cloudEndpointOverride === 'string' ? parsed.cloudEndpointOverride.trim() : '',
      };
    } catch (_) {
      return defaults;
    }
  }

  function setPrefs(partial) {
    const next = Object.assign({}, getPrefs(), partial || {});
    next.rate = clampRate(next.rate);
    next.autoReadOnStep = Boolean(next.autoReadOnStep);
    next.voiceURI = typeof next.voiceURI === 'string' ? next.voiceURI : '';
    if (next.engineMode !== 'auto' && next.engineMode !== 'system' && next.engineMode !== 'cloud') {
      next.engineMode = 'auto';
    }
    next.cloudEndpointOverride = typeof next.cloudEndpointOverride === 'string' ? next.cloudEndpointOverride.trim() : '';
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
      }
    } catch (_) {}
    return next;
  }

  function detectPlatform(uaOverride, maxTouchOverride) {
    const nav = typeof navigator !== 'undefined' ? navigator : {};
    const ua = String(uaOverride !== undefined ? uaOverride : (nav.userAgent || ''));
    const maxTouch = maxTouchOverride !== undefined ? maxTouchOverride : (Number(nav.maxTouchPoints) || 0);

    let os = 'other';
    if (/iPad|iPhone|iPod/i.test(ua) || (/Macintosh/i.test(ua) && maxTouch > 1)) {
      os = 'ios';
    } else if (/Android/i.test(ua)) {
      os = 'android';
    } else if (/Windows/i.test(ua)) {
      os = 'windows';
    } else if (/Macintosh|Mac OS X/i.test(ua)) {
      os = 'macos';
    }

    let browser = 'other';
    if (/MicroMessenger/i.test(ua)) {
      browser = 'wechat';
    } else if (/Edg|EdgA|EdgiOS/i.test(ua)) {
      browser = 'edge';
    } else if (/Chrome|CriOS/i.test(ua)) {
      browser = 'chrome';
    } else if (/Firefox|FxiOS/i.test(ua)) {
      browser = 'firefox';
    } else if (/Safari/i.test(ua)) {
      browser = 'safari';
    }

    return { os: os, browser: browser, isMobile: os === 'ios' || os === 'android' };
  }

  function isChineseLang(lang) {
    const l = String(lang || '').toLowerCase().replace('_', '-');
    return l === 'zh' || l.indexOf('zh-') === 0 || l.indexOf('cmn') === 0 || l.indexOf('yue') === 0;
  }

  function scoreChineseVoice(v) {
    if (!v) return -9999;
    const lang = String(v.lang || '').toLowerCase().replace('_', '-');
    const name = String(v.name || '');
    const uri = String(v.voiceURI || '');
    const combined = name + ' ' + uri;

    if (!isChineseLang(lang) && !/chinese|mandarin|putonghua|中文|普通话|國語|国语|婷婷|晓晓|云希/i.test(combined)) {
      return -9999;
    }

    let score = 0;
    if (lang === 'zh-cn' || lang.indexOf('zh-hans') === 0 || lang.indexOf('cmn-hans') === 0) {
      score += 100;
    } else if (lang === 'zh-sg') {
      score += 70;
    } else if (lang === 'zh-tw' || lang.indexOf('zh-hant') === 0) {
      score += 55;
    } else if (lang === 'zh-hk' || lang === 'zh-mo') {
      score += 20;
    } else {
      score += 40;
    }

    if (/xiaoxiao|xiaoyi|yunxi|yunyang|晓晓|晓伊|云希|云扬/i.test(combined)) score += 80;
    if (/natural|neural|online/i.test(combined)) score += 40;
    if (/ting-?ting|yu-?shu|li-?mu|meijia|siri|婷婷|雨舒|美佳/i.test(combined)) score += 65;
    if (/enhanced|premium|优化|增强/i.test(combined)) score += 30;
    if (/google.*(普通话|zh[-_]cn|mandarin)|putonghua/i.test(combined)) score += 55;
    if (/yaoyao|huihui|kangkang|瑶瑶|慧慧|康康/i.test(combined)) score += 35;

    if (/cantonese|yue|hakka|whisper|novelty|粤语|廣東話|广东话|sinji|sin-ji|hiujin/i.test(combined)) {
      score -= 60;
    }
    if (v.default) score += 5;
    return score;
  }

  function readRawVoices(voicesOverride) {
    if (Array.isArray(voicesOverride)) return voicesOverride.slice();
    const synth = getSynth();
    if (!synth || typeof synth.getVoices !== 'function') return [];
    try {
      const list = synth.getVoices();
      if (Array.isArray(list) && list.length > 0) {
        cachedVoices = list.slice();
        return list.slice();
      }
    } catch (_) {}
    return cachedVoices.slice();
  }

  function getChineseVoices(voicesOverride) {
    const raw = readRawVoices(voicesOverride);
    return raw
      .map(function (v) { return { voice: v, score: scoreChineseVoice(v) }; })
      .filter(function (item) { return item.score > -500; })
      .sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score;
        return String(a.voice.name || '').localeCompare(String(b.voice.name || ''));
      })
      .map(function (item) { return item.voice; });
  }

  function selectBestVoice(preferredUri, voicesOverride) {
    const chinese = getChineseVoices(voicesOverride);
    if (chinese.length === 0) return null;
    if (preferredUri) {
      const exact = chinese.find(function (v) {
        return v.voiceURI === preferredUri || v.name === preferredUri;
      });
      if (exact) return exact;
    }
    return chinese[0];
  }

  function getActiveCloudEndpoint() {
    const prefs = getPrefs();
    const cfg = getConfig();
    if (prefs.engineMode === 'system') return '';
    return prefs.cloudEndpointOverride || cfg.cloudEndpoint || '';
  }

  function shouldUseCloudTier(options) {
    const opts = options || {};
    if (opts.forceSystem) return false;
    const prefs = getPrefs();
    if (prefs.engineMode === 'system') return false;
    const endpoint = getActiveCloudEndpoint();
    if (!endpoint) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    if (typeof Audio === 'undefined' || typeof fetch !== 'function') return false;
    return true;
  }

  function getPlatformTip(plat, hasChineseVoice, usingCloud) {
    if (usingCloud) {
      return '当前已启用云端神经网络语音，安卓 / 苹果 / 电脑端均可获得一致的老师真人感朗读。';
    }
    if (plat.os === 'ios') {
      return '苹果设备提示：若听不到声音，请确认机身侧边静音拨片未开启；可在「设置 → 辅助功能 → 朗读内容 → 声音 → 中文」下载“增强型/Siri”普通话音色。';
    }
    if (plat.os === 'android') {
      if (plat.browser === 'wechat') {
        return '微信内置浏览器可能限制自动朗读，建议点击右上角「在浏览器打开」（Chrome / Edge），并在手机「设置 → 文字转语音(TTS)」中启用中文语音包。';
      }
      if (!hasChineseVoice) {
        return '安卓设备未检测到本地中文语音包：请在手机「设置 → 系统/辅助功能 → 文字转语音(TTS)输出」安装或启用中文语音引擎，也可手动点击播放尝试系统默认朗读。';
      }
      return '安卓设备提示：若朗读停顿或偏机械，可在手机「设置 → 文字转语音(TTS)」切换语音引擎，或使用 Edge / Chrome 浏览器获得更流畅播放。';
    }
    if (plat.os === 'windows') {
      return '电脑端提示：推荐使用 Microsoft Edge 浏览器，可免费调用“Microsoft Xiaoxiao Online (Natural)”自然女声进行老师讲解朗读。';
    }
    if (plat.os === 'macos') {
      return 'Mac 提示：可在「系统设置 → 辅助功能 → 朗读内容」下载普通话“增强型/Siri”语音，或使用 Edge / Chrome 浏览器。';
    }
    return '若当前设备无法发声，请检查系统音量与浏览器语音合成权限。';
  }

  function getDeviceSupportInfo(voicesOverride) {
    const plat = detectPlatform();
    const synth = getSynth();
    const hasSpeechSynthesis = Boolean(synth && typeof synth.speak === 'function');
    const hasAudio = typeof Audio !== 'undefined';
    const chineseVoices = getChineseVoices(voicesOverride);
    const prefs = getPrefs();
    const best = selectBestVoice(prefs.voiceURI, voicesOverride);
    const cloudEndpoint = getActiveCloudEndpoint();
    const online = typeof navigator === 'undefined' || navigator.onLine !== false;
    const usingCloud = Boolean(cloudEndpoint && prefs.engineMode !== 'system' && online && hasAudio);

    let engineType = 'none';
    if (usingCloud) engineType = 'cloud';
    else if (hasSpeechSynthesis) engineType = 'system';

    return {
      os: plat.os,
      browser: plat.browser,
      isMobile: plat.isMobile,
      hasSpeechSynthesis: hasSpeechSynthesis,
      hasAudio: hasAudio,
      hasChineseVoice: chineseVoices.length > 0,
      chineseVoiceCount: chineseVoices.length,
      activeVoiceName: usingCloud ? ('云端神经语音 (' + getConfig().cloudVoice + ')') : (best ? best.name : '系统默认中文引擎'),
      engineType: engineType,
      cloudConfigured: Boolean(cloudEndpoint),
      tip: getPlatformTip(plat, chineseVoices.length > 0, usingCloud),
    };
  }

  function normalizeTextForSpeech(text) {
    let s = String(text || '');
    if (!s.trim()) return '';

    // 1. Strip LaTeX delimiters
    s = s.replace(/\$\$([\s\S]*?)\$\$/g, ' $1 ');
    s = s.replace(/\$([^$]+)\$/g, ' $1 ');

    // 2. Convert common LaTeX commands to spoken Chinese
    s = s.replace(/\\frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, '$2分之$1');
    s = s.replace(/\\times/g, ' 乘以 ');
    s = s.replace(/\\div/g, ' 除以 ');
    s = s.replace(/\\cdot/g, ' 乘 ');
    s = s.replace(/\\leq?/g, ' 小于等于 ');
    s = s.replace(/\\geq?/g, ' 大于等于 ');
    s = s.replace(/\\neq?/g, ' 不等于 ');
    s = s.replace(/\\approx/g, ' 约等于 ');
    s = s.replace(/\\angle/g, ' 角');
    s = s.replace(/\^\s*\{\s*\\circ\s*\}/g, '度');
    s = s.replace(/\^\s*\\circ/g, '度');
    s = s.replace(/\\circ/g, '度');
    s = s.replace(/\\text\s*\{([^{}]*)\}/g, '$1');
    s = s.replace(/\\[a-zA-Z]+/g, ' ');
    s = s.replace(/[{}]/g, '');

    // 3. Convert math & elementary symbols
    s = s.replace(/×/g, ' 乘以 ');
    s = s.replace(/÷/g, ' 除以 ');
    s = s.replace(/≥/g, ' 大于等于 ');
    s = s.replace(/≤/g, ' 小于等于 ');
    s = s.replace(/≠/g, ' 不等于 ');
    s = s.replace(/≈/g, ' 约等于 ');
    s = s.replace(/=/g, ' 等于 ');
    s = s.replace(/∠/g, '角');
    s = s.replace(/(\d+)\s*°/g, '$1度');
    s = s.replace(/°/g, '度');

    // 4. Strip emojis & UI arrows/checkmarks
    try {
      s = s.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '');
    } catch (_) {
      // Fallback for older JS engines without /u property ranges
      s = s.replace(/[🌟💬✓✔✗→←🔊⏸▶🎓🔥✍️📖🎉🙋⚠️📦⚙️🔄]/g, '');
    }
    s = s.replace(/[✓✔✗✕✖→←↑↓▶⏸⏹🔊🔇]/g, ' ');

    // 5. Clean brackets and ellipses so TTS engines pause naturally instead of reading punctuation names
    s = s.replace(/[「」『』【】]/g, ' ');
    s = s.replace(/……|\.{3,}/g, '，');
    s = s.replace(/\r?\n+/g, '。');
    s = s.replace(/\s{2,}/g, ' ');
    s = s.replace(/([。！？；，])\s*[。！？；，]+/g, '$1');

    return s.trim();
  }

  function sliceLongPhrase(phrase, maxLen) {
    const out = [];
    const parts = phrase.split(/([，、：,:])/);
    let buf = '';
    for (let i = 0; i < parts.length; i++) {
      const piece = parts[i];
      if (!piece) continue;
      if ((buf + piece).length <= maxLen) {
        buf += piece;
      } else {
        if (buf.trim()) out.push(buf.trim());
        if (piece.length > maxLen) {
          for (let j = 0; j < piece.length; j += maxLen) {
            const sub = piece.slice(j, j + maxLen).trim();
            if (sub) out.push(sub);
          }
          buf = '';
        } else {
          buf = piece;
        }
      }
    }
    if (buf.trim()) out.push(buf.trim());
    return out;
  }

  function splitIntoChunks(input, maxLen) {
    const limit = Math.max(20, Number(maxLen) || DEFAULT_CHUNK_MAX_LEN);
    const segments = Array.isArray(input)
      ? input
      : [{ section: 'content', text: String(input || '') }];

    const chunks = [];
    segments.forEach(function (seg) {
      if (!seg) return;
      const clean = normalizeTextForSpeech(seg.text || '');
      if (!clean) return;
      const section = seg.section || 'content';

      const rawSentences = clean.split(/([。！？；!?;\n]+)/);
      let current = '';
      for (let i = 0; i < rawSentences.length; i++) {
        const part = rawSentences[i];
        if (!part) continue;
        if (/^[。！？；!?;\n]+$/.test(part)) {
          current += part;
          if (current.trim()) {
            if (current.trim().length <= limit) {
              chunks.push({ section: section, text: current.trim(), index: chunks.length });
            } else {
              sliceLongPhrase(current.trim(), limit).forEach(function (sub) {
                chunks.push({ section: section, text: sub, index: chunks.length });
              });
            }
          }
          current = '';
        } else if ((current + part).length > limit && current.trim()) {
          sliceLongPhrase(current.trim(), limit).forEach(function (sub) {
            chunks.push({ section: section, text: sub, index: chunks.length });
          });
          current = part;
        } else {
          current += part;
        }
      }

      if (current.trim()) {
        if (current.trim().length <= limit) {
          chunks.push({ section: section, text: current.trim(), index: chunks.length });
        } else {
          sliceLongPhrase(current.trim(), limit).forEach(function (sub) {
            chunks.push({ section: section, text: sub, index: chunks.length });
          });
        }
      }
    });

    return chunks;
  }

  function clearTimers() {
    if (state.watchdogTimer) {
      clearTimeout(state.watchdogTimer);
      state.watchdogTimer = null;
    }
    if (state.retryTimer) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    if (state.abortCtrl) {
      try { state.abortCtrl.abort(); } catch (_) {}
      state.abortCtrl = null;
    }
  }

  function getSharedAudio() {
    if (!sharedAudioEl && typeof Audio !== 'undefined') {
      sharedAudioEl = new Audio();
      sharedAudioEl.preload = 'auto';
    }
    return sharedAudioEl;
  }

  function unlockAudioElementIfNeeded() {
    gestureUnlocked = true;
    if (!getActiveCloudEndpoint()) return;
    const audio = getSharedAudio();
    if (!audio) return;
    try {
      // Short silent WAV unlock for iOS Safari HTMLAudioElement
      if (!audio.src) {
        audio.src = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
        const p = audio.play();
        if (p && typeof p.then === 'function') {
          p.then(function () {
            audio.pause();
            audio.currentTime = 0;
          }).catch(function () {});
        }
      }
    } catch (_) {}
  }

  function installGlobalUnlockAndLifecycle() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const onGesture = function () {
      unlockAudioElementIfNeeded();
    };
    ['touchstart', 'pointerdown', 'click'].forEach(function (evtName) {
      document.addEventListener(evtName, onGesture, { passive: true, once: true });
    });

    window.addEventListener('pagehide', function () {
      stop();
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden && state.status === 'speaking') {
        stop();
      }
    });
  }

  function primeVoices() {
    const synth = getSynth();
    if (!synth) return;
    const notify = function () {
      const list = readRawVoices();
      const ch = getChineseVoices(list);
      voiceListeners.forEach(function (cb) {
        try { cb(ch); } catch (_) {}
      });
    };
    readRawVoices();
    if (typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', notify);
    } else if ('onvoiceschanged' in synth) {
      synth.onvoiceschanged = notify;
    }
    // Android Chrome sometimes populates voices lazily after first getVoices()
    [300, 900, 1800].forEach(function (delay) {
      setTimeout(function () {
        const before = cachedVoices.length;
        const after = readRawVoices().length;
        if (after > 0 && after !== before) notify();
      }, delay);
    });
  }

  function onVoicesChange(cb) {
    if (typeof cb !== 'function') return function () {};
    voiceListeners.push(cb);
    return function () {
      const idx = voiceListeners.indexOf(cb);
      if (idx >= 0) voiceListeners.splice(idx, 1);
    };
  }

  function cacheCloudUrl(key, url) {
    if (cloudCache.has(key)) {
      cloudCache.delete(key);
    } else if (cloudCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cloudCache.keys().next().value;
      const oldestUrl = cloudCache.get(oldestKey);
      cloudCache.delete(oldestKey);
      if (oldestUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try { URL.revokeObjectURL(oldestUrl); } catch (_) {}
      }
    }
    cloudCache.set(key, url);
  }

  function finishPlayback(token) {
    if (token !== state.playToken) return;
    clearTimers();
    activeUtterance = null;
    const cb = state.callbacks;
    state.status = 'idle';
    state.currentChunkIdx = 0;
    if (cb && typeof cb.onEnd === 'function') {
      cb.onEnd({ completed: true });
    }
  }

  function speakChunkViaSystem(chunkIdx, token, userInitiated) {
    if (token !== state.playToken) return;
    if (chunkIdx >= state.chunks.length) {
      finishPlayback(token);
      return;
    }

    const synth = getSynth();
    const UtteranceCtor =
      (typeof window !== 'undefined' && window.SpeechSynthesisUtterance) ||
      (typeof globalThis !== 'undefined' && globalThis.SpeechSynthesisUtterance);

    if (!synth || !UtteranceCtor) {
      state.status = 'error';
      if (state.callbacks.onError) {
        state.callbacks.onError({
          reason: 'unsupported',
          tip: getDeviceSupportInfo().tip,
        });
      }
      return;
    }

    state.activeTier = 'system';
    state.currentChunkIdx = chunkIdx;
    state.status = 'speaking';

    const chunk = state.chunks[chunkIdx];
    const prefs = getPrefs();
    const opts = state.options || {};
    const rate = opts.rate !== undefined ? clampRate(opts.rate) : prefs.rate;
    const voice = selectBestVoice(opts.voiceURI !== undefined ? opts.voiceURI : prefs.voiceURI);

    const isAndroid = detectPlatform().os === 'android';
    let didCancelActive = false;
    if (chunkIdx === 0 && (synth.speaking || synth.pending) && typeof synth.cancel === 'function') {
      try {
        synth.cancel();
        didCancelActive = true;
      } catch (_) {}
    }
    if (synth.paused && typeof synth.resume === 'function') {
      try { synth.resume(); } catch (_) {}
    }

    const u = new UtteranceCtor(chunk.text);
    u.lang = (voice && voice.lang && !isAndroid) ? voice.lang : (getConfig().defaultLang || 'zh-CN');
    u.rate = rate;
    u.pitch = 1.0;
    u.volume = 1.0;
    // Android Chrome: assigning a voice object (esp. network/non-local) often yields silent playback; rely on lang.
    if (voice && !isAndroid) {
      u.voice = voice;
    }

    let started = false;
    activeUtterance = u;

    const startTimeoutMs = Number(opts.startTimeoutMs) > 0 ? Number(opts.startTimeoutMs) : (isAndroid ? 4000 : 650);
    if (chunkIdx === 0) {
      clearTimers();
      state.watchdogTimer = setTimeout(function () {
        if (token !== state.playToken || started) return;
        if (synth.speaking || synth.pending) {
          started = true;
          return;
        }
        if (!userInitiated && !gestureUnlocked) {
          try { synth.cancel(); } catch (_) {}
          activeUtterance = null;
          state.status = 'blocked';
          if (state.callbacks.onBlocked) {
            state.callbacks.onBlocked({
              reason: 'autoplay_blocked',
              platform: detectPlatform(),
            });
          }
          return;
        }
        if (!state.retriedOnce) {
          state.retriedOnce = true;
          try { synth.cancel(); } catch (_) {}
          state.retryTimer = setTimeout(function () {
            speakChunkViaSystem(chunkIdx, token, userInitiated);
          }, 120);
          return;
        }
        // Second failure: report blocked when auto-triggered, else error with OS tip
        try { synth.cancel(); } catch (_) {}
        activeUtterance = null;
        if (!userInitiated) {
          state.status = 'blocked';
          if (state.callbacks.onBlocked) {
            state.callbacks.onBlocked({
              reason: 'autoplay_blocked',
              platform: detectPlatform(),
            });
          }
        } else if (detectPlatform().os === 'android' && userInitiated) {
          speakChunkViaWebAudio(chunkIdx, token, userInitiated);
        } else {
          state.status = 'error';
          if (state.callbacks.onError) {
            state.callbacks.onError({
              reason: 'tts_no_start',
              tip: getDeviceSupportInfo().tip,
            });
          }
        }
      }, startTimeoutMs);
    }

    u.onstart = function () {
      if (token !== state.playToken) return;
      started = true;
      if (state.watchdogTimer) {
        clearTimeout(state.watchdogTimer);
        state.watchdogTimer = null;
      }
      state.status = 'speaking';
      if (state.callbacks.onChunkStart) {
        state.callbacks.onChunkStart(chunk, chunkIdx, state.chunks.length);
      }
    };

    u.onend = function () {
      if (token !== state.playToken) return;
      if (state.watchdogTimer) {
        clearTimeout(state.watchdogTimer);
        state.watchdogTimer = null;
      }
      if (state.callbacks.onChunkEnd) {
        state.callbacks.onChunkEnd(chunk, chunkIdx, state.chunks.length);
      }
      speakChunkViaSystem(chunkIdx + 1, token, true);
    };

    u.onerror = function (ev) {
      if (token !== state.playToken) return;
      if (state.watchdogTimer) {
        clearTimeout(state.watchdogTimer);
        state.watchdogTimer = null;
      }
      const errCode = ev && ev.error ? String(ev.error) : '';
      if (errCode === 'interrupted' || errCode === 'canceled') return;

      if (errCode === 'not-allowed' && !userInitiated) {
        activeUtterance = null;
        state.status = 'blocked';
        if (state.callbacks.onBlocked) {
          state.callbacks.onBlocked({ reason: 'not_allowed', platform: detectPlatform() });
        }
        return;
      }

      activeUtterance = null;
      if (detectPlatform().os === 'android') {
        speakChunkViaWebAudio(chunkIdx, token, userInitiated);
        return;
      }
      state.status = 'error';
      if (state.callbacks.onError) {
        state.callbacks.onError({
          reason: errCode || 'synthesis_error',
          tip: getDeviceSupportInfo().tip,
        });
      }
    };

    // Invoke chunk start optimistically if onstart is already suppressed in headless/minimal environments?
    // Wait until onstart fires (standard browser & mock contract), and call synth.speak synchronously.
    const invokeSpeak = function () {
      if (token !== state.playToken) return;
      try {
        synth.speak(u);
      } catch (err) {
        if (token !== state.playToken) return;
        clearTimers();
        activeUtterance = null;
        state.status = 'error';
        if (state.callbacks.onError) {
          state.callbacks.onError({
            reason: String((err && err.message) || err || 'speak_throw'),
            tip: getDeviceSupportInfo().tip,
          });
        }
      }
    };

    // Android Chrome often drops a new utterance if speak() is called in the same tick right after cancel().
    if (isAndroid && didCancelActive) {
      state.retryTimer = setTimeout(invokeSpeak, 60);
    } else {
      invokeSpeak();
    }
  }

  // Tier 1.5: no-install fallback. Plays Mandarin audio from a public TTS URL through <audio>
  // (used when the device has no system Chinese TTS, e.g. Android tablets without a TTS engine).
  function speakChunkViaWebAudio(chunkIdx, token, userInitiated, srcIdx) {
    srcIdx = srcIdx || 0;
    if (token !== state.playToken) return;
    if (chunkIdx >= state.chunks.length) {
      finishPlayback(token);
      return;
    }
    const audio = getSharedAudio();
    const fail = function () {
      if (token !== state.playToken) return;
      activeUtterance = null;
      state.status = 'error';
      if (state.callbacks.onError) {
        state.callbacks.onError({ reason: 'web_audio_failed', tip: '无法朗读：设备没有中文语音引擎，且网络语音也不可用。请检查网络，或在设置中安装“Google 文字转语音”并下载中文语音。' });
      }
    };
    if (!audio || (typeof navigator !== 'undefined' && navigator.onLine === false)) { fail(); return; }

    state.activeTier = 'cloud';
    state.currentChunkIdx = chunkIdx;
    state.status = 'speaking';
    const chunk = state.chunks[chunkIdx];
    const rate = (state.options && state.options.rate !== undefined) ? clampRate(state.options.rate) : getPrefs().rate;

    audio.onended = function () {
      if (token !== state.playToken) return;
      if (state.callbacks.onChunkEnd) state.callbacks.onChunkEnd(chunk, chunkIdx, state.chunks.length);
      speakChunkViaWebAudio(chunkIdx + 1, token, true, 0);
    };
    const q = encodeURIComponent(chunk.text.slice(0, 190));
    const sources = [
      'https://tts.baidu.com/text2audio?lan=zh&ie=UTF-8&spd=5&per=0&cuid=aqs&ctp=1&pdt=301&tex=' + q,
      'https://fanyi.baidu.com/gettts?lan=zh&spd=5&source=web&text=' + q,
      'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=zh-CN&q=' + q,
      'https://translate.googleapis.com/translate_tts?ie=UTF-8&client=gtx&tl=zh-CN&q=' + q,
    ];
    audio.onerror = function () {
      if (token !== state.playToken) return;
      if (srcIdx + 1 < sources.length) {
        speakChunkViaWebAudio(chunkIdx, token, true, srcIdx + 1);
      } else {
        fail();
      }
    };
    try {
      audio.src = sources[srcIdx];
      audio.playbackRate = rate;
      if (state.callbacks.onChunkStart) state.callbacks.onChunkStart(chunk, chunkIdx, state.chunks.length);
      const p = audio.play();
      if (p && typeof p.catch === 'function') {
        p.catch(function (err) {
          if (token !== state.playToken) return;
          if (err && err.name === 'NotAllowedError' && !userInitiated) {
            state.status = 'blocked';
            if (state.callbacks.onBlocked) state.callbacks.onBlocked({ reason: 'autoplay_blocked', platform: detectPlatform() });
            return;
          }
          if (srcIdx + 1 < sources.length) { speakChunkViaWebAudio(chunkIdx, token, true, srcIdx + 1); } else { fail(); }
        });
      }
    } catch (_) { fail(); }
  }

  function systemHasNoChineseVoice() {
    return getChineseVoices().length === 0;
  }
  async function speakChunkViaCloud(chunkIdx, token, userInitiated) {
    if (token !== state.playToken) return;
    if (chunkIdx >= state.chunks.length) {
      finishPlayback(token);
      return;
    }

    const endpoint = getActiveCloudEndpoint();
    if (!endpoint || !shouldUseCloudTier(state.options)) {
      speakChunkViaSystem(chunkIdx, token, userInitiated);
      return;
    }

    state.activeTier = 'cloud';
    state.currentChunkIdx = chunkIdx;
    state.status = 'speaking';

    const chunk = state.chunks[chunkIdx];
    const cfg = getConfig();
    const prefs = getPrefs();
    const opts = state.options || {};
    const rate = opts.rate !== undefined ? clampRate(opts.rate) : prefs.rate;
    const voice = cfg.cloudVoice || 'zh-CN-XiaoxiaoNeural';
    const cacheKey = endpoint + '|' + voice + '|' + rate + '|' + chunk.text;

    let audioUrl = cloudCache.get(cacheKey) || '';
    if (!audioUrl) {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      state.abortCtrl = ctrl;
      const timeoutId = setTimeout(function () {
        if (ctrl) ctrl.abort();
      }, cfg.cloudTimeoutMs);

      try {
        const resp = await fetch(endpoint, {
          method: cfg.cloudMethod || 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: chunk.text, voice: voice, rate: rate }),
          signal: ctrl ? ctrl.signal : undefined,
        });
        clearTimeout(timeoutId);
        if (token !== state.playToken) return;
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const blob = await resp.blob();
        if (token !== state.playToken) return;
        if (!blob || blob.size === 0) throw new Error('Empty audio');
        audioUrl = URL.createObjectURL(blob);
        cacheCloudUrl(cacheKey, audioUrl);
      } catch (_) {
        clearTimeout(timeoutId);
        if (token !== state.playToken) return;
        // Transparent fallback to System TTS on network/endpoint failure
        state.options = Object.assign({}, state.options, { forceSystem: true });
        speakChunkViaSystem(chunkIdx, token, userInitiated);
        return;
      } finally {
        if (state.abortCtrl === ctrl) state.abortCtrl = null;
      }
    }

    if (token !== state.playToken) return;
    const audio = getSharedAudio();
    if (!audio) {
      speakChunkViaSystem(chunkIdx, token, userInitiated);
      return;
    }

    audio.onended = function () {
      if (token !== state.playToken) return;
      if (state.callbacks.onChunkEnd) {
        state.callbacks.onChunkEnd(chunk, chunkIdx, state.chunks.length);
      }
      speakChunkViaCloud(chunkIdx + 1, token, true);
    };
    audio.onerror = function () {
      if (token !== state.playToken) return;
      state.options = Object.assign({}, state.options, { forceSystem: true });
      speakChunkViaSystem(chunkIdx, token, userInitiated);
    };

    try {
      audio.src = audioUrl;
      audio.playbackRate = rate;
      if (state.callbacks.onChunkStart) {
        state.callbacks.onChunkStart(chunk, chunkIdx, state.chunks.length);
      }
      await audio.play();
    } catch (err) {
      if (token !== state.playToken) return;
      if (err && err.name === 'NotAllowedError' && !userInitiated) {
        state.status = 'blocked';
        if (state.callbacks.onBlocked) {
          state.callbacks.onBlocked({ reason: 'autoplay_blocked', platform: detectPlatform() });
        }
        return;
      }
      state.options = Object.assign({}, state.options, { forceSystem: true });
      speakChunkViaSystem(chunkIdx, token, userInitiated);
    }
  }

  function speakSegments(segments, options) {
    const opts = options || {};
    const userInitiated = Boolean(opts.userInitiated);
    if (userInitiated) gestureUnlocked = true;

    const chunks = splitIntoChunks(segments, opts.maxChunkLen || DEFAULT_CHUNK_MAX_LEN);
    state.playToken++;
    const token = state.playToken;
    clearTimers();
    activeUtterance = null;

    if (sharedAudioEl) {
      try {
        sharedAudioEl.onended = null;
        sharedAudioEl.onerror = null;
        sharedAudioEl.pause();
      } catch (_) {}
    }

    state.chunks = chunks;
    state.currentChunkIdx = 0;
    state.retriedOnce = false;
    state.options = Object.assign({}, opts);
    state.callbacks = {
      onChunkStart: typeof opts.onChunkStart === 'function' ? opts.onChunkStart : null,
      onChunkEnd: typeof opts.onChunkEnd === 'function' ? opts.onChunkEnd : null,
      onEnd: typeof opts.onEnd === 'function' ? opts.onEnd : null,
      onPause: typeof opts.onPause === 'function' ? opts.onPause : null,
      onStop: typeof opts.onStop === 'function' ? opts.onStop : null,
      onBlocked: typeof opts.onBlocked === 'function' ? opts.onBlocked : null,
      onError: typeof opts.onError === 'function' ? opts.onError : null,
    };

    if (chunks.length === 0) {
      const synth = getSynth();
      if (synth && (synth.speaking || synth.pending) && typeof synth.cancel === 'function') {
        try { synth.cancel(); } catch (_) {}
      }
      state.status = 'idle';
      if (state.callbacks.onEnd) state.callbacks.onEnd({ completed: true, empty: true });
      return { token: token, chunkCount: 0 };
    }

    if (shouldUseCloudTier(opts)) {
      speakChunkViaCloud(0, token, userInitiated);
    } else if (detectPlatform().os === 'android' && systemHasNoChineseVoice()) {
      speakChunkViaWebAudio(0, token, userInitiated);
    } else {
      speakChunkViaSystem(0, token, userInitiated);
    }

    return { token: token, chunkCount: chunks.length };
  }

  function speakText(text, options) {
    return speakSegments([{ section: 'content', text: String(text || '') }], options);
  }

  function pause() {
    if (state.status !== 'speaking') return false;
    state.playToken++;
    clearTimers();
    activeUtterance = null;
    if (state.activeTier === 'cloud' && sharedAudioEl) {
      try { sharedAudioEl.pause(); } catch (_) {}
    }
    const synth = getSynth();
    if (synth && typeof synth.cancel === 'function') {
      try { synth.cancel(); } catch (_) {}
    }
    state.status = 'paused';
    if (state.callbacks.onPause) {
      state.callbacks.onPause({ chunkIdx: state.currentChunkIdx, totalChunks: state.chunks.length });
    }
    return true;
  }

  function resume() {
    if (state.status !== 'paused' && state.status !== 'blocked') return false;
    if (!state.chunks || state.chunks.length === 0) return false;
    gestureUnlocked = true;
    state.playToken++;
    const token = state.playToken;
    state.retriedOnce = false;
    const startIdx = Math.max(0, Math.min(state.chunks.length - 1, state.currentChunkIdx));

    if (shouldUseCloudTier(state.options)) {
      speakChunkViaCloud(startIdx, token, true);
    } else {
      speakChunkViaSystem(startIdx, token, true);
    }
    return true;
  }

  function stop() {
    const hadActivity = state.status !== 'idle' || state.chunks.length > 0;
    const prevStopCb = state.callbacks && state.callbacks.onStop;
    state.playToken++;
    clearTimers();
    activeUtterance = null;

    if (sharedAudioEl) {
      try {
        sharedAudioEl.onended = null;
        sharedAudioEl.onerror = null;
        sharedAudioEl.pause();
      } catch (_) {}
    }
    const synth = getSynth();
    if (synth && (synth.speaking || synth.pending || synth.paused) && typeof synth.cancel === 'function') {
      try { synth.cancel(); } catch (_) {}
    }

    state.status = 'idle';
    state.chunks = [];
    state.currentChunkIdx = 0;
    state.callbacks = {};

    if (hadActivity && typeof prevStopCb === 'function') {
      try { prevStopCb(); } catch (_) {}
    }
  }

  function getState() {
    return {
      status: state.status,
      activeTier: state.activeTier,
      currentChunkIdx: state.currentChunkIdx,
      totalChunks: state.chunks.length,
      currentChunk: state.chunks[state.currentChunkIdx] || null,
      gestureUnlocked: gestureUnlocked,
    };
  }

  // Initialize listeners when running in browser
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    installGlobalUnlockAndLifecycle();
    primeVoices();
  }

  return {
    detectPlatform: detectPlatform,
    getDeviceSupportInfo: getDeviceSupportInfo,
    getPrefs: getPrefs,
    setPrefs: setPrefs,
    normalizeTextForSpeech: normalizeTextForSpeech,
    splitIntoChunks: splitIntoChunks,
    getChineseVoices: getChineseVoices,
    selectBestVoice: selectBestVoice,
    onVoicesChange: onVoicesChange,
    speakSegments: speakSegments,
    speakText: speakText,
    pause: pause,
    resume: resume,
    stop: stop,
    getState: getState,
  };
});
