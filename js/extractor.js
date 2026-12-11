/**
 * AI 文献数据提取引擎
 * 支持两种模式：
 * 1. 本地智能 NLP 规则提取引擎（无需 API Key，开箱即用，支持中英文文献与溯源高亮）
 * 2. 真实大语言模型 API 提取模式（兼容 OpenAI / DeepSeek / Qwen / 智谱等标准 Chat Completions 接口）
 */

(function (global) {
  const PRECIOUS_METALS = ['Ru', 'Pd', 'Pt', 'Rh', 'Ir', 'Au', 'Ag'];
  const METAL_PATTERNS = [
    { key: 'Cu-Ru', regex: /\b(Ru[-/\s]?Cu|Cu[-/\s]?Ru|Ru-doped\s+Cu)/i },
    { key: 'Cu-Co', regex: /\b(Co[-/\s]?Cu|Cu[-/\s]?Co|Cu\/Co)/i },
    { key: 'Cu-Fe', regex: /\b(Fe[-/\s]?Cu|Cu[-/\s]?Fe)/i },
    { key: 'Cu-Ni', regex: /\b(Ni[-/\s]?Cu|Cu[-/\s]?Ni)/i },
    { key: 'Cu-Pd', regex: /\b(Pd[-/\s]?Cu|Cu[-/\s]?Pd)/i },
    { key: 'Cu-Bi', regex: /\b(Bi[-/\s]?Cu|Cu[-/\s]?Bi)/i },
    { key: 'Cu-Sn', regex: /\b(Sn[-/\s]?Cu|Cu[-/\s]?Sn|Cu\d+Sn)/i },
    { key: 'Fe-Mo', regex: /\b(Fe[-/\s]?Mo|Mo[-/\s]?Fe)/i },
    { key: 'Ru', regex: /\bRu\b|RuO|Ru-/ },
    { key: 'Pd', regex: /\bPd\b|Pd-/ },
    { key: 'Cu', regex: /\bCu\b|Cu2O|CuO|Cu-/ },
    { key: 'Co', regex: /\bCo\b|Co3O4|CoP|Co\(OH\)2|Co-/ },
    { key: 'Fe', regex: /\bFe\b|Fe2O3|Fe3O4|Fe-/ },
    { key: 'Ni', regex: /\bNi\b|Ni2P|NiO|Ni-/ },
    { key: 'Ti', regex: /\bTi\b|TiO2|Ti-/ },
    { key: 'Mo', regex: /\bMo\b|MoS2|Mo-/ }
  ];

  /**
   * 检测类别
   */
  function detectCategory(text) {
    if (/single[- ]atom|SAC|单原子/i.test(text)) return '单原子催化剂 (SAC)';
    if (/diatomic|dual[- ]atom|DAC|双原子/i.test(text)) return '双原子催化剂 (DAC)';
    if (/tandem|串联/i.test(text)) return '串联双金属 (Tandem)';
    if (/alloy|合金/i.test(text)) return '合金催化剂 (Alloy)';
    if (/heterostructure|heterojunction|异质结/i.test(text)) return '异质结/串联 (Tandem)';
    if (/nanocluster|团簇/i.test(text)) return '贵金属纳米团簇';
    if (/phosphide|CoP|Ni2P|磷化/i.test(text)) return '过渡金属磷化物';
    if (/vacancy|vacancies|氧空位/i.test(text)) return '缺陷氧化物 (Oxide)';
    if (/nanosheet|纳米片/i.test(text)) return '二维纳米片催化剂';
    if (/nanocube|纳米立方/i.test(text)) return '晶面调控纳米结构';
    return '纳米复合催化剂';
  }

  /**
   * 检测电解液酸碱性
   */
  function detectPhType(electrolyte, fullText) {
    const combined = `${electrolyte} ${fullText}`;
    if (/KOH|NaOH|碱性|alkaline/i.test(combined)) return '碱性 (Alkaline)';
    if (/H2SO4|HClO4|HNO3|酸性|acidic/i.test(combined)) return '酸性 (Acidic)';
    if (/Na2SO4|K2SO4|PBS|中性|neutral/i.test(combined)) return '中性 (Neutral)';
    return '中性 (Neutral)';
  }

  /**
   * 本地智能 NLP 规则引擎提取
   */
  function extractLocally(rawText, sourceHint = '') {
    const text = (rawText || '').trim();
    const highlights = [];

    // 1. 催化剂名称提取
    let catalyst = 'Unknown Catalyst';
    const catPatterns = [
      /(?:tandem|catalyst|nanosheet|nanocubes?|nanowires?|alloy)\s+([A-Za-z0-9()/\-_]+(?:\s+[A-Za-z0-9()/\-_]+){0,2})/i,
      /（([A-Za-z0-9()/\-_\s]{3,28})）/,
      /\(([A-Za-z0-9()/\-_]{3,24}(?:\s+(?:NCs|NWs|SAC|DAC|Alloy))?)\)/,
      /(?:report\s+a|prepared|synthesized|of)\s+(?:tandem\s+)?([A-Za-z0-9()/\-_]+(?:\s+(?:nanosheets?|nanocubes?|nanowires?|catalyst|alloy|DAC|SAC))?)/i,
      /制备了[^，。]*?([A-Za-z0-9()/\-_]+(?:\s*[A-Za-z0-9()/\-_]+)?)/
    ];
    for (const p of catPatterns) {
      const m = text.match(p);
      if (m && m[1] && !/^(eNO3RR|FE|RHE|NH3|DFT|HER)$/i.test(m[1].trim())) {
        catalyst = m[1].trim().replace(/[,.]$/, '');
        highlights.push({ field: '催化剂名称', match: m[1].trim() });
        break;
      }
    }

    // 2. 活性金属识别
    let metal = 'Other';
    for (const mp of METAL_PATTERNS) {
      if (mp.regex.test(text)) {
        metal = mp.key;
        break;
      }
    }
    const isPrecious = PRECIOUS_METALS.some((pm) => metal.includes(pm));

    // 3. 电解液提取
    let electrolyte = '0.1 M KOH + 0.1 M KNO3';
    const elecPatterns = [
      /(\d+(?:\.\d+)?\s*M\s*(?:KOH|NaOH|Na2SO4|K2SO4|H2SO4|HClO4|PBS)\s*(?:\+|and|with)\s*\d+(?:\.\d+)?\s*(?:M|mM|ppm)\s*(?:KNO3|NaNO3|NO3-N|NO3-))/i,
      /(\d+(?:\.\d+)?\s*M\s*(?:KOH|NaOH|Na2SO4|K2SO4|H2SO4))/i
    ];
    for (const p of elecPatterns) {
      const m = text.match(p);
      if (m && m[1]) {
        electrolyte = m[1].replace(/\s+and\s+/i, ' + ').trim();
        highlights.push({ field: '电解液体系', match: m[1].trim() });
        break;
      }
    }

    // 4. 工作电位提取 (V vs. RHE)
    let potential = -0.40;
    const potMatch = text.match(/(-?\d+(?:\.\d+)?)\s*V\s*(?:vs\.?\s*RHE)/i);
    if (potMatch) {
      potential = parseFloat(potMatch[1]);
      if (potential > 0) potential = -potential;
      highlights.push({ field: '工作电位', match: potMatch[0] });
    }

    // 5. 法拉第效率 FE (%)
    let fe = 90.0;
    const fePatterns = [
      /(?:Faradaic\s+efficiency(?:\s*\(FE\))?|FE(?:\s*of\s*NH3)?|法拉第效率)[^0-9]{0,25}(\d{2,3}(?:\.\d+)?)\s*%/i,
      /(\d{2,3}(?:\.\d+)?)\s*%\s*(?:的)?(?:氨|NH3)?(?:法拉第效率|Faradaic\s+efficiency|FE)/i
    ];
    for (const p of fePatterns) {
      const m = text.match(p);
      if (m && m[1]) {
        fe = Math.min(100, parseFloat(m[1]));
        highlights.push({ field: '法拉第效率 FE', match: m[0] });
        break;
      }
    }

    // 6. 氨产率提取
    let yieldRate = 10.0;
    let yieldUnit = 'mg h⁻¹ cm⁻²';
    const yieldPatterns = [
      /(?:yield\s+rate|氨产率|产率)[^0-9]{0,20}(\d+(?:\.\d+)?)\s*(mg\s*h(?:-1|⁻¹)\s*cm(?:-2|⁻²)|mmol\s*h(?:-1|⁻¹)\s*g(?:-1|⁻¹)|μmol\s*h(?:-1|⁻¹)\s*cm(?:-2|⁻²))/i,
      /(\d+(?:\.\d+)?)\s*(mg\s*h(?:-1|⁻¹)\s*cm(?:-2|⁻²))/i
    ];
    for (const p of yieldPatterns) {
      const m = text.match(p);
      if (m && m[1]) {
        yieldRate = parseFloat(m[1]);
        yieldUnit = (m[2] || 'mg h⁻¹ cm⁻²').replace(/h-1/g, 'h⁻¹').replace(/cm-2/g, 'cm⁻²');
        highlights.push({ field: '氨产率', match: m[0] });
        break;
      }
    }

    // 7. 循环稳定性 (h)
    let stability = 24;
    const stabPatterns = [
      /(?:over|for|连续电解|稳定性|durability|stability)[^0-9]{0,25}(\d+(?:\.\d+)?)\s*(?:h|hours?|小时)/i,
      /(\d+(?:\.\d+)?)\s*(?:h|hours?|小时)\s*(?:的)?(?:优异|稳定|连续|continuous|of)/i
    ];
    for (const p of stabPatterns) {
      const m = text.match(p);
      if (m && m[1]) {
        stability = parseFloat(m[1]);
        highlights.push({ field: '运行稳定性', match: m[0] });
        break;
      }
    }

    // 8. 年份提取
    const yearMatch = (sourceHint + ' ' + text).match(/\b(201\d|202\d)\b/);
    const year = yearMatch ? parseInt(yearMatch[1], 10) : 2025;

    // 计算提取置信度
    const matchedFields = highlights.length;
    const confidence = Math.min(98, Math.max(58, 52 + matchedFields * 8));

    return {
      mode: 'local-nlp',
      confidence,
      highlights,
      record: {
        id: 'cat-' + Date.now(),
        catalyst,
        metal,
        category: detectCategory(text),
        electrolyte,
        phType: detectPhType(electrolyte, text),
        potential,
        fe,
        yieldRate,
        yieldUnit,
        stability,
        isPrecious,
        year,
        source: sourceHint || 'AI 提取文献',
        notes: text.slice(0, 110) + (text.length > 110 ? '...' : '')
      }
    };
  }

  /**
   * 真实大语言模型 API 提取 (OpenAI Compatible)
   */
  async function extractWithLLM(rawText, config, sourceHint = '') {
    const endpoint = config.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    const systemPrompt = `你是电化学与催化材料领域的数据提取专家。请从用户提供的电催化硝酸盐还原（eNO3RR）文献片段中，准确提取以下 JSON 字段，只返回纯 JSON 对象，不要包含 markdown 代码块标记：
{
  "catalyst": "催化剂名称(简短规范)",
  "metal": "主要活性金属符号，如 Cu, Co, Fe, Ru, Cu-Co, Cu-Ru, Fe-Mo 等",
  "category": "催化剂类型，如 单原子催化剂 (SAC) / 串联双金属 (Tandem) / 合金催化剂 (Alloy) / 异质结/串联 (Tandem) / 双原子催化剂 (DAC)",
  "electrolyte": "电解液组成，如 1.0 M KOH + 0.1 M KNO3",
  "phType": "碱性 (Alkaline) 或 中性 (Neutral) 或 酸性 (Acidic)",
  "potential": -0.35,
  "fe": 96.5,
  "yieldRate": 18.2,
  "yieldUnit": "mg h⁻¹ cm⁻²",
  "stability": 60,
  "isPrecious": false,
  "year": 2024,
  "notes": "一句话机理或亮点总结(中文)"
}`;

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({
        model: config.model || 'gpt-4o-mini',
        temperature: 0.1,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: rawText }
        ]
      })
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`LLM API 请求失败 (${resp.status}): ${errText.slice(0, 160)}`);
    }

    const data = await resp.json();
    const content = data.choices?.[0]?.message?.content || '';
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('模型未返回有效的 JSON 结构，请检查模型配置。');
    }

    const parsed = JSON.parse(jsonMatch[0]);
    const localPreview = extractLocally(rawText, sourceHint);

    return {
      mode: 'llm-api',
      confidence: 96,
      highlights: localPreview.highlights,
      record: {
        id: 'cat-' + Date.now(),
        catalyst: parsed.catalyst || localPreview.record.catalyst,
        metal: parsed.metal || localPreview.record.metal,
        category: parsed.category || localPreview.record.category,
        electrolyte: parsed.electrolyte || localPreview.record.electrolyte,
        phType: parsed.phType || localPreview.record.phType,
        potential: Number(parsed.potential ?? localPreview.record.potential),
        fe: Number(parsed.fe ?? localPreview.record.fe),
        yieldRate: Number(parsed.yieldRate ?? localPreview.record.yieldRate),
        yieldUnit: parsed.yieldUnit || 'mg h⁻¹ cm⁻²',
        stability: Number(parsed.stability ?? localPreview.record.stability),
        isPrecious: Boolean(parsed.isPrecious),
        year: Number(parsed.year || 2025),
        source: sourceHint || `LLM 提取 (${config.model})`,
        notes: parsed.notes || localPreview.record.notes
      }
    };
  }

  /**
   * 对原文进行高亮标注，直观展示 AI 提取依据
   */
  function highlightSourceText(rawText, highlights) {
    let html = rawText
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    const seen = new Set();
    for (const item of highlights || []) {
      const token = item.match;
      if (!token || seen.has(token)) continue;
      seen.add(token);
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      html = html.replace(
        new RegExp(escaped, 'g'),
        `<mark class="extract-mark" title="${item.field}">${token}</mark>`
      );
    }
    return html;
  }

  global.ENO3RR_EXTRACTOR = {
    extractLocally,
    extractWithLLM,
    highlightSourceText
  };
})(window);
