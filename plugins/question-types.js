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

  function formatRichText(text, options) {
    const opts = options || {};
    let s = escapeHtml(text || '');
    // Convert markdown image syntax ![alt](assets/images/foo.png) to <img>
    s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, function (_m, alt, src) {
      return '<div class="q-img-wrap"><img src="' + escapeHtml(src) + '" alt="' + escapeHtml(alt) + '" loading="lazy" /></div>';
    });
    // Convert markdown bold **...**
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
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

      function clearSlot(sId) {
        if (isLocked) return;
        if (assignments[sId]) {
          delete assignments[sId];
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

      function refreshUI() {
        slotRow.innerHTML = '';
        for (let i = 0; i < slotCount; i++) {
          const sId = expectedSlots[i] ? expectedSlots[i].slot : String(i + 1);
          const assignedKey = assignments[sId] || '';
          const matchedOpt = (q.options || []).find(function (o) {
            return o.key === assignedKey;
          });
          const card = document.createElement('button');
          card.type = 'button';
          card.setAttribute('data-slot-chip', sId);
          card.className = 'q-slot-chip' + (activeSlot === sId ? ' active' : '') + (assignedKey ? ' filled' : '');
          card.innerHTML =
            '<span class="slot-num">空 ' + escapeHtml(sId) + '</span>' +
            '<span class="slot-val">' +
            (matchedOpt ? escapeHtml(matchedOpt.key + '. ' + matchedOpt.text) + ' ✕' : '待选') +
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

        poolBanner.textContent = isLocked
          ? '📋 已提交批改：绿色 ✓ 为正确，红色 ✗ 为错误（已标出正确答案）'
          : '👇 当前正在为【空 ' + activeSlot + '】选择答案：点词卡自动上题干，点已填词卡可撤回下线';

        // Map option key -> slot id where it is currently placed
        const keyToSlot = {};
        Object.keys(assignments).forEach(function (sId) {
          if (assignments[sId]) keyToSlot[assignments[sId]] = sId;
        });

        poolRow.querySelectorAll('.q-pool-btn').forEach(function (b) {
          const k = b.getAttribute('data-key');
          const placedSlot = keyToSlot[k];
          b.classList.toggle('used-in-slot', Boolean(placedSlot));
          let tag = b.querySelector('.opt-status-tag');
          if (!tag) {
            tag = document.createElement('span');
            tag.className = 'opt-status-tag';
            b.appendChild(tag);
          }
          tag.textContent = placedSlot ? '已上空' + placedSlot + ' (点此下线)' : '';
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
          badge.textContent = matchedOpt ? '空' + sId + ': ' + matchedOpt.text + (isLocked ? '' : ' ✕') : '空' + sId;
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

      (q.options || []).forEach(function (opt) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'q-opt-btn q-pool-btn';
        btn.setAttribute('data-key', opt.key);
        btn.innerHTML =
          '<span class="opt-key">' + escapeHtml(opt.key) + '</span>' +
          '<span class="opt-body">' + formatRichText(opt.text) + '</span>';
        btn.addEventListener('click', function () {
          if (isLocked) return;
          // If this option is already placed in a slot, clicking it returns it to pool ("下线")
          const existingSlot = Object.keys(assignments).find(function (sId) {
            return assignments[sId] === opt.key;
          });
          if (existingSlot) {
            clearSlot(existingSlot);
            return;
          }

          if (assignments[activeSlot] && assignments[activeSlot] !== opt.key) changeCount++;
          assignments[activeSlot] = opt.key;
          // Auto-advance to next unfilled slot
          for (let i = 0; i < slotCount; i++) {
            const sId = expectedSlots[i] ? expectedSlots[i].slot : String(i + 1);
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
          const expectedMap = {};
          expectedSlots.forEach(function (s) { expectedMap[s.slot] = s.key; });
          const optMap = {};
          (q.options || []).forEach(function (o) { optMap[o.key] = o.text; });

          // 1. Mark inline stem blank badges with ✓ / ✗ + correct answer
          container.querySelectorAll('[data-inline-slot]').forEach(function (badge) {
            const sId = badge.getAttribute('data-inline-slot');
            const uKey = assignments[sId] || '';
            const cKey = expectedMap[sId] || '';
            const ok = Boolean(uKey && uKey === cKey);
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
            const cKey = expectedMap[sId] || '';
            const ok = Boolean(uKey && uKey === cKey);
            chip.classList.remove('active', 'filled');
            chip.classList.add(ok ? 'review-correct' : 'review-wrong');
            chip.innerHTML = ok
              ? '<span class="slot-num">✓ 空' + escapeHtml(sId) + '</span><span class="slot-val">' + escapeHtml(uKey + '. ' + (optMap[uKey] || '')) + '</span>'
              : '<span class="slot-num">✗ 空' + escapeHtml(sId) + '</span><span class="slot-val">选' + escapeHtml(uKey || '空') + ' → 应为 ' + escapeHtml(cKey + '. ' + (optMap[cKey] || '')) + '</span>';
          });

          // 3. Mark option cards in pool with ✓ / ✗ next to original option
          const keyToSlot = {};
          Object.keys(assignments).forEach(function (sId) {
            if (assignments[sId]) keyToSlot[assignments[sId]] = sId;
          });
          poolRow.querySelectorAll('.q-pool-btn').forEach(function (b) {
            const k = b.getAttribute('data-key');
            const placedSlot = keyToSlot[k];
            const tag = b.querySelector('.opt-status-tag');
            if (placedSlot) {
              const ok = expectedMap[placedSlot] === k;
              b.classList.remove('used-in-slot');
              b.classList.add(ok ? 'review-correct' : 'review-wrong');
              if (tag) tag.textContent = ok ? '✓ 空' + placedSlot + ' 正确' : '✗ 空' + placedSlot + ' 误选';
            } else if (tag) {
              tag.textContent = '';
            }
          });
        },
      };
    },
    grade: function (q, userAnswer) {
      const ansObj = q.answer || {};
      const expectedSlots = parsePairMapSlots(ansObj.machine_key);
      const rawStr = userAnswer && typeof userAnswer === 'object' ? userAnswer.value : userAnswer;
      const userSlots = parsePairMapSlots(rawStr);
      const userMap = {};
      userSlots.forEach(function (s) {
        userMap[s.slot] = s.key;
      });
      let right = 0;
      expectedSlots.forEach(function (s) {
        if (userMap[s.slot] === s.key) right++;
      });
      const total = expectedSlots.length || 1;
      const isCorrect = right === total;
      const score = Math.round((right / total) * 100);
      return {
        isCorrect: isCorrect,
        score: score,
        status: 'GRADED',
        selectedKey: rawStr,
        correctKey: ansObj.machine_key,
        selectedDistractor: isCorrect ? null : rawStr,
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

  const llmSubjectiveHandler = {
    render: function (q, container, ctx) {
      renderQuestionHeader(q, container);

      // Branch A: JSXGraph Interactive Geometry Board
      if (q.triage_tier === 'jsxgraph_geometry') {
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

      // Branch B: Free-text subjective + optional Channel-2 Drive photo upload
      const subWrap = document.createElement('div');
      subWrap.className = 'q-subj-wrap';
      let textValue = '';
      let driveFileId = '';
      let uploadedPreview = '';

      subWrap.innerHTML =
        '<div class="q-subj-banner">主观作答题 · 提交后客观部分当场放行，主观答案将由云端 AI 老师异步批改</div>' +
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

      const txt = userAnswer && typeof userAnswer === 'object' ? String(userAnswer.text || '').trim() : String(userAnswer || '').trim();
      const fileId = userAnswer && typeof userAnswer === 'object' ? userAnswer.drive_file_id || '' : '';
      return {
        isCorrect: null,
        score: null,
        status: 'PENDING',
        answerText: txt,
        drive_file_id: fileId,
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
    tryMathEquivalent: tryMathEquivalent,
  };
});
