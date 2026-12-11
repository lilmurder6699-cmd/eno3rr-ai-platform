/**
 * AI 智能对比分析报告引擎
 * 支持本地专家规则推理（免 Key 即用）与真实大语言模型 API 深度分析
 */

(function (global) {
  function generateLocalAnalysis(selectedRecords) {
    if (!selectedRecords || selectedRecords.length < 2) {
      return '<p class="muted">请至少在实验数据库中勾选 <strong>2 个</strong> 催化剂加入对比篮，以生成多维性能与构效关系对比报告。</p>';
    }

    const bestFE = [...selectedRecords].sort((a, b) => b.fe - a.fe)[0];
    const bestYield = [...selectedRecords].sort((a, b) => b.yieldRate - a.yieldRate)[0];
    const bestPot = [...selectedRecords].sort((a, b) => b.potential - a.potential)[0];
    const bestStab = [...selectedRecords].sort((a, b) => b.stability - a.stability)[0];

    const phSet = new Set(selectedRecords.map((r) => r.phType));
    const hasPrecious = selectedRecords.some((r) => r.isPrecious);
    const hasNonPrecious = selectedRecords.some((r) => !r.isPrecious);
    const hasTandem = selectedRecords.some(
      (r) => r.metal.includes('-') || /串联|异质结|双原子/.test(r.category)
    );

    const insights = [];
    if (hasTandem) {
      insights.push(
        `<strong>串联/双位点协同机制显著：</strong>选中体系中包含双金属或异质结催化剂，通常遵循“接力催化”路径——由 Cu 等亲氧/亲硝酸根位点优先完成 $\\text{NO}_3^- \\to \\text{NO}_2^-$ 脱氧，再由邻近 Co/Ru/Pd 等位点提供活性 *H 促进 $\\text{NO}_2^- \\to \\text{NH}_3$ 深度加氢，从而同时降低过电位并抑制亚硝酸盐积累。`
      );
    }
    if (phSet.size > 1) {
      insights.push(
        `<strong>测试介质差异提醒：</strong>当前对比组横跨 <code>${[...phSet].join(' / ')}</code> 多种 pH 环境。需注意碱性介质（如 1.0 M KOH）因质子供应受限天然抑制析氢副反应（HER），往往更容易获得高 $\\text{FE}_{\\text{NH}_3}$；而中性/酸性体系更贴近实际含氮废水处理场景，横向比较时应结合工况折算。`
      );
    }
    if (hasPrecious && hasNonPrecious) {
      insights.push(
        `<strong>贵金属与非贵金属性价比权衡：</strong>贵金属体系（如 Ru/Pd）在低过电位区展现出极高本征活性，但成本受限；非贵金属 Cu/Co/Fe 基复合体系在优化界面工程后已逼近 95%+ 法拉第效率，更具规模化废水脱氮与绿氨合成潜力。`
      );
    }

    return `
      <div class="ai-report-block">
        <h4>1. 核心性能指标胜出榜单</h4>
        <ul class="report-list">
          <li><strong>最高法拉第效率 (FE)：</strong><span class="tag-highlight">${bestFE.catalyst}</span>（<strong>${bestFE.fe}%</strong> @ ${bestFE.potential} V vs. RHE）</li>
          <li><strong>最高氨产率：</strong><span class="tag-highlight">${bestYield.catalyst}</span>（<strong>${bestYield.yieldRate} ${bestYield.yieldUnit}</strong>）</li>
          <li><strong>最低过电位（能耗最优）：</strong><span class="tag-highlight">${bestPot.catalyst}</span>（仅需 <strong>${bestPot.potential} V vs. RHE</strong>）</li>
          <li><strong>最佳长效稳定性：</strong><span class="tag-highlight">${bestStab.catalyst}</span>（连续稳定运行 <strong>${bestStab.stability} h</strong>）</li>
        </ul>

        <h4>2. 构效关系与工况交叉洞察</h4>
        <ul class="report-list">
          ${insights.map((item) => `<li>${item.replace(/\$\\text\{NO\}_3\^-\s*\\to\s*\\text\{NO\}_2\^-\$/g, 'NO₃⁻ → NO₂⁻').replace(/\$\\text\{NO\}_2\^-\s*\\to\s*\\text\{NH\}_3\$/g, 'NO₂⁻ → NH₃').replace(/\$\\text\{FE\}_\{\\text\{NH\}_3\}\$/g, 'FE_NH3')}</li>`).join('')}
        </ul>

        <h4>3. 实验设计与优化建议</h4>
        <p>建议以 <strong>${bestFE.catalyst}</strong> 的活性位点设计为基准，在后续实验中重点关注：① 在低浓度硝酸盐（如 50–200 ppm NO₃⁻-N）实际废水工况下的传质与选择性保持率；② 通过原位拉曼（in-situ Raman）或差分电化学质谱（DEMS）追踪 *NO₂ 与 *NH₂OH 关键中间体，进一步验证决速步优化效果。</p>
      </div>
    `;
  }

  async function generateLLMAnalysis(selectedRecords, config) {
    const endpoint = config.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    const summaryData = selectedRecords.map((r) => ({
      catalyst: r.catalyst,
      metal: r.metal,
      category: r.category,
      electrolyte: r.electrolyte,
      phType: r.phType,
      potential_V_vs_RHE: r.potential,
      FE_NH3_percent: r.fe,
      yieldRate: `${r.yieldRate} ${r.yieldUnit}`,
      stability_h: r.stability,
      isPrecious: r.isPrecious,
      notes: r.notes
    }));

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({
        model: config.model || 'gpt-4o-mini',
        temperature: 0.3,
        messages: [
          {
            role: 'system',
            content:
              '你是电催化硝酸盐还原（eNO3RR）领域的资深科研专家。请基于给定的多组催化剂实验数据，输出一份条理清晰、专业严谨的中文对比分析报告（使用简洁 HTML 段落与列表 <h4><ul><li><strong> 标签，不要包含 markdown 代码块），涵盖：1. 核心指标综合评价；2. 构效关系与催化机理对比；3. 实验条件公平性提醒；4. 下一步催化剂改性建议。'
          },
          {
            role: 'user',
            content: `请对比分析以下 ${selectedRecords.length} 组 eNO3RR 实验数据：\n${JSON.stringify(summaryData, null, 2)}`
          }
        ]
      })
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`LLM 分析请求失败 (${resp.status}): ${errText.slice(0, 150)}`);
    }

    const data = await resp.json();
    const content = data.choices?.[0]?.message?.content || '';
    return `<div class="ai-report-block">${content.replace(/```html|```/g, '')}</div>`;
  }

  global.ENO3RR_ANALYZER = {
    generateLocalAnalysis,
    generateLLMAnalysis
  };
})(window);
