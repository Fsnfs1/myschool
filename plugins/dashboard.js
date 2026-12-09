/**
 * plugins/dashboard.js
 * Renders Chart.js multi-dimensional evaluation charts & subjective feedback cards:
 * - Top 6 Knowledge Points Mastery Radar (radar)
 * - Last 5 Rounds Accuracy & Time-Ratio Trend (line)
 * - 4-Quadrant Fluency Scatter Plot (scatter)
 * - Quadrant badges + latest Subjective Grading Feedback Cards
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../core/db.js'));
  } else {
    root.AdaptiveDashboard = factory(root.AdaptiveDB);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (DB) {
  'use strict';

  const charts = {
    radar: null,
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

  async function render(sid) {
    const st = await DB.getStudentState(sid);
    const kps = await DB.getAllKpStates();
    const rounds = await DB.getRounds(5);
    const attempts = await DB.getAttempts(120);
    const subjRows = await DB.getSubjectiveRecords();

    // Update top KPI cards
    const thetaEl = document.getElementById('stat-theta');
    const accEl = document.getElementById('stat-accuracy');
    const countEl = document.getElementById('stat-total');
    const roundSizeEl = document.getElementById('stat-round-size');

    if (thetaEl) thetaEl.textContent = Number(st.theta || 1.5).toFixed(2);
    if (countEl) countEl.textContent = String(st.totalAnswered || 0);
    if (accEl) {
      const pct = st.totalAnswered > 0
        ? Math.round(((st.totalCorrect || 0) / st.totalAnswered) * 100)
        : 0;
      accEl.textContent = pct + '%';
    }
    if (roundSizeEl) {
      roundSizeEl.textContent = (st.recommendedRoundSize || 10) + ' 题/轮';
    }

    // Render 4-Quadrant summary badges
    const qCounts = { mastered: 0, steady: 0, slow_correct: 0, rushed_guess: 0, stuck: 0, normal_wrong: 0 };
    attempts.forEach(function (a) {
      if (qCounts[a.quadrant] !== undefined) qCounts[a.quadrant]++;
    });
    const badgesEl = document.getElementById('quadrant-badges');
    if (badgesEl) {
      badgesEl.innerHTML =
        '<span class="q-badge badge-mastered">已掌握 ' + qCounts.mastered + '</span>' +
        '<span class="q-badge badge-steady">稳健 ' + qCounts.steady + '</span>' +
        '<span class="q-badge badge-slow">会但不熟 ' + qCounts.slow_correct + '</span>' +
        '<span class="q-badge badge-guess">瞎猜过滤 ' + qCounts.rushed_guess + '</span>' +
        '<span class="q-badge badge-stuck">真卡关 ' + qCounts.stuck + '</span>';
    }

    // Render Subjective Feedback Cards
    const subjEl = document.getElementById('subjective-cards');
    if (subjEl) {
      if (subjRows.length === 0) {
        subjEl.innerHTML = '<div class="empty-tip">暂无主观题提交记录</div>';
      } else {
        subjEl.innerHTML = subjRows.slice(0, 6).map(function (r) {
          const isDone = String(r.status).toUpperCase() === 'DONE';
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
            '</div>'
          );
        }).join('');
      }
    }

    const ChartCtor = typeof window !== 'undefined' ? window.Chart : null;
    if (!ChartCtor) return;

    // 1. Radar Chart (Top 6 KPs)
    const radarCanvas = document.getElementById('chart-radar');
    if (radarCanvas) {
      const top6 = kps
        .slice()
        .sort(function (a, b) { return (b.attempts || 0) - (a.attempts || 0); })
        .slice(0, 6);
      const labels = top6.length > 0 ? top6.map(function (k) { return k.kp.slice(0, 10); }) : ['数感与运算', '几何作图', '古诗文积累', '病句修改', '阅读理解', '应用题'];
      const dataVals = top6.length > 0 ? top6.map(function (k) { return Math.round((k.pKnown || 0.35) * 100); }) : [35, 35, 35, 35, 35, 35];

      if (charts.radar) charts.radar.destroy();
      charts.radar = new ChartCtor(radarCanvas.getContext('2d'), {
        type: 'radar',
        data: {
          labels: labels,
          datasets: [{
            label: '知识点掌握度 (%)',
            data: dataVals,
            backgroundColor: 'rgba(37, 99, 235, 0.2)',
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

    // 2. Trend Line Chart (Last 5 Rounds)
    const trendCanvas = document.getElementById('chart-trend');
    if (trendCanvas) {
      const rLabels = rounds.length ? rounds.map(function (r, idx) { return '第' + (idx + 1) + '轮'; }) : ['待开测'];
      const rAcc = rounds.length ? rounds.map(function (r) { return r.accuracy; }) : [0];
      const rRatio = rounds.length ? rounds.map(function (r) { return Math.round((r.avg_time_ratio || 1) * 50); }) : [50];

      if (charts.trend) charts.trend.destroy();
      charts.trend = new ChartCtor(trendCanvas.getContext('2d'), {
        type: 'line',
        data: {
          labels: rLabels,
          datasets: [
            {
              label: '正确率 (%)',
              data: rAcc,
              borderColor: '#10b981',
              backgroundColor: 'rgba(16, 185, 129, 0.15)',
              tension: 0.3,
            },
            {
              label: '耗时比指数 (1.0=50)',
              data: rRatio,
              borderColor: '#f59e0b',
              backgroundColor: 'rgba(245, 158, 11, 0.15)',
              tension: 0.3,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: { y: { min: 0, max: 110 } },
        },
      });
    }

    // 3. Four-Quadrant Scatter Chart
    const scatterCanvas = document.getElementById('chart-scatter');
    if (scatterCanvas) {
      const pts = attempts.slice(-40).map(function (a) {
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
