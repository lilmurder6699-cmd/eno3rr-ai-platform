/**
 * 交互式可视化图表模块 (基于 Chart.js 4)
 * 1. 性能散点图 + Pareto 最优前沿曲线
 * 2. 多维度归一化雷达图（选中催化剂对比）
 * 3. 不同金属体系平均性能分组柱状图
 */

(function (global) {
  let scatterChart = null;
  let radarChart = null;
  let groupChart = null;

  const PALETTE = [
    '#0ea5e9',
    '#10b981',
    '#f59e0b',
    '#8b5cf6',
    '#ef4444',
    '#ec4899',
    '#14b8a6'
  ];

  const PH_COLORS = {
    '碱性 (Alkaline)': '#0ea5e9',
    '中性 (Neutral)': '#10b981',
    '酸性 (Acidic)': '#f59e0b'
  };

  function getThemeColors() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    return {
      text: isDark ? '#cbd5e1' : '#334155',
      grid: isDark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(15, 23, 42, 0.08)',
      pareto: isDark ? '#fbbf24' : '#d97706'
    };
  }

  /**
   * 计算 Pareto 最优前沿点
   * 当 xMode === 'potential': potential 越接近 0 (越大) 越好，FE 越大越好
   * 当 xMode === 'yieldRate': yieldRate 越大越好，FE 越大越好
   */
  function computeParetoFront(records, xMode) {
    if (!records.length) return [];
    const pts = records.map((r) => ({
      x: xMode === 'potential' ? r.potential : r.yieldRate,
      y: r.fe,
      record: r
    }));

    // 按 x 降序，同 x 按 y 降序
    pts.sort((a, b) => (b.x !== a.x ? b.x - a.x : b.y - a.y));

    const front = [];
    let maxY = -Infinity;
    for (const p of pts) {
      if (p.y > maxY) {
        front.push(p);
        maxY = p.y;
      }
    }
    // 按 x 升序连接成折线
    return front.sort((a, b) => a.x - b.x);
  }

  /**
   * 渲染主散点图 + Pareto 前沿
   */
  function renderScatterChart(canvasId, records, selectedIds, xMode = 'potential', showPareto = true) {
    const ctx = document.getElementById(canvasId);
    if (!ctx || typeof Chart === 'undefined') return;

    if (scatterChart) scatterChart.destroy();
    const theme = getThemeColors();
    const selectedSet = new Set(selectedIds);

    const groups = {
      '碱性 (Alkaline)': [],
      '中性 (Neutral)': [],
      '酸性 (Acidic)': []
    };

    for (const r of records) {
      const key = groups[r.phType] ? r.phType : '中性 (Neutral)';
      groups[key].push({
        x: xMode === 'potential' ? r.potential : r.yieldRate,
        y: r.fe,
        r: Math.max(6, Math.min(16, 5 + Math.sqrt(r.stability || 20) * 0.9)),
        record: r,
        selected: selectedSet.has(r.id)
      });
    }

    const datasets = Object.keys(groups).map((ph) => ({
      label: ph,
      type: 'bubble',
      data: groups[ph],
      backgroundColor: (ctxItem) => {
        const raw = ctxItem.raw;
        const base = PH_COLORS[ph] || '#64748b';
        return raw && raw.selected ? base : base + 'aa';
      },
      borderColor: (ctxItem) => {
        const raw = ctxItem.raw;
        return raw && raw.selected ? '#ef4444' : PH_COLORS[ph] || '#64748b';
      },
      borderWidth: (ctxItem) => (ctxItem.raw && ctxItem.raw.selected ? 3 : 1.5)
    }));

    if (showPareto && records.length >= 2) {
      const paretoPts = computeParetoFront(records, xMode);
      datasets.push({
        label: 'Pareto 最优前沿',
        type: 'line',
        data: paretoPts.map((p) => ({ x: p.x, y: p.y, record: p.record })),
        borderColor: theme.pareto,
        backgroundColor: 'transparent',
        borderDash: [6, 4],
        borderWidth: 2,
        pointRadius: 4,
        pointBackgroundColor: theme.pareto,
        tension: 0.15
      });
    }

    scatterChart = new Chart(ctx, {
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'nearest', intersect: true },
        plugins: {
          legend: {
            position: 'top',
            labels: { color: theme.text, usePointStyle: true, boxWidth: 10 }
          },
          tooltip: {
            callbacks: {
              label: (context) => {
                const rec = context.raw?.record;
                if (!rec) return context.dataset.label;
                return [
                  `催化剂: ${rec.catalyst} (${rec.metal})`,
                  `法拉第效率 FE: ${rec.fe}%`,
                  `氨产率: ${rec.yieldRate} ${rec.yieldUnit}`,
                  `工作电位: ${rec.potential} V vs. RHE`,
                  `稳定性: ${rec.stability} h | ${rec.electrolyte}`
                ];
              }
            }
          }
        },
        scales: {
          x: {
            title: {
              display: true,
              text:
                xMode === 'potential'
                  ? '工作电位 (V vs. RHE，越靠右过电位越低)'
                  : '氨产率 (mg h⁻¹ cm⁻²，越靠右产率越高)',
              color: theme.text,
              font: { weight: '600' }
            },
            ticks: { color: theme.text },
            grid: { color: theme.grid }
          },
          y: {
            min: 65,
            max: 102,
            title: {
              display: true,
              text: '氨法拉第效率 FE_NH3 (%)',
              color: theme.text,
              font: { weight: '600' }
            },
            ticks: { color: theme.text },
            grid: { color: theme.grid }
          }
        }
      }
    });
  }

  /**
   * 渲染多指标归一化雷达图
   */
  function renderRadarChart(canvasId, selectedRecords, allRecords) {
    const ctx = document.getElementById(canvasId);
    if (!ctx || typeof Chart === 'undefined') return;

    if (radarChart) radarChart.destroy();
    const theme = getThemeColors();

    const maxYield = Math.max(...allRecords.map((r) => r.yieldRate), 30);
    const maxStab = Math.max(...allRecords.map((r) => r.stability), 100);

    const datasets = selectedRecords.map((r, idx) => {
      const color = PALETTE[idx % PALETTE.length];
      // 5 维归一化至 0-100
      const scoreFE = Math.min(100, Math.max(0, r.fe));
      const scoreYield = Math.min(100, (r.yieldRate / maxYield) * 100);
      // 电位越接近 0 得分越高（-0.1V -> ~95分，-1.0V -> ~10分）
      const scoreLowOverpot = Math.min(100, Math.max(10, (1 + r.potential) * 105));
      const scoreStab = Math.min(100, (r.stability / maxStab) * 100);
      const scoreCost = r.isPrecious ? 42 : 95;

      return {
        label: r.catalyst,
        data: [
          Number(scoreFE.toFixed(1)),
          Number(scoreYield.toFixed(1)),
          Number(scoreLowOverpot.toFixed(1)),
          Number(scoreStab.toFixed(1)),
          scoreCost
        ],
        borderColor: color,
        backgroundColor: color + '28',
        borderWidth: 2.2,
        pointRadius: 3.5,
        pointBackgroundColor: color
      };
    });

    radarChart = new Chart(ctx, {
      type: 'radar',
      data: {
        labels: ['法拉第效率 (FE)', '氨产率', '低过电位优势', '运行稳定性', '非贵金属成本优势'],
        datasets
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'bottom',
            labels: { color: theme.text, boxWidth: 12, padding: 12 }
          }
        },
        scales: {
          r: {
            min: 0,
            max: 100,
            ticks: { stepSize: 25, color: theme.text, backdropColor: 'transparent' },
            pointLabels: { color: theme.text, font: { size: 12, weight: '600' } },
            grid: { color: theme.grid },
            angleLines: { color: theme.grid }
          }
        }
      }
    });
  }

  /**
   * 渲染活性金属体系分组对比图
   */
  function renderGroupChart(canvasId, records) {
    const ctx = document.getElementById(canvasId);
    if (!ctx || typeof Chart === 'undefined') return;

    if (groupChart) groupChart.destroy();
    const theme = getThemeColors();

    const buckets = {};
    for (const r of records) {
      const groupName = r.metal.includes('-') ? '双金属/串联体系' : `${r.metal} 基单金属`;
      if (!buckets[groupName]) buckets[groupName] = { feSum: 0, yieldSum: 0, count: 0 };
      buckets[groupName].feSum += r.fe;
      buckets[groupName].yieldSum += r.yieldRate;
      buckets[groupName].count += 1;
    }

    const labels = Object.keys(buckets).sort(
      (a, b) => buckets[b].feSum / buckets[b].count - buckets[a].feSum / buckets[a].count
    );
    const avgFE = labels.map((k) => Number((buckets[k].feSum / buckets[k].count).toFixed(1)));
    const avgYield = labels.map((k) => Number((buckets[k].yieldSum / buckets[k].count).toFixed(1)));

    groupChart = new Chart(ctx, {
      type: 'bar',
      data: {
        labels,
        datasets: [
          {
            label: '平均法拉第效率 FE (%)',
            data: avgFE,
            backgroundColor: '#0ea5e9cc',
            borderRadius: 6,
            yAxisID: 'y'
          },
          {
            label: '平均氨产率 (mg h⁻¹ cm⁻²)',
            data: avgYield,
            backgroundColor: '#10b981cc',
            borderRadius: 6,
            yAxisID: 'y1'
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { labels: { color: theme.text } }
        },
        scales: {
          x: {
            ticks: { color: theme.text },
            grid: { display: false }
          },
          y: {
            type: 'linear',
            position: 'left',
            min: 60,
            max: 105,
            title: { display: true, text: '平均 FE (%)', color: theme.text },
            ticks: { color: theme.text },
            grid: { color: theme.grid }
          },
          y1: {
            type: 'linear',
            position: 'right',
            min: 0,
            title: { display: true, text: '平均产率 (mg h⁻¹ cm⁻²)', color: theme.text },
            ticks: { color: theme.text },
            grid: { drawOnChartArea: false }
          }
        }
      }
    });
  }

  global.ENO3RR_CHARTS = {
    renderScatterChart,
    renderRadarChart,
    renderGroupChart
  };
})(window);
