/**
 * 交互式可视化图表与五维评分模块 (基于本地打包 Chart.js 4.4.3)
 * 1. 严格区分实测 0 与未报告 (null)：缺失指标不参与单维统计或排名；关键指标缺失时综合分返回“数据不足”而非当作 0 分
 * 2. 性能散点图 + Pareto 前沿曲线（仅绘制当前坐标轴指标齐全的记录，点击气泡可加入/移出对比篮）
 * 3. 五维归一化雷达图与活性金属分组柱状图
 */

(function (global) {
  let scatterChart = null;
  let radarChart = null;
  let groupChart = null;

  const STD_UNIT = 'mg h⁻¹ cm⁻²';
  const PALETTE = ['#0ea5e9', '#10b981', '#f59e0b', '#8b5cf6', '#ef4444', '#ec4899', '#14b8a6'];

  const PH_COLORS = {
    '碱性 (Alkaline)': '#0ea5e9',
    '中性 (Neutral)': '#10b981',
    '酸性 (Acidic)': '#f59e0b',
    '未注明': '#64748b'
  };

  const DEFAULT_WEIGHTS = { fe: 0.3, yield: 0.25, potential: 0.2, stability: 0.15, cost: 0.1 };
  const WEIGHT_PRESETS = {
    balanced: { ...DEFAULT_WEIGHTS },
    industrial: { fe: 0.2, yield: 0.35, potential: 0.15, stability: 0.25, cost: 0.05 },
    wastewater: { fe: 0.25, yield: 0.15, potential: 0.25, stability: 0.15, cost: 0.2 }
  };

  const SCORE_WEIGHTS = { ...DEFAULT_WEIGHTS };
  const SCORE_LABELS = ['法拉第效率 (FE)', '氨产率', '工作电位 (较正)', '运行稳定性', '非贵金属成本'];
  const DIM_META = [
    { key: 'fe', label: '法拉第效率 (FE)' },
    { key: 'yield', label: '面积归一化氨产率' },
    { key: 'potential', label: '工作电位' },
    { key: 'stability', label: '运行稳定性' },
    { key: 'cost', label: '贵金属属性' }
  ];

  function isReported(v) {
    if (v === null || v === undefined || v === '') return false;
    if (typeof v === 'boolean') return false;
    return Number.isFinite(Number(v));
  }

  function hasStandardAreaYield(r) {
    if (!r || !isReported(r.yieldRate)) return false;
    return !r.yieldUnit || r.yieldUnit === STD_UNIT;
  }

  function formatDisplayNum(v) {
    if (!isReported(v)) return '未报告';
    const n = Number(v);
    if (n === 0) return '0';
    const abs = Math.abs(n);
    if (abs < 1e-6 || abs >= 1e7) return n.toExponential(4).replace(/\.?0+e/, 'e');
    return String(Number(n.toPrecision(10)));
  }

  function formatYieldText(r) {
    if (hasStandardAreaYield(r)) {
      return `${formatDisplayNum(r.yieldRate)} ${r.yieldUnit || STD_UNIT}`;
    }
    if (isReported(r?.rawYieldRate) && r?.rawYieldUnit) {
      return `${formatDisplayNum(r.rawYieldRate)} ${r.rawYieldUnit}（未折算面积基准）`;
    }
    return '未报告';
  }

  function getWeightSummaryText(w = SCORE_WEIGHTS) {
    return `FE ${Math.round((w.fe || 0) * 100)}% · 氨产率 ${Math.round((w.yield || 0) * 100)}% · 工作电位 ${Math.round(
      (w.potential || 0) * 100
    )}% · 稳定性 ${Math.round((w.stability || 0) * 100)}% · 非贵金属成本 ${Math.round((w.cost || 0) * 100)}%`;
  }

  function setScoreWeights(rawWeights) {
    const keys = ['fe', 'yield', 'potential', 'stability', 'cost'];
    let sum = 0;
    const clean = {};
    for (const k of keys) {
      const v = Math.max(0, Number(rawWeights?.[k] ?? DEFAULT_WEIGHTS[k]) || 0);
      clean[k] = v;
      sum += v;
    }
    if (sum <= 0) {
      Object.assign(SCORE_WEIGHTS, DEFAULT_WEIGHTS);
      return { ...SCORE_WEIGHTS };
    }
    for (const k of keys) {
      SCORE_WEIGHTS[k] = clean[k] / sum;
    }
    return { ...SCORE_WEIGHTS };
  }

  function resetScoreWeights() {
    Object.assign(SCORE_WEIGHTS, DEFAULT_WEIGHTS);
    return { ...SCORE_WEIGHTS };
  }

  /**
   * 五维归一化评分（0-100）
   * 关键指标（权重 > 0 的维度）缺失或产率未统一为面积基准时，total 返回 null（显示“数据不足”），绝不把缺失当作 0 分
   */
  function computeScores(record, allRecords) {
    const pool = allRecords && allRecords.length ? allRecords : [record];
    const validYields = pool.filter(hasStandardAreaYield).map((r) => Number(r.yieldRate));
    const validStabs = pool.filter((r) => isReported(r.stability)).map((r) => Number(r.stability));

    const maxYield = Math.max(...validYields, 30);
    const maxStab = Math.max(...validStabs, 100);
    const r1 = (v) => Number(v.toFixed(1));

    const fe = isReported(record?.fe) ? r1(Math.min(100, Math.max(0, Number(record.fe)))) : null;
    const yieldScore = hasStandardAreaYield(record)
      ? r1(Math.min(100, Math.max(0, (Number(record.yieldRate) / maxYield) * 100)))
      : null;
    const potential = isReported(record?.potential)
      ? r1(Math.min(100, Math.max(0, (1 + Number(record.potential)) * 105)))
      : null;
    const stability = isReported(record?.stability)
      ? r1(Math.min(100, Math.max(0, (Number(record.stability) / maxStab) * 100)))
      : null;
    const cost = typeof record?.isPrecious === 'boolean' ? (record.isPrecious ? 42 : 95) : null;

    const dimScores = { fe, yield: yieldScore, potential, stability, cost };
    const missingDims = [];
    for (const dm of DIM_META) {
      if ((SCORE_WEIGHTS[dm.key] || 0) > 0 && dimScores[dm.key] === null) {
        missingDims.push(dm.label);
      }
    }

    const insufficient = missingDims.length > 0;
    const total = insufficient
      ? null
      : r1(
          (fe || 0) * SCORE_WEIGHTS.fe +
            (yieldScore || 0) * SCORE_WEIGHTS.yield +
            (potential || 0) * SCORE_WEIGHTS.potential +
            (stability || 0) * SCORE_WEIGHTS.stability +
            (cost || 0) * SCORE_WEIGHTS.cost
        );

    return {
      ...dimScores,
      total,
      insufficient,
      missingDims,
      label: insufficient ? '数据不足' : String(total),
      weightSummary: getWeightSummaryText(SCORE_WEIGHTS)
    };
  }

  function getThemeColors() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    return {
      text: isDark ? '#cbd5e1' : '#334155',
      grid: isDark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(15, 23, 42, 0.08)',
      pareto: isDark ? '#fbbf24' : '#d97706',
      selected: isDark ? '#f87171' : '#dc2626'
    };
  }

  /** Chart.js 未加载时给出明确原因提示 */
  function ensureChartReady(canvas) {
    if (!canvas) return false;
    const box = canvas.parentElement;
    if (typeof Chart === 'undefined') {
      if (box && !box.querySelector('.chart-fallback')) {
        const tip = document.createElement('p');
        tip.className = 'chart-fallback';
        tip.textContent = '本地图表组件 (./vendor/chart.umd.min.js) 未就绪，请检查 vendor 目录文件是否完整。数据库与报告功能可正常使用。';
        box.appendChild(tip);
        canvas.style.display = 'none';
      }
      return false;
    }
    return true;
  }

  /**
   * 计算 Pareto 最优前沿点（仅纳入 X 与 FE 均已报告的实验记录）
   */
  function computeParetoFront(plottablePts) {
    if (plottablePts.length < 2) return [];
    const pts = [...plottablePts].sort((a, b) => (b.x !== a.x ? b.x - a.x : b.y - a.y));
    const front = [];
    let maxY = -Infinity;
    for (const p of pts) {
      if (p.y > maxY) {
        front.push(p);
        maxY = p.y;
      }
    }
    return front.sort((a, b) => a.x - b.x);
  }

  /**
   * 渲染主散点图 + Pareto 前沿
   */
  function renderScatterChart(canvasId, records, selectedIds, xMode = 'potential', showPareto = true, onPointClick) {
    const ctx = document.getElementById(canvasId);
    if (!ensureChartReady(ctx)) return { omittedCount: 0 };

    if (scatterChart) scatterChart.destroy();
    const theme = getThemeColors();
    const selectedSet = new Set(selectedIds);

    const groups = {
      '碱性 (Alkaline)': [],
      '中性 (Neutral)': [],
      '酸性 (Acidic)': [],
      '未注明': []
    };
    const allPlotted = [];
    let omittedCount = 0;

    for (const r of records) {
      const validY = isReported(r.fe);
      const validX = xMode === 'potential' ? isReported(r.potential) : hasStandardAreaYield(r);
      if (!validX || !validY) {
        omittedCount += 1;
        continue;
      }
      const xVal = Number(xMode === 'potential' ? r.potential : r.yieldRate);
      const yVal = Number(r.fe);
      const radius = isReported(r.stability)
        ? Math.max(6, Math.min(16, 5 + Math.sqrt(Math.max(0, Number(r.stability))) * 0.9))
        : 7;

      const key = groups[r.phType] ? r.phType : '未注明';
      const pt = {
        x: xVal,
        y: yVal,
        r: radius,
        record: r,
        selected: selectedSet.has(r.id)
      };
      groups[key].push(pt);
      allPlotted.push(pt);
    }

    const activePhKeys = Object.keys(groups).filter((ph) => ph !== '未注明' || groups[ph].length > 0);
    const datasets = activePhKeys.map((ph) => ({
      label: ph,
      type: 'bubble',
      data: groups[ph],
      backgroundColor: (c) => {
        const base = PH_COLORS[ph] || '#64748b';
        return c.raw && c.raw.selected ? base : base + '88';
      },
      borderColor: (c) => (c.raw && c.raw.selected ? theme.selected : PH_COLORS[ph] || '#64748b'),
      borderWidth: (c) => (c.raw && c.raw.selected ? 3 : 1.5),
      hoverBorderWidth: 3
    }));

    if (showPareto && allPlotted.length >= 2) {
      const paretoPts = computeParetoFront(allPlotted);
      datasets.push({
        label: 'Pareto 前沿（当前坐标指标）',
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

    const minFE = allPlotted.length ? Math.min(...allPlotted.map((p) => p.y)) : 65;
    const yMin = Math.max(0, Math.min(65, Math.floor((minFE - 4) / 5) * 5));

    scatterChart = new Chart(ctx, {
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'nearest', intersect: true },
        onHover: (evt, elements) => {
          if (evt.native && evt.native.target) {
            evt.native.target.style.cursor = elements.length && onPointClick ? 'pointer' : 'default';
          }
        },
        onClick: (evt, elements, chart) => {
          if (!onPointClick || !elements.length) return;
          const el = elements[0];
          const raw = chart.data.datasets[el.datasetIndex].data[el.index];
          if (raw && raw.record) setTimeout(() => onPointClick(raw.record), 0);
        },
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
                const s = computeScores(rec, records);
                const isSelected = selectedSet.has(rec.id);
                const lines = [
                  `催化剂: ${rec.catalyst} (${rec.metal || '未注明'})`,
                  `综合评分: ${s.insufficient ? `数据不足（缺${s.missingDims.join('/')}）` : s.total} | FE: ${formatDisplayNum(rec.fe)}%`,
                  `氨产率: ${formatYieldText(rec)}`,
                  `工作电位: ${isReported(rec.potential) ? `${formatDisplayNum(rec.potential)} V vs. RHE` : '未报告'}`,
                  `稳定性: ${isReported(rec.stability) ? `${formatDisplayNum(rec.stability)} h` : '未报告'} | ${rec.electrolyte || '电解液未报告'}`
                ];
                if (onPointClick) lines.push(isSelected ? '🖱 点击移出对比篮' : '🖱 点击加入对比篮');
                return lines;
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
                  ? '工作电位 (V vs. RHE，越靠右电位越正)'
                  : '面积归一化氨产率 (mg h⁻¹ cm⁻²，越靠右产率越高)',
              color: theme.text,
              font: { weight: '600' }
            },
            ticks: { color: theme.text },
            grid: { color: theme.grid }
          },
          y: {
            min: yMin,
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

    return { omittedCount };
  }

  /**
   * 渲染多指标归一化雷达图（缺失维度传 null，不画作 0 分）
   */
  function renderRadarChart(canvasId, selectedRecords, allRecords) {
    const ctx = document.getElementById(canvasId);
    if (!ensureChartReady(ctx)) return;

    if (radarChart) radarChart.destroy();
    const theme = getThemeColors();

    const datasets = selectedRecords.map((r, idx) => {
      const color = PALETTE[idx % PALETTE.length];
      const s = computeScores(r, allRecords);
      const scoreTag = s.insufficient ? `数据不足` : `综合 ${s.total}`;
      return {
        label: `${r.catalyst}（${scoreTag}）`,
        data: [s.fe, s.yield, s.potential, s.stability, s.cost],
        spanGaps: false,
        borderColor: color,
        backgroundColor: color + '28',
        borderWidth: 2.2,
        pointRadius: 3.5,
        pointBackgroundColor: color
      };
    });

    radarChart = new Chart(ctx, {
      type: 'radar',
      data: { labels: SCORE_LABELS, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'bottom',
            labels: { color: theme.text, boxWidth: 12, padding: 12 }
          },
          tooltip: {
            callbacks: {
              label: (context) => {
                const v = context.raw;
                return `${context.dataset.label}: ${v === null || v === undefined ? '未报告' : v}`;
              }
            }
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
   * 渲染活性金属体系分组对比图（仅对已报告相应指标的记录求均值）
   */
  function renderGroupChart(canvasId, records) {
    const ctx = document.getElementById(canvasId);
    if (!ensureChartReady(ctx)) return;

    if (groupChart) groupChart.destroy();
    const theme = getThemeColors();

    const buckets = {};
    for (const r of records) {
      const metalStr = r.metal || '未注明';
      const groupName = metalStr.includes('-') ? '双金属/串联体系' : `${metalStr} 基单金属`;
      if (!buckets[groupName]) {
        buckets[groupName] = { feSum: 0, feCount: 0, yieldSum: 0, yieldCount: 0, totalCount: 0 };
      }
      buckets[groupName].totalCount += 1;
      if (isReported(r.fe)) {
        buckets[groupName].feSum += Number(r.fe);
        buckets[groupName].feCount += 1;
      }
      if (hasStandardAreaYield(r)) {
        buckets[groupName].yieldSum += Number(r.yieldRate);
        buckets[groupName].yieldCount += 1;
      }
    }

    const labels = Object.keys(buckets)
      .filter((k) => buckets[k].feCount > 0 || buckets[k].yieldCount > 0)
      .sort((a, b) => {
        const fa = buckets[a].feCount ? buckets[a].feSum / buckets[a].feCount : -1;
        const fb = buckets[b].feCount ? buckets[b].feSum / buckets[b].feCount : -1;
        return fb - fa;
      });

    const avgFE = labels.map((k) =>
      buckets[k].feCount ? Number((buckets[k].feSum / buckets[k].feCount).toFixed(1)) : null
    );
    const avgYield = labels.map((k) =>
      buckets[k].yieldCount ? Number((buckets[k].yieldSum / buckets[k].yieldCount).toFixed(2)) : null
    );
    const validFEs = avgFE.filter((v) => v !== null);
    const feMin = validFEs.length ? Math.min(...validFEs) : 60;

    groupChart = new Chart(ctx, {
      type: 'bar',
      data: {
        labels,
        datasets: [
          { label: '平均法拉第效率 FE (%)', data: avgFE, backgroundColor: '#0ea5e9cc', borderRadius: 6, yAxisID: 'y' },
          { label: '平均面积氨产率 (mg h⁻¹ cm⁻²)', data: avgYield, backgroundColor: '#10b981cc', borderRadius: 6, yAxisID: 'y1' }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { labels: { color: theme.text } },
          tooltip: {
            callbacks: {
              afterTitle: (items) => {
                if (!items.length) return '';
                const b = buckets[labels[items[0].dataIndex]];
                return `收录 ${b.totalCount} 条（含 FE ${b.feCount} 条，面积产率 ${b.yieldCount} 条）`;
              }
            }
          }
        },
        scales: {
          x: { ticks: { color: theme.text }, grid: { display: false } },
          y: {
            type: 'linear',
            position: 'left',
            min: Math.max(0, Math.min(60, Math.floor((feMin - 5) / 10) * 10)),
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

  /**
   * 将画布导出为带实色背景与边距的高清 PNG
   */
  function canvasToPNG(canvas) {
    if (!canvas || !canvas.width) return '';
    const pad = 20;
    const out = document.createElement('canvas');
    out.width = canvas.width + pad * 2;
    out.height = canvas.height + pad * 2;
    const g = out.getContext('2d');
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim() || '#ffffff';
    g.fillStyle = bg;
    g.fillRect(0, 0, out.width, out.height);
    g.drawImage(canvas, pad, pad);
    return out.toDataURL('image/png', 1.0);
  }

  global.ENO3RR_CHARTS = {
    isReported,
    hasStandardAreaYield,
    formatDisplayNum,
    formatYieldText,
    getWeightSummaryText,
    renderScatterChart,
    renderRadarChart,
    renderGroupChart,
    computeScores,
    canvasToPNG,
    setScoreWeights,
    resetScoreWeights,
    SCORE_WEIGHTS,
    DEFAULT_WEIGHTS,
    WEIGHT_PRESETS,
    SCORE_LABELS
  };
})(window);
