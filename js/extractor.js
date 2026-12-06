/**
 * AI 文献数据提取与多基准产率换算引擎
 * 1. 按句子/子句作用域识别实验条件，杜绝跨催化剂、跨电位拼接数据；检测到多组候选实验时完整列出供用户选择
 * 2. 统一自动提取、手动换算与导入校验的氨产率折算逻辑，保留有效数字（不作固定小数位截断），区分实测 0 与未报告 (null)
 * 3. 为电位、法拉第效率、氨产率、稳定性、电解液等保存可回查的原句证据与页码定位
 */

(function (global) {
  const STD_UNIT = 'mg h⁻¹ cm⁻²';
  const M_NH3 = 17.031; // g/mol
  const LLM_TIMEOUT_MS = 60000;

  const PRECIOUS_METALS = ['Ru', 'Pd', 'Pt', 'Rh', 'Ir', 'Au', 'Ag'];
  const METAL_PATTERNS = [
    { key: 'Cu-Ru', regex: /\b(Ru[-/\s]?Cu|Cu[-/\s]?Ru|Ru-doped\s+Cu)/i },
    { key: 'Cu-Co', regex: /\b(Co[-/\s]?Cu|Cu[-/\s]?Co|Cu\/Co)/i },
    { key: 'Cu-Fe', regex: /\b(Fe[-/\s]?Cu|Cu[-/\s]?Fe)/i },
    { key: 'Cu-Ni', regex: /\b(Ni[-/\s]?Cu|Cu[-/\s]?Ni|Cu\d+Ni\d+)/i },
    { key: 'Cu-Pd', regex: /\b(Pd[-/\s]?Cu|Cu[-/\s]?Pd)/i },
    { key: 'Cu-Bi', regex: /\b(Bi[-/\s]?Cu|Cu[-/\s]?Bi)/i },
    { key: 'Cu-Sn', regex: /\b(Sn[-/\s]?Cu|Cu[-/\s]?Sn|Cu\d+Sn)/i },
    { key: 'Cu-Zn', regex: /\b(ZnO?[-/\s]?Cu|Cu[-/\s]?ZnO?)/i },
    { key: 'Cu-Ag', regex: /\b(Ag[-/\s]?Cu|Cu[-/\s]?Ag)/i },
    { key: 'Fe-Mo', regex: /\b(Fe[-/\s]?Mo|Mo[-/\s]?Fe)/i },
    { key: 'Fe-Ni', regex: /\b(Fe[-/\s]?Ni|Ni[-/\s]?Fe)/i },
    { key: 'Co-Fe', regex: /\b(Co[-/\s]?Fe|Fe[-/\s]?Co)/i },
    { key: 'Ru', regex: /\bRu\b|RuO|Ru\d|Ru[-/]/ },
    { key: 'Pd', regex: /\bPd\b|Pd\d|Pd[-/]/ },
    { key: 'Pt', regex: /\bPt\b|Pt\d|Pt[-/]/ },
    { key: 'Ag', regex: /\bAg\b|Ag\d|Ag[-/]/ },
    { key: 'Cu', regex: /\bCu\b|Cu2O|CuO|CuCl|Cu\d|Cu[-/]/ },
    { key: 'Co', regex: /\bCo\b|Co3O4|CoP|Co\(OH\)2|Co\d|Co[-/]/ },
    { key: 'Fe', regex: /\bFe\b|Fe2O3|Fe3O4|Fe\d|Fe[-/]/ },
    { key: 'Ni', regex: /\bNi\b|Ni2P|NiO|Ni\d|Ni[-/]/ },
    { key: 'Ti', regex: /\bTi\b|TiO2|Ti\d|Ti[-/]/ },
    { key: 'Bi', regex: /\bBi\b|Bi2O3|Bi\d|Bi[-/]/ },
    { key: 'Zn', regex: /\bZn\b|ZnO|Zn[-/]/ },
    { key: 'Sn', regex: /\bSn\b|SnO2|Sn[-/]/ },
    { key: 'Mo', regex: /\bMo\b|MoS2|Mo2C|Mo[-/]/ }
  ];

  // 氨产率单位正则：兼容面积基准与催化剂质量基准
  const MASS_OR_MOL = '(?:mg|μg|µg|ug|ng|g|mmol|μmol|µmol|umol)(?:\\s*NH[3₃])?';
  const PER_HOUR = 'h(?:-1|⁻¹|−1)';
  const PER_BASIS = '(?:cm(?:-2|⁻²|−2)|mg(?:_?cat\\.?|cat)?(?:-1|⁻¹|−1)|g(?:_?cat\\.?|cat)?(?:-1|⁻¹|−1))';
  const UNIT_RE = `(${MASS_OR_MOL}\\s*(?:${PER_HOUR}\\s*${PER_BASIS}|${PER_BASIS}\\s*${PER_HOUR}))`;

  /**
   * 判断数值是否为已报告的有效数字（严格区分 0 与 null/""）
   */
  function isReportedNumber(v) {
    if (v === null || v === undefined || v === '') return false;
    if (typeof v === 'boolean') return false;
    const n = Number(v);
    return Number.isFinite(n);
  }

  /**
   * 仅用于消除 IEEE-754 二进制浮点尾数噪声（保留 12 位有效数字，绝不截断微量值如 0.0001 或 0.17031）
   */
  function cleanFloat(n) {
    if (!Number.isFinite(n)) return null;
    if (n === 0) return 0;
    return Number(n.toPrecision(12));
  }

  /**
   * 界面数值展示格式化（不改变底层存储精度，仅友好展示）
   */
  function formatNumber(n) {
    if (!isReportedNumber(n)) return '未报告';
    const num = Number(n);
    if (num === 0) return '0';
    const abs = Math.abs(num);
    if (abs < 1e-6 || abs >= 1e7) return num.toExponential(4).replace(/\.?0+e/, 'e');
    return String(Number(num.toPrecision(10)));
  }

  /**
   * 规范化产率单位书写（用于保存原单位与展示）
   */
  function prettifyYieldUnit(unitRaw) {
    const s = String(unitRaw || '').trim();
    if (!s) return '';
    return s
      .replace(/µ/g, 'μ')
      .replace(/\bug\b/gi, 'μg')
      .replace(/\bumol\b/gi, 'μmol')
      .replace(/NH3/gi, 'NH₃')
      .replace(/\s+/g, ' ')
      .replace(/−1|-1/g, '⁻¹')
      .replace(/−2|-2/g, '⁻²')
      .replace(/\bmgcat\b/gi, 'mg_cat')
      .replace(/\bgcat\b/gi, 'g_cat');
  }

  /**
   * 统一氨产率换算函数（自动提取、手动换算器、CSV/JSON 导入校验共用）
   * - 保留原值 rawValue、原单位 rawUnit 与标准化结果 value (mg h⁻¹ cm⁻²)
   * - 取消 toFixed(3) 截断：0.1 μg h⁻¹ cm⁻² -> 0.0001；0.01 mmol h⁻¹ cm⁻² -> 0.17031；0 -> 0；未写 -> null
   * - 质量归一化单位缺少负载量时：value 返回 null，unit 保留原单位，绝不强行冒充面积归一化产率
   */
  function normalizeYield(rawValue, unitRaw, loadingMgCm2 = null) {
    if (!isReportedNumber(rawValue)) {
      return {
        value: null,
        unit: prettifyYieldUnit(unitRaw) || STD_UNIT,
        rawValue: null,
        rawUnit: prettifyYieldUnit(unitRaw) || '',
        basis: 'unreported',
        validUnit: !unitRaw || String(unitRaw).trim() === '',
        note: null
      };
    }

    const numVal = Number(rawValue);
    const unitStr = String(unitRaw || STD_UNIT).trim();
    const pretty = prettifyYieldUnit(unitStr);

    const compact = unitStr
      .replace(/NH[3₃]/gi, '')
      .replace(/_?cat\.?/gi, 'cat')
      .replace(/\s+/g, '')
      .replace(/µ/g, 'μ')
      .replace(/^ug/i, 'μg')
      .replace(/^umol/i, 'μmol')
      .replace(/⁻¹|−1/g, '-1')
      .replace(/⁻²|−2/g, '-2')
      .toLowerCase();

    const amountMatch = compact.match(/^(mg|μg|ng|g|mmol|μmol)/);
    if (!amountMatch) {
      return {
        value: null,
        unit: pretty || unitStr,
        rawValue: numVal,
        rawUnit: pretty || unitStr,
        basis: 'invalid',
        validUnit: false,
        note: `氨产率单位「${unitStr}」无法识别，请核对单位格式（如 mg h⁻¹ cm⁻²、mmol h⁻¹ cm⁻²、mg h⁻¹ mg_cat⁻¹）。`
      };
    }

    const amtUnit = amountMatch[1];
    const rest = compact.slice(amtUnit.length);
    const isAreaBasis = /^(h-1cm-2|cm-2h-1)$/.test(rest);
    const isMgCatBasis = /^(h-1mgcat-1|mgcat-1h-1|h-1mg-1|mg-1h-1)$/.test(rest);
    const isGCatBasis = /^(h-1gcat-1|gcat-1h-1|h-1g-1|g-1h-1)$/.test(rest);

    if (!isAreaBasis && !isMgCatBasis && !isGCatBasis) {
      return {
        value: null,
        unit: pretty || unitStr,
        rawValue: numVal,
        rawUnit: pretty || unitStr,
        basis: 'invalid',
        validUnit: false,
        note: `氨产率单位「${unitStr}」缺少有效时间/归一化基准（h⁻¹ cm⁻² 或 h⁻¹ mg_cat⁻¹）。`
      };
    }

    let mgPerHour = numVal;
    if (amtUnit === 'g') mgPerHour = numVal * 1000;
    else if (amtUnit === 'μg') mgPerHour = numVal / 1000;
    else if (amtUnit === 'ng') mgPerHour = numVal / 1e6;
    else if (amtUnit === 'mmol') mgPerHour = numVal * M_NH3;
    else if (amtUnit === 'μmol') mgPerHour = (numVal * M_NH3) / 1000;

    if (isAreaBasis) {
      const exact = cleanFloat(mgPerHour);
      const isAlreadyStd = amtUnit === 'mg' && /^h-1cm-2$/.test(rest) && !/nh/i.test(unitStr);
      return {
        value: exact,
        unit: STD_UNIT,
        rawValue: numVal,
        rawUnit: isAlreadyStd ? STD_UNIT : pretty,
        basis: 'area',
        validUnit: true,
        note: isAlreadyStd
          ? null
          : `原文产率 ${formatNumber(numVal)} ${pretty} 已按 M(NH₃) = 17.031 g/mol 精确折算为 ${formatNumber(exact)} ${STD_UNIT}。`
      };
    }

    // 质量归一化产率
    const hasLoading = isReportedNumber(loadingMgCm2) && Number(loadingMgCm2) > 0;
    if (hasLoading) {
      const loading = Number(loadingMgCm2);
      const factor = isMgCatBasis ? loading : loading / 1000;
      const exact = cleanFloat(mgPerHour * factor);
      return {
        value: exact,
        unit: STD_UNIT,
        rawValue: numVal,
        rawUnit: pretty,
        loadingMgCm2: loading,
        basis: 'mass-converted',
        validUnit: true,
        note: `原文质量归一化产率 ${formatNumber(numVal)} ${pretty} 已结合电极负载量（${formatNumber(loading)} mg cm⁻²）折算为 ${formatNumber(exact)} ${STD_UNIT}。`
      };
    }

    return {
      value: null,
      unit: pretty,
      rawValue: numVal,
      rawUnit: pretty,
      basis: 'mass-unconverted',
      validUnit: true,
      note: `原文氨产率为质量归一化单位（${formatNumber(numVal)} ${pretty}），缺少催化剂负载量（mg cm⁻²），已保留原值与原单位，请补充负载量后再换算为面积产率。`
    };
  }

  function detectCategory(text) {
    if (/single[- ]atom|\bSACs?\b|单原子/i.test(text)) return '单原子催化剂 (SAC)';
    if (/diatomic|dual[- ]atom|\bDACs?\b|双原子/i.test(text)) return '双原子催化剂 (DAC)';
    if (/tandem|串联/i.test(text)) return '串联双金属 (Tandem)';
    if (/heterostructure|heterojunction|异质结|core[- ]shell|核壳/i.test(text)) return '异质结/串联 (Tandem)';
    if (/alloy|合金/i.test(text)) return '合金催化剂 (Alloy)';
    if (/nanocluster|团簇/i.test(text)) return '贵金属纳米团簇';
    if (/phosphide|CoP|Ni2P|磷化/i.test(text)) return '过渡金属磷化物';
    if (/vacancy|vacancies|氧空位/i.test(text)) return '缺陷氧化物 (Oxide)';
    if (/porous|多孔/i.test(text)) return '纳米多孔金属';
    if (/nanosheet|纳米片/i.test(text)) return '二维纳米片催化剂';
    if (/nanocube|纳米立方|facet|晶面/i.test(text)) return '晶面调控纳米结构';
    return '';
  }

  function detectPhType(electrolyte, clauseText) {
    for (const source of [electrolyte, clauseText]) {
      if (!source) continue;
      if (/KOH|NaOH|碱性|alkaline/i.test(source)) return '碱性 (Alkaline)';
      if (/H2SO4|HClO4|HNO3|\bHCl\b|酸性|acidic/i.test(source)) return '酸性 (Acidic)';
      if (/Na2SO4|K2SO4|PBS|KHCO3|中性|neutral/i.test(source)) return '中性 (Neutral)';
    }
    return '未注明';
  }

  function detectMetal(catalystName, fallbackText) {
    for (const src of [catalystName, fallbackText]) {
      if (!src) continue;
      for (const mp of METAL_PATTERNS) {
        if (mp.regex.test(src)) return mp.key;
      }
    }
    return '';
  }

  /**
   * 严格校验候选字符串是否为合法催化剂名称（彻底拦截纯数字 "12"、动词短语 "was tested at"、电解液盐等）
   */
  const ELECTROLYTE_OR_REAGENT_RE =
    /^(?:KOH|NaOH|LiOH|KNO3|NaNO3|NH4NO3|KNO2|NaNO2|K2SO4|Na2SO4|H2SO4|HClO4|HCl|HNO3|PBS|KHCO3|NH3|NH4\+|NO3-?|NO2-?|N2|H2|O2|H2O|RHE|SHE|SCE|Ag\/AgCl|HER|OER|eNO3RR|NO3RR|FE|FENH3|DFT|FTIR|Raman|DEMS|XAFS|XPS|XRD|TEM|SEM)$/i;

  const INVALID_CATALYST_WORDS_RE =
    /\b(?:was|were|is|are|been|tested|evaluated|measured|operated|achieved|achieves|delivered|delivers|gave|showed|shows|exhibited|exhibits|reached|reaches|demonstrated|performed|conducted|containing|electrolyte|potential|efficiency|yield|faradaic|electrolysis|chronoamperometry)\b/i;

  const ELEMENT_OR_MAT_RE =
    /(?:\b(?:Cu|Fe|Co|Ni|Ru|Pd|Pt|Ag|Au|Rh|Ir|Ti|Zn|Sn|Bi|Mo|W|Mn|Cr|V|In|Sb|Ce|La|Zr|Nb|Ga|Al|B|C|N|P|S)(?:[0-9A-Za-z()/\-_]*)|Cu2O|CuO|TiO2|Co3O4|Fe2O3|Fe3O4|CoP|Ni2P|SAC|DAC|MOF|COF|MXene|LDH|graphene|CNT)/;

  function cleanCatalystCandidate(raw) {
    if (!raw) return '';
    let s = String(raw)
      .trim()
      .replace(/^[（("'`]+|[）)"'`.,;:，。；：]+$/g, '')
      .replace(/^(?:the|a|an|this|our|prepared|synthesized|as-prepared|obtained|designed)\s+/i, '')
      .replace(/\s+(?:catalyst\s+was|was|were|at|in|on|with|for|under|toward|towards)$/i, '')
      .trim();
    return s;
  }

  function isValidCatalystName(raw) {
    const s = cleanCatalystCandidate(raw);
    if (!s || s.length < 2 || s.length > 58) return false;
    // 拦截纯数字、带单位数值、电位、百分比
    if (/^[-+−–]?\d+(?:\.\d+)?(?:\s*(?:%|V|h|mg|mmol|μg|μmol|M|mM|ppm|cm|g))?$/i.test(s)) return false;
    if (/^\d+\s+/.test(s)) return false;
    if (ELECTROLYTE_OR_REAGENT_RE.test(s)) return false;
    if (INVALID_CATALYST_WORDS_RE.test(s)) return false;
    // 剔除电解液化学式后仍需包含有效催化元素或材料标识
    const strippedSalts = s.replace(/\b(?:KOH|NaOH|KNO3|NaNO3|K2SO4|Na2SO4|H2SO4|HClO4|PBS|RHE|NH3|NO3)\b/gi, '').trim();
    if (!strippedSalts) return false;
    return ELEMENT_OR_MAT_RE.test(strippedSalts);
  }

  /**
   * 从单个句子/子句中提取催化剂名称
   */
  function extractCatalystFromClause(clause) {
    const patterns = [
      // 1. 括号内标准缩写，如 (Ru-Cu2O NCs), （Fe-Mo DAC/NC）, (Cu/ZnO NSs), （Cu3Sn Alloy）
      /[（(]([A-Za-z][A-Za-z0-9/()\-_]*(?:\s+[A-Za-z0-9/()\-_]+){0,2})[)）]/g,
      // 2. 主语位置直接跟实验动作动词，如 "Cu-A gave...", "Ru-Cu2O NCs delivered...", "Cu/Co(OH)2 catalyst achieves..."
      /(?:^|[,;，；]\s*|\b(?:while|whereas|and)\s+)(?:the\s+)?([A-Z][A-Za-z0-9()/\-_]*(?:\s+(?:heterostructure|tandem|bimetallic|single-atom|porous)?\s*(?:nanosheets?|nanocubes?|nanowires?|nanoclusters?|nanoparticles?|catalyst|alloy|electrode|SAC|DAC|NSs|NCs|NWs))?)\s+(?:gave|achiev(?:ed|es)|deliver(?:ed|s)|show(?:ed|s)|exhibit(?:ed|s)|reach(?:ed|es)|demonstrat(?:ed|es)|obtain(?:ed|s)|afford(?:ed|s)|was\s+(?:tested|evaluated|measured)|were\s+(?:tested|evaluated|measured))/g,
      // 3. 修饰型短语，如 "report a tandem Cu/Co(OH)2 nanosheet catalyst", "performance of Ru-doped Cu2O nanocubes"
      /(?:report\s+(?:a|an)\s+|prepared\s+(?:a|an)?\s*|synthesized\s+(?:a|an)?\s*|performance\s+of\s+|dual-site\s+|tandem\s+)((?:tandem\s+|Ru-doped\s+|Fe-doped\s+|Co-doped\s+)?[A-Z][A-Za-z0-9()/\-_]+(?:\s+(?:heterostructure|nanosheets?|nanocubes?|nanowires?|nanoclusters?|catalyst|alloy|SAC|DAC)){0,3})/gi,
      // 4. 中文句式，如 "制备了...Fe-Mo 双原子催化剂", "测试了 Cu-Sn 纳米合金催化剂"
      /(?:制备了|设计了|构建了|合成了|测试了|研究了)[^，。；]{0,16}?([A-Z][A-Za-z0-9()/\-_]*(?:\s*(?:双原子|单原子|串联|纳米片|纳米合金|合金|异质结|催化剂|电极|NCs|NSs|SAC|DAC|Alloy)){0,2})/g,
      // 5. 介词引导，如 "for Cu-B," / "over Cu-A at"
      /\b(?:over|using)\s+(?:the\s+)?([A-Z][A-Za-z0-9()/\-_]{1,28})\b/g
    ];

    for (const pat of patterns) {
      let m;
      while ((m = pat.exec(clause)) !== null) {
        const cleaned = cleanCatalystCandidate(m[1]);
        if (isValidCatalystName(cleaned)) {
          return { value: cleaned, match: m[1].trim() };
        }
      }
    }
    return null;
  }

  /**
   * 保护常见缩写词后切分句子，同时保留 [PDF 第 X 页] 页码上下文
   */
  function splitIntoSentencesWithPage(rawText) {
    const lines = String(rawText || '').split(/\r?\n/);
    let currentPage = '';
    const sentences = [];

    const protect = (s) =>
      s
        .replace(/\b(vs|v|Fig|Figs|Eq|Eqs|Tab|Ref|Refs|ca|wt|at|No|p|pp)\./gi, '$1\u0000')
        .replace(/\bet\s+al\./gi, 'et al\u0000')
        .replace(/\bi\.e\./gi, 'i\u0000e\u0000')
        .replace(/\be\.g\./gi, 'e\u0000g\u0000')
        .replace(/\b(J|Nat|Adv|Angew|Chem|Commun|Mater|Funct|Soc|Am|Int|Ed|Catal|Appl|Environ|Sci|Sustain|Eng|Nano|ACS|RSC)\./g, '$1\u0000');

    const restore = (s) => s.replace(/\u0000/g, '.');

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const pageTag = line.match(/^\[PDF\s*第\s*(\d+)\s*页\]$/i);
      if (pageTag) {
        currentPage = `PDF 第 ${pageTag[1]} 页`;
        continue;
      }
      const protectedLine = protect(line);
      const parts = protectedLine
        .split(/(?<=[.!?。！？])\s+|(?<=[。！？])/)
        .map((p) => restore(p).trim())
        .filter(Boolean);

      for (const part of parts) {
        sentences.push({ sentence: part, location: currentPage });
      }
    }
    return sentences;
  }

  /**
   * 若单句内同时出现多个电位或多个分句对比（如 "; while ... at -0.5 V"），进一步按子句边界拆分，保留原句引用
   */
  function splitSentenceIntoClauses(sentenceObj) {
    const s = sentenceObj.sentence;
    const potGlobal = /[-−–]?\d+(?:\.\d+)?\s*V\s*\(?\s*(?:vs\.?|versus)\s*RHE\s*\)?/gi;
    const potMatches = [...s.matchAll(potGlobal)];

    // 含分号或明显对比连词且多于一个电位，或分号分隔独立实验句
    if (potMatches.length >= 2) {
      const subParts = s
        .split(/(?:;\s*|[，,]\s*(?:while|whereas|and\s+(?=(?:at\s+[-−–]?\d|[A-Z][A-Za-z0-9/-]*\s+(?:gave|achieved|delivered|showed|reached))))\s*|；\s*|[，,]\s*而(?=在|[A-Za-z]))/i)
        .map((x) => x.trim())
        .filter(Boolean);
      if (subParts.length >= 2) {
        return subParts.map((clause) => ({
          clause,
          fullSentence: s,
          location: sentenceObj.location
        }));
      }
    }

    if (/[;；]/.test(s)) {
      const semiParts = s.split(/[;；]\s*/).map((x) => x.trim()).filter(Boolean);
      if (semiParts.length >= 2 && semiParts.filter((p) => /\d/.test(p)).length >= 2) {
        return semiParts.map((clause) => ({
          clause,
          fullSentence: s,
          location: sentenceObj.location
        }));
      }
    }

    return [{ clause: s, fullSentence: s, location: sentenceObj.location }];
  }

  /**
   * 从单个子句提取所有实验要素
   */
  function parseClauseMetrics(clauseObj) {
    const c = clauseObj.clause;
    const out = {
      clause: c,
      fullSentence: clauseObj.fullSentence,
      location: clauseObj.location || '',
      catalyst: null,
      electrolyte: null,
      loading: null,
      potential: null,
      fe: null,
      yieldInfo: null,
      stability: null,
      isMech: false
    };

    out.catalyst = extractCatalystFromClause(c);

    // 负载量
    const loadMatch = c.match(/(?:loading(?:\s+of)?|负载量(?:为|约)?)\s*(\d+(?:\.\d+)?)\s*mg\s*cm(?:-2|⁻²|−2)/i);
    if (loadMatch) {
      out.loading = { value: parseFloat(loadMatch[1]), match: loadMatch[0] };
    }

    // 电解液
    const elecPatterns = [
      /(\d+(?:\.\d+)?\s*(?:M|mM)\s*(?:KOH|NaOH|Na2SO4|K2SO4|H2SO4|HClO4|PBS|KHCO3)\s*(?:\+|and|with|containing)\s*\d+(?:\.\d+)?\s*(?:M|mM|ppm|mg\s*L(?:-1|⁻¹))\s*(?:KNO3|NaNO3|NH4NO3|NO3-?-N|NO3-|NO3⁻))/i,
      /(\d+(?:\.\d+)?\s*(?:M|mM|ppm)\s*(?:KNO3|NaNO3|NO3-?-N)\s*(?:in|\+|with)\s*\d+(?:\.\d+)?\s*(?:M|mM)\s*(?:KOH|NaOH|Na2SO4|K2SO4|H2SO4|HClO4|PBS))/i,
      /(\d+(?:\.\d+)?\s*(?:M|mM)\s*(?:KOH|NaOH|Na2SO4|K2SO4|H2SO4|HClO4|PBS))/i
    ];
    for (const p of elecPatterns) {
      const m = c.match(p);
      if (m && m[1]) {
        out.electrolyte = {
          value: m[1].replace(/\s+(?:and|with|containing|in)\s+/i, ' + ').trim(),
          match: m[1].trim()
        };
        break;
      }
    }

    // 工作电位 (V vs. RHE)
    const potMatch = c.match(/([-−–+]?\d+(?:\.\d+)?)\s*V\s*\(?\s*(?:vs\.?|versus)\s*RHE\s*\)?/i);
    if (potMatch) {
      out.potential = {
        value: parseFloat(potMatch[1].replace(/[−–]/, '-')),
        match: potMatch[0]
      };
    }

    // 法拉第效率 FE (%) —— 兼容 0%，排除稳定性后段 "保持在 90% 以上 / retained 90%" 的衰减描述（除非句中没有其它主 FE）
    const fePatterns = [
      /(?:Faradaic\s+efficiency(?:\s*\(FE\))?|FE[_\s]*(?:\(?NH[3₃]\)?)?|NH[3₃]\s+FE|氨的法拉第效率|氨法拉第效率|法拉第效率)(?![^0-9%]{0,14}(?:保持|维持|remained|retained|decay))[^0-9%]{0,28}(\d{1,3}(?:\.\d+)?)\s*%/i,
      /(\d{1,3}(?:\.\d+)?)\s*%\s*(?:的)?(?:氨|NH[3₃])?\s*(?:法拉第效率|Faradaic\s+efficiency|\bFE\b)/i
    ];
    for (const p of fePatterns) {
      const m = c.match(p);
      if (m && m[1] !== undefined) {
        const val = parseFloat(m[1]);
        if (val >= 0 && val <= 100) {
          out.fe = { value: val, match: m[0] };
          break;
        }
      }
    }

    // 氨产率（支持 0、微量 μg/μmol、摩尔 mmol、质量归一化 mg_cat⁻¹ / g_cat⁻¹）
    const yieldPatterns = [
      new RegExp('(?:yield\\s+rate|production\\s+rate|氨产率|产率)[^0-9]{0,24}(\\d+(?:\\.\\d+)?)\\s*' + UNIT_RE, 'i'),
      new RegExp('(\\d+(?:\\.\\d+)?)\\s*' + UNIT_RE, 'i')
    ];
    for (const p of yieldPatterns) {
      const m = c.match(p);
      if (m && m[1] !== undefined) {
        out.yieldInfo = {
          rawValue: parseFloat(m[1]),
          rawUnit: m[2].trim(),
          match: m[0]
        };
        break;
      }
    }

    // 运行稳定性 (h)
    const stabPatterns = [
      /(?:over|for|连续电解|连续运行|稳定性|durability|stability|electrolysis\s+for)[^0-9]{0,26}(\d+(?:\.\d+)?)\s*(?:h\b|hours?|小时)/i,
      /(\d+(?:\.\d+)?)\s*(?:h\b|hours?|小时)\s*(?:的)?(?:优异|稳定|连续|循环|continuous|of\s+continuous|electrolysis)/i
    ];
    for (const p of stabPatterns) {
      const m = c.match(p);
      if (m && m[1] !== undefined) {
        out.stability = { value: parseFloat(m[1]), match: m[0] };
        break;
      }
    }

    out.isMech =
      /DFT|Raman|FTIR|DEMS|XAFS|operando|in[- ]situ|intermediate|\*NO|\*H\b|hydrogenation|energy\s+barrier|suppress|HER|synerg|vacancy|d-band|机理|理论计算|原位|中间体|加氢|能垒|抑制|析氢|协同|空位/i.test(
        c
      );

    return out;
  }

  function sameCatalystIdentity(a, b) {
    if (!a || !b) return false;
    const na = a.toLowerCase().replace(/\s*(?:catalyst|nanosheets?|nanocubes?|nanowires?|alloy|electrode|ncs|nss|nws)\b/g, '').trim();
    const nb = b.toLowerCase().replace(/\s*(?:catalyst|nanosheets?|nanocubes?|nanowires?|alloy|electrode|ncs|nss|nws)\b/g, '').trim();
    if (!na || !nb) return a.toLowerCase() === b.toLowerCase();
    return na === nb || na.includes(nb) || nb.includes(na);
  }

  /**
   * 将单组候选构建为标准结果对象（含可回查 evidence、highlights、missing、notes）
   */
  function finalizeCandidate(cand, text, sourceHint, mode = 'local-nlp') {
    const highlights = [];
    const missing = [];
    const notes = [];
    const evidence = {};

    const addEv = (fieldKey, label, inputId, item, extra = {}) => {
      if (!item) return;
      highlights.push({ field: label, key: inputId, match: item.match });
      evidence[fieldKey] = {
        quote: item.quote || cand.primaryQuote || '',
        match: item.match || '',
        extractedValue: item.value,
        extractedUnit: item.unit || '',
        location: item.location || cand.location || '',
        manualEdited: false,
        ...extra
      };
    };

    const catalyst = cand.catalyst ? cand.catalyst.value : '';
    if (cand.catalyst) {
      addEv('catalyst', '催化剂名称', 'extCatalyst', cand.catalyst);
    } else {
      missing.push('catalyst');
    }

    const metal = detectMetal(catalyst, cand.clauses.join(' '));
    if (!metal) missing.push('metal');
    const isPrecious = metal ? PRECIOUS_METALS.some((pm) => metal.includes(pm)) : null;

    const electrolyte = cand.electrolyte ? cand.electrolyte.value : '';
    if (cand.electrolyte) {
      addEv('electrolyte', '电解液体系', 'extElectrolyte', cand.electrolyte);
    } else {
      missing.push('electrolyte');
    }

    const potential = cand.potential ? cand.potential.value : null;
    if (cand.potential) {
      addEv('potential', '工作电位', 'extPotential', { ...cand.potential, unit: 'V vs. RHE' });
    } else {
      missing.push('potential');
    }

    const fe = cand.fe ? cand.fe.value : null;
    if (cand.fe) {
      addEv('fe', '法拉第效率 FE', 'extFE', { ...cand.fe, unit: '%' });
    } else {
      missing.push('fe');
    }

    let yieldRate = null;
    let yieldUnit = STD_UNIT;
    let rawYieldRate = null;
    let rawYieldUnit = '';
    const loadingVal = cand.loading ? cand.loading.value : null;

    if (cand.yieldInfo) {
      const norm = normalizeYield(cand.yieldInfo.rawValue, cand.yieldInfo.rawUnit, loadingVal);
      rawYieldRate = norm.rawValue;
      rawYieldUnit = norm.rawUnit;
      yieldRate = norm.value;
      yieldUnit = norm.unit;
      if (norm.note) notes.push(norm.note);

      addEv(
        'yieldRate',
        '氨产率',
        'extYield',
        {
          quote: cand.yieldInfo.quote,
          match: cand.yieldInfo.match,
          value: norm.value,
          unit: norm.unit,
          location: cand.yieldInfo.location
        },
        {
          extractedRawValue: norm.rawValue,
          extractedRawUnit: norm.rawUnit,
          basis: norm.basis
        }
      );
      if (norm.value === null) missing.push('yieldRate');
    } else {
      missing.push('yieldRate');
    }

    const stability = cand.stability ? cand.stability.value : null;
    if (cand.stability) {
      addEv('stability', '运行稳定性', 'extStability', { ...cand.stability, unit: 'h' });
    } else {
      missing.push('stability');
    }

    const yearMatch = String(sourceHint || '').match(/\b(20[0-2]\d|199\d)\b/) || cand.clauses.join(' ').match(/\b(20[0-2]\d)\b/);
    const year = yearMatch ? parseInt(yearMatch[1], 10) : null;
    if (!year) missing.push('year');

    const joinedClauses = cand.clauses.join(' ');
    const mechSentence = cand.mechSentence || (cand.clauses[cand.clauses.length - 1] || '');
    const cleanNote = mechSentence.length > 150 ? mechSentence.slice(0, 148) + '…' : mechSentence;

    const coreKeys = ['catalyst', 'electrolyte', 'potential', 'fe', 'yieldRate', 'stability'];
    const hit = coreKeys.filter((k) => !missing.includes(k)).length;
    const confidence = Math.round(45 + (hit / coreKeys.length) * 52);

    const location = cand.location || '';

    return {
      mode,
      confidence,
      highlights,
      missing,
      notes,
      loadingMgCm2: loadingVal,
      sourceSentences: [...new Set(cand.sentences)],
      record: {
        catalyst,
        metal: metal || '',
        category: detectCategory(joinedClauses) || detectCategory(text),
        electrolyte,
        phType: detectPhType(electrolyte, joinedClauses),
        potential,
        fe,
        yieldRate,
        yieldUnit,
        rawYieldRate,
        rawYieldUnit,
        loadingMgCm2: loadingVal,
        stability,
        isPrecious,
        year,
        source: String(sourceHint || '').trim(),
        location,
        notes: cleanNote,
        evidence
      }
    };
  }

  /**
   * 本地智能 NLP 规则引擎提取（支持多催化剂、同催化剂多电位候选拆分）
   */
  function extractLocally(rawText, sourceHint = '', locationHint = '') {
    const text = String(rawText || '').trim();
    if (!text) {
      const empty = finalizeCandidate({ clauses: [], sentences: [], location: locationHint }, '', sourceHint, 'local-nlp');
      return { ...empty, candidates: [] };
    }

    const sentenceObjs = splitIntoSentencesWithPage(text);
    const parsedClauses = [];
    for (const sObj of sentenceObjs) {
      const subClauses = splitSentenceIntoClauses(sObj);
      for (const sc of subClauses) {
        parsedClauses.push(parseClauseMetrics(sc));
      }
    }

    // 共享前言环境（在首个电化学性能数值出现前或通用实验条件句中提及的催化剂、电解液、负载量）
    let sharedCatalyst = null;
    let sharedElectrolyte = null;
    let sharedLoading = null;
    const candidates = [];
    let current = null;

    const makeCandidate = (seedClause) => ({
      catalyst: null,
      electrolyte: null,
      loading: null,
      potential: null,
      fe: null,
      yieldInfo: null,
      stability: null,
      mechSentence: '',
      location: seedClause.location || locationHint || '',
      primaryQuote: seedClause.fullSentence,
      clauses: [],
      sentences: []
    });

    const attachField = (target, fieldName, parsedField, clauseObj) => {
      if (!parsedField) return;
      target[fieldName] = {
        ...parsedField,
        quote: clauseObj.fullSentence,
        location: clauseObj.location || locationHint || ''
      };
    };

    for (const pc of parsedClauses) {
      const hasPerfMetric = Boolean(pc.potential || pc.fe || pc.yieldInfo || pc.stability);

      // 纯背景/制备/条件句（尚无性能指标）
      if (!hasPerfMetric) {
        if (pc.catalyst) {
          // 若当前已有含指标的候选且出现了新催化剂，不要覆盖旧候选，更新后续共享上下文
          if (!current) {
            sharedCatalyst = { ...pc.catalyst, quote: pc.fullSentence, location: pc.location || locationHint || '' };
          } else if (sameCatalystIdentity(current.catalyst?.value, pc.catalyst.value)) {
            if (pc.catalyst.value.length > (current.catalyst?.value?.length || 0)) {
              // 保留更规范的缩写或名称
            }
          } else {
            sharedCatalyst = { ...pc.catalyst, quote: pc.fullSentence, location: pc.location || locationHint || '' };
          }
        }
        if (pc.electrolyte) {
          sharedElectrolyte = { ...pc.electrolyte, quote: pc.fullSentence, location: pc.location || locationHint || '' };
          if (current && !current.electrolyte) current.electrolyte = sharedElectrolyte;
        }
        if (pc.loading) {
          sharedLoading = { ...pc.loading, quote: pc.fullSentence, location: pc.location || locationHint || '' };
          if (current && !current.loading) current.loading = sharedLoading;
        }
        if (pc.isMech && current && !current.mechSentence) {
          current.mechSentence = pc.fullSentence;
          current.clauses.push(pc.clause);
        }
        continue;
      }

      // 含有电化学指标的子句：判断是否与 current 属于同一催化剂、同一工况，还是需要开启新候选！
      let needNewCandidate = false;
      if (!current) {
        needNewCandidate = true;
      } else {
        // 1) 明确出现了不同催化剂名称 -> 必须拆分新候选！
        if (pc.catalyst && current.catalyst && !sameCatalystIdentity(pc.catalyst.value, current.catalyst.value)) {
          needNewCandidate = true;
        }
        // 2) 明确出现了不同测试电位 -> 同一催化剂在不同电位下的独立工况，必须拆分新候选！
        if (pc.potential && current.potential && pc.potential.value !== current.potential.value) {
          needNewCandidate = true;
        }
        // 3) 明确出现了不同电解液 -> 不同电解液体系，必须拆分新候选！
        if (pc.electrolyte && current.electrolyte && pc.electrolyte.value.toLowerCase() !== current.electrolyte.value.toLowerCase()) {
          needNewCandidate = true;
        }
        // 4) 核心同维指标冲突（已有 FE 又出现新 FE，或已有产率又出现新产率） -> 拆分新候选！
        if (pc.fe && current.fe && pc.fe.value !== current.fe.value) {
          needNewCandidate = true;
        }
        if (pc.yieldInfo && current.yieldInfo && pc.yieldInfo.rawValue !== current.yieldInfo.rawValue) {
          needNewCandidate = true;
        }
      }

      if (needNewCandidate) {
        const prev = current;
        current = makeCandidate(pc);
        candidates.push(current);

        // 催化剂名称：优先本句提取；若本句无显式催化剂（如 "At -0.5 V vs. RHE, it delivered..."），仅在同催化剂延续时继承
        if (pc.catalyst) {
          attachField(current, 'catalyst', pc.catalyst, pc);
          // 若切换了新催化剂，不继承上一催化剂专属电解液，仅继承全局前言条件（若前言未绑定旧催化剂）
          if (!prev || sameCatalystIdentity(prev.catalyst?.value, pc.catalyst.value)) {
            if (!pc.electrolyte && (prev?.electrolyte || sharedElectrolyte)) {
              current.electrolyte = prev?.electrolyte || sharedElectrolyte;
            }
            if (!pc.loading && (prev?.loading || sharedLoading)) {
              current.loading = prev?.loading || sharedLoading;
            }
          } else {
            if (!pc.electrolyte && sharedElectrolyte) current.electrolyte = sharedElectrolyte;
            if (!pc.loading && sharedLoading) current.loading = sharedLoading;
          }
        } else {
          if (prev?.catalyst) current.catalyst = prev.catalyst;
          else if (sharedCatalyst) current.catalyst = sharedCatalyst;
          if (!pc.electrolyte && (prev?.electrolyte || sharedElectrolyte)) {
            current.electrolyte = prev?.electrolyte || sharedElectrolyte;
          }
          if (!pc.loading && (prev?.loading || sharedLoading)) {
            current.loading = prev?.loading || sharedLoading;
          }
        }
      } else {
        // 合并互补指标（例如紧随其后的稳定性测试句 "Moreover, it demonstrates durability over 90 h..."）
        if (pc.catalyst && !current.catalyst) attachField(current, 'catalyst', pc.catalyst, pc);
      }

      if (pc.electrolyte) attachField(current, 'electrolyte', pc.electrolyte, pc);
      if (pc.loading) attachField(current, 'loading', pc.loading, pc);
      if (pc.potential) attachField(current, 'potential', pc.potential, pc);
      if (pc.fe) attachField(current, 'fe', pc.fe, pc);
      if (pc.yieldInfo) attachField(current, 'yieldInfo', pc.yieldInfo, pc);
      if (pc.stability) attachField(current, 'stability', pc.stability, pc);
      if (pc.isMech && !current.mechSentence) current.mechSentence = pc.fullSentence;

      current.clauses.push(pc.clause);
      current.sentences.push(pc.fullSentence);
      if (!current.location && pc.location) current.location = pc.location;
    }

    // 若全文没有任何电化学性能数值，仅识别到了催化剂或电解液
    if (!candidates.length) {
      const single = {
        catalyst: sharedCatalyst,
        electrolyte: sharedElectrolyte,
        loading: sharedLoading,
        potential: null,
        fe: null,
        yieldInfo: null,
        stability: null,
        mechSentence: sentenceObjs[sentenceObjs.length - 1]?.sentence || '',
        location: locationHint || sentenceObjs[0]?.location || '',
        primaryQuote: sentenceObjs[0]?.sentence || text,
        clauses: [text],
        sentences: sentenceObjs.map((s) => s.sentence)
      };
      const built = finalizeCandidate(single, text, sourceHint, 'local-nlp');
      return { ...built, candidates: [built] };
    }

    // 若全文仅讨论同一催化剂且最后有通用机理句，补充给同催化剂候选
    const globalMech = parsedClauses.find((p) => p.isMech)?.fullSentence || '';
    const uniqueCats = new Set(candidates.map((c) => (c.catalyst?.value || '').toLowerCase()).filter(Boolean));
    if (globalMech && uniqueCats.size <= 1) {
      for (const c of candidates) {
        if (!c.mechSentence) c.mechSentence = globalMech;
      }
    }

    const builtCandidates = candidates.map((c) => finalizeCandidate(c, text, sourceHint, 'local-nlp'));
    const first = builtCandidates[0];

    return {
      ...first,
      multiCandidate: builtCandidates.length > 1,
      candidates: builtCandidates
    };
  }

  /**
   * 带超时与友好错误提示的 fetch
   */
  async function fetchWithTimeout(url, options = {}, timeoutMs = LLM_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} s），请检查网络或稍后重试。`);
      }
      throw new Error('网络请求失败：请检查 Base URL 是否正确，或该服务是否允许浏览器直接跨域调用 (CORS)。');
    } finally {
      clearTimeout(timer);
    }
  }

  async function callChatCompletion(config, messages, temperature) {
    const endpoint = config.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    const resp = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({ model: config.model || 'gpt-4o-mini', temperature, messages })
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      const hint = resp.status === 401 ? '（API Key 无效或已过期）' : resp.status === 429 ? '（请求过于频繁或额度不足）' : '';
      throw new Error(`LLM API 请求失败 (${resp.status})${hint}: ${errText.slice(0, 160)}`);
    }
    const data = await resp.json();
    return data.choices?.[0]?.message?.content || '';
  }

  /**
   * 真实大语言模型 API 提取（支持返回多组候选实验，严禁跨催化剂/跨工况拼接，未提及字段严格填 null）
   */
  async function extractWithLLM(rawText, config, sourceHint = '', locationHint = '') {
    const systemPrompt = `你是电化学与催化材料领域的数据提取专家。请从用户提供的电催化硝酸盐还原（eNO3RR）文献片段中提取结构化数据。
严格遵守以下规则：
1. 若文中包含多个不同催化剂，或同一催化剂在不同电位/电解液下的测试结果，必须拆分为独立的实验条目放入 candidates 数组中，严禁跨催化剂或跨电位拼接指标！
2. 原文未明确报告的指标必须填 null，严禁臆造，并严格区分实测零值 0 与未报告 null。
3. 为 potential、fe、yieldRate 提供原文原句 quote。
只返回纯 JSON 对象，不要包含 markdown 代码块标记：
{
  "candidates": [
    {
      "catalyst": "催化剂名称(未提及填 null)",
      "metal": "主要活性金属符号，如 Cu, Cu-Co, Fe-Mo 等(未提及填 null)",
      "category": "催化剂类型(未提及填 null)",
      "electrolyte": "电解液组成(未提及填 null)",
      "phType": "碱性 (Alkaline) / 中性 (Neutral) / 酸性 (Acidic) / 未注明",
      "potential": -0.35,
      "fe": 96.5,
      "yieldRate": 18.2,
      "yieldUnit": "原文中的产率单位，如 mg h⁻¹ cm⁻² / μg h⁻¹ cm⁻² / mmol h⁻¹ cm⁻² / mg h⁻¹ mg_cat⁻¹",
      "loadingMgCm2": null,
      "stability": 60,
      "isPrecious": false,
      "year": 2024,
      "notes": "一句话机理或条件总结",
      "quotes": {
        "potential": "包含该电位的原文原句",
        "fe": "包含该法拉第效率的原文原句",
        "yieldRate": "包含该产率的原文原句"
      }
    }
  ]
}`;

    const content = await callChatCompletion(
      config,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: rawText }
      ],
      0.05
    );

    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('模型未返回有效的 JSON 结构，请检查模型配置。');
    let parsed;
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch {
      throw new Error('模型返回的 JSON 无法解析，请重试或改用本地提取。');
    }

    const rawList = Array.isArray(parsed.candidates) ? parsed.candidates : [parsed];
    if (!rawList.length) throw new Error('模型未提取到任何候选实验记录。');

    const builtCandidates = rawList.map((item) => {
      const missing = [];
      const notes = [];
      const highlights = [];
      const evidence = {};

      const strOrEmpty = (v) => (v === null || v === undefined ? '' : String(v).trim());
      const numOrNull = (v) => (isReportedNumber(v) ? Number(v) : null);

      const catalyst = isValidCatalystName(item.catalyst) ? cleanCatalystCandidate(item.catalyst) : strOrEmpty(item.catalyst);
      if (!catalyst) missing.push('catalyst');
      else highlights.push({ field: '催化剂名称', key: 'extCatalyst', match: catalyst });

      const metal = strOrEmpty(item.metal) || detectMetal(catalyst, rawText);
      if (!metal) missing.push('metal');

      const electrolyte = strOrEmpty(item.electrolyte);
      if (!electrolyte) missing.push('electrolyte');
      else highlights.push({ field: '电解液体系', key: 'extElectrolyte', match: electrolyte });

      const potential = numOrNull(item.potential);
      if (potential === null) missing.push('potential');

      const fe = numOrNull(item.fe);
      if (fe === null) missing.push('fe');

      const loading = numOrNull(item.loadingMgCm2);
      const rawY = numOrNull(item.yieldRate);
      let yieldRate = null;
      let yieldUnit = STD_UNIT;
      let rawYieldRate = null;
      let rawYieldUnit = '';

      if (rawY === null) {
        missing.push('yieldRate');
      } else {
        const norm = normalizeYield(rawY, item.yieldUnit || STD_UNIT, loading);
        rawYieldRate = norm.rawValue;
        rawYieldUnit = norm.rawUnit;
        yieldRate = norm.value;
        yieldUnit = norm.unit;
        if (norm.note) notes.push(norm.note);
        if (norm.value === null) missing.push('yieldRate');
      }

      const stability = numOrNull(item.stability);
      if (stability === null) missing.push('stability');

      const year = numOrNull(item.year);
      if (year === null) missing.push('year');

      const quotes = item.quotes || {};
      if (potential !== null) {
        const q = strOrEmpty(quotes.potential);
        evidence.potential = {
          quote: q,
          match: String(potential),
          extractedValue: potential,
          extractedUnit: 'V vs. RHE',
          location: locationHint || '',
          manualEdited: false
        };
        if (q) highlights.push({ field: '工作电位', key: 'extPotential', match: q });
      }
      if (fe !== null) {
        const q = strOrEmpty(quotes.fe);
        evidence.fe = {
          quote: q,
          match: `${fe}%`,
          extractedValue: fe,
          extractedUnit: '%',
          location: locationHint || '',
          manualEdited: false
        };
      }
      if (rawY !== null) {
        const q = strOrEmpty(quotes.yieldRate);
        evidence.yieldRate = {
          quote: q,
          match: `${rawY} ${item.yieldUnit || ''}`.trim(),
          extractedValue: yieldRate,
          extractedUnit: yieldUnit,
          extractedRawValue: rawYieldRate,
          extractedRawUnit: rawYieldUnit,
          location: locationHint || '',
          manualEdited: false
        };
      }

      const sourceSentences = [quotes.potential, quotes.fe, quotes.yieldRate].map(strOrEmpty).filter(Boolean);

      return {
        mode: 'llm-api',
        confidence: Math.max(55, 96 - missing.length * 6),
        highlights,
        missing,
        notes,
        loadingMgCm2: loading,
        sourceSentences: [...new Set(sourceSentences)],
        record: {
          catalyst,
          metal,
          category: strOrEmpty(item.category) || detectCategory(rawText),
          electrolyte,
          phType: strOrEmpty(item.phType) || detectPhType(electrolyte, rawText),
          potential,
          fe,
          yieldRate,
          yieldUnit,
          rawYieldRate,
          rawYieldUnit,
          loadingMgCm2: loading,
          stability,
          isPrecious:
            typeof item.isPrecious === 'boolean'
              ? item.isPrecious
              : metal
              ? PRECIOUS_METALS.some((pm) => metal.includes(pm))
              : null,
          year,
          source: String(sourceHint || '').trim(),
          location: locationHint || '',
          notes: strOrEmpty(item.notes),
          evidence
        }
      };
    });

    return {
      ...builtCandidates[0],
      multiCandidate: builtCandidates.length > 1,
      candidates: builtCandidates
    };
  }

  /**
   * 对原文进行高亮标注（单次扫描，支持点击或键盘跳转到对应表单输入框）
   */
  function highlightSourceText(rawText, highlights) {
    const esc = (s) =>
      String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const text = String(rawText || '');
    const seen = new Set();
    const items = [];
    for (const h of highlights || []) {
      if (!h.match || seen.has(h.match)) continue;
      seen.add(h.match);
      items.push(h);
    }
    if (!items.length) return esc(text);

    items.sort((a, b) => b.match.length - a.match.length);
    const metaOf = new Map(items.map((i) => [i.match, i]));
    const re = new RegExp(items.map((i) => i.match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');

    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      out += esc(text.slice(last, m.index));
      const info = metaOf.get(m[0]) || {};
      const targetAttr = info.key ? ` data-target-input="${esc(info.key)}" tabindex="0" role="button"` : '';
      out += `<mark class="extract-mark"${targetAttr} title="点击定位：${esc(info.field || '')}">${esc(m[0])}<span class="mark-tag">${esc(info.field || '')}</span></mark>`;
      last = m.index + m[0].length;
      if (!m[0].length) re.lastIndex++;
    }
    return out + esc(text.slice(last));
  }

  global.ENO3RR_EXTRACTOR = {
    STD_UNIT,
    M_NH3,
    isReportedNumber,
    cleanFloat,
    formatNumber,
    prettifyYieldUnit,
    isValidCatalystName,
    extractLocally,
    extractWithLLM,
    highlightSourceText,
    normalizeYield,
    callChatCompletion
  };
})(window);
