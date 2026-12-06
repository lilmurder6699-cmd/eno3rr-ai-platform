/**
 * 电催化硝酸盐还原多维构效核回归预测与实验条件推荐引擎 (Patent Core Module B)
 * 1. 将活性金属组成、配位/异质构型、反应介质 pH、底物硝酸根浓度及外加电位编码为多维物理化学描述符向量
 * 2. 基于各向异性高斯核距离加权回归 (Anisotropic Gaussian Kernel Regression) 估计目标体系的 FE_NH3、面积氨产率及不确定度区间 (±σ)
 * 3. 输出电位扫描响应曲线 (-0.15 V 至 -0.85 V vs. RHE)、推荐测试电位窗口及可溯源 Top-K 相似文献权重归因（可解释 AI）
 * 4. 严格排除缺失指标记录，当相似工况有效支撑样本数 N_eff 不足时如实给出低样本密度提示
 */

(function (global) {
  const STD_UNIT = 'mg h⁻¹ cm⁻²';

  function isNum(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return false;
    return Number.isFinite(Number(v));
  }

  function parseLogNitrate(electrolyte, fallbackM = 0.1) {
    const parser = global.ENO3RR_VALIDATOR?.parseNitrateMolarity;
    const m = parser ? parser(electrolyte) : null;
    const conc = m && m > 0 ? m : fallbackM;
    return Math.log10(Math.max(1e-4, Math.min(5, conc)));
  }

  /**
   * 提取催化剂与工况的 12 维领域描述符向量
   */
  function encodeDescriptor(spec) {
    const metalStr = String(spec.metal || '');
    const catStr = String(spec.category || '');
    const phStr = String(spec.phType || '碱性 (Alkaline)');
    const pot = isNum(spec.potential) ? Number(spec.potential) : -0.4;
    const logConc = isNum(spec.nitrateM)
      ? Math.log10(Math.max(1e-4, Math.min(5, Number(spec.nitrateM))))
      : parseLogNitrate(spec.electrolyte, 0.1);

    const hasCu = /Cu/i.test(metalStr) ? 1 : 0;
    const hasHydrogenationCoMetal = /Ru|Pd|Pt|Co|Ni|Fe|Mo/i.test(metalStr) ? 1 : 0;
    const hasMainGroupSuppressHER = /Bi|Sn|Zn|In|Sb/i.test(metalStr) ? 1 : 0;
    const isBimetallic = metalStr.includes('-') || /串联|双原子|异质结|合金/.test(catStr) ? 1 : 0;
    const isPrecious = spec.isPrecious === true || /Ru|Pd|Pt|Rh|Ir|Au|Ag/.test(metalStr) ? 1 : 0;

    const isSACorDAC = /单原子|SAC|双原子|DAC/i.test(catStr) ? 1 : 0;
    const isTandem = /串联|异质结|Tandem/i.test(catStr) ? 1 : 0;
    const isAlloy = /合金|Alloy/i.test(catStr) ? 1 : 0;

    const phVal = phStr.includes('碱性') ? 1.0 : phStr.includes('中性') ? 0.5 : phStr.includes('酸性') ? 0.0 : 0.6;

    return {
      hasCu,
      hasHydrogenationCoMetal,
      hasMainGroupSuppressHER,
      isBimetallic,
      isPrecious,
      isSACorDAC,
      isTandem,
      isAlloy,
      phVal,
      logConc, // 典型范围 [-2.5, 0]
      potential: pot // 典型范围 [-1.0, -0.1]
    };
  }

  /**
   * 计算两个催化体系描述符之间的各向异性加权平方距离 d²(x, x_i)
   * 对反应介质 pH、活性金属类别及外加电位赋予更高核敏感度权重
   */
  function computeKernelDistanceSq(a, b, potentialBandwidth = 0.22) {
    const dMetal =
      1.35 * Math.pow(a.hasCu - b.hasCu, 2) +
      1.15 * Math.pow(a.hasHydrogenationCoMetal - b.hasHydrogenationCoMetal, 2) +
      1.1 * Math.pow(a.hasMainGroupSuppressHER - b.hasMainGroupSuppressHER, 2) +
      0.95 * Math.pow(a.isBimetallic - b.isBimetallic, 2) +
      0.85 * Math.pow(a.isPrecious - b.isPrecious, 2);

    const dStruct =
      0.65 * Math.pow(a.isSACorDAC - b.isSACorDAC, 2) +
      0.75 * Math.pow(a.isTandem - b.isTandem, 2) +
      0.55 * Math.pow(a.isAlloy - b.isAlloy, 2);

    const dEnv =
      5.5 * Math.pow(a.phVal - b.phVal, 2) +
      0.85 * Math.pow((a.logConc - b.logConc) / 1.0, 2);

    const dPot = Math.pow((a.potential - b.potential) / potentialBandwidth, 2);

    return dMetal + dStruct + dEnv + dPot;
  }

  /**
   * 筛选数据库中可用于构效建模的有效完整样本（绝不将未报告指标当作 0 掺入训练集）
   */
  function getValidTrainingPool(records) {
    return (records || []).filter(
      (r) =>
        isNum(r.potential) &&
        isNum(r.fe) &&
        isNum(r.yieldRate) &&
        (!r.yieldUnit || r.yieldUnit === STD_UNIT)
    );
  }

  /**
   * 对给定目标催化构型与实验工况执行核回归估计
   */
  function predictAtCondition(querySpec, allRecords) {
    const pool = getValidTrainingPool(allRecords);
    if (pool.length < 3) {
      return {
        ok: false,
        reason: '当前数据库中同时具备工作电位、法拉第效率与面积归一化氨产率的记录不足 3 条，暂无法构建可靠核回归估计。'
      };
    }

    const qVec = encodeDescriptor(querySpec);
    const scored = pool.map((rec) => {
      const rVec = encodeDescriptor(rec);
      const distSq = computeKernelDistanceSq(qVec, rVec, 0.22);
      const weight = Math.exp(-0.5 * distSq);
      return { rec, distSq, weight };
    });

    scored.sort((a, b) => b.weight - a.weight);

    const sumW = scored.reduce((s, x) => s + x.weight, 0) || 1e-12;
    const sumW2 = scored.reduce((s, x) => s + x.weight * x.weight, 0) || 1e-12;
    // Kish 有效样本量 N_eff = (Σw)² / Σ(w²)
    const nEff = sumW2 > 0 ? (sumW * sumW) / sumW2 : 0;

    let predFE = 0;
    let predYield = 0;
    for (const item of scored) {
      const wn = item.weight / sumW;
      predFE += wn * Number(item.rec.fe);
      predYield += wn * Number(item.rec.yieldRate);
    }
    predFE = Math.min(99.8, Math.max(0, predFE));
    predYield = Math.max(0, predYield);

    // 加权标准差估计不确定度 ±σ
    let varFE = 0;
    let varYield = 0;
    for (const item of scored) {
      const wn = item.weight / sumW;
      varFE += wn * Math.pow(Number(item.rec.fe) - predFE, 2);
      varYield += wn * Math.pow(Number(item.rec.yieldRate) - predYield, 2);
    }
    const stdFE = Math.sqrt(varFE);
    const stdYield = Math.sqrt(varYield);

    const topNeighbors = scored.slice(0, 4).map((x) => ({
      record: x.rec,
      similarityPct: Number((Math.exp(-0.25 * x.distSq) * 100).toFixed(1)),
      weightSharePct: Number(((x.weight / sumW) * 100).toFixed(1))
    }));

    const maxSim = topNeighbors[0]?.similarityPct || 0;
    const confidenceLevel =
      nEff >= 2.2 && maxSim >= 62 ? 'high' : nEff >= 1.4 && maxSim >= 40 ? 'medium' : 'low';

    const jFactor = global.ENO3RR_VALIDATOR?.J_NH3_FACTOR || 12.5895;
    const predJNH3 = predYield * jFactor;

    return {
      ok: true,
      poolSize: pool.length,
      nEff: Number(nEff.toFixed(2)),
      maxSimilarityPct: maxSim,
      confidenceLevel,
      feMean: Number(predFE.toFixed(1)),
      feStd: Number(stdFE.toFixed(1)),
      yieldMean: Number(predYield.toFixed(2)),
      yieldStd: Number(stdYield.toFixed(2)),
      jNH3Mean: Number(predJNH3.toFixed(1)),
      topNeighbors
    };
  }

  /**
   * 扫描电位窗口 [-0.85 V, -0.15 V vs. RHE]，生成预期响应趋势并给出推荐测试电位区间
   */
  function sweepPotentialWindow(baseSpec, allRecords) {
    const potentials = [-0.15, -0.22, -0.30, -0.38, -0.45, -0.52, -0.60, -0.68, -0.76, -0.85];
    const points = [];

    for (const p of potentials) {
      const res = predictAtCondition({ ...baseSpec, potential: p }, allRecords);
      if (!res.ok) return { ok: false, reason: res.reason, points: [] };
      // 耦合局部样本相似度支撑度，避免向无相似 pH/金属实测支撑的电位区间盲目外推
      const supportFactor = Math.min(1, res.maxSimilarityPct / 65);
      const rawUtility = res.feMean * 0.55 + Math.min(100, (res.yieldMean / 30) * 100) * 0.45;
      const utility = rawUtility * (0.4 + 0.6 * supportFactor);
      points.push({
        potential: p,
        feMean: res.feMean,
        feStd: res.feStd,
        yieldMean: res.yieldMean,
        yieldStd: res.yieldStd,
        maxSimilarityPct: res.maxSimilarityPct,
        utility: Number(utility.toFixed(2))
      });
    }

    const supportedPts = points.filter((pt) => pt.maxSimilarityPct >= 45);
    const candidatePts = supportedPts.length ? supportedPts : points;
    const bestBalancedPoint = [...candidatePts].sort((a, b) => b.utility - a.utility)[0];
    const runnerUpPoint = [...candidatePts].sort((a, b) => b.utility - a.utility)[1] || bestBalancedPoint;

    const lowBound = Number((Math.min(bestBalancedPoint.potential, runnerUpPoint.potential) - 0.03).toFixed(2));
    const highBound = Number((Math.max(bestBalancedPoint.potential, runnerUpPoint.potential) + 0.03).toFixed(2));

    return {
      ok: true,
      points,
      bestBalancedPoint,
      recommendedWindow: `${lowBound} ~ ${highBound} V vs. RHE`
    };
  }

  let sweepChartInstance = null;

  function renderSweepChart(canvasId, sweepData, queryPotential) {
    const ctx = document.getElementById(canvasId);
    if (!ctx || typeof Chart === 'undefined' || !sweepData?.ok) return;
    if (sweepChartInstance) sweepChartInstance.destroy();

    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const textColor = isDark ? '#cbd5e1' : '#334155';
    const gridColor = isDark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(15, 23, 42, 0.08)';

    const pts = [...sweepData.points].sort((a, b) => a.potential - b.potential);
    const labels = pts.map((p) => `${p.potential} V`);

    sweepChartInstance = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: '核回归估计 FE_NH3 (%)',
            data: pts.map((p) => p.feMean),
            borderColor: '#0284c7',
            backgroundColor: 'rgba(2, 132, 199, 0.14)',
            borderWidth: 2.4,
            pointRadius: pts.map((p) => (Math.abs(p.potential - queryPotential) < 0.04 ? 6 : 3.5)),
            tension: 0.25,
            yAxisID: 'y'
          },
          {
            label: '核回归估计面积氨产率 (mg h⁻¹ cm⁻²)',
            data: pts.map((p) => p.yieldMean),
            borderColor: '#059669',
            backgroundColor: 'rgba(5, 150, 105, 0.14)',
            borderDash: [5, 4],
            borderWidth: 2.2,
            pointRadius: 3.5,
            tension: 0.25,
            yAxisID: 'y1'
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { labels: { color: textColor } },
          tooltip: {
            callbacks: {
              afterLabel: (context) => {
                const p = pts[context.dataIndex];
                return context.datasetIndex === 0
                  ? `估计波动区间: ±${p.feStd}%（非实测值）`
                  : `估计波动区间: ±${p.yieldStd} mg h⁻¹ cm⁻²（非实测值）`;
              }
            }
          }
        },
        scales: {
          x: {
            title: { display: true, text: '外加阴极工作电位 (V vs. RHE，越靠右电位越正)', color: textColor },
            ticks: { color: textColor },
            grid: { color: gridColor }
          },
          y: {
            type: 'linear',
            position: 'left',
            min: 50,
            max: 102,
            title: { display: true, text: '估计 FE_NH3 (%)', color: textColor },
            ticks: { color: textColor },
            grid: { color: gridColor }
          },
          y1: {
            type: 'linear',
            position: 'right',
            min: 0,
            title: { display: true, text: '估计面积产率 (mg h⁻¹ cm⁻²)', color: textColor },
            ticks: { color: textColor },
            grid: { drawOnChartArea: false }
          }
        }
      }
    });
  }

  global.ENO3RR_PREDICTOR = {
    encodeDescriptor,
    getValidTrainingPool,
    predictAtCondition,
    sweepPotentialWindow,
    renderSweepChart
  };
})(window);
