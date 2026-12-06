/**
 * 电化学物理化学先验约束与双通道交叉一致性校验引擎 (Patent Core Module A)
 * 1. 基于 8e⁻ 法拉第电解定律推导氨分电流密度 j_NH3 与隐含总电流密度 |j_total|，识别跨数量级量纲错配与传质超限
 * 2. 检验工作电位热力学/动力学合理窗口、电解质溶质-pH 自洽性、法拉第效率电荷守恒边界
 * 3. 提供参比电极电位标准化换算（Ag/AgCl、SCE、Hg/HgO → V vs. RHE，基于能斯特方程）
 * 4. 支持本地 NLP 规则通道与 LLM 语义通道的双通道字段级冲突检测与置信度仲裁
 */

(function (global) {
  const FARADAY_CONST = 96485.3321; // C mol⁻¹
  const ELECTRON_NUM = 8; // NO3⁻ + 6H2O + 8e⁻ -> NH3 + 9OH⁻
  const M_NH3 = 17.031; // g mol⁻¹
  // 1 mg h⁻¹ cm⁻² NH3 对应的分电流密度系数: (8 * 96485.3321) / (17.031 * 3600) ≈ 12.5895 mA cm⁻²
  const J_NH3_FACTOR = (ELECTRON_NUM * FARADAY_CONST) / (M_NH3 * 3600);

  // 25 °C 下常见参比电极相对标准氢电极 (SHE) 的电位 E°_ref (V vs. SHE)
  const REF_ELECTRODES = {
    'Ag/AgCl (饱和 KCl)': 0.197,
    'Ag/AgCl (3.0 M KCl)': 0.210,
    'SCE (饱和甘汞电极)': 0.241,
    'Hg/HgO (1.0 M KOH)': 0.098,
    'SHE / NHE': 0.0
  };

  function isNum(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return false;
    return Number.isFinite(Number(v));
  }

  /**
   * 能斯特方程换算参比电极电位至可逆氢电极标度 (V vs. RHE, 25 °C):
   * E(vs. RHE) = E(measured) + E°_ref + 0.05916 * pH
   */
  function convertToRHE(measuredPotential, refName, pH) {
    if (!isNum(measuredPotential) || !isNum(pH)) return null;
    const eRef = REF_ELECTRODES[refName];
    if (eRef === undefined) return null;
    const phVal = Number(pH);
    if (phVal < -1 || phVal > 16) return null;
    const eRHE = Number(measuredPotential) + eRef + 0.05916 * phVal;
    return Number(eRHE.toFixed(4));
  }

  /**
   * 从电解液文本中解析硝酸盐底物近似摩尔浓度 (mol L⁻¹)，用于传质上限物理评估
   */
  function parseNitrateMolarity(electrolyte) {
    const s = String(electrolyte || '');
    if (!s) return null;
    // 匹配如 0.1 M KNO3 / 1.0 M NaNO3 / 100 mM KNO3
    const molarMatch = s.match(/(\d+(?:\.\d+)?)\s*(M|mM)\s*(?:KNO3|NaNO3|NH4NO3|NO3-?)/i);
    if (molarMatch) {
      const val = parseFloat(molarMatch[1]);
      return molarMatch[2] === 'mM' ? val / 1000 : val;
    }
    // 匹配 ppm NO3⁻-N（按 N 计 14.007 g/mol）或 ppm NO3⁻（62.004 g/mol）
    const ppmNMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:ppm|mg\s*L(?:-1|⁻¹))\s*NO3-?-N/i);
    if (ppmNMatch) {
      return parseFloat(ppmNMatch[1]) / (14.007 * 1000);
    }
    const ppmMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:ppm|mg\s*L(?:-1|⁻¹))\s*(?:KNO3|NaNO3|NO3-?)/i);
    if (ppmMatch) {
      return parseFloat(ppmMatch[1]) / (62.004 * 1000);
    }
    return null;
  }

  /**
   * 依据法拉第电解定律计算氨分电流密度 j_NH3 与隐含总电流密度 |j_total|
   */
  function computeFaradayMetrics(record) {
    const stdUnit = global.ENO3RR_EXTRACTOR?.STD_UNIT || 'mg h⁻¹ cm⁻²';
    const hasAreaYield =
      isNum(record?.yieldRate) && (!record.yieldUnit || record.yieldUnit === stdUnit);

    if (!hasAreaYield) {
      return { jNH3: null, jTotalImplied: null };
    }

    const y = Number(record.yieldRate);
    const jNH3 = Number((y * J_NH3_FACTOR).toPrecision(6));
    let jTotalImplied = null;
    if (isNum(record.fe) && Number(record.fe) > 0) {
      jTotalImplied = Number((jNH3 / (Number(record.fe) / 100)).toPrecision(6));
    }
    return { jNH3, jTotalImplied };
  }

  /**
   * 执行单条实验记录的电化学物理化学先验自洽性校验
   * 返回：{ status: 'pass' | 'warn' | 'conflict', checks: [...], derived: { jNH3, jTotalImplied, nitrateMolarity } }
   */
  function validateElectrochemicalRecord(record, rawText = '') {
    const checks = [];
    const { jNH3, jTotalImplied } = computeFaradayMetrics(record);
    const nitrateM = parseNitrateMolarity(record?.electrolyte);

    // 1. 工作电位窗口合理性核查 (E°(NO3⁻/NH3) ≈ +0.69 V vs. RHE)
    if (isNum(record?.potential)) {
      const pot = Number(record.potential);
      if (pot > 0.35) {
        checks.push({
          level: 'warn',
          code: 'POT_TOO_POSITIVE',
          title: '工作电位偏正预警',
          detail: `当前工作电位 (${pot} V vs. RHE) 偏正，请核查原文是否使用了 Ag/AgCl 或 SCE 参比电极而未折算至 RHE（可使用下方参比电极换算器转换）。`
        });
      } else if (pot < -1.4) {
        checks.push({
          level: 'warn',
          code: 'POT_TOO_NEGATIVE',
          title: '高极化电位预警',
          detail: `当前工作电位 (${pot} V vs. RHE) 显著偏负，请核查原文是否为两电极全电池槽压 (Cell Voltage) 或未补偿溶液电阻压降。`
        });
      } else {
        checks.push({
          level: 'pass',
          code: 'POT_OK',
          title: '电位窗口符合 eNO3RR 常见区间',
          detail: `${pot} V vs. RHE 处于常规阴极还原电位窗口 [-1.40, +0.35] V vs. RHE 内。`
        });
      }
    }

    // 2. 电解液化学组成与酸碱介质自洽性校验
    const elec = String(record?.electrolyte || '');
    const phType = String(record?.phType || '');
    if (elec && phType && phType !== '未注明') {
      const hasStrongBase = /\b(?:KOH|NaOH|LiOH)\b/i.test(elec);
      const hasStrongAcid = /\b(?:H2SO4|HClO4|HNO3|HCl)\b/i.test(elec);
      const hasNeutralSalt = /\b(?:Na2SO4|K2SO4|PBS|KHCO3)\b/i.test(elec) && !hasStrongBase && !hasStrongAcid;

      if ((hasStrongBase && !phType.includes('碱性')) || (hasStrongAcid && !phType.includes('酸性')) || (hasNeutralSalt && phType.includes('酸性'))) {
        checks.push({
          level: 'conflict',
          code: 'PH_ELEC_MISMATCH',
          title: '电解液溶质与酸碱介质冲突',
          detail: `电解液「${elec}」与所选介质「${phType}」化学属性不一致，请核对是否误选酸碱类型。`
        });
      } else {
        checks.push({
          level: 'pass',
          code: 'PH_ELEC_OK',
          title: '电解液组成与酸碱介质自洽',
          detail: `「${elec}」与「${phType}」匹配一致。`
        });
      }
    }

    // 3. 法拉第效率守恒边界与零值一致性校验
    if (isNum(record?.fe)) {
      const fe = Number(record.fe);
      if (fe < 0 || fe > 100) {
        checks.push({
          level: 'conflict',
          code: 'FE_OUT_OF_BOUNDS',
          title: '法拉第效率超出物理守恒范围',
          detail: `FE_NH3 (${fe}%) 超出 [0%, 100%] 物理边界。`
        });
      } else if (fe === 0 && isNum(record?.yieldRate) && Number(record.yieldRate) > 0) {
        checks.push({
          level: 'conflict',
          code: 'ZERO_FE_NONZERO_YIELD',
          title: '零法拉第效率与正产率物理矛盾',
          detail: `法拉第效率为 0% 时不应存在大于 0 的氨产率 (${record.yieldRate})，请核查是否录错或存在外源氮污染。`
        });
      } else if (fe > 0 && isNum(record?.yieldRate) && Number(record.yieldRate) === 0) {
        checks.push({
          level: 'conflict',
          code: 'POSITIVE_FE_ZERO_YIELD',
          title: '正法拉第效率与零产率矛盾',
          detail: `FE_NH3 为 ${fe}% 但氨产率为 0，请核查原文是否实为“未报告”而非 0。`
        });
      }
    }

    // 4. 基于 8e⁻ 法拉第定律的产率—电流密度—底物传质自洽性校验
    if (jNH3 !== null) {
      if (jTotalImplied !== null) {
        // 若原文显式报告了总电流密度，自动交叉比对
        let reportedJ = null;
        if (rawText) {
          const jm = rawText.match(/current\s+density\s+of\s+([-−–]?\d+(?:\.\d+)?)\s*mA\s*cm(?:-2|⁻²|−2)/i) ||
            rawText.match(/电流密度(?:达到|为)?\s*([-−–]?\d+(?:\.\d+)?)\s*mA\s*cm(?:-2|⁻²|−2)/i);
          if (jm) reportedJ = Math.abs(parseFloat(jm[1].replace(/[−–]/, '-')));
        }

        if (jTotalImplied > 2500) {
          checks.push({
            level: 'conflict',
            code: 'CURRENT_DENSITY_IMPLAUSIBLE',
            title: '法拉第定律推算电流密度异常偏高',
            detail: `按 8e⁻ 反应推算，${record.yieldRate} mg h⁻¹ cm⁻² 与 FE ${record.fe}% 对应总电流密度高达 ${jTotalImplied} mA cm⁻²（超出常规电解池极限），请重点核查是否误将 μg 或质量产率当作 mg cm⁻²！`
          });
        } else if (nitrateM !== null && nitrateM <= 0.01 && jNH3 > 120) {
          checks.push({
            level: 'warn',
            code: 'LOW_CONC_DIFFUSION_LIMIT',
            title: '低浓度底物传质极限提示',
            detail: `底物浓度约 ${(nitrateM * 1000).toFixed(1)} mM，推算氨分电流密度达 ${jNH3} mA cm⁻²，除非采用流动池/膜电极强化传质，否则请核对产率单位。`
          });
        } else if (reportedJ !== null && Math.abs(reportedJ - jTotalImplied) / Math.max(reportedJ, 1) > 0.35) {
          checks.push({
            level: 'warn',
            code: 'REPORTED_J_DEVIATION',
            title: '原文电流密度与产率/FE 推算值存在偏差',
            detail: `法拉第定律由产率与 FE 推算总电流密度约 ${jTotalImplied} mA cm⁻²，与文中提及的 ${reportedJ} mA cm⁻² 偏差超过 35%（可能源自不同测试电位下的分段描述）。`
          });
        } else {
          checks.push({
            level: 'pass',
            code: 'FARADAY_CONSISTENT',
            title: '法拉第电解定律电荷-质量衡算自洽',
            detail: `推算氨分电流密度 j_NH3 = ${jNH3} mA cm⁻²，隐含总电流密度 |j_total| ≈ ${jTotalImplied} mA cm⁻²，处于合理电化学动力学区间。`
          });
        }
      } else {
        checks.push({
          level: 'pass',
          code: 'FARADAY_PARTIAL_J',
          title: '已推算氨分电流密度',
          detail: `依据 8e⁻ 转移路径折算氨分电流密度 j_NH3 = ${jNH3} mA cm⁻²（待补充 FE 后可进一步校验总电流密度）。`
        });
      }
    }

    const hasConflict = checks.some((c) => c.level === 'conflict');
    const hasWarn = checks.some((c) => c.level === 'warn');
    const status = hasConflict ? 'conflict' : hasWarn ? 'warn' : 'pass';

    return {
      status,
      checks,
      derived: {
        jNH3,
        jTotalImplied,
        nitrateMolarity: nitrateM
      }
    };
  }

  /**
   * 双通道（本地规则引擎 vs. 大语言模型）字段级一致性比对与冲突仲裁
   */
  function compareDualChannels(localRecord, llmRecord) {
    if (!localRecord || !llmRecord) return [];
    const fields = [
      { key: 'catalyst', label: '催化剂名称', type: 'str' },
      { key: 'electrolyte', label: '电解液体系', type: 'str' },
      { key: 'potential', label: '工作电位 (V vs. RHE)', type: 'num', tol: 0.01 },
      { key: 'fe', label: '法拉第效率 FE (%)', type: 'num', tol: 0.5 },
      { key: 'yieldRate', label: '面积氨产率 (mg h⁻¹ cm⁻²)', type: 'num', tolRel: 0.03 },
      { key: 'stability', label: '循环稳定性 (h)', type: 'num', tol: 0.5 }
    ];

    const diffs = [];
    for (const f of fields) {
      const lv = localRecord[f.key];
      const mv = llmRecord[f.key];
      let status = 'match';

      if (f.type === 'num') {
        const lHas = isNum(lv);
        const mHas = isNum(mv);
        if (!lHas && !mHas) {
          status = 'both-missing';
        } else if (lHas !== mHas) {
          status = 'partial';
        } else {
          const a = Number(lv);
          const b = Number(mv);
          const diff = Math.abs(a - b);
          const allowed = f.tolRel ? Math.max(1e-6, Math.max(Math.abs(a), Math.abs(b)) * f.tolRel) : f.tol;
          status = diff <= allowed ? 'match' : 'conflict';
        }
      } else {
        const ls = String(lv || '').trim().toLowerCase();
        const ms = String(mv || '').trim().toLowerCase();
        if (!ls && !ms) status = 'both-missing';
        else if (!ls || !ms) status = 'partial';
        else if (ls === ms || ls.includes(ms) || ms.includes(ls)) status = 'match';
        else status = 'conflict';
      }

      diffs.push({
        key: f.key,
        label: f.label,
        localValue: lv,
        llmValue: mv,
        status
      });
    }
    return diffs;
  }

  global.ENO3RR_VALIDATOR = {
    J_NH3_FACTOR,
    REF_ELECTRODES,
    convertToRHE,
    parseNitrateMolarity,
    computeFaradayMetrics,
    validateElectrochemicalRecord,
    compareDualChannels
  };
})(window);
