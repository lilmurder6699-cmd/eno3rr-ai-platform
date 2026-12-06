/**
 * AI 智能对比分析报告引擎
 * 1. 严谨可核查表述：仅依据工作电位时表述为“所选记录中工作电位最正”，不直接推断全电池“能耗最优”
 * 2. 缺失指标与不同基准保护：缺失项显示“未报告/数据不足”，不计作 0 分且不参与对应排名
 * 3. 在对比结果旁实时标注不同电解液、pH 或产率归一化基准差异提示
 */

(function (global) {
  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const isTandem = (r) => (r.metal || '').includes('-') || /串联|异质结|双原子/.test(r.category || '');

  function getHelpers() {
    const c = global.ENO3RR_CHARTS || {};
    const isReported =
      c.isReported ||
      ((v) => v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)));
    const hasStandardAreaYield =
      c.hasStandardAreaYield || ((r) => r && isReported(r.yieldRate) && (!r.yieldUnit || r.yieldUnit === 'mg h⁻¹ cm⁻²'));
    const fmt = c.formatDisplayNum || ((v) => (isReported(v) ? String(Number(Number(v).toPrecision(10))) : '未报告'));
    return { isReported, hasStandardAreaYield, fmt, c };
  }

  function buildAnalysisData(selectedRecords, allRecords) {
    const { isReported, hasStandardAreaYield, c } = getHelpers();
    const pool = allRecords && allRecords.length ? allRecords : selectedRecords;

    const fePool = selectedRecords.filter((r) => isReported(r.fe)).sort((a, b) => Number(b.fe) - Number(a.fe));
    const yieldPool = selectedRecords
      .filter((r) => hasStandardAreaYield(r))
      .sort((a, b) => Number(b.yieldRate) - Number(a.yieldRate));
    const potPool = selectedRecords
      .filter((r) => isReported(r.potential))
      .sort((a, b) => Number(b.potential) - Number(a.potential));
    const stabPool = selectedRecords
      .filter((r) => isReported(r.stability))
      .sort((a, b) => Number(b.stability) - Number(a.stability));

    const massOnlyRecords = selectedRecords.filter(
      (r) => !hasStandardAreaYield(r) && isReported(r.rawYieldRate) && r.rawYieldUnit
    );

    const scoredAll = c.computeScores
      ? selectedRecords.map((r) => ({ r, s: c.computeScores(r, pool) }))
      : [];
    const ranked = scoredAll.filter((x) => !x.s.insufficient).sort((a, b) => b.s.total - a.s.total);
    const insufficientList = scoredAll.filter((x) => x.s.insufficient);

    const w = c.SCORE_WEIGHTS || {};
    const weightSummary = c.getWeightSummaryText ? c.getWeightSummaryText(w) : '';

    const feVals = fePool.map((r) => Number(r.fe));
    const yVals = yieldPool.map((r) => Number(r.yieldRate)).filter((v) => v > 0);
    const feGap = feVals.length >= 2 ? (Math.max(...feVals) - Math.min(...feVals)).toFixed(1) : null;
    const yRatio = yVals.length >= 2 ? (Math.max(...yVals) / Math.min(...yVals)).toFixed(1) : null;

    const phSet = new Set(selectedRecords.map((r) => r.phType).filter((p) => p && p !== '未注明'));
    const elecSet = new Set(selectedRecords.map((r) => (r.electrolyte || '').trim()).filter(Boolean));
    const hasPrecious = selectedRecords.some((r) => r.isPrecious === true);
    const hasNonPrecious = selectedRecords.some((r) => r.isPrecious === false);
    const hasTandem = selectedRecords.some(isTandem);
    const hasSingle = selectedRecords.some((r) => !isTandem(r));

    return {
      bestFE: fePool[0] || null,
      bestYield: yieldPool[0] || null,
      mostPositivePot: potPool[0] || null,
      bestStab: stabPool[0] || null,
      feCount: fePool.length,
      yieldCount: yieldPool.length,
      potCount: potPool.length,
      stabCount: stabPool.length,
      massOnlyRecords,
      ranked,
      insufficientList,
      w,
      weightSummary,
      feGap,
      yRatio,
      phSet,
      elecSet,
      hasPrecious,
      hasNonPrecious,
      hasTandem,
      hasSingle
    };
  }

  function generateLocalAnalysis(selectedRecords, allRecords) {
    if (!selectedRecords || selectedRecords.length < 2) {
      return '<p class="muted">请至少在实验数据库中勾选 <strong>2 个</strong> 催化剂加入对比篮（或在散点图中直接点击气泡），以生成多维性能与构效关系对比报告。</p>';
    }

    const { fmt, isReported } = getHelpers();
    const d = buildAnalysisData(selectedRecords, allRecords);
    const totalSel = selectedRecords.length;

    // 跨工况与归一化基准提示（紧邻对比结果展示）
    const condBadges = [];
    if (d.phSet.size > 1) {
      condBadges.push(`跨 pH 介质（${esc([...d.phSet].join(' / '))}）`);
    }
    if (d.elecSet.size > 1) {
      condBadges.push(`不同电解液/硝酸盐浓度（${d.elecSet.size} 种体系）`);
    }
    if (d.massOnlyRecords.length > 0) {
      condBadges.push(
        `含 ${d.massOnlyRecords.length} 条质量归一化产率记录（${d.massOnlyRecords.map((r) => esc(r.catalyst)).join('、')}，未折算面积产率）`
      );
    }
    const inlineCondHint = condBadges.length
      ? `<div class="cond-alert">⚠️ <strong>可比性提示：</strong>所选记录存在 ${condBadges.join('；')}，直接横向比较数值或排名时请结合具体测试条件核查。</div>`
      : '';

    const rankRowsHtml = d.ranked
      .map(
        ({ r, s }, i) => `
          <li>
            <div class="score-row">
              <span class="score-name">${i === 0 ? '🏆 ' : `${i + 1}. `}${esc(r.catalyst)} <span class="muted small">(${esc(r.metal || '未注明')} · ${esc(r.phType || '未注明')})</span></span>
              <strong class="score-num">${s.total}</strong>
            </div>
            <div class="score-bar"><span style="width:${Math.max(4, Math.min(100, s.total))}%"></span></div>
          </li>`
      )
      .join('');

    const insufficientHtml = d.insufficientList.length
      ? `<ul class="report-list mt-8">
          ${d.insufficientList
            .map(
              ({ r, s }) =>
                `<li class="muted"><strong>${esc(r.catalyst)}：</strong><span class="badge badge-warn">数据不足</span>（缺失或未折算：${esc(
                  s.missingDims.join('、')
                )}，不参与综合排名）</li>`
            )
            .join('')}
        </ul>`
      : '';

    const rankSectionHtml = `
      <h4>1. 综合评分排名</h4>
      <p class="muted small">采用权重：${esc(d.weightSummary)}（产率与稳定性相对全库已报告最大值归一化；关键指标缺失时不计零分，显示“数据不足”）</p>
      ${inlineCondHint}
      ${
        d.ranked.length
          ? `<ol class="score-rank">${rankRowsHtml}</ol>`
          : '<p class="muted small">所选记录均存在关键指标未报告或单位基准未统一，暂无可计算的五维综合分。</p>'
      }
      ${insufficientHtml}
    `;

    // 单项指标（严格排除未报告记录，并在存在工况/基准差异时于结果旁直接提示）
    const pHNoteInline = d.phSet.size > 1 ? ` <span class="inline-caveat">（注：所选含多种 pH 介质）</span>` : '';
    const elecNoteInline = d.elecSet.size > 1 ? ` <span class="inline-caveat">（注：电解液浓度不同）</span>` : '';

    const feItem = d.bestFE
      ? `<strong>最高法拉第效率 (FE)：</strong><span class="tag-highlight">${esc(d.bestFE.catalyst)}</span>（<strong>${fmt(
          d.bestFE.fe
        )}%</strong>${isReported(d.bestFE.potential) ? ` @ ${fmt(d.bestFE.potential)} V vs. RHE` : ''}）${
          d.feCount < totalSel ? ` <span class="muted small">［仅在已报告 FE 的 ${d.feCount}/${totalSel} 条记录中比较］</span>` : ''
        }${pHNoteInline}`
      : `<strong>最高法拉第效率 (FE)：</strong><span class="muted">所选记录均未报告 FE</span>`;

    const yieldCaveatParts = [];
    if (d.yieldCount < totalSel) yieldCaveatParts.push(`仅在已具面积归一化产率的 ${d.yieldCount}/${totalSel} 条记录中比较`);
    if (d.massOnlyRecords.length) yieldCaveatParts.push(`${d.massOnlyRecords.length} 条质量基准产率因缺负载量未纳入`);
    const yieldItem = d.bestYield
      ? `<strong>最高面积归一化氨产率：</strong><span class="tag-highlight">${esc(d.bestYield.catalyst)}</span>（<strong>${fmt(
          d.bestYield.yieldRate
        )} ${esc(d.bestYield.yieldUnit || 'mg h⁻¹ cm⁻²')}</strong>）${
          yieldCaveatParts.length ? ` <span class="muted small">［${yieldCaveatParts.join('；')}］</span>` : ''
        }${elecNoteInline}`
      : `<strong>最高面积归一化氨产率：</strong><span class="muted">所选记录暂无可比的面积归一化产率（mg h⁻¹ cm⁻²）</span>`;

    const potItem = d.mostPositivePot
      ? `<strong>所选记录中工作电位最正：</strong><span class="tag-highlight">${esc(
          d.mostPositivePot.catalyst
        )}</span>（<strong>${fmt(d.mostPositivePot.potential)} V vs. RHE</strong>，仅表征阴极工作电位，实际全电池能耗还需结合阳极电位、槽压与法拉第效率评估）${
          d.potCount < totalSel ? ` <span class="muted small">［${d.potCount}/${totalSel} 条已报告电位］</span>` : ''
        }${pHNoteInline}`
      : `<strong>所选记录中工作电位最正：</strong><span class="muted">所选记录均未报告工作电位</span>`;

    const stabItem = d.bestStab
      ? `<strong>最长运行稳定性：</strong><span class="tag-highlight">${esc(d.bestStab.catalyst)}</span>（连续测试 <strong>${fmt(
          d.bestStab.stability
        )} h</strong>）${
          d.stabCount < totalSel ? ` <span class="muted small">［${d.stabCount}/${totalSel} 条已报告稳定性］</span>` : ''
        }`
      : `<strong>最长运行稳定性：</strong><span class="muted">所选记录均未报告稳定性时长</span>`;

    const insights = [];
    if (d.feGap !== null) {
      insights.push(
        `<strong>性能离散度：</strong>已报告法拉第效率的记录间最大相差 <strong>${d.feGap}</strong> 个百分点${
          d.yRatio ? `，面积氨产率最高/最低相差 <strong>${d.yRatio}</strong> 倍` : ''
        }。${
          Number(d.feGap) < 5
            ? '各体系氨选择性均处于较高区间，建议进一步结合分电流密度、全电池槽压及长期稳定性加以区分。'
            : '选择性差异显著，建议优先排查低 FE 体系的析氢竞争（HER）及亚硝酸盐（NO₂⁻）中间体脱附问题。'
        }`
      );
    }
    if (d.hasTandem) {
      const tandemNames = selectedRecords.filter(isTandem).map((r) => esc(r.catalyst)).join('、');
      insights.push(
        `<strong>串联/双位点协同机制：</strong>${tandemNames} 属于双金属或异质结体系，常通过双位点接力路径（如 Cu 位点促进 NO₃⁻ → NO₂⁻ 脱氧，邻近位点提供活性 *H 完成深度加氢）抑制亚硝酸盐积累。${
          d.hasSingle ? '可与组内单金属体系对照核验双位点协同增益。' : ''
        }`
      );
    }
    if (d.phSet.size > 1) {
      insights.push(
        `<strong>酸碱介质影响：</strong>对比组包含 <code>${esc(
          [...d.phSet].join(' / ')
        )}</code>。碱性体系质子活度低，通常更易抑制析氢副反应而获得高 FE；中性及酸性体系更贴近实际含硝废水工况，跨介质对比不宜仅凭单一数值下定论。`
      );
    }
    if (d.elecSet.size > 1 && d.phSet.size <= 1) {
      insights.push(
        `<strong>反应物浓度与电解质差异：</strong>各记录电解液组成不同（${esc(
          [...d.elecSet].join('；')
        )}）。底物 NO₃⁻ 浓度越高液相传质越有利，产率比较时应留意底物浓度差异。`
      );
    }
    if (d.hasPrecious && d.hasNonPrecious) {
      insights.push(
        `<strong>贵金属与非贵金属权衡：</strong>贵金属（Ru/Pd 等）常在较正电位下具备优异加氢动力学，但材料成本较高；非贵金属体系若在相近工况下维持高产率与稳定性，更具工程放大价值。`
      );
    }

    const refCatalyst = esc(
      (d.ranked[0] && d.ranked[0].r.catalyst) ||
        (d.bestFE && d.bestFE.catalyst) ||
        (d.bestYield && d.bestYield.catalyst) ||
        selectedRecords[0].catalyst
    );

    return `
      <div class="ai-report-block">
        ${rankSectionHtml}
        <h4>2. 单项可核查指标对比</h4>
        <ul class="report-list">
          <li>${feItem}</li>
          <li>${yieldItem}</li>
          <li>${potItem}</li>
          <li>${stabItem}</li>
        </ul>

        <h4>3. 构效关系与工况交叉洞察</h4>
        <ul class="report-list">
          ${
            insights.length
              ? insights.map((item) => `<li>${item}</li>`).join('')
              : '<li>当前所选记录已报告指标较少，建议在对照表中点击数值核查原文或补充完整实验条件后再作深入比较。</li>'
          }
        </ul>

        <h4>4. 后续实验核验与优化建议</h4>
        <p>可参考 <strong>${refCatalyst}</strong> 的位点构型设计对照实验：① 统一相同电解液浓度与电极几何面积，测定全电池槽压以科学评估实际能耗；② 在低浓度硝酸盐（50–200 ppm NO₃⁻-N）体系下检验传质受限时的选择性保持率；③ 结合 ¹⁵NO₃⁻ 同位素标记 NMR 与靛酚蓝分光光度法双重定量排除环境氨污染。</p>
      </div>
    `;
  }

  /**
   * 导出对比矩阵与分析报告为标准 Markdown 文本
   */
  function generateMarkdownReport(selectedRecords, allRecords) {
    if (!selectedRecords || !selectedRecords.length) return '';
    const { fmt, isReported, c } = getHelpers();
    const pool = allRecords && allRecords.length ? allRecords : selectedRecords;
    const d = buildAnalysisData(selectedRecords, allRecords);

    const lines = [
      `# eNO3RR 催化剂多维对比分析报告`,
      `> 生成自 NO3RR-AI Lab 平台 | 综合分采用权重：${d.weightSummary}`,
      ``,
      `## 一、实验条件与核心性能对照表`,
      `| 催化剂 | 活性金属 | 类型 | 电解液体系 | 工作电位 (V vs. RHE) | FE_NH3 (%) | 氨产率 | 稳定性 (h) | 综合评分 | 来源 |`,
      `| :--- | :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |`
    ];

    for (const r of selectedRecords) {
      const s = c.computeScores ? c.computeScores(r, pool) : { insufficient: true, label: '数据不足' };
      const potStr = isReported(r.potential) ? fmt(r.potential) : '未报告';
      const feStr = isReported(r.fe) ? `${fmt(r.fe)}%` : '未报告';
      const yStr = c.formatYieldText ? c.formatYieldText(r) : fmt(r.yieldRate);
      const stabStr = isReported(r.stability) ? fmt(r.stability) : '未报告';
      const srcStr = (r.source || '').trim() || '待补充';
      lines.push(
        `| ${r.catalyst} | ${r.metal || '未报告'} | ${r.category || '未注明'} | ${r.electrolyte || '未报告'} | ${potStr} | ${feStr} | ${yStr} | ${stabStr} | ${s.label} | ${srcStr} |`
      );
    }

    if (selectedRecords.length >= 2) {
      lines.push(``, `## 二、单项可核查指标汇总`);
      if (d.bestFE) {
        lines.push(
          `- **最高法拉第效率 (FE)**：${d.bestFE.catalyst} (${fmt(d.bestFE.fe)}%${
            isReported(d.bestFE.potential) ? ` @ ${fmt(d.bestFE.potential)} V vs. RHE` : ''
          })`
        );
      }
      if (d.bestYield) {
        lines.push(`- **最高面积归一化氨产率**：${d.bestYield.catalyst} (${fmt(d.bestYield.yieldRate)} ${d.bestYield.yieldUnit || 'mg h⁻¹ cm⁻²'})`);
      }
      if (d.mostPositivePot) {
        lines.push(`- **所选记录中工作电位最正**：${d.mostPositivePot.catalyst} (${fmt(d.mostPositivePot.potential)} V vs. RHE)`);
      }
      if (d.bestStab) {
        lines.push(`- **最长运行稳定性**：${d.bestStab.catalyst} (${fmt(d.bestStab.stability)} h)`);
      }

      lines.push(``, `## 三、五维综合评分排名（权重：${d.weightSummary}）`);
      if (d.ranked.length) {
        d.ranked.forEach(({ r, s }, idx) => {
          lines.push(`${idx + 1}. **${r.catalyst}** (${r.metal || '未注明'}) — 综合得分：**${s.total}**`);
        });
      }
      if (d.insufficientList.length) {
        d.insufficientList.forEach(({ r, s }) => {
          lines.push(`- **${r.catalyst}**：数据不足（缺失或未折算：${s.missingDims.join('、')}）`);
        });
      }
    }
    return lines.join('\n');
  }

  // ---------------- LLM 输出净化 ----------------
  const ALLOWED_TAGS = new Set([
    'H3', 'H4', 'H5', 'P', 'UL', 'OL', 'LI', 'STRONG', 'EM', 'B', 'I', 'CODE', 'BR',
    'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'SPAN', 'SUB', 'SUP', 'BLOCKQUOTE'
  ]);
  const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'FORM', 'INPUT', 'TEXTAREA', 'BUTTON', 'SVG', 'MATH']);

  function sanitizeHtml(html) {
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const root = doc.body.firstElementChild;
    if (!root) return '';
    (function walk(node) {
      for (const child of [...node.childNodes]) {
        if (child.nodeType === 1) {
          if (DROP_TAGS.has(child.tagName)) {
            child.remove();
          } else if (!ALLOWED_TAGS.has(child.tagName)) {
            walk(child);
            child.replaceWith(...child.childNodes);
          } else {
            for (const attr of [...child.attributes]) child.removeAttribute(attr.name);
            walk(child);
          }
        } else if (child.nodeType !== 3) {
          child.remove();
        }
      }
    })(root);
    return root.innerHTML;
  }

  function markdownToHtml(md) {
    const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
    const lines = md.split(/\r?\n/);
    let html = '';
    let inList = false;
    for (const line of lines) {
      const t = line.trim();
      const li = t.match(/^(?:[-*+]|\d+[.)])\s+(.*)$/);
      if (li) {
        if (!inList) { html += '<ul>'; inList = true; }
        html += `<li>${inline(li[1])}</li>`;
        continue;
      }
      if (inList) { html += '</ul>'; inList = false; }
      if (!t) continue;
      const h = t.match(/^#{1,6}\s+(.*)$/);
      html += h ? `<h4>${inline(h[1])}</h4>` : `<p>${inline(t)}</p>`;
    }
    if (inList) html += '</ul>';
    return html;
  }

  async function generateLLMAnalysis(selectedRecords, config) {
    const { isReported, c } = getHelpers();
    const summaryData = selectedRecords.map((r) => ({
      catalyst: r.catalyst,
      metal: r.metal || '未报告',
      category: r.category || '未注明',
      electrolyte: r.electrolyte || '未报告',
      phType: r.phType || '未注明',
      potential_V_vs_RHE: isReported(r.potential) ? r.potential : '未报告',
      FE_NH3_percent: isReported(r.fe) ? r.fe : '未报告',
      yieldRate: c.formatYieldText ? c.formatYieldText(r) : r.yieldRate,
      stability_h: isReported(r.stability) ? r.stability : '未报告',
      isPrecious: typeof r.isPrecious === 'boolean' ? r.isPrecious : '未报告',
      source: (r.source || '').trim() || '待补充',
      notes: r.notes || ''
    }));

    const content = await global.ENO3RR_EXTRACTOR.callChatCompletion(
      config,
      [
        {
          role: 'system',
          content:
            '你是电催化硝酸盐还原（eNO3RR）领域的严谨科研专家。请基于给定的实验数据输出中文对比分析报告（仅使用 <h4><p><ul><li><strong> 等简洁 HTML 标签，不要包含 markdown 代码块）。严格遵守：1. 仅有阴极工作电位时只能表述“工作电位更正/更负”，严禁直接推断“能耗最优”；2. 对标记为“未报告”或不同归一化基准的指标如实说明数据缺失，不得当作 0；3. 明确提示不同 pH、电解液浓度或产率基准对横向比较的影响；4. 给出可验证的后续实验建议。'
        },
        {
          role: 'user',
          content: `请对比分析以下 ${selectedRecords.length} 组 eNO3RR 实验数据：\n${JSON.stringify(summaryData, null, 2)}`
        }
      ],
      0.25
    );

    const cleaned = content.replace(/```(?:html)?/g, '').trim();
    if (!cleaned) throw new Error('模型返回内容为空，请稍后重试。');
    const html = /<\w+[^>]*>/.test(cleaned) ? sanitizeHtml(cleaned) : markdownToHtml(cleaned);
    return `<div class="ai-report-block"><p class="muted small">🤖 由 ${esc(config.model || 'LLM')} 生成，仅供参考，请结合原始文献核实。</p>${html}</div>`;
  }

  global.ENO3RR_ANALYZER = {
    buildAnalysisData,
    generateLocalAnalysis,
    generateLLMAnalysis,
    generateMarkdownReport,
    sanitizeHtml
  };
})(window);
