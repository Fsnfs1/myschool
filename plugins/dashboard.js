/**
 * plugins/dashboard.js
 * Comprehensive Multi-Dimensional Assessment Ledger (显性 + 隐藏 8 维详细能力评估总表):
 * - 6 KPI overview cards (Theta, Quiz Score, Game Score, Accuracy, Dynamic Round Size, Composite Index)
 * - 8-Dimension Detailed Scoring Table (Quiz Score, Accuracy, Game Score, Fluency/Time, Patience, Stamina, Independence, Retention)
 * - 4 Chart.js charts: 8-Dim Radar, Top 8 KP Horizontal Bar, Multi-Round Trend Line, 4-Quadrant Scatter
 * - Knowledge Point Detail Table + Round & Game Alternation History Table + Subjective Grading Cards
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../core/db.js'), require('./evaluator.js'));
  } else {
    root.AdaptiveDashboard = factory(root.AdaptiveDB, root.AdaptiveEvaluator);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (DB, EVALUATOR) {
  'use strict';

  const charts = {
    radar: null,
    kpBar: null,
    trend: null,
    scatter: null,
  };

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function gradeColorClass(grade) {
    if (grade === 'S' || grade === 'A') return 'grade-high';
    if (grade === 'B') return 'grade-mid';
    return 'grade-low';
  }

  async function render(sid) {
    const profile = await EVALUATOR.computeComprehensiveProfile(sid);
    const st = profile.studentState;

    // 1. Update 6 KPI cards
    const setTxt = function (id, txt) {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };
    setTxt('stat-theta', Number(st.theta || 1.5).toFixed(2));
    setTxt('stat-quiz-score', profile.quizScore + ' 分');
    setTxt('stat-game-score', profile.totalGamePoints + ' 分 (' + profile.gameCount + ' 局)');
    setTxt('stat-accuracy', profile.effAccuracy + '%');
    setTxt('stat-round-size', (st.recommendedRoundSize || 8) + ' 题/轮');
    setTxt('stat-composite', profile.compositeIndex + ' / 100');

    const reasonEl = document.getElementById('stat-round-reason');
    if (reasonEl) reasonEl.textContent = st.roundSizeReason || '智能动态适配';

    // 2. Render 8-Dimension Explicit + Hidden Assessment Ledger Table
    const dimTbody = document.getElementById('dimension-ledger-tbody');
    if (dimTbody) {
      dimTbody.innerHTML = profile.dimensions.map(function (d) {
        const catCls = d.category === '隐藏维度' ? 'cat-hidden' : 'cat-explicit';
        return (
          '<tr>' +
            '<td><span class="cat-pill ' + catCls + '">' + escapeHtml(d.category) + '</span></td>' +
            '<td><strong>' + escapeHtml(d.name) + '</strong></td>' +
            '<td>' +
              '<div class="score-bar-cell">' +
                '<div class="mini-bar"><div class="mini-bar-fill ' + gradeColorClass(d.grade) + '" style="width:' + d.score + '%"></div></div>' +
                '<strong>' + d.score + '</strong>' +
              '</div>' +
            '</td>' +
            '<td><span class="grade-pill ' + gradeColorClass(d.grade) + '">' + escapeHtml(d.grade) + '</span></td>' +
            '<td>' + escapeHtml(d.metricSummary) + '</td>' +
            '<td class="insight-cell">' + escapeHtml(d.insight) + '</td>' +
          '</tr>'
        );
      }).join('');
    }

    // 2.5 Render Next-Round Assessment-Driven Strategy Cards
    const stratEl = document.getElementById('next-strategy-list');
    if (stratEl && typeof window !== 'undefined' && window.AdaptiveRecommender && typeof window.AdaptiveRecommender.deriveRecommendationPolicy === 'function') {
      const policy = window.AdaptiveRecommender.deriveRecommendationPolicy(profile);
      stratEl.innerHTML = (policy.activeStrategies || []).map(function (s) {
        return (
          '<div class="subj-card done">' +
            '<div class="subj-card-hdr">' +
              '<strong>' + escapeHtml(s.label) + '</strong>' +
              '<span class="cat-pill cat-hidden">' + escapeHtml(s.dim) + '</span>' +
            '</div>' +
            '<div class="subj-comment" style="margin-top:6px;">' + escapeHtml(s.detail) + '</div>' +
          '</div>'
        );
      }).join('');
    }

    // 3. Render 4-Quadrant summary badges
    const qCounts = { mastered: 0, steady: 0, slow_correct: 0, rushed_guess: 0, stuck: 0, normal_wrong: 0 };
    profile.attempts.forEach(function (a) {
      if (qCounts[a.quadrant] !== undefined) qCounts[a.quadrant]++;
    });
    const badgesEl = document.getElementById('quadrant-badges');
    if (badgesEl) {
      badgesEl.innerHTML =
        '<span class="q-badge badge-mastered">快且准(已掌握) ' + qCounts.mastered + '</span>' +
        '<span class="q-badge badge-steady">稳健掌握 ' + qCounts.steady + '</span>' +
        '<span class="q-badge badge-slow">会但不熟 ' + qCounts.slow_correct + '</span>' +
        '<span class="q-badge badge-guess">赶场瞎猜(已过滤) ' + qCounts.rushed_guess + '</span>' +
        '<span class="q-badge badge-stuck">真卡关 ' + qCounts.stuck + '</span>';
    }

    // 4. Render Knowledge Point Detail Table
    const kpTbody = document.getElementById('kp-detail-tbody');
    if (kpTbody) {
      if (profile.kpDetails.length === 0) {
        kpTbody.innerHTML = '<tr><td colspan="6" class="empty-tip">完成首轮刷题后自动生成各知识点详细掌握台账</td></tr>';
      } else {
        kpTbody.innerHTML = profile.kpDetails.slice(0, 15).map(function (k) {
          const pct = Math.round((k.pKnown || 0.35) * 100);
          const acc = k.attempts > 0 ? Math.round(((k.correctCount || 0) / k.attempts) * 100) : 0;
          const avgRatio = k.attempts > 0 ? ((k.totalTimeRatio || k.attempts) / k.attempts).toFixed(2) : '1.00';
          const status = pct >= 80 ? '已掌握' : pct >= 55 ? '巩固中' : '薄弱待攻克';
          const stCls = pct >= 80 ? 'grade-high' : pct >= 55 ? 'grade-mid' : 'grade-low';
          return (
            '<tr>' +
              '<td><strong>' + escapeHtml(k.kp) + '</strong></td>' +
              '<td>' + escapeHtml(k.subject || '-') + '</td>' +
              '<td>' + (k.attempts || 0) + ' 题</td>' +
              '<td>' + acc + '%</td>' +
              '<td>' + pct + '%</td>' +
              '<td>' + avgRatio + ' · <span class="grade-pill ' + stCls + '">' + status + '</span></td>' +
            '</tr>'
          );
        }).join('');
      }
    }

    // 5. Render Round & Game Alternation History Table
    const roundTbody = document.getElementById('round-history-tbody');
    if (roundTbody) {
      if (profile.rounds.length === 0) {
        roundTbody.innerHTML = '<tr><td colspan="8" class="empty-tip">暂无刷题与游戏交替记录</td></tr>';
      } else {
        const gameByRound = {};
        profile.games.forEach(function (g) {
          if (g.round_id) gameByRound[g.round_id] = g;
        });
        roundTbody.innerHTML = profile.rounds.slice().reverse().map(function (r, idx) {
          const g = gameByRound[r.round_id] || null;
          const gName = (g && g.game_title) || r.game_title || '待游玩';
          const gScore = g ? g.score + ' 分' : (r.game_score ? r.game_score + ' 分' : '-');
          const gSec = g ? Math.round((g.duration_ms || 0) / 1000) + 's' : '-';
          return (
            '<tr>' +
              '<td>第 ' + (profile.rounds.length - idx) + ' 轮</td>' +
              '<td>' + r.total_questions + ' 题</td>' +
              '<td><strong>' + (r.quiz_score !== undefined ? r.quiz_score : Math.round(r.accuracy)) + ' 分</strong></td>' +
              '<td>' + r.accuracy + '%</td>' +
              '<td>' + (r.avg_seconds || '-') + 's (比 ' + r.avg_time_ratio + ')</td>' +
              '<td>' + (r.patience_score !== undefined ? r.patience_score : 80) + ' 分</td>' +
              '<td>' + escapeHtml(gName) + '</td>' +
              '<td>' + escapeHtml(gScore) + ' (' + gSec + ')</td>' +
            '</tr>'
          );
        }).join('');
      }
    }

    // 6. Render Subjective Grading Cards (show ALL records; unread DONE first, then PENDING, then archived)
    const subjEl = document.getElementById('subjective-cards');
    if (subjEl) {
      if (profile.subjectiveRecords.length === 0) {
        subjEl.innerHTML = '<div class="empty-tip">暂无主观题提交记录</div>';
      } else {
        const sortedSubj = profile.subjectiveRecords.slice().sort(function (a, b) {
          const rank = function (rec) {
            const done = String(rec.status || '').toUpperCase() === 'DONE';
            if (done && !rec.archived) return 0;
            if (!done) return 1;
            return 2;
          };
          const ra = rank(a);
          const rb = rank(b);
          if (ra !== rb) return ra - rb;
          return Number(b.gradedAt || b.ts || 0) - Number(a.gradedAt || a.ts || 0);
        });
        const unreadDoneCount = sortedSubj.filter(function (r) {
          return String(r.status || '').toUpperCase() === 'DONE' && !r.archived;
        }).length;
        const archivedCount = sortedSubj.filter(function (r) {
          return Boolean(r.archived);
        }).length;
        const summaryHtml =
          '<div style="grid-column:1/-1;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;border-radius:10px;background:#f8fafc;border:1px solid var(--border);font-size:13.5px;">' +
            '<span>共 <strong>' + sortedSubj.length + '</strong> 条主观题记录（未读 AI 批改 <strong style="color:#dc2626;">' + unreadDoneCount + '</strong> 篇 · 已封存 <strong>' + archivedCount + '</strong> 篇）</span>' +
            (unreadDoneCount > 0
              ? '<button type="button" class="btn-primary btn-sm" data-open-subj-review="1">📖 查看全部 ' + unreadDoneCount + ' 篇未读批改讲解</button>'
              : '') +
          '</div>';
        subjEl.innerHTML = summaryHtml + sortedSubj.map(function (r) {
          const isDone = String(r.status).toUpperCase() === 'DONE';
          const isArchived = Boolean(r.archived);
          const compBadge = isArchived
            ? '<span class="pill" style="background:#dcfce7;color:#166534;border-color:#86efac;margin-top:6px;display:inline-block;">📦 已封存 · 听懂度 ' + (r.comprehension_rating || '-') + '/5 分</span>'
            : (isDone
                ? '<div style="margin-top:8px;"><button type="button" class="btn-primary btn-sm" data-open-subj-review="1">📖 查看一步步讲解并打 1~5 分封存</button></div>'
                : '');
          return (
            '<div class="subj-card ' + (isDone ? 'done' : 'pending') + '">' +
              '<div class="subj-card-hdr">' +
                '<strong>' + escapeHtml(r.question_id) + '</strong>' +
                '<span class="subj-status-pill">' +
                (isDone ? '已批改 · ' + r.score + ' 分' : 'AI 老师批改中 (PENDING)') +
                '</span>' +
              '</div>' +
              '<div class="subj-kp">' + escapeHtml(r.primary_kp || '') + '</div>' +
              (isDone && r.comment
                ? '<div class="subj-comment">' + escapeHtml(r.comment) + '</div>'
                : '<div class="subj-comment muted">已入库 Google Sheet，等待 Gemini 定时批改</div>') +
              compBadge +
            '</div>'
          );
        }).join('');
      }
    }

    // 7. Render 4 Chart.js Charts
    const ChartCtor = typeof window !== 'undefined' ? window.Chart : null;
    if (!ChartCtor) return;

    // 7A. 8-Dimension Comprehensive Radar
    const radarCanvas = document.getElementById('chart-radar');
    if (radarCanvas) {
      if (charts.radar) charts.radar.destroy();
      charts.radar = new ChartCtor(radarCanvas.getContext('2d'), {
        type: 'radar',
        data: {
          labels: profile.dimensions.map(function (d) { return d.name; }),
          datasets: [{
            label: '8 维显性+隐藏能力得分',
            data: profile.dimensions.map(function (d) { return d.score; }),
            backgroundColor: 'rgba(37, 99, 235, 0.18)',
            borderColor: '#2563eb',
            pointBackgroundColor: '#2563eb',
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: { r: { min: 0, max: 100 } },
        },
      });
    }

    // 7B. Top 8 Knowledge Points Mastery Horizontal Bar
    const kpBarCanvas = document.getElementById('chart-kp-bar');
    if (kpBarCanvas) {
      const top8 = profile.kpDetails.slice(0, 8);
      const labels = top8.length ? top8.map(function (k) { return k.kp.slice(0, 12); }) : ['待作答生成'];
      const vals = top8.length ? top8.map(function (k) { return Math.round((k.pKnown || 0.35) * 100); }) : [0];
      const colors = vals.map(function (v) { return v >= 80 ? '#16a34a' : v >= 55 ? '#f59e0b' : '#ef4444'; });
      if (charts.kpBar) charts.kpBar.destroy();
      charts.kpBar = new ChartCtor(kpBarCanvas.getContext('2d'), {
        type: 'bar',
        data: {
          labels: labels,
          datasets: [{
            label: 'BKT 掌握度 (%)',
            data: vals,
            backgroundColor: colors,
            borderRadius: 6,
          }],
        },
        options: {
          indexAxis: 'y',
          responsive: true,
          maintainAspectRatio: false,
          scales: { x: { min: 0, max: 100 } },
        },
      });
    }

    // 7C. Multi-Round Trend Line (Quiz Score + Accuracy + Patience)
    const trendCanvas = document.getElementById('chart-trend');
    if (trendCanvas) {
      const last8 = profile.rounds.slice(-8);
      const rLabels = last8.length ? last8.map(function (_r, i) { return '第' + (i + 1) + '轮'; }) : ['待开测'];
      if (charts.trend) charts.trend.destroy();
      charts.trend = new ChartCtor(trendCanvas.getContext('2d'), {
        type: 'line',
        data: {
          labels: rLabels,
          datasets: [
            {
              label: '答题得分',
              data: last8.length ? last8.map(function (r) { return r.quiz_score !== undefined ? r.quiz_score : Math.round(r.accuracy); }) : [0],
              borderColor: '#2563eb',
              tension: 0.3,
            },
            {
              label: '正确率 (%)',
              data: last8.length ? last8.map(function (r) { return r.accuracy; }) : [0],
              borderColor: '#10b981',
              tension: 0.3,
            },
            {
              label: '耐心指数',
              data: last8.length ? last8.map(function (r) { return r.patience_score !== undefined ? r.patience_score : 80; }) : [0],
              borderColor: '#f59e0b',
              tension: 0.3,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: { y: { min: 0, max: 105 } },
        },
      });
    }

    // 7D. 4-Quadrant Fluency Scatter
    const scatterCanvas = document.getElementById('chart-scatter');
    if (scatterCanvas) {
      const pts = profile.attempts.slice(-50).map(function (a) {
        return {
          x: Math.min(3.0, Number(a.time_ratio || 1.0)),
          y: a.score !== null && a.score !== undefined ? Number(a.score) : (a.isCorrect ? 100 : 0),
        };
      });
      if (charts.scatter) charts.scatter.destroy();
      charts.scatter = new ChartCtor(scatterCanvas.getContext('2d'), {
        type: 'scatter',
        data: {
          datasets: [{
            label: '作答四象限分布 (X=耗时比, Y=得分)',
            data: pts.length ? pts : [{ x: 1.0, y: 80 }],
            backgroundColor: '#6366f1',
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: {
            x: { title: { display: true, text: '耗时比 (actual/est)' }, min: 0, max: 3.0 },
            y: { title: { display: true, text: '得分' }, min: 0, max: 105 },
          },
        },
      });
    }
  }

  return {
    render: render,
  };
});
