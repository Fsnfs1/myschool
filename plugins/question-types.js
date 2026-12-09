/**
 * plugins/question-types.js
 * Registers the 4 standardized atomic question types onto QuestionTypes:
 * 1. single_choice (single_key_A-D)
 * 2. multi_choice_cloze (single_key_A-F / single_key_A-F_or_num_key / multi_key_* / alpha_num_pool_A-F + mathjs)
 * 3. matching_pool (pair_map + pair_map_sort_by_slot)
 * 4. llm_subjective (JSXGraph analytical geometry auto-grader OR text/photo upload PENDING)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    const contentMod = require('../core/content.js');
    module.exports = factory(contentMod && (contentMod.QuestionTypes || contentMod), require('../core/api.js'));
  } else {
    root.AdaptiveQuestionTypes = factory(root.QuestionTypes, root.MathCoreApi);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (QuestionTypes, API) {
  'use strict';

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function applyInlineDocxMarkers(escapedHtml) {
    let s = String(escapedHtml || '');
    s = s.replace(/\[\[wavy\]\]([\s\S]*?)\[\[\/wavy\]\]/g, '<u class="q-wavy">$1</u>');
    s = s.replace(/\[\[uline\]\]([\s\S]*?)\[\[\/uline\]\]/g, '<u class="q-uline">$1</u>');
    s = s.replace(/\[\[dot\]\]([\s\S]*?)\[\[\/dot\]\]/g, '<span class="q-em-dot">$1</span>');
    return s;
  }

  function formatRichText(text, options) {
    const opts = options || {};
    let s = escapeHtml(text || '');
    // Convert markdown image syntax ![alt](assets/images/foo.png) to <img>
    s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, function (_m, alt, src) {
      return '<div class="q-img-wrap"><img src="' + escapeHtml(src) + '" alt="' + escapeHtml(alt) + '" loading="lazy" /></div>';
    });
    // Convert markdown bold **...**
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    // Convert recovered .docx rich-text markers (wavy underline, single underline, emphasis dots)
    s = applyInlineDocxMarkers(s);
    // For matching_pool, replace blank underlines / empty parentheses with interactive numbered slot badges
    if (opts.numberBlanks && opts.slotIds && opts.slotIds.length > 0) {
      let blankIdx = 0;
      const blankRe = /_{2,}|＿{2,}|（\s*）|\(\s*\)|【\s*】|\[\s*\]/g;
      s = s.replace(blankRe, function (match) {
        if (blankIdx >= opts.slotIds.length) return match;
        const sId = opts.slotIds[blankIdx++];
        return (
          '<button type="button" class="inline-blank-badge" data-inline-slot="' +
          escapeHtml(sId) +
          '">空' +
          escapeHtml(sId) +
          '</button>'
        );
      });
    }
    // Line breaks
    s = s.replace(/\n/g, '<br>');
    return s;
  }

  function renderMath(el) {
    if (typeof window === 'undefined' || !el) return;
    if (typeof window.renderMathInElement === 'function') {
      try {
        window.renderMathInElement(el, {
          delimiters: [
            { left: '$$', right: '$$', display: true },
            { left: '$', right: '$', display: false },
          ],
          throwOnError: false,
        });
      } catch (e) {
        // ignore KaTeX parse errors
      }
    }
  }

  function toHalfWidth(str) {
    return String(str || '').replace(/[\uFF01-\uFF5E]/g, function (ch) {
      return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
    }).replace(/\u3000/g, ' ');
  }

  function normalizeText(str, normRule) {
    let s = toHalfWidth(String(str || ''));
    s = s.trim();
    if (!normRule || normRule.indexOf('upper') >= 0) {
      s = s.toUpperCase();
    }
    if (normRule && normRule.indexOf('strip_punct') >= 0) {
      s = s.replace(/[，。！？、；：""''（）()【】\[\],.!?;:\s]/g, '');
    }
    return s;
  }

  function tryMathEquivalent(userRaw, targetRaw) {
    const scope = typeof globalThis !== 'undefined' ? globalThis : {};
    const mathLib = scope.math;
    const uClean = toHalfWidth(String(userRaw || '')).trim().replace(/×/g, '*').replace(/÷/g, '/').replace(/＝/g, '=');
    const tClean = toHalfWidth(String(targetRaw || '')).trim().replace(/×/g, '*').replace(/÷/g, '/').replace(/＝/g, '=');
    if (!uClean || !tClean) return false;
    if (uClean.toLowerCase() === tClean.toLowerCase()) return true;
    if (mathLib && typeof mathLib.evaluate === 'function') {
      try {
        const uVal = Number(mathLib.evaluate(uClean));
        const tVal = Number(mathLib.evaluate(tClean));
        if (!isNaN(uVal) && !isNaN(tVal) && isFinite(uVal) && isFinite(tVal)) {
          return Math.abs(uVal - tVal) < 1e-6;
        }
      } catch (e) {
        // Not a numeric/arithmetic expression
      }
    } else {
      // Safe fallback for simple fractions/arithmetic in environments without mathjs CDN
      function safeEvalSimple(expr) {
        if (!/^[0-9+\-*/().\s]+$/.test(expr)) return NaN;
        try {
          return Number(Function('"use strict";return (' + expr + ')')());
        } catch (e) {
          return NaN;
        }
      }
      const uNum = safeEvalSimple(uClean);
      const tNum = safeEvalSimple(tClean);
      if (!isNaN(uNum) && !isNaN(tNum) && isFinite(uNum) && isFinite(tNum)) {
        return Math.abs(uNum - tNum) < 1e-6;
      }
    }
    return false;
  }

  function renderQuestionHeader(q, container, headerOpts) {
    const hdr = document.createElement('div');
    hdr.className = 'q-stem-box';

    const kpBadges = (q.knowledge_points || []).slice(0, 3).map(function (kp) {
      return '<span class="q-kp-tag">' + escapeHtml(kp) + '</span>';
    }).join('');

    hdr.innerHTML =
      '<div class="q-meta-row">' +
        '<span class="q-id-pill">' + escapeHtml(q.question_id) + '</span>' +
        '<span class="q-diff-pill">' + escapeHtml(q.difficulty) + '</span>' +
        '<span class="q-type-pill">' + escapeHtml(q.std_type) + '</span>' +
        kpBadges +
      '</div>' +
      '<div class="q-stem-text">' + formatRichText(q.stem, headerOpts) + '</div>' +
      (q.requirements ? '<div class="q-req-box">' + formatRichText(q.requirements) + '</div>' : '');

    // Render any standalone media_files not already embedded in stem
    const extraImgs = (q.media_files || []).filter(function (imgPath) {
      return String(q.stem || '').indexOf(imgPath) === -1 &&
        (!q.ref_images || q.ref_images.indexOf(imgPath) === -1);
    });
    if (extraImgs.length > 0) {
      const mediaDiv = document.createElement('div');
      mediaDiv.className = 'q-extra-media';
      mediaDiv.innerHTML = extraImgs.map(function (src) {
        return '<div class="q-img-wrap"><img src="' + escapeHtml(src) + '" alt="题目配图" loading="lazy" /></div>';
      }).join('');
      hdr.appendChild(mediaDiv);
    }

    container.appendChild(hdr);
    return hdr;
  }

  // ===========================================================================
  // 1. single_choice
  // ===========================================================================
  const singleChoiceHandler = {
    render: function (q, container, ctx) {
      renderQuestionHeader(q, container);
      const optsWrap = document.createElement('div');
      optsWrap.className = 'q-options-grid';
      let currentKey = null;
      let changeCount = 0;

      (q.options || []).forEach(function (opt) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'q-opt-btn';
        btn.setAttribute('data-key', opt.key);
        btn.innerHTML =
          '<span class="opt-key">' + escapeHtml(opt.key) + '</span>' +
          '<span class="opt-body">' + formatRichText(opt.text) + '</span>';
        btn.addEventListener('click', function () {
          if (currentKey !== null && currentKey !== opt.key) {
            changeCount++;
          }
          currentKey = opt.key;
          optsWrap.querySelectorAll('.q-opt-btn').forEach(function (b) {
            b.classList.toggle('selected', b.getAttribute('data-key') === currentKey);
          });
          if (ctx && typeof ctx.onAnswerChange === 'function') {
            ctx.onAnswerChange({ value: currentKey, changeCount: changeCount, selectedDistractor: currentKey });
          }
        });
        optsWrap.appendChild(btn);
      });

      container.appendChild(optsWrap);
      renderMath(container);
      return {
        getAnswer: function () {
          return { value: currentKey, changeCount: changeCount, selectedDistractor: currentKey };
        },
      };
    },
    grade: function (q, userAnswer) {
      const raw = userAnswer && typeof userAnswer === 'object' ? userAnswer.value : userAnswer;
      const ansObj = q.answer || {};
      const machineKey = String(ansObj.machine_key || '').trim().toUpperCase();
      const norm = normalizeText(raw, ansObj.normalization);
      const variants = (ansObj.accepted_variants || []).map(function (v) {
        return normalizeText(v, ansObj.normalization);
      });
      const isCorrect = Boolean(norm && (norm === machineKey || variants.indexOf(norm) >= 0));
      return {
        isCorrect: isCorrect,
        score: isCorrect ? 100 : 0,
        status: 'GRADED',
        selectedKey: norm,
        correctKey: machineKey,
        selectedDistractor: isCorrect ? null : norm || 'NONE',
      };
    },
  };

  // ===========================================================================
  // 2. multi_choice_cloze (pool + dual-track mathjs input + multi-key)
  // ===========================================================================
  const multiChoiceClozeHandler = {
    render: function (q, container, ctx) {
      renderQuestionHeader(q, container);
      const proto = String(q.input_protocol || '');
      const isMulti = proto.indexOf('multi_key') === 0;
      const supportsDirectInput = proto.indexOf('num_key') >= 0 || proto.indexOf('alpha_num') >= 0;

      const selectedSet = new Set();
      let directVal = '';
      let changeCount = 0;

      const optsWrap = document.createElement('div');
      optsWrap.className = 'q-options-grid';

      function notify() {
        if (ctx && typeof ctx.onAnswerChange === 'function') {
          const val = isMulti
            ? Array.from(selectedSet).sort().join(',')
            : directVal.trim() || Array.from(selectedSet)[0] || '';
          ctx.onAnswerChange({
            value: val,
            changeCount: changeCount,
            selectedDistractor: val,
          });
        }
      }

      (q.options || []).forEach(function (opt) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'q-opt-btn';
        btn.setAttribute('data-key', opt.key);
        btn.innerHTML =
          '<span class="opt-key">' + escapeHtml(opt.key) + '</span>' +
          '<span class="opt-body">' + formatRichText(opt.text) + '</span>';
        btn.addEventListener('click', function () {
          if (isMulti) {
            if (selectedSet.has(opt.key)) {
              selectedSet.delete(opt.key);
            } else {
              selectedSet.add(opt.key);
            }
            changeCount++;
          } else {
            if (selectedSet.size > 0 && !selectedSet.has(opt.key)) changeCount++;
            selectedSet.clear();
            selectedSet.add(opt.key);
            directVal = '';
            const inp = container.querySelector('.q-direct-input');
            if (inp) inp.value = '';
          }
          optsWrap.querySelectorAll('.q-opt-btn').forEach(function (b) {
            b.classList.toggle('selected', selectedSet.has(b.getAttribute('data-key')));
          });
          notify();
        });
        optsWrap.appendChild(btn);
      });
      container.appendChild(optsWrap);

      if (supportsDirectInput && !isMulti) {
        const dualBox = document.createElement('div');
        dualBox.className = 'q-dual-input-box';
        dualBox.innerHTML =
          '<label class="q-input-label">或直接输入数值 / 等价算式（支持分数如 1/2 或算式如 225*12）：</label>' +
          '<input type="text" class="q-direct-input" placeholder="输入答案，系统自动校验数学等价性" />';
        const inp = dualBox.querySelector('.q-direct-input');
        inp.addEventListener('input', function () {
          if (directVal !== '' && inp.value !== directVal) changeCount++;
          directVal = inp.value;
          if (directVal.trim()) {
            selectedSet.clear();
            optsWrap.querySelectorAll('.q-opt-btn').forEach(function (b) {
              b.classList.remove('selected');
            });
          }
          notify();
        });
        container.appendChild(dualBox);
      }

      renderMath(container);
      return {
        getAnswer: function () {
          const val = isMulti
            ? Array.from(selectedSet).sort().join(',')
            : directVal.trim() || Array.from(selectedSet)[0] || '';
          return { value: val, changeCount: changeCount, selectedDistractor: val };
        },
      };
    },
    grade: function (q, userAnswer) {
      const raw = userAnswer && typeof userAnswer === 'object' ? userAnswer.value : userAnswer;
      const ansObj = q.answer || {};
      const proto = String(q.input_protocol || '');
      const isMulti = proto.indexOf('multi_key') === 0;
      const machineKey = String(ansObj.machine_key || '').trim();
      const variants = ansObj.accepted_variants || [];

      if (isMulti) {
        const userNorm = String(raw || '')
          .toUpperCase()
          .replace(/[^A-Z]/g, '')
          .split('')
          .filter(Boolean)
          .sort()
          .join(',');
        const targetNorm = machineKey
          .toUpperCase()
          .replace(/[^A-Z]/g, '')
          .split('')
          .filter(Boolean)
          .sort()
          .join(',');
        const ok = Boolean(userNorm && userNorm === targetNorm);
        return {
          isCorrect: ok,
          score: ok ? 100 : 0,
          status: 'GRADED',
          selectedKey: userNorm,
          correctKey: targetNorm,
          selectedDistractor: ok ? null : userNorm || 'NONE',
        };
      }

      const norm = normalizeText(raw, ansObj.normalization);
      const normVariants = variants.map(function (v) {
        return normalizeText(v, ansObj.normalization);
      });
      let isCorrect = Boolean(norm && (norm === normalizeText(machineKey, ansObj.normalization) || normVariants.indexOf(norm) >= 0));

      // Math equivalence check via mathjs against accepted variants and the correct option's text
      if (!isCorrect && q.subject === '数学') {
        const targets = variants.slice();
        const mkOpt = (q.options || []).find(function (o) {
          return o.key.toUpperCase() === machineKey.toUpperCase();
        });
        if (mkOpt && mkOpt.text) targets.push(mkOpt.text);
        for (let i = 0; i < targets.length; i++) {
          if (tryMathEquivalent(raw, targets[i])) {
            isCorrect = true;
            break;
          }
        }
      }

      return {
        isCorrect: isCorrect,
        score: isCorrect ? 100 : 0,
        status: 'GRADED',
        selectedKey: norm,
        correctKey: machineKey,
        selectedDistractor: isCorrect ? null : norm || 'NONE',
      };
    },
  };

  // ===========================================================================
  // 3. matching_pool (pair_map + pair_map_sort_by_slot)
  // ===========================================================================
  function parsePairMapSlots(machineKey) {
    const pairs = String(machineKey || '')
      .split(',')
      .map(function (p) {
        return p.trim();
      })
      .filter(Boolean);
    const slots = [];
    pairs.forEach(function (p) {
      const parts = p.split('-');
      if (parts.length === 2) {
        slots.push({ slot: parts[0].trim(), key: parts[1].trim().toUpperCase() });
      }
    });
    return slots;
  }

  /**
   * Evaluate matching_pool user assignments against expected slots,
   * supporting unordered_groups (order-independent sets of blanks) and
   * unordered_pair_groups (order-independent unordered pairs of blanks).
   */
  function evaluateMatchingPool(q, userMap) {
    const ansObj = q.answer || {};
    const expectedSlots = parsePairMapSlots(ansObj.machine_key);
    const expectedMap = {};
    expectedSlots.forEach(function (s) {
      expectedMap[s.slot] = s.key;
    });

    const slotResults = {}; // slotId -> { ok: boolean, expectedKey: string }
    const handledSlots = {};

    // 1. Handle unordered_pair_groups (e.g. synonym/antonym pairs)
    const pairGroups = Array.isArray(ansObj.unordered_pair_groups) ? ansObj.unordered_pair_groups : [];
    pairGroups.forEach(function (pairGroup) {
      if (!Array.isArray(pairGroup)) return;
      const expectedPairs = [];
      pairGroup.forEach(function (pair) {
        if (!Array.isArray(pair) || pair.length !== 2) return;
        const s1 = String(pair[0]);
        const s2 = String(pair[1]);
        const k1 = expectedMap[s1] || '';
        const k2 = expectedMap[s2] || '';
        const norm = [k1, k2].sort().join('|');
        expectedPairs.push({ norm: norm, k1: k1, k2: k2, used: false });
      });

      const unmatchedUserPairs = [];
      pairGroup.forEach(function (pair) {
        if (!Array.isArray(pair) || pair.length !== 2) return;
        const s1 = String(pair[0]);
        const s2 = String(pair[1]);
        handledSlots[s1] = true;
        handledSlots[s2] = true;
        const u1 = userMap[s1] || '';
        const u2 = userMap[s2] || '';
        const uNorm = [u1, u2].sort().join('|');
        const match = u1 && u2 && expectedPairs.find(function (ep) {
          return !ep.used && ep.norm === uNorm;
        });
        if (match) {
          match.used = true;
          slotResults[s1] = { ok: true, expectedKey: u1 };
          slotResults[s2] = { ok: true, expectedKey: u2 };
        } else {
          unmatchedUserPairs.push([s1, s2]);
        }
      });

      const remainingPairs = expectedPairs.filter(function (ep) { return !ep.used; });
      unmatchedUserPairs.forEach(function (pair, idx) {
        const fallback = remainingPairs[idx] || { k1: expectedMap[pair[0]] || '', k2: expectedMap[pair[1]] || '' };
        slotResults[pair[0]] = { ok: false, expectedKey: fallback.k1 };
        slotResults[pair[1]] = { ok: false, expectedKey: fallback.k2 };
      });
    });

    // 2. Handle unordered_groups (e.g. parallel blanks in any order)
    const groups = Array.isArray(ansObj.unordered_groups) ? ansObj.unordered_groups : [];
    groups.forEach(function (group) {
      if (!Array.isArray(group) || group.length === 0) return;
      const remainingCounts = {};
      group.forEach(function (rawSlot) {
        const sId = String(rawSlot);
        const k = expectedMap[sId] || '';
        if (k) remainingCounts[k] = (remainingCounts[k] || 0) + 1;
      });

      const wrongSlots = [];
      group.forEach(function (rawSlot) {
        const sId = String(rawSlot);
        if (handledSlots[sId]) return;
        handledSlots[sId] = true;
        const uKey = userMap[sId] || '';
        if (uKey && remainingCounts[uKey] > 0) {
          remainingCounts[uKey]--;
          slotResults[sId] = { ok: true, expectedKey: uKey };
        } else {
          wrongSlots.push(sId);
        }
      });

      // Collect unused expected keys in original slot order for helpful feedback
      const unusedKeys = [];
      group.forEach(function (rawSlot) {
        const k = expectedMap[String(rawSlot)] || '';
        if (k && remainingCounts[k] > 0) {
          unusedKeys.push(k);
          remainingCounts[k]--;
        }
      });
      wrongSlots.forEach(function (sId, idx) {
        slotResults[sId] = {
          ok: false,
          expectedKey: unusedKeys[idx] || expectedMap[sId] || '',
        };
      });
    });

    // 3. Handle remaining strictly ordered slots
    expectedSlots.forEach(function (s) {
      if (handledSlots[s.slot]) return;
      const uKey = userMap[s.slot] || '';
      const ok = Boolean(uKey && uKey === s.key);
      slotResults[s.slot] = { ok: ok, expectedKey: s.key };
    });

    let right = 0;
    expectedSlots.forEach(function (s) {
      if (slotResults[s.slot] && slotResults[s.slot].ok) right++;
    });
    const total = expectedSlots.length || 1;
    const isCorrect = right === total;
    const score = Math.round((right / total) * 100);

    return {
      expectedSlots: expectedSlots,
      slotResults: slotResults,
      right: right,
      total: total,
      isCorrect: isCorrect,
      score: score,
    };
  }

  const matchingPoolHandler = {
    render: function (q, container, ctx) {
      const ansObj = q.answer || {};
      const expectedSlots = parsePairMapSlots(ansObj.machine_key);
      const slotCount = expectedSlots.length || 2;
      const slotIds = [];
      for (let i = 0; i < slotCount; i++) {
        slotIds.push(expectedSlots[i] ? expectedSlots[i].slot : String(i + 1));
      }
      renderQuestionHeader(q, container, { numberBlanks: true, slotIds: slotIds });
      const assignments = {};
      const selectedLabels = {};
      const hasSlotOptions = Boolean(q.slot_options && Object.keys(q.slot_options).length > 0);
      let activeSlot = slotIds[0] || '1';
      let changeCount = 0;

      const wrap = document.createElement('div');
      wrap.className = 'q-matching-wrap';

      const slotRow = document.createElement('div');
      slotRow.className = 'q-slots-row';

      const poolBanner = document.createElement('div');
      poolBanner.className = 'q-pool-banner';

      const poolRow = document.createElement('div');
      poolRow.className = 'q-pool-grid';

      let isLocked = false;

      function buildKeyToSlots() {
        const map = {};
        for (let i = 0; i < slotCount; i++) {
          const sId = slotIds[i];
          const k = assignments[sId];
          if (k) {
            if (!map[k]) map[k] = [];
            map[k].push(sId);
          }
        }
        return map;
      }

      function clearSlot(sId) {
        if (isLocked) return;
        if (assignments[sId]) {
          delete assignments[sId];
          delete selectedLabels[sId];
          changeCount++;
        }
        activeSlot = sId;
        refreshUI();
        if (ctx && typeof ctx.onAnswerChange === 'function') {
          ctx.onAnswerChange({
            value: formatAssignments(assignments, expectedSlots),
            changeCount: changeCount,
          });
        }
      }

      function renderPoolOptions() {
        poolRow.innerHTML = '';
        const optsToRender = hasSlotOptions && Array.isArray(q.slot_options[activeSlot])
          ? q.slot_options[activeSlot]
          : (q.options || []);

        optsToRender.forEach(function (opt) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'q-opt-btn q-pool-btn';
          btn.setAttribute('data-key', opt.key);
          btn.innerHTML =
            '<span class="opt-key">' + escapeHtml(opt.key) + '</span>' +
            '<span class="opt-body">' + formatRichText(opt.text) + '</span>';
          btn.addEventListener('click', function () {
            if (isLocked) return;
            let assignedVal = opt.key;
            if (hasSlotOptions) {
              const expectedPair = expectedSlots.find(function (s) { return s.slot === activeSlot; });
              const expectedKey = expectedPair ? expectedPair.key : '';
              assignedVal = opt.is_correct ? expectedKey : ('ERR_' + opt.key);
            }
            if (assignments[activeSlot] && assignments[activeSlot] !== assignedVal) changeCount++;
            assignments[activeSlot] = assignedVal;
            selectedLabels[activeSlot] = opt.text;
            // Auto-advance to next unfilled slot (searching forward from activeSlot, wrapping around)
            const curIdx = Math.max(0, slotIds.indexOf(activeSlot));
            for (let offset = 1; offset <= slotCount; offset++) {
              const sId = slotIds[(curIdx + offset) % slotCount];
              if (!assignments[sId]) {
                activeSlot = sId;
                break;
              }
            }
            refreshUI();
            if (ctx && typeof ctx.onAnswerChange === 'function') {
              ctx.onAnswerChange({
                value: formatAssignments(assignments, expectedSlots),
                changeCount: changeCount,
              });
            }
          });
          poolRow.appendChild(btn);
        });
      }

      function refreshUI() {
        if (hasSlotOptions) {
          renderPoolOptions();
        }
        slotRow.innerHTML = '';
        for (let i = 0; i < slotCount; i++) {
          const sId = expectedSlots[i] ? expectedSlots[i].slot : String(i + 1);
          const assignedKey = assignments[sId] || '';
          const matchedOpt = (q.options || []).find(function (o) {
            return o.key === assignedKey;
          });
          const displayLabel = selectedLabels[sId]
            ? selectedLabels[sId]
            : (matchedOpt ? matchedOpt.key + '. ' + matchedOpt.text : '');
          const card = document.createElement('button');
          card.type = 'button';
          card.setAttribute('data-slot-chip', sId);
          card.className = 'q-slot-chip' + (activeSlot === sId ? ' active' : '') + (assignedKey ? ' filled' : '');
          card.innerHTML =
            '<span class="slot-num">空 ' + escapeHtml(sId) + '</span>' +
            '<span class="slot-val">' +
            (displayLabel ? escapeHtml(displayLabel) + ' ✕' : '待选') +
            '</span>';
          card.addEventListener('click', function () {
            if (isLocked) return;
            if (assignments[sId]) {
              // Tap filled slot chip -> return option back to pool ("下线")
              clearSlot(sId);
            } else {
              activeSlot = sId;
              refreshUI();
            }
            if (poolBanner && typeof poolBanner.scrollIntoView === 'function') {
              poolBanner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
          });
          slotRow.appendChild(card);
        }

        const filledCount = slotIds.filter(function (sId) { return Boolean(assignments[sId]); }).length;
        poolBanner.textContent = isLocked
          ? '📋 已提交批改：绿色 ✓ 为正确，红色 ✗ 为错误（已标出正确答案）'
          : filledCount >= slotCount
            ? '✅ 全部 ' + slotCount + ' 空已填完：点词卡可替换【空 ' + activeSlot + '】，点已填的【空✕】可撤回重选'
            : '👇 当前正在为【空 ' + activeSlot + '】选择答案：点词卡填入（同一词卡可重复选），点已填的【空✕】可撤回';

        // Map option key -> array of slot ids where it is currently placed (supports option reuse)
        const keyToSlots = buildKeyToSlots();

        poolRow.querySelectorAll('.q-pool-btn').forEach(function (b) {
          const k = b.getAttribute('data-key');
          const placedSlots = keyToSlots[k] || [];
          const isUsed = placedSlots.length > 0;
          b.classList.toggle('used-in-slot', isUsed);
          b.classList.toggle('active-slot-choice', !isLocked && assignments[activeSlot] === k);
          let tag = b.querySelector('.opt-status-tag');
          if (!tag) {
            tag = document.createElement('span');
            tag.className = 'opt-status-tag';
            b.appendChild(tag);
          }
          if (!isUsed) {
            tag.textContent = '';
          } else if (placedSlots.length <= 3) {
            tag.textContent = '已填 空' + placedSlots.join('、空');
          } else {
            tag.textContent = '已填 ' + placedSlots.length + '空 (空' + placedSlots.slice(0, 2).join('、') + '…)';
          }
        });

        // Sync inline numbered blank badges inside the stem
        container.querySelectorAll('[data-inline-slot]').forEach(function (badge) {
          const sId = badge.getAttribute('data-inline-slot');
          const assignedKey = assignments[sId] || '';
          const matchedOpt = (q.options || []).find(function (o) {
            return o.key === assignedKey;
          });
          badge.classList.toggle('active', !isLocked && activeSlot === sId);
          badge.classList.toggle('filled', Boolean(assignedKey));
          const inlineLabel = selectedLabels[sId] || (matchedOpt ? matchedOpt.text : '');
          badge.textContent = inlineLabel ? '空' + sId + ': ' + inlineLabel + (isLocked ? '' : ' ✕') : '空' + sId;
        });
      }

      // Clicking any inline blank badge in the stem: if filled -> remove ("下线"), else select slot
      container.querySelectorAll('[data-inline-slot]').forEach(function (badge) {
        badge.addEventListener('click', function () {
          if (isLocked) return;
          const sId = badge.getAttribute('data-inline-slot');
          if (assignments[sId]) {
            clearSlot(sId);
          } else {
            activeSlot = sId;
            refreshUI();
            if (poolBanner && typeof poolBanner.scrollIntoView === 'function') {
              poolBanner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
          }
        });
      });

      if (!hasSlotOptions) {
        renderPoolOptions();
      }

      function formatAssignments(map, slots) {
        return slots.map(function (s) {
          return s.slot + '-' + (map[s.slot] || '?');
        }).join(',');
      }

      wrap.appendChild(slotRow);
      wrap.appendChild(poolBanner);
      wrap.appendChild(poolRow);
      container.appendChild(wrap);
      refreshUI();
      renderMath(container);

      return {
        getAnswer: function () {
          return {
            value: formatAssignments(assignments, expectedSlots),
            assignments: Object.assign({}, assignments),
            changeCount: changeCount,
          };
        },
        showReview: function () {
          isLocked = true;
          refreshUI();
          const evalRes = evaluateMatchingPool(q, assignments);
          const slotResults = evalRes.slotResults;
          const optMap = {};
          (q.options || []).forEach(function (o) { optMap[o.key] = o.text; });

          // 1. Mark inline stem blank badges with ✓ / ✗ + correct answer
          container.querySelectorAll('[data-inline-slot]').forEach(function (badge) {
            const sId = badge.getAttribute('data-inline-slot');
            const uKey = assignments[sId] || '';
            const res = slotResults[sId] || { ok: false, expectedKey: '' };
            const cKey = res.expectedKey || '';
            const ok = res.ok;
            badge.classList.remove('active', 'filled');
            badge.classList.add(ok ? 'review-correct' : 'review-wrong');
            if (ok) {
              badge.textContent = '✓ 空' + sId + ': ' + (optMap[uKey] || uKey);
            } else {
              const uLabel = uKey ? (optMap[uKey] || uKey) : '未选';
              const cLabel = cKey + '.' + (optMap[cKey] || '');
              badge.textContent = '✗ 空' + sId + ':' + uLabel + ' → 应为 ' + cLabel;
            }
          });

          // 2. Mark slot chips with ✓ / ✗
          slotRow.querySelectorAll('[data-slot-chip]').forEach(function (chip) {
            const sId = chip.getAttribute('data-slot-chip');
            const uKey = assignments[sId] || '';
            const res = slotResults[sId] || { ok: false, expectedKey: '' };
            const cKey = res.expectedKey || '';
            const ok = res.ok;
            chip.classList.remove('active', 'filled');
            chip.classList.add(ok ? 'review-correct' : 'review-wrong');
            chip.innerHTML = ok
              ? '<span class="slot-num">✓ 空' + escapeHtml(sId) + '</span><span class="slot-val">' + escapeHtml(uKey + '. ' + (optMap[uKey] || '')) + '</span>'
              : '<span class="slot-num">✗ 空' + escapeHtml(sId) + '</span><span class="slot-val">选' + escapeHtml(uKey || '空') + ' → 应为 ' + escapeHtml(cKey + '. ' + (optMap[cKey] || '')) + '</span>';
          });

          // 3. Mark option cards in pool with ✓ / ✗ next to original option (supports multi-slot reuse)
          const keyToSlots = buildKeyToSlots();
          poolRow.querySelectorAll('.q-pool-btn').forEach(function (b) {
            const k = b.getAttribute('data-key');
            const placedSlots = keyToSlots[k] || [];
            const tag = b.querySelector('.opt-status-tag');
            b.classList.remove('used-in-slot', 'active-slot-choice', 'review-correct', 'review-wrong', 'review-partial');
            if (placedSlots.length > 0) {
              const okSlots = placedSlots.filter(function (sId) {
                return Boolean(slotResults[sId] && slotResults[sId].ok);
              });
              const badSlots = placedSlots.filter(function (sId) {
                return !(slotResults[sId] && slotResults[sId].ok);
              });
              if (badSlots.length === 0) {
                b.classList.add('review-correct');
                if (tag) {
                  tag.textContent = placedSlots.length <= 3
                    ? '✓ 空' + placedSlots.join('、空') + ' 正确'
                    : '✓ 已填' + placedSlots.length + '空 全对';
                }
              } else if (okSlots.length === 0) {
                b.classList.add('review-wrong');
                if (tag) {
                  tag.textContent = placedSlots.length <= 3
                    ? '✗ 空' + placedSlots.join('、空') + ' 误选'
                    : '✗ 已填' + placedSlots.length + '空 误选';
                }
              } else {
                b.classList.add('review-partial');
                if (tag) {
                  tag.textContent = '✓空' + okSlots.join('、') + ' / ✗空' + badSlots.join('、');
                }
              }
            } else if (tag) {
              tag.textContent = '';
            }
          });
        },
      };
    },
    grade: function (q, userAnswer) {
      const ansObj = q.answer || {};
      const rawStr = userAnswer && typeof userAnswer === 'object' ? userAnswer.value : userAnswer;
      const userSlots = parsePairMapSlots(rawStr);
      const userMap = {};
      userSlots.forEach(function (s) {
        userMap[s.slot] = s.key;
      });
      const evalRes = evaluateMatchingPool(q, userMap);
      return {
        isCorrect: evalRes.isCorrect,
        score: evalRes.score,
        status: 'GRADED',
        selectedKey: rawStr,
        correctKey: ansObj.machine_key,
        selectedDistractor: evalRes.isCorrect ? null : rawStr,
      };
    },
  };

  // ===========================================================================
  // 4. llm_subjective (JSXGraph geometry OR text + optional Channel-2 photo)
  // ===========================================================================
  function gradeGeometryState(spec, geomState) {
    const pts = (geomState && geomState.points) || [];
    const segs = (geomState && geomState.segments) || [];
    const mode = (spec && spec.mode) || 'angle';

    if (segs.length === 0 && pts.length < 2) {
      return { isCorrect: false, score: 0, reason: '尚未在画板上完成作图线段' };
    }

    // Use last drawn segment [p1, p2] or first two user points
    const seg = segs.length > 0 ? segs[segs.length - 1] : [pts[0], pts[1]];
    const dx = seg.p2[0] - seg.p1[0];
    const dy = seg.p2[1] - seg.p1[1];
    const len = Math.hypot(dx, dy);
    if (len < 0.2) {
      return { isCorrect: false, score: 0, reason: '所画线段过短，请重新作图' };
    }

    const base = (spec && spec.baseline) || [[-4, 0], [4, 0]];
    const bx = base[1][0] - base[0][0];
    const by = base[1][1] - base[0][1];
    const bLen = Math.hypot(bx, by) || 1;

    // Cosine similarity between drawn segment and baseline
    const cosTheta = Math.max(-1, Math.min(1, (dx * bx + dy * by) / (len * bLen)));
    const dotNorm = Math.abs(cosTheta);
    let angleDeg = (Math.acos(Math.abs(cosTheta)) * 180) / Math.PI;
    // Also compute directed angle [0, 180] from +x baseline
    const directedDeg = (Math.acos(cosTheta) * 180) / Math.PI;

    if (mode === 'perpendicular') {
      const tol = (spec && spec.slopeDotTol) || 0.06; // ~3.4 deg
      const ok = dotNorm <= tol;
      return {
        isCorrect: ok,
        score: ok ? 100 : Math.max(20, Math.round(100 - angleDeg * 2)),
        measuredAngleDeg: Number((90 - angleDeg).toFixed(1)),
        reason: ok ? '解析几何校验通过：与基准线垂直（斜率积 ≈ -1）' : '当前夹角约为 ' + (90 - angleDeg).toFixed(1) + '°，未满足垂直误差范围',
      };
    }

    if (mode === 'parallel') {
      const tol = (spec && spec.parallelSlopeTol) || 0.06;
      const sinNorm = Math.sqrt(Math.max(0, 1 - dotNorm * dotNorm));
      const ok = sinNorm <= tol;
      return {
        isCorrect: ok,
        score: ok ? 100 : Math.max(20, Math.round(100 - angleDeg * 3)),
        measuredAngleDeg: Number(angleDeg.toFixed(1)),
        reason: ok ? '解析几何校验通过：与基准线平行' : '当前与基准线偏差 ' + angleDeg.toFixed(1) + '°，未达到平行要求',
      };
    }

    if (mode === 'angle' && spec && spec.targetAngleDeg !== null && spec.targetAngleDeg !== undefined) {
      const target = Number(spec.targetAngleDeg);
      const tolDeg = Number(spec.angleTolDeg || 2.0);
      const err = Math.min(Math.abs(directedDeg - target), Math.abs(angleDeg - target));
      const ok = err <= tolDeg;
      return {
        isCorrect: ok,
        score: ok ? 100 : Math.max(10, Math.round(100 - err * 4)),
        measuredAngleDeg: Number(directedDeg.toFixed(1)),
        targetAngleDeg: target,
        reason: ok
          ? '角度机判通过：测量角 ' + directedDeg.toFixed(1) + '°（误差 ≤ ' + tolDeg + '°）'
          : '测量角约 ' + directedDeg.toFixed(1) + '°，目标 ' + target + '°（允许误差 ±' + tolDeg + '°）',
      };
    }

    // Polygon / ray_segment general check
    const minSegs = mode === 'polygon' ? 3 : 1;
    const ok = segs.length >= minSegs || pts.length >= 2;
    return {
      isCorrect: ok,
      score: ok ? 100 : 40,
      reason: ok ? '几何作图坐标已采集并通过结构校验' : '请按题目要求补全图形线段',
    };
  }

  // ===========================================================================
  // 4b. Structured Subjective Helpers (inline blanks, interactive passage underline, inline choices)
  // ===========================================================================
  const SUBQ_LINE_RE = /^\s*([（(][1-9一二三四五六七八九][）)]|\d{1,3}[\.．、]|[①②③④⑤⑥⑦⑧⑨])/;
  const QUOTED_LINE_SYM_RE = /[“"'「]\s*(?:\[\[(?:wavy|uline)\]\][\s\S]*?\[\[\/(?:wavy|uline)\]\]|[_＿—─～~]+)\s*[”"'」]/g;
  const REAL_SUBJ_BLANK_RE = /_{2,}|＿{2,}|（\s*）|\(\s*\)/g;
  const INLINE_CHOICE_RE = /[（(]([^）()\n]{1,12}[\s/、]+[^）()\n]{1,12})[）)]|〔([^〕\n]{1,20})〕/g;
  const PASSAGE_SKIP_RE = /完成练习|回答问题|完成下面|阅读下面|阅读短文|阅读理解|课内阅读|课外阅读|习作片段|用[“"']?[_＿～~波浪横直]/;

  function isSubqLine(line) {
    const t = String(line || '').trim();
    const m = t.match(SUBQ_LINE_RE);
    if (!m) return false;
    // Circled numbers ①②③ on long narrative paragraphs are paragraph indices, not sub-questions
    if ('①②③④⑤⑥⑦⑧⑨'.indexOf(m[1]) >= 0 && t.length > 25 && !/[？?]|_{2,}|画出|填空|写一写|说说|回答/.test(t)) {
      return false;
    }
    return true;
  }

  function normCnHighlight(s) {
    return String(s || '').replace(/[\s\u3000\[\]a-zA-Z0-9/，。！？；：、""''（）()《》【】…—\-·①②③④⑤⑥⑦⑧⑨]/g, '');
  }

  function computeCharOverlapF1(userNorm, targetNorm) {
    if (!userNorm || !targetNorm) return 0;
    if (userNorm === targetNorm) return 1;
    // Longest common subsequence / multiset overlap + substring bonus
    const uCounts = {};
    for (let i = 0; i < userNorm.length; i++) {
      const ch = userNorm[i];
      uCounts[ch] = (uCounts[ch] || 0) + 1;
    }
    let common = 0;
    for (let j = 0; j < targetNorm.length; j++) {
      const ch = targetNorm[j];
      if (uCounts[ch] > 0) {
        common++;
        uCounts[ch]--;
      }
    }
    const prec = common / userNorm.length;
    const rec = common / targetNorm.length;
    if (prec + rec === 0) return 0;
    return (2 * prec * rec) / (prec + rec);
  }

  function gradeHighlightTasks(tasks, structuredItems) {
    const autoTasks = (tasks || []).filter(function (t) {
      return Array.isArray(t.expected_spans) && t.expected_spans.length > 0;
    });
    if (autoTasks.length === 0) return null;

    const itemById = {};
    (structuredItems || []).forEach(function (it) {
      if (it && it.id) itemById[it.id] = String(it.value || '').trim();
    });

    const details = [];
    let scoreSum = 0;
    let allCorrect = true;

    autoTasks.forEach(function (t) {
      const userRaw = itemById[t.id] || '';
      const userNorm = normCnHighlight(userRaw);
      const expected = t.expected_spans || [];
      const mode = t.match_mode || 'all';

      if (!userNorm) {
        allCorrect = false;
        details.push({
          id: t.id,
          isCorrect: false,
          score: 0,
          userText: '',
          expectedSpans: expected,
          reason: '尚未在文中划线',
        });
        return;
      }

      let bestF1 = 0;
      if (mode === 'any_one') {
        expected.forEach(function (sp) {
          const en = normCnHighlight(sp);
          const f1 = computeCharOverlapF1(userNorm, en);
          if (f1 > bestF1) bestF1 = f1;
        });
        // Also check against combined spans in case student underlined all of them
        const combF1 = computeCharOverlapF1(userNorm, normCnHighlight(expected.join('')));
        if (combF1 > bestF1) bestF1 = combF1;
      } else {
        const combNorm = normCnHighlight(expected.join(''));
        bestF1 = computeCharOverlapF1(userNorm, combNorm);
        // If multiple spans exist, also check max single-span F1 if user got >= 0.85 on a long target
        if (expected.length === 1) {
          const singleF1 = computeCharOverlapF1(userNorm, normCnHighlight(expected[0]));
          if (singleF1 > bestF1) bestF1 = singleF1;
        }
      }

      const threshold = mode === 'any_one' ? 0.70 : 0.75;
      const ok = bestF1 >= threshold;
      const sc = ok ? 100 : Math.round(bestF1 * 100);
      if (!ok) allCorrect = false;
      scoreSum += sc;
      details.push({
        id: t.id,
        isCorrect: ok,
        score: sc,
        overlapPct: Math.round(bestF1 * 100),
        userText: userRaw,
        expectedSpans: expected,
        reason: ok
          ? '划线匹配度 ' + Math.round(bestF1 * 100) + '%，判定正确'
          : '划线匹配度 ' + Math.round(bestF1 * 100) + '%，与参考句有偏差',
      });
    });

    const avgScore = Math.round(scoreSum / autoTasks.length);
    return {
      isCorrect: allCorrect,
      score: avgScore,
      details: details,
    };
  }

  function inferSubjectiveSpecFallback(q) {
    const stem = String(q.stem || '');
    const masked = stem.replace(QUOTED_LINE_SYM_RE, '“【划线】”');
    const blanks = masked.match(REAL_SUBJ_BLANK_RE) || [];
    const lines = stem.split('\n');
    const subqs = lines.filter(function (l) { return SUBQ_LINE_RE.test(l); });
    const hasModify = stem.indexOf('修改符号') >= 0;
    const isStruct = blanks.length > 0 || subqs.length >= 2;
    return {
      mode: isStruct ? 'structured' : 'open_text',
      has_highlight_task: false,
      highlight_tasks: [],
      has_inline_choices: false,
      inline_choice_count: 0,
      strike_mode: 'select',
      blank_count: blanks.length,
      subq_count: subqs.length,
      has_modify_symbol: hasModify,
    };
  }

  function splitPassageIntoSegments(rawLine) {
    // Split a passage line into tappable clause/sentence segments while preserving [[wavy]]/[[uline]]/[[dot]] tags
    const parts = [];
    let buf = '';
    let i = 0;
    let activeTag = null;
    const punctSet = '。！？；，…';

    while (i < rawLine.length) {
      // Check for opening tag [[wavy]], [[uline]], [[dot]]
      const openM = rawLine.slice(i).match(/^\[\[(wavy|uline|dot)\]\]/);
      if (openM) {
        activeTag = openM[1];
        buf += openM[0];
        i += openM[0].length;
        continue;
      }
      // Check for closing tag
      const closeM = rawLine.slice(i).match(/^\[\[\/(wavy|uline|dot)\]\]/);
      if (closeM) {
        activeTag = null;
        buf += closeM[0];
        i += closeM[0].length;
        continue;
      }

      const ch = rawLine[i];
      buf += ch;
      i++;

      // Break after clause/sentence punctuation (consume trailing quotes/ellipsis)
      if (punctSet.indexOf(ch) >= 0) {
        while (i < rawLine.length && '”"\'’」』）)…！？。'.indexOf(rawLine[i]) >= 0) {
          buf += rawLine[i];
          i++;
        }
        // Close & reopen active formatting tag cleanly across segment boundaries
        if (activeTag) {
          parts.push(buf + '[[/' + activeTag + ']]');
          buf = '[[' + activeTag + ']]';
        } else {
          parts.push(buf);
          buf = '';
        }
      }
    }
    if (buf && buf !== ('[[' + activeTag + ']]')) {
      parts.push(activeTag ? buf + '[[/' + activeTag + ']]' : buf);
    }
    return parts.filter(function (p) {
      return p.replace(/\[\[\/?(?:wavy|uline|dot)\]\]/g, '').trim().length > 0;
    });
  }

  function stripDocxMarkers(s) {
    return String(s || '').replace(/\[\[\/?(?:wavy|uline|dot)\]\]/g, '');
  }

  function formatStructuredSubjectiveText(items) {
    return (items || [])
      .filter(function (it) { return String(it.value || '').trim().length > 0; })
      .map(function (it) { return '【' + it.id + '】' + String(it.value).trim(); })
      .join('\n');
  }

  function renderStructuredSubjective(q, container, ctx, spec) {
    const hdr = document.createElement('div');
    hdr.className = 'q-stem-box';
    const kpBadges = (q.knowledge_points || []).slice(0, 3).map(function (kp) {
      return '<span class="q-kp-tag">' + escapeHtml(kp) + '</span>';
    }).join('');

    const metaHtml =
      '<div class="q-meta-row">' +
        '<span class="q-id-pill">' + escapeHtml(q.question_id) + '</span>' +
        '<span class="q-diff-pill">' + escapeHtml(q.difficulty) + '</span>' +
        '<span class="q-type-pill">' + escapeHtml(q.std_type) + '</span>' +
        kpBadges +
      '</div>';

    const highlightTasks = Array.isArray(spec.highlight_tasks) ? spec.highlight_tasks : [];
    const hasHighlight = highlightTasks.length > 0;
    const hasInlineChoices = Boolean(spec.has_inline_choices);
    const strikeMode = spec.strike_mode || 'select';

    // State maps
    let activeTaskId = hasHighlight ? highlightTasks[0].id : null;
    const hlSelections = {}; // taskId -> Set of segment indices
    const hlHistory = []; // undo stack: { taskId, segIdx, action: 'add'|'remove' }
    highlightTasks.forEach(function (t) { hlSelections[t.id] = new Set(); });
    const segmentTexts = []; // segIdx -> plain text
    const blankEntries = []; // { id, subq, el }
    const choiceEntries = []; // { id, subq, value, btns }
    const subqBoxEntries = []; // { id, subq, el }
    let extraNoteVal = '';
    let driveFileId = '';
    let uploadedPreview = '';
    let changeCount = 0;
    let undoCount = 0;
    let isLocked = false;

    const lines = String(q.stem || '').split('\n');
    // Identify which lines are selectable passage lines for highlighting
    const passageLineIndices = new Set();
    if (hasHighlight) {
      lines.forEach(function (line, idx) {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (isSubqLine(trimmed)) return;
        if (trimmed.indexOf('![') >= 0) return;
        if (trimmed.length <= 16) return;
        if (PASSAGE_SKIP_RE.test(trimmed)) return;
        passageLineIndices.add(idx);
      });
      // Fallback: if no narrative paragraph detected, allow any non-subq line > 12 chars
      if (passageLineIndices.size === 0) {
        lines.forEach(function (line, idx) {
          const trimmed = line.trim();
          if (trimmed.length > 12 && trimmed.indexOf('![') === -1 && !isSubqLine(trimmed)) {
            passageLineIndices.add(idx);
          }
        });
      }
    }

    // Group lines by sub-question to know which sub-questions have NO blanks/choices/highlight-only
    const lineMeta = [];
    let curSubq = '';
    lines.forEach(function (line, idx) {
      const isSq = isSubqLine(line);
      if (isSq) {
        const m = line.trim().match(SUBQ_LINE_RE);
        if (m) curSubq = m[1].trim();
      }
      lineMeta.push({ idx: idx, line: line, subq: curSubq, isSubqStart: isSq });
    });

    // Track per-subq counters
    const subqBlankCount = {};
    let globalBlankIdx = 0;
    let globalChoiceIdx = 0;
    const subqHasInteractive = {}; // subq -> boolean

    function transformLineToHtml(line, subq, isPassageLine) {
      // Handle markdown images directly
      if (/!\[[^\]]*\]\([^)]+\)/.test(line) && line.replace(/!\[[^\]]*\]\([^)]+\)/g, '').trim() === '') {
        return formatRichText(line);
      }

      // 1. Protect quoted line symbols like “________” or “[[wavy]]～～～[[/wavy]]”
      const protectedTokens = [];
      let work = line.replace(QUOTED_LINE_SYM_RE, function (m) {
        const tok = '@@QSYM' + protectedTokens.length + '@@';
        protectedTokens.push(applyInlineDocxMarkers(escapeHtml(m)));
        return tok;
      });

      // 2. Replace inline choice parens (when enabled) with token placeholders
      const choiceTokens = [];
      if (hasInlineChoices) {
        work = work.replace(INLINE_CHOICE_RE, function (m, g1, g2) {
          const inner = (g1 || g2 || '').trim();
          const parts = inner.split(/[\s/、，,]+/).filter(Boolean);
          if (parts.length < 2 || parts.length > 4 || parts.some(function (p) { return p.length > 8; })) {
            return m;
          }
          globalChoiceIdx++;
          const cid = (subq ? subq + '-' : '') + '选' + globalChoiceIdx;
          if (subq) subqHasInteractive[subq] = true;
          const tok = '@@CHOICE' + choiceTokens.length + '@@';
          choiceTokens.push({ id: cid, subq: subq, parts: parts });
          return tok;
        });
      }

      // 3. Replace real blanks with inline input token placeholders
      const blankTokens = [];
      work = work.replace(REAL_SUBJ_BLANK_RE, function (m) {
        let bid = '';
        if (subq) {
          subqBlankCount[subq] = (subqBlankCount[subq] || 0) + 1;
          bid = subq + '-空' + subqBlankCount[subq];
          subqHasInteractive[subq] = true;
        } else {
          globalBlankIdx++;
          bid = '空' + globalBlankIdx;
        }
        const rawLen = m.replace(/[（）()]/g, '').length;
        const widthCh = Math.min(26, Math.max(8, rawLen + 2));
        const tok = '@@BLANK' + blankTokens.length + '@@';
        blankTokens.push({ id: bid, subq: subq, widthCh: widthCh, isParen: m[0] === '（' || m[0] === '(' });
        return tok;
      });

      // 4. Convert either as clickable passage segments OR normal rich text
      let html = '';
      if (isPassageLine && hasHighlight) {
        const segs = splitPassageIntoSegments(work);
        html = segs.map(function (seg) {
          const segIdx = segmentTexts.length;
          // Plain text for recording (remove tokens & markers)
          const cleanSeg = stripDocxMarkers(seg).replace(/@@(?:QSYM|CHOICE|BLANK)\d+@@/g, '');
          segmentTexts.push(cleanSeg);
          const segHtml = applyInlineDocxMarkers(escapeHtml(seg));
          return '<span class="q-hl-seg" data-seg-idx="' + segIdx + '">' + segHtml + '</span>';
        }).join('');
      } else {
        html = formatRichText(work);
      }

      // 5. Restore protected quoted symbols
      html = html.replace(/@@QSYM(\d+)@@/g, function (_m, i) {
        return protectedTokens[Number(i)] || '';
      });

      // 6. Restore inline choice pill groups
      html = html.replace(/@@CHOICE(\d+)@@/g, function (_m, i) {
        const c = choiceTokens[Number(i)];
        if (!c) return '';
        const btnsHtml = c.parts.map(function (p) {
          return '<button type="button" class="q-inline-choice-btn" data-choice-id="' + escapeHtml(c.id) + '" data-val="' + escapeHtml(p) + '">' + escapeHtml(p) + '</button>';
        }).join('<span class="q-choice-sep">/</span>');
        return '<span class="q-inline-choice-group" data-choice-group="' + escapeHtml(c.id) + '" data-subq="' + escapeHtml(c.subq) + '">（' + btnsHtml + '）</span>';
      });

      // 7. Restore inline blank badges (matching_pool-style: click slot -> type -> confirm -> answer goes up onto stem line)
      html = html.replace(/@@BLANK(\d+)@@/g, function (_m, i) {
        const b = blankTokens[Number(i)];
        if (!b) return '';
        const badge =
          '<button type="button" class="inline-blank-badge q-subj-blank-badge" data-blank-id="' + escapeHtml(b.id) +
          '" data-subq="' + escapeHtml(b.subq) + '">' + escapeHtml(b.id) + '</button>';
        return b.isParen ? '（' + badge + '）' : badge;
      });

      return html;
    }

    // Build stem lines HTML first
    const renderedLines = lineMeta.map(function (lm) {
      const isP = passageLineIndices.has(lm.idx);
      return {
        lm: lm,
        html: transformLineToHtml(lm.line, lm.subq, isP),
        isPassage: isP,
      };
    });

    // Determine which sub-questions need a dedicated open textarea right after their last line
    const highlightSubqSet = new Set(highlightTasks.map(function (t) { return t.subq; }).filter(Boolean));
    const subqLastLineIdx = {};
    const subqTextAgg = {};
    lineMeta.forEach(function (lm) {
      if (lm.subq) {
        subqLastLineIdx[lm.subq] = lm.idx;
        subqTextAgg[lm.subq] = (subqTextAgg[lm.subq] || '') + ' ' + lm.line;
      }
    });
    const openSubqAfterLine = {};
    Object.keys(subqLastLineIdx).forEach(function (sq) {
      if (subqHasInteractive[sq]) return; // already has inline blanks or choices
      const agg = subqTextAgg[sq] || '';
      // If this subq is purely an instruction to highlight in the passage, no extra textarea needed
      if (highlightSubqSet.has(sq) && !/[？?]|说说|写一写|谈谈|理由|体会|感受|为什么|怎么|修改/.test(agg)) {
        return;
      }
      // If this subq is purely an instruction to tick/strike choices in the passage above, skip extra textarea
      if (hasInlineChoices && /划去|划掉|画去|括号[里内]?.*(?:读音|词语)|用[“"]?[√/\\／][”"]?/.test(agg) && !/[？?]|写一写|说说|仿写|理由/.test(agg)) {
        return;
      }
      openSubqAfterLine[subqLastLineIdx[sq]] = sq;
    });

    // Assemble stem HTML with highlight toolbar + lines + per-subquestion textareas
    let hlToolbarHtml = '';
    if (hasHighlight) {
      const penBtns = highlightTasks.map(function (t, i) {
        const icon = t.style === 'wavy' ? '〰️' : '🖍️';
        const styleName = t.style === 'wavy' ? '波浪线' : '直线';
        return (
          '<button type="button" class="q-hl-pen-btn' + (i === 0 ? ' active' : '') +
          '" data-task-id="' + escapeHtml(t.id) + '" data-style="' + escapeHtml(t.style) + '">' +
          icon + ' ' + escapeHtml(t.id) + '（' + styleName + '）</button>'
        );
      }).join('');
      hlToolbarHtml =
        '<div class="q-hl-toolbar">' +
          '<div class="q-hl-pens">' + penBtns + '</div>' +
          '<button type="button" class="btn-secondary btn-sm q-hl-undo-btn" disabled>↩ 撤销一步</button>' +
          '<button type="button" class="btn-secondary btn-sm q-hl-clear-btn">清空划线</button>' +
          '<span class="q-hl-tip">👆 直接点击文中句子画线，点多可再点取消或点「撤销一步」，提交后当场机判</span>' +
        '</div>';
    }

    let choiceTipHtml = '';
    if (hasInlineChoices) {
      choiceTipHtml =
        '<div class="q-choice-tip">' +
        (strikeMode === 'strike'
          ? '👆 提示：点击文中括号内【正确的】词语/读音，系统会自动划去另一项并记录'
          : '👆 提示：直接点击文中括号内的词语/读音即可选择并记录') +
        '</div>';
    }

    let stemBodyHtml = '';
    renderedLines.forEach(function (rl) {
      stemBodyHtml += '<div class="q-stem-line' + (rl.isPassage ? ' q-passage-line' : '') + '">' + rl.html + '</div>';
      const sq = openSubqAfterLine[rl.lm.idx];
      if (sq) {
        stemBodyHtml +=
          '<div class="q-subq-box">' +
            '<label class="q-subq-label">✏️ 【' + escapeHtml(sq) + ' 作答】</label>' +
            '<textarea class="q-subq-textarea" data-subq-box-id="' + escapeHtml(sq) + '-作答" data-subq="' + escapeHtml(sq) + '" rows="2" placeholder="请在此输入第 ' + escapeHtml(sq) + ' 题答案..."></textarea>' +
          '</div>';
      }
    });

    hdr.innerHTML =
      metaHtml +
      hlToolbarHtml +
      choiceTipHtml +
      '<div class="q-stem-text q-stem-interactive">' + stemBodyHtml + '</div>' +
      (q.requirements ? '<div class="q-req-box">' + formatRichText(q.requirements) + '</div>' : '');

    // Standalone extra media_files
    const extraImgs = (q.media_files || []).filter(function (imgPath) {
      return String(q.stem || '').indexOf(imgPath) === -1 &&
        (!q.ref_images || q.ref_images.indexOf(imgPath) === -1);
    });
    if (extraImgs.length > 0) {
      const mediaDiv = document.createElement('div');
      mediaDiv.className = 'q-extra-media';
      mediaDiv.innerHTML = extraImgs.map(function (src) {
        return '<div class="q-img-wrap"><img src="' + escapeHtml(src) + '" alt="题目配图" loading="lazy" /></div>';
      }).join('');
      hdr.appendChild(mediaDiv);
    }

    container.appendChild(hdr);

    // Compact footer panel: highlight live preview + progress count + optional photo upload
    const subWrap = document.createElement('div');
    subWrap.className = 'q-subj-wrap q-subj-structured-panel';
    const bannerMsg = spec.pure_highlight_auto
      ? '⚡ 划线交互机判题 · 点击文中句子画线，提交后算法当场判分（无需等待云端 AI 批改）'
      : (hasHighlight
        ? '⚡ 划线部分当场机判 · 其余填空按题号/空号分项记录，提交后由云端 AI 老师逐项批改'
        : '主观分项作答 · 系统将按题号/空号分项记录，由云端 AI 老师逐项批改');
    subWrap.innerHTML =
      '<div class="q-subj-banner">' + bannerMsg + '</div>' +
      (hasHighlight ? '<div class="q-hl-preview-box"></div>' : '') +
      '<div class="q-subj-footer">' +
        '<span class="q-word-count q-struct-progress">已作答 0 项</span>' +
        '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
          '<button type="button" class="btn-secondary btn-sm q-extra-note-toggle">+ 补充说明（可选）</button>' +
          '<label class="btn-secondary btn-sm q-photo-label">' +
            '📷 手写拍照上传（通道 2，可选）' +
            '<input type="file" accept="image/*" class="q-photo-input" hidden />' +
          '</label>' +
        '</div>' +
      '</div>' +
      '<textarea class="q-subj-textarea q-extra-note-input hidden" rows="2" placeholder="如有需要补充的步骤或说明，可写在这里（可选）..."></textarea>' +
      '<div class="q-photo-status"></div>';

    container.appendChild(subWrap);

    // Wire up interactive elements
    const hlPreviewBox = subWrap.querySelector('.q-hl-preview-box');
    const progressEl = subWrap.querySelector('.q-struct-progress');
    const extraToggleBtn = subWrap.querySelector('.q-extra-note-toggle');
    const extraNoteEl = subWrap.querySelector('.q-extra-note-input');
    const fileInput = subWrap.querySelector('.q-photo-input');
    const photoStatus = subWrap.querySelector('.q-photo-status');

    // Collect references to inline blank badges, inline choices, subq textareas
    const blankValues = {}; // id -> confirmed string
    hdr.querySelectorAll('.q-subj-blank-badge').forEach(function (badge) {
      const bid = badge.getAttribute('data-blank-id');
      blankValues[bid] = '';
      blankEntries.push({
        id: bid,
        subq: badge.getAttribute('data-subq') || '',
        el: badge,
      });
    });

    // Inject matching_pool-style per-slot composer when there are inline blanks
    let activeBlankId = blankEntries.length > 0 ? blankEntries[0].id : null;
    let slotChipsRow = null;
    let slotBannerEl = null;
    let slotInputEl = null;
    let slotConfirmBtn = null;
    let slotClearBtn = null;

    if (blankEntries.length > 0) {
      const composerWrap = document.createElement('div');
      composerWrap.className = 'q-subj-slot-composer';
      composerWrap.innerHTML =
        '<div class="q-slots-row q-subj-slots-row"></div>' +
        '<div class="q-pool-banner q-subj-slot-banner"></div>' +
        '<div class="q-subj-slot-input-wrap">' +
          '<textarea class="q-subj-textarea q-subj-slot-input" rows="2" placeholder="请在此输入当前小题/空格的答案..."></textarea>' +
          '<div class="q-subj-slot-actions">' +
            '<button type="button" class="btn-secondary btn-sm q-subj-slot-clear">清空本空</button>' +
            '<button type="button" class="btn-slot-confirm btn-sm q-subj-slot-confirm">✓ 确认上题干</button>' +
          '</div>' +
        '</div>';
      const bannerNode = subWrap.querySelector('.q-subj-banner');
      if (bannerNode && bannerNode.nextSibling) {
        subWrap.insertBefore(composerWrap, bannerNode.nextSibling);
      } else {
        subWrap.insertBefore(composerWrap, subWrap.firstChild);
      }
      slotChipsRow = composerWrap.querySelector('.q-subj-slots-row');
      slotBannerEl = composerWrap.querySelector('.q-subj-slot-banner');
      slotInputEl = composerWrap.querySelector('.q-subj-slot-input');
      slotConfirmBtn = composerWrap.querySelector('.q-subj-slot-confirm');
      slotClearBtn = composerWrap.querySelector('.q-subj-slot-clear');

      // Build slot chip buttons once and reuse them to avoid DOM thrashing & scrollTop resets on mobile
      if (slotChipsRow) {
        blankEntries.forEach(function (b) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'q-slot-chip';
          const numSpan = document.createElement('span');
          numSpan.className = 'slot-num';
          numSpan.textContent = b.id;
          const valSpan = document.createElement('span');
          valSpan.className = 'slot-val';
          valSpan.textContent = '待填';
          chip.appendChild(numSpan);
          chip.appendChild(valSpan);
          chip.addEventListener('click', function () {
            if (isLocked) return;
            selectBlankSlot(b.id, true, false);
          });
          slotChipsRow.appendChild(chip);
          b.chipEl = chip;
          b.chipValEl = valSpan;
        });
      }
    }

    hdr.querySelectorAll('.q-inline-choice-group').forEach(function (grp) {
      const cid = grp.getAttribute('data-choice-group');
      const subq = grp.getAttribute('data-subq') || '';
      const btns = Array.from(grp.querySelectorAll('.q-inline-choice-btn'));
      choiceEntries.push({ id: cid, subq: subq, value: '', btns: btns });
    });

    hdr.querySelectorAll('.q-subq-textarea').forEach(function (ta) {
      subqBoxEntries.push({
        id: ta.getAttribute('data-subq-box-id'),
        subq: ta.getAttribute('data-subq') || '',
        el: ta,
      });
    });

    function getHighlightText(taskId) {
      const set = hlSelections[taskId];
      if (!set || set.size === 0) return '';
      const indices = Array.from(set).sort(function (a, b) { return a - b; });
      const chunks = [];
      let cur = '';
      let prev = -99;
      indices.forEach(function (idx) {
        if (idx === prev + 1) {
          cur += segmentTexts[idx] || '';
        } else {
          if (cur) chunks.push(cur);
          cur = segmentTexts[idx] || '';
        }
        prev = idx;
      });
      if (cur) chunks.push(cur);
      return chunks.join('；');
    }

    function collectStructuredItems() {
      const items = [];
      highlightTasks.forEach(function (t) {
        items.push({ id: t.id, subq: t.subq || '', kind: 'highlight', value: getHighlightText(t.id) });
      });
      choiceEntries.forEach(function (c) {
        items.push({ id: c.id, subq: c.subq || '', kind: 'choice', value: c.value || '' });
      });
      blankEntries.forEach(function (b) {
        let val = String(blankValues[b.id] || '').trim();
        // Auto-commit unsaved text in composer for active slot so nothing is lost on submit
        if (b.id === activeBlankId && slotInputEl && slotInputEl.value.trim() && !val) {
          val = slotInputEl.value.trim();
        }
        items.push({ id: b.id, subq: b.subq || '', kind: 'blank', value: val });
      });
      subqBoxEntries.forEach(function (s) {
        items.push({ id: s.id, subq: s.subq || '', kind: 'subq_text', value: s.el.value.trim() });
      });
      if (extraNoteVal.trim()) {
        items.push({ id: '补充说明', subq: '', kind: 'note', value: extraNoteVal.trim() });
      }
      return items;
    }

    function buildAnswerPayload() {
      const items = collectStructuredItems();
      const text = formatStructuredSubjectiveText(items);
      return {
        text: text,
        structured: items,
        drive_file_id: driveFileId,
        hasPhoto: Boolean(driveFileId || uploadedPreview),
        changeCount: changeCount,
        undoCount: undoCount,
      };
    }

    let lastProgressText = '';
    let lastHlPreviewHtml = '';
    let summaryRafId = 0;

    function refreshSummaryUI() {
      const items = collectStructuredItems();
      const totalItems = highlightTasks.length + choiceEntries.length + blankEntries.length + subqBoxEntries.length;
      const filledItems = items.filter(function (it) {
        return it.kind !== 'note' && String(it.value || '').trim().length > 0;
      }).length;
      if (progressEl) {
        const nextProgressText = '已作答 ' + filledItems + ' / ' + totalItems + ' 项';
        if (nextProgressText !== lastProgressText) {
          progressEl.textContent = nextProgressText;
          lastProgressText = nextProgressText;
        }
      }
      if (hlPreviewBox && hasHighlight) {
        const nextHlHtml = highlightTasks.map(function (t) {
          const val = getHighlightText(t.id);
          return (
            '<div class="q-hl-preview-row">' +
              '<span class="q-hl-preview-tag">' + escapeHtml(t.id) + '</span>' +
              '<span class="q-hl-preview-val">' +
                (val ? escapeHtml(val) : '<em>尚未划线，请点击上方短文中的句子</em>') +
              '</span>' +
            '</div>'
          );
        }).join('');
        if (nextHlHtml !== lastHlPreviewHtml) {
          hlPreviewBox.innerHTML = nextHlHtml;
          lastHlPreviewHtml = nextHlHtml;
        }
      }
      if (ctx && typeof ctx.onAnswerChange === 'function') {
        ctx.onAnswerChange(buildAnswerPayload());
      }
    }

    function scheduleSummaryRefresh() {
      if (summaryRafId) return;
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : function (fn) { return setTimeout(fn, 16); };
      summaryRafId = raf(function () {
        summaryRafId = 0;
        refreshSummaryUI();
      });
    }

    // Highlight pen switching & clearing
    if (hasHighlight) {
      const penBtns = Array.from(hdr.querySelectorAll('.q-hl-pen-btn'));
      penBtns.forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (isLocked) return;
          activeTaskId = btn.getAttribute('data-task-id');
          penBtns.forEach(function (b) {
            b.classList.toggle('active', b.getAttribute('data-task-id') === activeTaskId);
          });
        });
      });

      const undoBtn = hdr.querySelector('.q-hl-undo-btn');
      const clearBtn = hdr.querySelector('.q-hl-clear-btn');

      function syncUndoBtn() {
        if (undoBtn) undoBtn.disabled = isLocked || hlHistory.length === 0;
      }

      if (undoBtn) {
        undoBtn.addEventListener('click', function () {
          if (isLocked || hlHistory.length === 0) return;
          const last = hlHistory.pop();
          if (last && hlSelections[last.taskId]) {
            if (last.action === 'add') {
              hlSelections[last.taskId].delete(last.segIdx);
            } else {
              hlSelections[last.taskId].add(last.segIdx);
            }
          }
          undoCount++;
          updateHighlightClasses();
          syncUndoBtn();
          refreshSummaryUI();
        });
      }

      if (clearBtn) {
        clearBtn.addEventListener('click', function () {
          if (isLocked || !activeTaskId) return;
          hlSelections[activeTaskId].clear();
          hlHistory.length = 0;
          undoCount++;
          changeCount++;
          updateHighlightClasses();
          syncUndoBtn();
          refreshSummaryUI();
        });
      }

      const taskStyleMap = {};
      highlightTasks.forEach(function (t) { taskStyleMap[t.id] = t.style; });

      function updateHighlightClasses() {
        hdr.querySelectorAll('.q-hl-seg').forEach(function (segEl) {
          const idx = Number(segEl.getAttribute('data-seg-idx'));
          let matchedStyle = null;
          for (let i = 0; i < highlightTasks.length; i++) {
            const tid = highlightTasks[i].id;
            if (hlSelections[tid] && hlSelections[tid].has(idx)) {
              matchedStyle = taskStyleMap[tid] || 'underline';
              break;
            }
          }
          segEl.classList.toggle('hl-active', Boolean(matchedStyle));
          segEl.classList.toggle('hl-underline', matchedStyle === 'underline');
          segEl.classList.toggle('hl-wavy', matchedStyle === 'wavy');
        });
      }

      hdr.querySelectorAll('.q-hl-seg').forEach(function (segEl) {
        segEl.addEventListener('click', function () {
          if (isLocked || !activeTaskId) return;
          const idx = Number(segEl.getAttribute('data-seg-idx'));
          const set = hlSelections[activeTaskId];
          if (set.has(idx)) {
            set.delete(idx);
            hlHistory.push({ taskId: activeTaskId, segIdx: idx, action: 'remove' });
          } else {
            // Remove from other highlight tasks so styling stays unambiguous
            Object.keys(hlSelections).forEach(function (tid) {
              if (tid !== activeTaskId) hlSelections[tid].delete(idx);
            });
            set.add(idx);
            hlHistory.push({ taskId: activeTaskId, segIdx: idx, action: 'add' });
          }
          changeCount++;
          updateHighlightClasses();
          syncUndoBtn();
          refreshSummaryUI();
        });
      });
    }

    // Inline choice pills click handler
    choiceEntries.forEach(function (entry) {
      entry.btns.forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (isLocked) return;
          const val = btn.getAttribute('data-val');
          if (entry.value && entry.value !== val) changeCount++;
          entry.value = entry.value === val ? '' : val;
          entry.btns.forEach(function (b) {
            const isSel = entry.value && b.getAttribute('data-val') === entry.value;
            const isOther = Boolean(entry.value) && !isSel;
            b.classList.toggle('chosen', Boolean(isSel));
            b.classList.toggle('struck', Boolean(isOther));
          });
          refreshSummaryUI();
        });
      });
    });

    // Per-slot subjective blank composer (matching_pool-style: select slot -> type -> confirm -> answer goes up onto stem line)
    function focusInputSafely(el) {
      if (!el || typeof el.focus !== 'function') return;
      try {
        el.focus({ preventScroll: true });
      } catch (err) {
        el.focus();
      }
    }

    function keepActiveChipVisible(chipEl) {
      if (!slotChipsRow || !chipEl) return;
      const rowTop = slotChipsRow.scrollTop;
      const rowBottom = rowTop + slotChipsRow.clientHeight;
      const chipTop = chipEl.offsetTop;
      const chipBottom = chipTop + chipEl.offsetHeight;
      if (chipTop < rowTop) {
        slotChipsRow.scrollTop = Math.max(0, chipTop - 6);
      } else if (chipBottom > rowBottom) {
        slotChipsRow.scrollTop = chipBottom - slotChipsRow.clientHeight + 6;
      }
    }

    function refreshBlankSlotsUI() {
      if (blankEntries.length === 0) return;

      let activeChipEl = null;

      // 1. Incrementally sync inline blank badges & cached slot chips (zero DOM destroy/recreate)
      blankEntries.forEach(function (b) {
        const val = String(blankValues[b.id] || '').trim();
        const isActive = !isLocked && activeBlankId === b.id;
        const isFilled = Boolean(val);

        b.el.classList.toggle('active', isActive);
        b.el.classList.toggle('filled', isFilled);
        const nextBadgeText = val ? b.id + '：' + val : b.id;
        if (b.el.textContent !== nextBadgeText) {
          b.el.textContent = nextBadgeText;
        }

        if (b.chipEl) {
          b.chipEl.classList.toggle('active', isActive);
          b.chipEl.classList.toggle('filled', isFilled);
          if (isActive) activeChipEl = b.chipEl;
        }
        if (b.chipValEl) {
          const preview = val.length > 10 ? val.slice(0, 10) + '…' : val;
          const nextChipVal = val ? preview + ' ✓' : '待填';
          if (b.chipValEl.textContent !== nextChipVal) {
            b.chipValEl.textContent = nextChipVal;
          }
        }
      });

      if (activeChipEl) {
        keepActiveChipVisible(activeChipEl);
      }

      // 2. Update banner & placeholder
      if (slotBannerEl) {
        const nextBanner = isLocked
          ? '📋 已提交批改：各小题答案已按题号记录并同步至题干横线'
          : '👇 当前正在为【' + activeBlankId + '】作答：输入后点「确认上题干」，答案即显示在上方横线上';
        if (slotBannerEl.textContent !== nextBanner) {
          slotBannerEl.textContent = nextBanner;
        }
      }
      if (slotInputEl && activeBlankId) {
        const nextPlaceholder = '请在此输入【' + activeBlankId + '】的答案，写完点击「确认上题干」...';
        if (slotInputEl.placeholder !== nextPlaceholder) {
          slotInputEl.placeholder = nextPlaceholder;
        }
      }
    }

    function saveDraftOfActiveBlank() {
      if (isLocked || !activeBlankId || !slotInputEl) return;
      const draft = slotInputEl.value.trim();
      if (draft && blankValues[activeBlankId] !== draft) {
        blankValues[activeBlankId] = draft;
        changeCount++;
      }
    }

    function selectBlankSlot(bid, shouldFocus, scrollIntoComposer) {
      if (isLocked || !bid) return;
      if (activeBlankId && activeBlankId !== bid) {
        saveDraftOfActiveBlank();
      }
      activeBlankId = bid;
      if (slotInputEl) {
        slotInputEl.value = blankValues[bid] || '';
      }
      refreshBlankSlotsUI();
      refreshSummaryUI();
      if (shouldFocus && slotInputEl) {
        if (scrollIntoComposer && typeof slotInputEl.scrollIntoView === 'function') {
          slotInputEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
        }
        focusInputSafely(slotInputEl);
      }
    }

    function commitActiveBlank(advanceToNext) {
      if (isLocked || !activeBlankId || !slotInputEl) return;
      const newVal = slotInputEl.value.trim();
      if (blankValues[activeBlankId] !== newVal) {
        changeCount++;
      }
      blankValues[activeBlankId] = newVal;

      let advanced = false;
      if (advanceToNext) {
        // Advance to next unfilled blank (wrapping around)
        const curIdx = blankEntries.findIndex(function (b) { return b.id === activeBlankId; });
        let nextBlank = null;
        for (let step = 1; step < blankEntries.length; step++) {
          const cand = blankEntries[(curIdx + step) % blankEntries.length];
          if (!String(blankValues[cand.id] || '').trim()) {
            nextBlank = cand;
            break;
          }
        }
        if (nextBlank) {
          activeBlankId = nextBlank.id;
          slotInputEl.value = blankValues[activeBlankId] || '';
          advanced = true;
        }
      }
      // Update stem badges & chips FIRST, then re-focus with preventScroll to avoid iOS viewport jump/freeze
      refreshBlankSlotsUI();
      refreshSummaryUI();
      if (advanced) {
        focusInputSafely(slotInputEl);
      }
    }

    if (blankEntries.length > 0) {
      blankEntries.forEach(function (entry) {
        entry.el.addEventListener('click', function () {
          if (isLocked) return;
          selectBlankSlot(entry.id, true, true);
        });
      });

      if (slotConfirmBtn) {
        slotConfirmBtn.addEventListener('click', function () {
          commitActiveBlank(true);
        });
      }
      if (slotClearBtn) {
        slotClearBtn.addEventListener('click', function () {
          if (isLocked || !activeBlankId || !slotInputEl) return;
          slotInputEl.value = '';
          blankValues[activeBlankId] = '';
          changeCount++;
          refreshBlankSlotsUI();
          refreshSummaryUI();
          focusInputSafely(slotInputEl);
        });
      }
      if (slotInputEl) {
        let isComposing = false;
        slotInputEl.addEventListener('compositionstart', function () {
          isComposing = true;
        });
        slotInputEl.addEventListener('compositionend', function () {
          isComposing = false;
          scheduleSummaryRefresh();
        });
        slotInputEl.addEventListener('keydown', function (e) {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            commitActiveBlank(true);
          }
        });
        slotInputEl.addEventListener('input', function () {
          if (isComposing) return;
          scheduleSummaryRefresh();
        });
      }
      refreshBlankSlotsUI();
    }

    // Per-subquestion open textarea listeners
    subqBoxEntries.forEach(function (entry) {
      entry.el.addEventListener('input', function () {
        scheduleSummaryRefresh();
      });
    });

    // Optional extra note toggle
    if (extraToggleBtn && extraNoteEl) {
      extraToggleBtn.addEventListener('click', function () {
        extraNoteEl.classList.toggle('hidden');
        if (!extraNoteEl.classList.contains('hidden')) focusInputSafely(extraNoteEl);
      });
      extraNoteEl.addEventListener('input', function () {
        extraNoteVal = extraNoteEl.value;
        scheduleSummaryRefresh();
      });
    }

    // Channel 2 optional photo upload
    fileInput.addEventListener('change', function (e) {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      photoStatus.textContent = '正在压缩图片并上传至通道 2...';
      const reader = new FileReader();
      reader.onload = function (ev) {
        const img = new Image();
        img.onload = async function () {
          const canvas = document.createElement('canvas');
          const maxW = 1024;
          const scale = img.width > maxW ? maxW / img.width : 1;
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          const c2d = canvas.getContext('2d');
          c2d.drawImage(img, 0, 0, canvas.width, canvas.height);
          const compressed = canvas.toDataURL('image/jpeg', 0.7);
          uploadedPreview = compressed;

          if (ctx && ctx.mockMode) {
            driveFileId = 'MOCK_DRIVE_' + Date.now();
            photoStatus.innerHTML = '✓ 已上传（Mock 模式）：<code>' + driveFileId + '</code>';
          } else if (API && typeof API.uploadDrivePhoto === 'function') {
            const res = await API.uploadDrivePhoto({
              student: ctx && ctx.session ? ctx.session : { classID: '小学刷题系统', studentID: 'USER01' },
              examId: (ctx && ctx.roundId) || 'round',
              checkPoint: 'subjective',
              photoType: 'solution',
              qid: q.question_id,
              imageBase64: compressed,
            });
            driveFileId = (res && (res.drive_file_id || res.fileId)) || 'QUEUED_PHOTO';
            photoStatus.innerHTML = '✓ 已通过通道 2 上传，关联 ID：<code>' + escapeHtml(driveFileId) + '</code>';
          }
          refreshSummaryUI();
        };
        img.src = ev.target.result;
      };
      reader.readAsDataURL(file);
    });

    refreshSummaryUI();
    renderMath(container);

    return {
      getAnswer: buildAnswerPayload,
      showReview: function (gradeResult) {
        // Persist any unsaved text in the active blank composer before locking UI
        if (activeBlankId && slotInputEl && slotInputEl.value.trim() && !String(blankValues[activeBlankId] || '').trim()) {
          blankValues[activeBlankId] = slotInputEl.value.trim();
        }
        isLocked = true;
        blankEntries.forEach(function (b) {
          b.el.disabled = true;
          if (b.chipEl) b.chipEl.disabled = true;
        });
        if (slotInputEl) slotInputEl.disabled = true;
        if (slotConfirmBtn) slotConfirmBtn.disabled = true;
        if (slotClearBtn) slotClearBtn.disabled = true;
        refreshBlankSlotsUI();
        subqBoxEntries.forEach(function (s) { s.el.disabled = true; });
        if (extraNoteEl) extraNoteEl.disabled = true;
        hdr.querySelectorAll('.q-inline-choice-btn, .q-hl-pen-btn, .q-hl-undo-btn, .q-hl-clear-btn').forEach(function (b) {
          b.disabled = true;
        });
        // Visually annotate passage segments with green ✓ / red ✗ / expected reference underline
        if (hasHighlight && gradeResult && gradeResult.highlightResult && Array.isArray(gradeResult.highlightResult.details)) {
          const allExpectedNorms = [];
          gradeResult.highlightResult.details.forEach(function (d) {
            (d.expectedSpans || []).forEach(function (sp) {
              const n = normCnHighlight(sp);
              if (n.length >= 4) allExpectedNorms.push(n);
            });
          });
          hdr.querySelectorAll('.q-hl-seg').forEach(function (segEl) {
            const idx = Number(segEl.getAttribute('data-seg-idx'));
            const segNorm = normCnHighlight(segmentTexts[idx] || '');
            const isExpected = Boolean(segNorm && allExpectedNorms.some(function (en) {
              return en.indexOf(segNorm) >= 0 || segNorm.indexOf(en) >= 0;
            }));
            const isSelected = segEl.classList.contains('hl-active');
            segEl.classList.remove('hl-active', 'hl-underline', 'hl-wavy');
            if (isSelected && isExpected) {
              segEl.classList.add('hl-review-correct');
            } else if (isSelected && !isExpected) {
              segEl.classList.add('hl-review-wrong');
            } else if (!isSelected && isExpected) {
              segEl.classList.add('hl-review-expected');
            }
          });
        }
      },
    };
  }

  const llmSubjectiveHandler = {
    render: function (q, container, ctx) {
      // Branch A: JSXGraph Interactive Geometry Board
      if (q.triage_tier === 'jsxgraph_geometry') {
        renderQuestionHeader(q, container);
        const spec = q.geometry_spec || {
          mode: 'angle',
          boundingBox: [-6, 6, 6, -6],
          baseline: [[-4, 0], [4, 0]],
          fixedPoint: [0, 3],
          targetAngleDeg: 60,
          angleTolDeg: 2.0,
        };
        const boxId = 'jxg_' + q.question_id.replace(/[^a-zA-Z0-9_]/g, '_') + '_' + Date.now();
        const geomWrap = document.createElement('div');
        geomWrap.className = 'q-geom-wrap';
        geomWrap.innerHTML =
          '<div class="q-geom-toolbar">' +
            '<span class="geom-mode-badge">JSXGraph 几何作图板 · 模式: ' + escapeHtml(spec.mode) +
            (spec.targetAngleDeg ? '（目标 ' + spec.targetAngleDeg + '°）' : '') + '</span>' +
            '<div class="geom-actions">' +
              '<button type="button" class="btn-secondary btn-sm" data-act="undo">撤回一笔</button>' +
              '<button type="button" class="btn-secondary btn-sm" data-act="clear">清空画板</button>' +
            '</div>' +
          '</div>' +
          '<div id="' + boxId + '" class="jxgbox q-jxg-board"></div>' +
          '<div class="q-geom-hint">操作提示：在画板上依次点击两个点即可绘制线段' +
          (spec.mode === 'angle' ? '（从原点出发的射线夹角自动测量）' : '') +
          '。</div>';
        container.appendChild(geomWrap);

        const state = {
          points: [],
          segments: [],
          undoCount: 0,
        };

        // Initialize JSXGraph when DOM attached
        setTimeout(function () {
          const JXGObj = typeof window !== 'undefined' ? window.JXG : null;
          const boardEl = document.getElementById(boxId);
          if (!JXGObj || !boardEl) return;

          const board = JXGObj.JSXGraph.initBoard(boxId, {
            boundingbox: spec.boundingBox || [-6, 6, 6, -6],
            axis: true,
            grid: true,
            showCopyright: false,
            showNavigation: true,
          });

          // Draw reference baseline
          const b = spec.baseline || [[-4, 0], [4, 0]];
          const pA = board.create('point', b[0], { name: 'A', fixed: true, size: 3, color: '#64748b' });
          const pB = board.create('point', b[1], { name: 'B', fixed: true, size: 3, color: '#64748b' });
          board.create('line', [pA, pB], { strokeColor: '#94a3b8', strokeWidth: 2, dash: 2 });

          if (spec.fixedPoint && (spec.mode === 'perpendicular' || spec.mode === 'parallel')) {
            board.create('point', spec.fixedPoint, { name: 'P', fixed: true, size: 4, color: '#f59e0b' });
          }

          const drawnObjects = [];
          let pendingPt = null;
          let pendingCoords = null;

          board.on('down', function (e) {
            const coords = board.getCoordsTopLeftCorner(e, 0);
            const absPos = JXGObj.getPosition(e, 0);
            const dx = absPos[0] - coords[0];
            const dy = absPos[1] - coords[1];
            const usr = new JXGObj.Coords(JXGObj.COORDS_BY_SCREEN, [dx, dy], board).usrCoords;
            const x = Number(usr[1].toFixed(2));
            const y = Number(usr[2].toFixed(2));

            const ptObj = board.create('point', [x, y], {
              size: 4,
              color: '#2563eb',
              name: '',
            });
            state.points.push([x, y]);

            if (!pendingPt) {
              pendingPt = ptObj;
              pendingCoords = [x, y];
              drawnObjects.push({ type: 'pt', obj: ptObj });
            } else {
              const segObj = board.create('segment', [pendingPt, ptObj], {
                strokeColor: '#2563eb',
                strokeWidth: 3,
              });
              state.segments.push({ p1: pendingCoords, p2: [x, y] });
              drawnObjects.push({ type: 'seg', obj: segObj, p1: pendingPt, p2: ptObj });
              pendingPt = null;
              pendingCoords = null;
            }

            if (ctx && typeof ctx.onAnswerChange === 'function') {
              ctx.onAnswerChange(Object.assign({}, state));
            }
          });

          geomWrap.querySelector('[data-act="undo"]').addEventListener('click', function () {
            state.undoCount++;
            if (drawnObjects.length > 0) {
              const last = drawnObjects.pop();
              if (last.type === 'seg') {
                board.removeObject(last.obj);
                board.removeObject(last.p2);
                state.segments.pop();
                state.points.pop();
              } else {
                board.removeObject(last.obj);
                state.points.pop();
                pendingPt = null;
                pendingCoords = null;
              }
            }
            if (ctx && typeof ctx.onAnswerChange === 'function') {
              ctx.onAnswerChange(Object.assign({}, state));
            }
          });

          geomWrap.querySelector('[data-act="clear"]').addEventListener('click', function () {
            state.undoCount++;
            while (drawnObjects.length > 0) {
              const item = drawnObjects.pop();
              try {
                if (item.type === 'seg') {
                  board.removeObject(item.obj);
                  board.removeObject(item.p2);
                  board.removeObject(item.p1);
                } else {
                  board.removeObject(item.obj);
                }
              } catch (err) {
                // ignore
              }
            }
            state.points = [];
            state.segments = [];
            pendingPt = null;
            pendingCoords = null;
            if (ctx && typeof ctx.onAnswerChange === 'function') {
              ctx.onAnswerChange(Object.assign({}, state));
            }
          });
        }, 0);

        renderMath(container);
        return {
          getAnswer: function () {
            return Object.assign({}, state);
          },
        };
      }

      // Branch B: Structured Subjective (inline blanks, interactive underlining, inline choices, per-subq boxes)
      const subjSpec = q.subjective_spec || inferSubjectiveSpecFallback(q);
      if (subjSpec && subjSpec.mode === 'structured') {
        return renderStructuredSubjective(q, container, ctx, subjSpec);
      }

      // Branch C: Open-ended single-response subjective + optional Channel-2 Drive photo upload
      renderQuestionHeader(q, container);
      const subWrap = document.createElement('div');
      subWrap.className = 'q-subj-wrap';
      let textValue = '';
      let driveFileId = '';
      let uploadedPreview = '';

      const modifyTip = subjSpec && subjSpec.has_modify_symbol
        ? '<div class="q-choice-tip">💡 修改病句提示：请直接写出修改后的完整正确句子，或写明“把【错处】改为【正确】 / 删去【多余词】”。</div>'
        : '';

      subWrap.innerHTML =
        '<div class="q-subj-banner">主观作答题 · 提交后客观部分当场放行，主观答案将由云端 AI 老师异步批改</div>' +
        modifyTip +
        '<textarea class="q-subj-textarea" rows="5" placeholder="请在此输入你的解答步骤或作文内容..."></textarea>' +
        '<div class="q-subj-footer">' +
          '<span class="q-word-count">0 字</span>' +
          '<label class="btn-secondary btn-sm q-photo-label">' +
            '📷 手写拍照上传（通道 2，可选）' +
            '<input type="file" accept="image/*" class="q-photo-input" hidden />' +
          '</label>' +
        '</div>' +
        '<div class="q-photo-status"></div>';

      const textarea = subWrap.querySelector('.q-subj-textarea');
      const countEl = subWrap.querySelector('.q-word-count');
      const fileInput = subWrap.querySelector('.q-photo-input');
      const photoStatus = subWrap.querySelector('.q-photo-status');

      textarea.addEventListener('input', function () {
        textValue = textarea.value;
        countEl.textContent = textValue.trim().length + ' 字';
        if (ctx && typeof ctx.onAnswerChange === 'function') {
          ctx.onAnswerChange({ text: textValue, drive_file_id: driveFileId });
        }
      });

      fileInput.addEventListener('change', function (e) {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        photoStatus.textContent = '正在压缩图片并上传至通道 2...';
        const reader = new FileReader();
        reader.onload = function (ev) {
          const img = new Image();
          img.onload = async function () {
            const canvas = document.createElement('canvas');
            const maxW = 1024;
            const scale = img.width > maxW ? maxW / img.width : 1;
            canvas.width = Math.round(img.width * scale);
            canvas.height = Math.round(img.height * scale);
            const c2d = canvas.getContext('2d');
            c2d.drawImage(img, 0, 0, canvas.width, canvas.height);
            const compressed = canvas.toDataURL('image/jpeg', 0.7);
            uploadedPreview = compressed;

            if (ctx && ctx.mockMode) {
              driveFileId = 'MOCK_DRIVE_' + Date.now();
              photoStatus.innerHTML = '✓ 已上传（Mock 模式）：<code>' + driveFileId + '</code>';
            } else if (API && typeof API.uploadDrivePhoto === 'function') {
              const res = await API.uploadDrivePhoto({
                student: ctx && ctx.session ? ctx.session : { classID: '小学刷题系统', studentID: 'USER01' },
                examId: (ctx && ctx.roundId) || 'round',
                checkPoint: 'subjective',
                photoType: 'solution',
                qid: q.question_id,
                imageBase64: compressed,
              });
              driveFileId = (res && (res.drive_file_id || res.fileId)) || 'QUEUED_PHOTO';
              photoStatus.innerHTML = '✓ 已通过通道 2 上传，关联 ID：<code>' + escapeHtml(driveFileId) + '</code>';
            }
            if (ctx && typeof ctx.onAnswerChange === 'function') {
              ctx.onAnswerChange({ text: textValue, drive_file_id: driveFileId, hasPhoto: true });
            }
          };
          img.src = ev.target.result;
        };
        reader.readAsDataURL(file);
      });

      container.appendChild(subWrap);
      renderMath(container);
      return {
        getAnswer: function () {
          return {
            text: textValue,
            drive_file_id: driveFileId,
            hasPhoto: Boolean(driveFileId || uploadedPreview),
          };
        },
      };
    },
    grade: function (q, userAnswer) {
      if (q.triage_tier === 'jsxgraph_geometry') {
        const res = gradeGeometryState(q.geometry_spec, userAnswer);
        return {
          isCorrect: res.isCorrect,
          score: res.score,
          status: 'GRADED',
          geometryResult: res,
          undoCount: (userAnswer && userAnswer.undoCount) || 0,
          coordText: JSON.stringify({
            points: (userAnswer && userAnswer.points) || [],
            segments: (userAnswer && userAnswer.segments) || [],
          }),
        };
      }

      const structured = userAnswer && typeof userAnswer === 'object' && Array.isArray(userAnswer.structured)
        ? userAnswer.structured
        : null;
      let txt = userAnswer && typeof userAnswer === 'object' ? String(userAnswer.text || '').trim() : String(userAnswer || '').trim();
      if (!txt && structured) {
        txt = formatStructuredSubjectiveText(structured);
      }
      const fileId = userAnswer && typeof userAnswer === 'object' ? userAnswer.drive_file_id || '' : '';

      // Instant frontend auto-grading for passage highlight tasks
      const subjSpec = q.subjective_spec || null;
      const hlTasks = (subjSpec && Array.isArray(subjSpec.highlight_tasks)) ? subjSpec.highlight_tasks : [];
      const hlResult = hlTasks.length > 0 ? gradeHighlightTasks(hlTasks, structured || []) : null;

      // Pure highlight question -> 100% instant frontend GRADED, zero backend AI calls!
      if (subjSpec && subjSpec.pure_highlight_auto && hlResult) {
        return {
          isCorrect: hlResult.isCorrect,
          score: hlResult.score,
          status: 'GRADED',
          highlightResult: hlResult,
          answerText: txt,
          structuredAnswers: structured,
          undoCount: (userAnswer && userAnswer.undoCount) || 0,
        };
      }

      return {
        isCorrect: null,
        score: null,
        status: 'PENDING',
        highlightResult: hlResult,
        answerText: txt,
        structuredAnswers: structured,
        drive_file_id: fileId,
        undoCount: (userAnswer && userAnswer.undoCount) || 0,
      };
    },
  };

  function registerAll() {
    if (!QuestionTypes || typeof QuestionTypes.register !== 'function') {
      throw new Error('QuestionTypes registry is not loaded');
    }
    QuestionTypes.register('single_choice', singleChoiceHandler);
    QuestionTypes.register('multi_choice_cloze', multiChoiceClozeHandler);
    QuestionTypes.register('matching_pool', matchingPoolHandler);
    QuestionTypes.register('llm_subjective', llmSubjectiveHandler);
    return QuestionTypes;
  }

  return {
    registerAll: registerAll,
    gradeGeometryState: gradeGeometryState,
    gradeHighlightTasks: gradeHighlightTasks,
    tryMathEquivalent: tryMathEquivalent,
    formatStructuredSubjectiveText: formatStructuredSubjectiveText,
    formatRichText: formatRichText,
  };
});
