/**
 * NO3RR-AI Lab 主应用控制器
 * 1. 支持 ?ns= 独立测试命名空间，确保开发测试不触碰用户已有浏览器实验记录
 * 2. 支持多候选实验分列选择填表、实测 0 与未报告 (null) 严格区分、微量与质量归一化氨产率无损保留
 * 3. 保存原文证据与人工校对状态，支持在对照矩阵与数据库中点击查看原文证据
 * 4. CSV/JSON 导入先在临时内存中完成格式/范围/单位校验，存在错误时列出精确行号并保护原数据库与对比篮不变
 * 5. API Key 默认仅保存在当前会话 (sessionStorage)，明确披露外部模型服务域名；PDF.js 兼容离线与直接双击 file:// 运行
 */

(function () {
  // 支持通过 URL 参数 ?ns=xxx 开启完全隔离的测试存储命名空间，保护用户正式实验记录
  const urlParams = new URLSearchParams(window.location.search || '');
  const nsParam = (urlParams.get('ns') || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const KEY_PREFIX = nsParam ? `eno3rr_test_${nsParam}_` : 'eno3rr_ai_';

  const STORAGE_KEY = `${KEY_PREFIX}records_v1`;
  const API_PERSIST_KEY = `${KEY_PREFIX}api_config_v1`;
  const API_SESSION_KEY = `${KEY_PREFIX}api_session_v1`;
  const BASKET_KEY = `${KEY_PREFIX}basket_v1`;
  const THEME_KEY = `${KEY_PREFIX}theme_v1`;
  const WEIGHTS_KEY = `${KEY_PREFIX}weights_v1`;

  const STD_UNIT = window.ENO3RR_EXTRACTOR.STD_UNIT;
  const isReported = window.ENO3RR_EXTRACTOR.isReportedNumber;
  const fmtNum = window.ENO3RR_EXTRACTOR.formatNumber;

  let records = [];
  let selectedIds = [];
  let apiConfig = { baseUrl: '', model: '', apiKey: '', persisted: false };
  let sortState = { key: null, asc: false };
  let lastDeleted = null;

  // 当前提取会话上下文（保存原始提取值、原单位、原句证据与多候选列表）
  let extractionSession = {
    rawText: '',
    candidates: [],
    selectedCandidateIdx: -1,
    baseline: null, // 当前载入表单的那组候选的初始提取快照
    yieldMeta: { rawYieldRate: null, rawYieldUnit: '', yieldUnit: STD_UNIT, loadingMgCm2: null }
  };

  // 待确认的安全导入预检缓存
  let pendingImportState = null;
  let pdfWorkerLoadedPromise = null;

  const $ = (id) => document.getElementById(id);
  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function parseOptionalNumber(raw) {
    const s = String(raw ?? '').trim();
    if (s === '') return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * 兼容升级旧版存储或预置记录字段（不编造任何 DOI、页码或原句）
   */
  function normalizeLegacyRecord(r, fallbackIdx = 0) {
    const copy = { ...r };
    copy.id = copy.id || `cat-legacy-${Date.now()}-${fallbackIdx}`;
    copy.catalyst = String(copy.catalyst || '').trim() || '未命名催化剂';
    copy.metal = String(copy.metal ?? '').trim();
    if (copy.metal === 'Other') copy.metal = '';
    copy.category = String(copy.category ?? '').trim();
    copy.electrolyte = String(copy.electrolyte ?? '').trim();
    copy.phType = copy.phType || '未注明';
    copy.potential = isReported(copy.potential) ? Number(copy.potential) : null;
    copy.fe = isReported(copy.fe) ? Number(copy.fe) : null;
    copy.yieldRate = isReported(copy.yieldRate) ? Number(copy.yieldRate) : null;
    copy.yieldUnit = copy.yieldUnit || STD_UNIT;
    copy.rawYieldRate = isReported(copy.rawYieldRate)
      ? Number(copy.rawYieldRate)
      : copy.yieldRate !== null
      ? copy.yieldRate
      : null;
    copy.rawYieldUnit = copy.rawYieldUnit || (copy.rawYieldRate !== null ? copy.yieldUnit : '');
    copy.loadingMgCm2 = isReported(copy.loadingMgCm2) ? Number(copy.loadingMgCm2) : null;
    copy.stability = isReported(copy.stability) ? Number(copy.stability) : null;
    copy.isPrecious = typeof copy.isPrecious === 'boolean' ? copy.isPrecious : null;
    copy.year = isReported(copy.year) ? parseInt(copy.year, 10) : null;
    // 旧版若填有自动占位符 "AI 提取文献" / "手动录入"，保留已有期刊来源，空白统一为空字符串（界面展示“待补充”）
    const src = String(copy.source ?? '').trim();
    copy.source = src === 'AI 提取文献' || src === '手动录入' ? '' : src;
    copy.location = String(copy.location ?? '').trim();
    copy.notes = String(copy.notes ?? '').trim();
    copy.evidence = copy.evidence && typeof copy.evidence === 'object' ? copy.evidence : {};
    return copy;
  }

  // ==================== 轻提示通知 (Toast) ====================
  function showToast(message, type = 'info', actionLabel = null, onAction = null) {
    const container = $('toastContainer');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    const span = document.createElement('span');
    span.textContent = message;
    toast.appendChild(span);

    if (actionLabel && typeof onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = actionLabel;
      btn.addEventListener('click', () => {
        onAction();
        toast.remove();
      });
      toast.appendChild(btn);
    }

    container.appendChild(toast);
    setTimeout(() => {
      if (toast.parentNode) toast.remove();
    }, actionLabel ? 5500 : 3200);
  }

  // ==================== 状态初始化与持久化 ====================
  function applyTheme(theme) {
    const next = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    const btn = $('btnToggleTheme');
    if (btn) btn.textContent = next === 'dark' ? '☀️ 浅色' : '🌙 深色';
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch { /* ignore */ }
  }

  function loadState() {
    try {
      const savedTheme = localStorage.getItem(THEME_KEY);
      if (savedTheme) {
        applyTheme(savedTheme);
      } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
        applyTheme('dark');
      }
    } catch { /* ignore */ }

    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      const rawArr = saved ? JSON.parse(saved) : window.ENO3RR_PRESET_DATA;
      records = (Array.isArray(rawArr) ? rawArr : window.ENO3RR_PRESET_DATA).map(normalizeLegacyRecord);
    } catch {
      records = window.ENO3RR_PRESET_DATA.map(normalizeLegacyRecord);
    }

    // 优先读取当前会话 API 配置，其次读取用户显式勾选记住的持久化配置
    try {
      const sessApi = sessionStorage.getItem(API_SESSION_KEY);
      const persApi = localStorage.getItem(API_PERSIST_KEY);
      if (sessApi) {
        apiConfig = { ...JSON.parse(sessApi), persisted: Boolean(persApi) };
      } else if (persApi) {
        apiConfig = { ...JSON.parse(persApi), persisted: true };
      }
    } catch {
      apiConfig = { baseUrl: '', model: '', apiKey: '', persisted: false };
    }

    try {
      const savedWeights = JSON.parse(localStorage.getItem(WEIGHTS_KEY));
      if (savedWeights && window.ENO3RR_CHARTS?.setScoreWeights) {
        window.ENO3RR_CHARTS.setScoreWeights(savedWeights);
        syncWeightSlidersFromModel();
      }
    } catch { /* ignore */ }

    selectedIds = records.slice(0, 4).map((r) => r.id);
    try {
      const saved = JSON.parse(localStorage.getItem(BASKET_KEY));
      if (Array.isArray(saved)) {
        const ids = new Set(records.map((r) => r.id));
        selectedIds = [...new Set(saved)].filter((id) => ids.has(id)).slice(0, 5);
      }
    } catch { /* ignore */ }
  }

  function saveRecords() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
    } catch { /* ignore */ }
  }

  function getServiceHostLabel(urlStr) {
    try {
      const u = new URL(urlStr);
      return u.host;
    } catch {
      return urlStr || '未配置服务';
    }
  }

  function updateEngineBadgeAndDisclosure() {
    const badge = $('engineBadge');
    const hasLLM = Boolean(apiConfig.apiKey && apiConfig.baseUrl);
    if (hasLLM) {
      const scopeLabel = apiConfig.persisted ? '本机已记住' : '仅当前会话';
      const host = getServiceHostLabel(apiConfig.baseUrl);
      badge.textContent = `LLM 已配置 (${apiConfig.model || 'Custom'} · ${scopeLabel})`;
      badge.className = 'badge badge-success';
      if ($('llmExtractDisclosure')) {
        $('llmExtractDisclosure').textContent = `本地提取全程离线处理；点击「调用大模型 API 提取」时会将上方文献文本发送至 ${host}（模型：${apiConfig.model || '默认'}）。`;
      }
      if ($('llmAnalyzeDisclosure')) {
        $('llmAnalyzeDisclosure').textContent = `「生成本地报告」离线运行；点击「LLM 深度分析」时会将所选催化剂摘要发送至 ${host}（模型：${apiConfig.model || '默认'}）。`;
      }
    } else {
      badge.textContent = '本地 NLP 引擎（离线免 Key）';
      badge.className = 'badge badge-info';
      if ($('llmExtractDisclosure')) {
        $('llmExtractDisclosure').textContent =
          '本地提取全程在浏览器内完成，不发送任何文本；点击「调用大模型 API 提取」需先配置接口，届时会将当前段落发送至所选第三方服务。';
      }
      if ($('llmAnalyzeDisclosure')) {
        $('llmAnalyzeDisclosure').textContent =
          '「生成本地报告」全程离线运行；点击「LLM 深度分析」需先配置接口，届时会将所选记录摘要发送至所选第三方服务。';
      }
    }
  }

  function updateKPIs() {
    $('kpiTotal').textContent = records.length;
    if ($('navDbCount')) $('navDbCount').textContent = records.length;
    if ($('navCompareCount')) $('navCompareCount').textContent = selectedIds.length;

    const feRecords = records.filter((r) => isReported(r.fe)).sort((a, b) => Number(b.fe) - Number(a.fe));
    const yieldRecords = records
      .filter((r) => window.ENO3RR_CHARTS.hasStandardAreaYield(r))
      .sort((a, b) => Number(b.yieldRate) - Number(a.yieldRate));

    if (feRecords.length) {
      $('kpiMaxFE').textContent = `${fmtNum(feRecords[0].fe)}%`;
      $('kpiMaxFECat').textContent = feRecords[0].catalyst;
    } else {
      $('kpiMaxFE').textContent = '未报告';
      $('kpiMaxFECat').textContent = '-';
    }

    if (yieldRecords.length) {
      $('kpiMaxYield').textContent = fmtNum(yieldRecords[0].yieldRate);
      $('kpiMaxYieldCat').textContent = `${yieldRecords[0].catalyst} (${STD_UNIT})`;
    } else {
      $('kpiMaxYield').textContent = '未报告';
      $('kpiMaxYieldCat').textContent = STD_UNIT;
    }

    $('kpiSelected').textContent = `${selectedIds.length} / 5`;
  }

  function toggleCompareId(id, silent = false) {
    const rec = records.find((r) => r.id === id);
    if (!rec) return false;
    if (selectedIds.includes(id)) {
      selectedIds = selectedIds.filter((x) => x !== id);
      if (!silent) showToast(`已将「${rec.catalyst}」移出对比篮`, 'info');
    } else {
      if (selectedIds.length >= 5) {
        showToast('对比篮最多同时选择 5 组催化剂，请先移除一项。', 'warn');
        return false;
      }
      selectedIds.push(id);
      if (!silent) showToast(`已将「${rec.catalyst}」加入对比篮 (${selectedIds.length}/5)`, 'success');
    }
    refreshAll();
    return true;
  }

  // ==================== 模块 1：AI 提取与多候选隔离 ====================
  function renderSamplePills() {
    const container = $('samplePills');
    container.innerHTML = '';
    // 展示经典四篇示例与进阶示例，点击即刻提取并在同一视口展示原句与结果
    window.ENO3RR_SAMPLE_PAPERS.forEach((sample, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sample-pill' + (idx === 0 ? ' active' : '');
      btn.textContent = sample.title;
      btn.addEventListener('click', () => {
        loadSampleAndExtract(idx);
      });
      container.appendChild(btn);
    });
  }

  function loadSampleAndExtract(sampleIdx = 0) {
    const sample = window.ENO3RR_SAMPLE_PAPERS[sampleIdx] || window.ENO3RR_SAMPLE_PAPERS[0];
    if (!sample) return;
    document.querySelectorAll('#samplePills .sample-pill').forEach((b, i) => {
      b.classList.toggle('active', i === sampleIdx);
    });
    $('paperSourceInput').value = sample.source || '';
    $('paperLocationInput').value = '';
    $('paperTextInput').value = sample.text;
    runLocalExtraction();
  }

  function showStatus(msg, isError = false) {
    const el = $('extractStatus');
    el.textContent = msg;
    el.className = `status-banner${isError ? ' error' : ''}`;
    el.classList.remove('hidden');
  }

  function clearFormFieldsOnly() {
    $('extractedForm').reset();
    $('extPhType').value = '未注明';
    $('extPrecious').value = '';
    $('extYieldBasisHint').textContent = '';
    $('extYieldBasisHint').className = 'field-hint';
    $('unitConverterBox').classList.add('hidden');
    if ($('rheConverterBox')) $('rheConverterBox').classList.add('hidden');
    if ($('physChemCheckBox')) $('physChemCheckBox').classList.add('hidden');
    if ($('dualChannelDiffBox')) $('dualChannelDiffBox').classList.add('hidden');
    document.querySelectorAll('.needs-review').forEach((f) => f.classList.remove('needs-review'));
  }

  /**
   * 实时运行电化学物理先验与 8e⁻ 法拉第电解定律电荷-质量自洽性校验
   */
  function updatePhysChemValidation() {
    const box = $('physChemCheckBox');
    if (!box || !window.ENO3RR_VALIDATOR) return;

    const draft = {
      electrolyte: $('extElectrolyte').value.trim(),
      phType: $('extPhType').value,
      potential: parseOptionalNumber($('extPotential').value),
      fe: parseOptionalNumber($('extFE').value),
      yieldRate: parseOptionalNumber($('extYield').value),
      yieldUnit: STD_UNIT
    };

    const hasAnyMetric =
      draft.potential !== null || draft.fe !== null || draft.yieldRate !== null || Boolean(draft.electrolyte);
    if (!hasAnyMetric) {
      box.classList.add('hidden');
      return;
    }

    const res = window.ENO3RR_VALIDATOR.validateElectrochemicalRecord(draft, extractionSession.rawText || '');
    const badgeMap = {
      pass: '<span class="badge badge-success">✅ 物理化学自洽</span>',
      warn: '<span class="badge badge-warn">⚠️ 边界复核提示</span>',
      conflict: '<span class="badge" style="background:rgba(220,38,38,0.14);color:var(--danger);">❌ 物理守恒冲突</span>'
    };

    const derivedParts = [];
    if (res.derived.jNH3 !== null) {
      derivedParts.push(`j<sub>NH₃</sub> = <strong>${res.derived.jNH3} mA cm⁻²</strong>`);
    }
    if (res.derived.jTotalImplied !== null) {
      derivedParts.push(`|j<sub>total</sub>| ≈ <strong>${res.derived.jTotalImplied} mA cm⁻²</strong>`);
    }

    const checksToShow = res.checks.filter((c) => c.level !== 'pass' || res.status === 'pass').slice(0, 3);
    box.className = `physchem-box status-${res.status}`;
    box.innerHTML = `
      <div class="physchem-header">
        <span>⚡ 8e⁻ 法拉第定律与物理先验核验 ${derivedParts.length ? `<span class="muted small">（${derivedParts.join(' · ')}）</span>` : ''}</span>
        ${badgeMap[res.status] || ''}
      </div>
      ${
        checksToShow.length
          ? `<ul class="physchem-list">${checksToShow
              .map((c) => `<li><strong>${esc(c.title)}：</strong>${esc(c.detail)}</li>`)
              .join('')}</ul>`
          : ''
      }
    `;
    box.classList.remove('hidden');
  }

  /**
   * 展示本地电化学规则通道与大模型语义通道的交叉校验比对结果
   */
  function renderDualChannelDiff(localRec, llmRec) {
    const box = $('dualChannelDiffBox');
    if (!box || !window.ENO3RR_VALIDATOR) return;
    const diffs = window.ENO3RR_VALIDATOR.compareDualChannels(localRec, llmRec);
    const conflicts = diffs.filter((d) => d.status === 'conflict' || d.status === 'partial');
    if (!conflicts.length) {
      box.innerHTML =
        '<strong>🔀 双通道交叉校验通过：</strong>本地电化学规则通道与大语言模型通道提取的核心数值完全一致（高置信度）。';
      box.classList.remove('hidden');
      return;
    }
    box.innerHTML = `
      <div><strong>🔀 双通道交叉校验发现 ${conflicts.length} 项差异（请结合左侧原句核实）：</strong></div>
      <ul class="physchem-list">
        ${conflicts
          .map(
            (d) =>
              `<li><strong>${esc(d.label)}：</strong>规则通道 = <code>${esc(
                d.localValue ?? '未报告'
              )}</code> vs. LLM 通道 = <code>${esc(d.llmValue ?? '未报告')}</code></li>`
          )
          .join('')}
      </ul>
    `;
    box.classList.remove('hidden');
  }

  function updateYieldBasisHint() {
    const hintEl = $('extYieldBasisHint');
    if (!hintEl) return;
    const ym = extractionSession.yieldMeta;
    const curInput = parseOptionalNumber($('extYield').value);

    if (curInput !== null) {
      if (isReported(ym.rawYieldRate) && ym.rawYieldUnit && ym.rawYieldUnit !== STD_UNIT) {
        hintEl.textContent = `原值：${fmtNum(ym.rawYieldRate)} ${ym.rawYieldUnit} → 标准化：${fmtNum(curInput)} ${STD_UNIT}`;
        hintEl.className = 'field-hint';
      } else {
        hintEl.textContent = `面积归一化数值：${fmtNum(curInput)} ${STD_UNIT}`;
        hintEl.className = 'field-hint';
      }
    } else if (isReported(ym.rawYieldRate) && ym.rawYieldUnit && ym.yieldUnit !== STD_UNIT) {
      hintEl.textContent = `⚠️ 原文为 ${fmtNum(ym.rawYieldRate)} ${ym.rawYieldUnit}（缺负载量未折算）；直接入库将保留原单位且不参与面积产率排名。`;
      hintEl.className = 'field-hint warn';
    } else {
      hintEl.textContent = '未填写时保存为“未报告”（与实测 0 严格区分）';
      hintEl.className = 'field-hint';
    }
  }

  /**
   * 将选中的某一条候选实验填入右侧校对表单
   */
  function applyCandidateToForm(candResult, idx = 0) {
    extractionSession.selectedCandidateIdx = idx;
    const r = candResult.record;
    // 深拷贝初始提取快照，用于入库时自动检测哪些字段被人工校对修改过
    extractionSession.baseline = JSON.parse(JSON.stringify(r));
    extractionSession.yieldMeta = {
      rawYieldRate: r.rawYieldRate,
      rawYieldUnit: r.rawYieldUnit || '',
      yieldUnit: r.yieldUnit || STD_UNIT,
      loadingMgCm2: r.loadingMgCm2
    };

    $('extCatalyst').value = r.catalyst ?? '';
    $('extMetal').value = r.metal ?? '';
    $('extCategory').value = r.category ?? '';
    $('extElectrolyte').value = r.electrolyte ?? '';
    $('extPhType').value = r.phType || '未注明';
    $('extPotential').value = isReported(r.potential) ? String(r.potential) : '';
    $('extFE').value = isReported(r.fe) ? String(r.fe) : '';
    $('extYield').value = isReported(r.yieldRate) ? String(r.yieldRate) : '';
    $('extStability').value = isReported(r.stability) ? String(r.stability) : '';
    $('extPrecious').value = typeof r.isPrecious === 'boolean' ? String(r.isPrecious) : '';
    $('extYear').value = isReported(r.year) ? String(r.year) : '';
    $('extSource').value = r.source ?? '';
    $('extLocation').value = r.location || $('paperLocationInput').value.trim() || '';
    $('extNotes').value = r.notes ?? '';

    // 若为未折算的质量归一化产率，自动展开换算器填入原值与原单位提示补充负载量
    if (!isReported(r.yieldRate) && isReported(r.rawYieldRate) && r.rawYieldUnit) {
      $('convInputVal').value = String(r.rawYieldRate);
      const optExists = Array.from($('convFromUnit').options).some((o) => o.value === r.rawYieldUnit);
      if (optExists) $('convFromUnit').value = r.rawYieldUnit;
      $('convLoadingVal').classList.remove('hidden');
      $('unitConverterBox').classList.remove('hidden');
    } else if (isReported(r.loadingMgCm2)) {
      $('convLoadingVal').value = String(r.loadingMgCm2);
    }

    updateYieldBasisHint();

    // 刷新原文高亮为当前选中候选的匹配片段
    $('highlightBox').classList.remove('hidden');
    const core = ['catalyst', 'electrolyte', 'potential', 'fe', 'yieldRate', 'stability'];
    const found = core.filter((key) => {
      if (key === 'yieldRate') return isReported(r.yieldRate) || isReported(r.rawYieldRate);
      return r[key] !== null && r[key] !== undefined && r[key] !== '';
    }).length;
    $('confidenceBadge').textContent = `已识别字段 ${found} / 6 · ${candResult.mode === 'llm-api' ? 'LLM' : '本地 NLP'}`;
    $('confidenceBadge').className = `badge ${found >= 5 ? 'badge-success' : 'badge-warn'}`;

    const summary = $('reviewSummary');
    summary.textContent = candResult.notes.join(' ');
    summary.classList.toggle('hidden', !summary.textContent);

    $('highlightedText').innerHTML = window.ENO3RR_EXTRACTOR.highlightSourceText(
      extractionSession.rawText,
      candResult.highlights
    );

    // 同步候选列表激活态
    document.querySelectorAll('.candidate-item').forEach((el, i) => {
      el.classList.toggle('active', i === idx);
    });

    updateReview();
  }

  /**
   * 处理提取返回结果（单条直接填表；多条列出各自原句由用户选择填表，杜绝拼接）
   */
  function handleExtractionResult(result, rawText) {
    const candidates = Array.isArray(result.candidates) && result.candidates.length ? result.candidates : [result];
    extractionSession.rawText = rawText;
    extractionSession.candidates = candidates;
    extractionSession.selectedCandidateIdx = -1;
    extractionSession.baseline = null;

    const candBox = $('candidateSelectorBox');
    if (candidates.length <= 1) {
      candBox.classList.add('hidden');
      candBox.innerHTML = '';
      applyCandidateToForm(candidates[0], 0);
      return;
    }

    // 检测到多个独立候选实验（不同催化剂或同一催化剂不同电位/条件）：先清空右侧表单，列出原句供选择
    clearFormFieldsOnly();
    const allHighlights = candidates.flatMap((c) => c.highlights || []);
    $('highlightBox').classList.remove('hidden');
    $('confidenceBadge').textContent = `识别到 ${candidates.length} 组独立实验`;
    $('confidenceBadge').className = 'badge badge-warn';
    $('highlightedText').innerHTML = window.ENO3RR_EXTRACTOR.highlightSourceText(rawText, allHighlights);
    $('reviewSummary').classList.add('hidden');

    $('reviewFields').textContent = `⚠️ 原文包含 ${candidates.length} 组不同催化剂或不同测试电位的实验数据。为避免跨实验拼接，请在左侧选择其中一组填入表单。`;
    $('reviewFields').classList.remove('hidden');

    candBox.innerHTML = `
      <div class="candidate-box-title">🔀 检测到 ${candidates.length} 组候选实验记录（请选择一组填入右侧表单校对入库）：</div>
      <div class="candidate-list">
        ${candidates
          .map((c, idx) => {
            const r = c.record;
            const potTxt = isReported(r.potential) ? `${fmtNum(r.potential)} V vs. RHE` : '未报告';
            const feTxt = isReported(r.fe) ? `${fmtNum(r.fe)}%` : '未报告';
            const yTxt = isReported(r.yieldRate)
              ? `${fmtNum(r.yieldRate)} ${r.yieldUnit}`
              : isReported(r.rawYieldRate)
              ? `${fmtNum(r.rawYieldRate)} ${r.rawYieldUnit}（未折算）`
              : '未报告';
            const quoteTxt = (c.sourceSentences && c.sourceSentences.join(' ')) || '';
            return `
              <div class="candidate-item" data-cand-idx="${idx}">
                <div class="candidate-top">
                  <span class="candidate-metrics">
                    候选 ${idx + 1}：<strong>${esc(r.catalyst || '待确认催化剂')}</strong>
                    · 电位：<code>${esc(potTxt)}</code>
                    · FE：<code>${esc(feTxt)}</code>
                    · 氨产率：<code>${esc(yTxt)}</code>
                  </span>
                  <button type="button" class="btn btn-primary btn-sm" data-pick-cand="${idx}">选择此组填表</button>
                </div>
                <div class="candidate-quote">原句：“${esc(quoteTxt)}”</div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
    candBox.classList.remove('hidden');

    candBox.querySelectorAll('[data-pick-cand]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.getAttribute('data-pick-cand'), 10);
        if (candidates[idx]) {
          applyCandidateToForm(candidates[idx], idx);
          showStatus(`已载入「候选 ${idx + 1}：${candidates[idx].record.catalyst || '待补全'}」，核对无误后可入库，随后可继续点击其它候选逐条入库。`);
        }
      });
    });
  }

  function updateReview() {
    const catValid = Boolean($('extCatalyst').value.trim());
    $('extCatalyst').classList.toggle('needs-review', !catValid);

    const checkItems = [
      { id: 'extElectrolyte', name: '电解液' },
      { id: 'extPotential', name: '工作电位' },
      { id: 'extFE', name: '法拉第效率 FE' },
      { id: 'extYield', name: '面积氨产率' },
      { id: 'extStability', name: '稳定性' }
    ];
    const unreportedNames = [];
    for (const item of checkItems) {
      const el = $(item.id);
      const empty = !String(el.value ?? '').trim();
      el.classList.toggle('needs-review', empty);
      if (empty) unreportedNames.push(item.name);
    }

    updateYieldBasisHint();
    updatePhysChemValidation();

    const banner = $('reviewFields');
    if (!catValid) {
      banner.textContent = '⚠️ 请填写「催化剂名称」（必填项）；其余原文未提及的指标可保持留空，系统将记录为“未报告”。';
    } else if (unreportedNames.length) {
      banner.textContent = `📋 待核对提示：当前「${unreportedNames.join('、')}」未填写，入库后将标记为“未报告”（与实测 0 区分，且该单项不参与排名）。`;
    } else {
      banner.textContent = '✅ 核心实验条件与性能指标均已填写，请对照左侧高亮原句核验后入库。';
    }
    banner.classList.remove('hidden');
  }

  /**
   * 组装右侧表单记录，并对比初始提取快照标注人工校对状态与保留原始提取值
   */
  function buildRecordFromExtractForm() {
    const base = extractionSession.baseline;
    const prevEv = base?.evidence ? JSON.parse(JSON.stringify(base.evidence)) : {};
    const ym = extractionSession.yieldMeta;
    const loc = $('extLocation').value.trim() || $('paperLocationInput').value.trim() || base?.location || '';

    const potential = parseOptionalNumber($('extPotential').value);
    const fe = parseOptionalNumber($('extFE').value);
    const stdYieldInput = parseOptionalNumber($('extYield').value);
    const stability = parseOptionalNumber($('extStability').value);
    const electrolyte = $('extElectrolyte').value.trim();
    const catalyst = $('extCatalyst').value.trim();

    let yieldRate = stdYieldInput;
    let yieldUnit = STD_UNIT;
    let rawYieldRate = stdYieldInput;
    let rawYieldUnit = stdYieldInput !== null ? STD_UNIT : '';

    if (stdYieldInput !== null) {
      // 若用户未改动自动换算出的面积产率，保留原值与原单位（如 0.1 μg h⁻¹ cm⁻² -> 0.0001 mg h⁻¹ cm⁻²）
      if (isReported(ym.rawYieldRate) && ym.rawYieldUnit && base && stdYieldInput === base.yieldRate) {
        rawYieldRate = ym.rawYieldRate;
        rawYieldUnit = ym.rawYieldUnit;
      } else if (isReported(ym.rawYieldRate) && ym.rawYieldUnit && ym.yieldUnit === STD_UNIT) {
        rawYieldRate = ym.rawYieldRate;
        rawYieldUnit = ym.rawYieldUnit;
      }
    } else if (isReported(ym.rawYieldRate) && ym.rawYieldUnit && ym.yieldUnit !== STD_UNIT) {
      // 质量归一化产率缺少负载量时：保留原值与原单位，标准化面积产率保持 null
      yieldRate = null;
      yieldUnit = ym.rawYieldUnit;
      rawYieldRate = ym.rawYieldRate;
      rawYieldUnit = ym.rawYieldUnit;
    }

    // 核查人工校对状态，保留原始提取值与原句证据
    const syncEvidenceField = (fieldKey, currentVal, unitStr) => {
      const existing = prevEv[fieldKey];
      if (existing) {
        existing.location = loc || existing.location || '';
        const orig = existing.extractedValue;
        const changed = orig !== currentVal && !(orig === null && currentVal === null);
        if (changed) {
          existing.manualEdited = true;
        }
        prevEv[fieldKey] = existing;
      } else if (base && currentVal !== null && currentVal !== '') {
        // 原文未提取出该项，由用户人工补填
        prevEv[fieldKey] = {
          quote: (extractionSession.candidates[extractionSession.selectedCandidateIdx]?.sourceSentences || []).join(' '),
          match: '',
          extractedValue: null,
          extractedUnit: unitStr,
          location: loc,
          manualEdited: true
        };
      }
    };

    syncEvidenceField('potential', potential, 'V vs. RHE');
    syncEvidenceField('fe', fe, '%');
    syncEvidenceField('yieldRate', yieldRate, yieldUnit);
    syncEvidenceField('stability', stability, 'h');
    syncEvidenceField('electrolyte', electrolyte || null, '');

    const precStr = $('extPrecious').value;
    const isPrecious = precStr === 'true' ? true : precStr === 'false' ? false : null;

    return {
      id: 'cat-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      catalyst,
      metal: $('extMetal').value.trim(),
      category: $('extCategory').value.trim(),
      electrolyte,
      phType: $('extPhType').value || '未注明',
      potential,
      fe,
      yieldRate,
      yieldUnit,
      rawYieldRate,
      rawYieldUnit,
      loadingMgCm2: isReported(ym.loadingMgCm2) ? Number(ym.loadingMgCm2) : null,
      stability,
      isPrecious,
      year: parseOptionalNumber($('extYear').value),
      source: $('extSource').value.trim(),
      location: loc,
      notes: $('extNotes').value.trim(),
      evidence: prevEv
    };
  }

  function addExtractedRecord(alsoCompare = false) {
    if (!$('extractedForm').reportValidity()) return;
    const rec = buildRecordFromExtractForm();
    if (!rec.catalyst) {
      showStatus('请填写催化剂名称。', true);
      return;
    }
    if (rec.fe !== null && (rec.fe < 0 || rec.fe > 100)) {
      showStatus('法拉第效率 FE 应在 0%–100% 范围内。', true);
      return;
    }

    records.unshift(rec);
    saveRecords();

    if (alsoCompare) {
      selectedIds = selectedIds.filter((id) => id !== rec.id);
      if (selectedIds.length >= 5) selectedIds.pop();
      selectedIds.unshift(rec.id);
    }

    refreshAll();
    const msg = `已将「${rec.catalyst}」写入实验数据库${alsoCompare ? '并加入对比篮' : ''}`;
    showStatus(`✅ ${msg}！`);
    showToast(msg, 'success');
    if (alsoCompare) {
      switchTab('compare');
    }
  }

  function runLocalExtraction() {
    const raw = $('paperTextInput').value.trim();
    if (!raw) return showStatus('请先输入文献文本或点击上方示例/上传论文。', true);
    const result = window.ENO3RR_EXTRACTOR.extractLocally(
      raw,
      $('paperSourceInput').value.trim(),
      $('paperLocationInput').value.trim()
    );
    handleExtractionResult(result, raw);
    if (result.candidates && result.candidates.length > 1) {
      showStatus(
        `⚡ 本地提取识别到 ${result.candidates.length} 组独立候选实验（已隔离不同催化剂/不同电位条件），请点击上方任一候选填入表单。`
      );
    } else {
      showStatus(`⚡ 本地提取完成！已在上方同屏标出原句证据与待校对项。`);
    }
  }

  // ==================== 本地离线 PDF 解析（兼容 http:// 与双击 file://） ====================
  function ensurePdfWorkerReady() {
    if (typeof pdfjsLib === 'undefined') {
      return Promise.reject(new Error('本地 PDF.js 组件 (./vendor/pdf.min.js) 未加载，请检查 vendor 目录是否完整。'));
    }
    // 若已存在主线程 pdfjsWorker（例如在 file:// 模式下通过 script 注入），直接使用无需新建 Web Worker
    if (window.pdfjsWorker) {
      return Promise.resolve();
    }
    if (window.location.protocol !== 'file:') {
      pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';
      return Promise.resolve();
    }
    // 直接双击 index.html (file://) 时，浏览器同源策略禁止 new Worker('file://...')，通过 <script> 加载本地 worker 以启用主线程解析
    if (!pdfWorkerLoadedPromise) {
      pdfWorkerLoadedPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = './vendor/pdf.worker.min.js';
        s.onload = () => resolve();
        s.onerror = () =>
          reject(
            new Error(
              '无法加载 ./vendor/pdf.worker.min.js。请确认 vendor 目录完整，或使用本地静态服务器访问本页，也可直接复制 PDF 文本粘贴提取。'
            )
          );
        document.head.appendChild(s);
      });
    }
    return pdfWorkerLoadedPromise;
  }

  async function handlePaperFile(file) {
    if (!file) return;
    $('uploadFileName').textContent = `已加载：${file.name}`;
    if (!$('paperSourceInput').value.trim()) {
      $('paperSourceInput').value = file.name.replace(/\.(pdf|txt|md)$/i, '');
    }

    try {
      if (file.name.toLowerCase().endsWith('.pdf')) {
        showStatus('📄 正在浏览器本地离线解析 PDF 论文（前 8 页），请稍候...');
        await ensurePdfWorkerReady();
        const buf = await file.arrayBuffer();
        const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
        const maxPages = Math.min(pdf.numPages, 8);
        const pageChunks = [];
        for (let i = 1; i <= maxPages; i++) {
          const page = await pdf.getPage(i);
          const content = await page.getTextContent();
          const pageStr = content.items.map((it) => it.str).join(' ').trim();
          if (pageStr) {
            pageChunks.push(`[PDF 第 ${i} 页]\n${pageStr}`);
          }
        }
        const joined = pageChunks.join('\n\n').trim();
        if (!joined) {
          showStatus(
            '⚠️ 未能从该 PDF 提取到可复制文字（可能为扫描件图片型 PDF）。请改用文字版 PDF，或将摘要/实验段落文本粘贴至下方输入框。',
            true
          );
          return;
        }
        $('paperTextInput').value = joined;
        $('paperLocationInput').value = `PDF 前 ${maxPages} 页`;
        runLocalExtraction();
        showToast(`PDF 本地解析完成（共读取 ${maxPages}/${pdf.numPages} 页）`, 'success');
      } else {
        const text = await file.text();
        $('paperTextInput').value = text.trim();
        runLocalExtraction();
        showToast(`已读取文本文件「${file.name}」`, 'success');
      }
    } catch (err) {
      showStatus(
        `文件解析受限：${err.message}（你仍可直接将论文实验段落复制粘贴到文本框中完成提取）。`,
        true
      );
      showToast('文件解析提示：' + err.message, 'error');
    }
  }

  // ==================== 原文证据查看弹窗 ====================
  const FIELD_LABELS = {
    potential: { title: '工作电位', fmt: (r) => (isReported(r.potential) ? `${fmtNum(r.potential)} V vs. RHE` : '未报告') },
    fe: { title: '氨法拉第效率 (FE)', fmt: (r) => (isReported(r.fe) ? `${fmtNum(r.fe)}%` : '未报告') },
    yieldRate: { title: '氨产率', fmt: (r) => window.ENO3RR_CHARTS.formatYieldText(r) },
    stability: { title: '运行稳定性', fmt: (r) => (isReported(r.stability) ? `${fmtNum(r.stability)} h` : '未报告') }
  };

  function openEvidenceModal(recordId, fieldKey = 'fe') {
    const rec = records.find((r) => r.id === recordId);
    if (!rec) return;
    const meta = FIELD_LABELS[fieldKey] || FIELD_LABELS.fe;
    const ev = rec.evidence?.[fieldKey] || null;

    $('evidenceModalTitle').textContent = `原文证据回查 · ${rec.catalyst}`;
    const srcText = (rec.source || '').trim() || '待补充';
    const locText = (ev?.location || rec.location || '').trim() || '待补充';

    let statusHtml = '<span class="badge badge-muted">预置/常规录入记录</span>';
    let origValHtml = '';
    if (ev) {
      if (ev.manualEdited) {
        statusHtml = '<span class="badge badge-warn">✍️ 人工校对</span>';
        const origDisp = isReported(ev.extractedValue)
          ? `${fmtNum(ev.extractedValue)} ${esc(ev.extractedUnit || '')}`
          : isReported(ev.extractedRawValue)
          ? `${fmtNum(ev.extractedRawValue)} ${esc(ev.extractedRawUnit || '')}`
          : '未报告';
        origValHtml = `<dt>原始提取值</dt><dd>${origDisp}</dd>`;
      } else {
        statusHtml = '<span class="badge badge-success">⚡ 提取值（未人工改动）</span>';
      }
    }

    let rawConvHtml = '';
    if (fieldKey === 'yieldRate' && isReported(rec.rawYieldRate) && rec.rawYieldUnit) {
      const stdPart = isReported(rec.yieldRate) && rec.yieldUnit === STD_UNIT
        ? ` → 标准化面积产率：<strong>${fmtNum(rec.yieldRate)} ${esc(STD_UNIT)}</strong>`
        : '（缺少催化剂负载量，保留原质量归一化单位）';
      rawConvHtml = `<dt>产率原值/换算</dt><dd>${fmtNum(rec.rawYieldRate)} ${esc(rec.rawYieldUnit)}${stdPart}</dd>`;
    }

    let quoteHtml = '<p class="muted">暂无保存的对应原句（该条目来自预置代表性数据集或手动录入，未附带原文摘录）。</p>';
    if (ev && ev.quote) {
      const highlightedQuote = ev.match
        ? window.ENO3RR_EXTRACTOR.highlightSourceText(ev.quote, [{ field: meta.title, match: ev.match }])
        : esc(ev.quote);
      quoteHtml = `<div class="evidence-quote-box">“${highlightedQuote}”</div>`;
    }

    // 同时列出该记录保存的其它指标原句概览
    const otherQuotes = ['potential', 'fe', 'yieldRate', 'stability']
      .filter((k) => k !== fieldKey && rec.evidence?.[k]?.quote)
      .map((k) => `<li><strong>${FIELD_LABELS[k].title}：</strong>“${esc(rec.evidence[k].quote)}”</li>`)
      .join('');

    $('evidenceModalBody').innerHTML = `
      <dl class="evidence-kv">
        <dt>核查指标</dt><dd><strong>${esc(meta.title)}</strong></dd>
        <dt>当前记录值</dt><dd><strong>${esc(meta.fmt(rec))}</strong></dd>
        <dt>数据状态</dt><dd>${statusHtml}</dd>
        ${origValHtml}
        ${rawConvHtml}
        <dt>文献来源</dt><dd>${esc(srcText)}</dd>
        <dt>页码 / 表号</dt><dd>${esc(locText)}</dd>
      </dl>
      <div>
        <strong class="small muted">对应原文证据原句：</strong>
        <div class="mt-8">${quoteHtml}</div>
      </div>
      ${
        otherQuotes
          ? `<div class="mt-8"><strong class="small muted">同记录其它指标原句：</strong><ul class="report-list mt-8 small">${otherQuotes}</ul></div>`
          : ''
      }
    `;

    $('btnEditFromEvidence').onclick = () => {
      $('evidenceModal').classList.add('hidden');
      openEditModal(rec.id);
    };
    $('evidenceModal').classList.remove('hidden');
  }

  // ==================== 模块 2：实验数据库渲染与严格排序 ====================
  function getFilteredRecords() {
    const kw = $('filterSearch').value.trim().toLowerCase();
    const ph = $('filterPh').value;
    const metalType = $('filterMetalType').value;
    const minFE = parseFloat($('filterMinFE').value);

    return records.filter((r) => {
      // 当最低 FE > 0 时，未报告 FE 的记录不满足下限过滤；默认 0% 时保留全部记录可见
      if (minFE > 0 && (!isReported(r.fe) || Number(r.fe) < minFE)) return false;
      if (ph !== 'all' && r.phType !== ph) return false;
      if (metalType === 'non-precious' && r.isPrecious !== false) return false;
      if (metalType === 'precious' && r.isPrecious !== true) return false;
      if (metalType === 'tandem' && !(r.metal || '').includes('-') && !/串联|双原子|异质结/.test(r.category || '')) {
        return false;
      }
      if (kw) {
        const hay = `${r.catalyst} ${r.metal} ${r.category} ${r.electrolyte} ${r.source} ${r.location} ${r.notes}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }

  function renderTable() {
    const tbody = $('dbTableBody');
    const filtered = getFilteredRecords();
    const scoreObjOf = (r) => window.ENO3RR_CHARTS.computeScores(r, records);

    // 排序时：缺少该指标（或质量基准未折算 / 综合分数据不足）的记录一律置底，绝不参与排名或充当 0！
    if (sortState.key) {
      filtered.sort((a, b) => {
        let va = null;
        let vb = null;
        if (sortState.key === 'score') {
          va = scoreObjOf(a).total;
          vb = scoreObjOf(b).total;
        } else if (sortState.key === 'yieldRate') {
          va = window.ENO3RR_CHARTS.hasStandardAreaYield(a) ? Number(a.yieldRate) : null;
          vb = window.ENO3RR_CHARTS.hasStandardAreaYield(b) ? Number(b.yieldRate) : null;
        } else {
          va = isReported(a[sortState.key]) ? Number(a[sortState.key]) : null;
          vb = isReported(b[sortState.key]) ? Number(b[sortState.key]) : null;
        }
        const aMissing = va === null;
        const bMissing = vb === null;
        if (aMissing && bMissing) return 0;
        if (aMissing) return 1;
        if (bMissing) return -1;
        return sortState.asc ? va - vb : vb - va;
      });
    }

    $('filterCount').textContent = `显示 ${filtered.length} / ${records.length} 条实验记录`;
    $('clearFilters').disabled =
      !$('filterSearch').value &&
      $('filterMinFE').value === '0' &&
      $('filterPh').value === 'all' &&
      $('filterMetalType').value === 'all';
    $('viewSelection').textContent = `查看对比（${selectedIds.length}）`;
    $('viewSelection').disabled = !selectedIds.length;
    const selectedSet = new Set(selectedIds);

    if (!filtered.length) {
      tbody.innerHTML =
        '<tr><td colspan="11" style="text-align:center;padding:28px;" class="muted">没有符合当前筛选条件的实验数据</td></tr>';
      return;
    }

    tbody.innerHTML = filtered
      .map((r) => {
        const checked = selectedSet.has(r.id);
        const phBadge = r.phType.includes('碱性')
          ? 'badge-info'
          : r.phType.includes('中性')
          ? 'badge-success'
          : r.phType.includes('酸性')
          ? 'badge-warn'
          : 'badge-muted';
        const sObj = scoreObjOf(r);
        const noteShort = r.notes ? r.notes.slice(0, 42) + (r.notes.length > 42 ? '…' : '') : '';

        const potCell = isReported(r.potential)
          ? `<strong>${esc(fmtNum(r.potential))}</strong>${r.evidence?.potential?.manualEdited ? '<span class="tag-edited">人工校对</span>' : ''}`
          : '<span class="tag-unreported">未报告</span>';

        const feCell = isReported(r.fe)
          ? `<strong class="text-primary">${esc(fmtNum(r.fe))}%</strong>${r.evidence?.fe?.manualEdited ? '<span class="tag-edited">人工校对</span>' : ''}`
          : '<span class="tag-unreported">未报告</span>';

        let yieldCell = '<span class="tag-unreported">未报告</span>';
        if (window.ENO3RR_CHARTS.hasStandardAreaYield(r)) {
          yieldCell = `<strong class="text-success">${esc(fmtNum(r.yieldRate))}</strong> <span class="cat-sub">${esc(
            r.yieldUnit || STD_UNIT
          )}</span>${r.evidence?.yieldRate?.manualEdited ? '<span class="tag-edited">人工校对</span>' : ''}`;
        } else if (isReported(r.rawYieldRate) && r.rawYieldUnit) {
          yieldCell = `<span>${esc(fmtNum(r.rawYieldRate))} <span class="cat-sub">${esc(
            r.rawYieldUnit
          )}</span></span> <span class="badge badge-warn" title="缺少催化剂负载量，保留原质量归一化单位">未折算</span>`;
        }

        const stabCell = isReported(r.stability)
          ? `${esc(fmtNum(r.stability))} h`
          : '<span class="tag-unreported">未报告</span>';

        const scoreCell = sObj.insufficient
          ? `<span class="badge badge-muted" title="缺失或未折算：${esc(sObj.missingDims.join('、'))}">数据不足</span>`
          : `<span class="score-pill" title="权重：${esc(sObj.weightSummary)}">${sObj.total}</span>`;

        const srcText = (r.source || '').trim();
        const srcCell = srcText ? `<span class="cat-sub">${esc(srcText)}</span>` : '<span class="tag-unreported">待补充</span>';

        return `
          <tr class="${checked ? 'row-selected' : ''}">
            <td>
              <input type="checkbox" class="compare-check" aria-label="对比 ${esc(r.catalyst)}" data-id="${esc(r.id)}" ${checked ? 'checked' : ''} />
            </td>
            <td>
              <div class="cat-name">${esc(r.catalyst)}</div>
              <div class="cat-sub" title="${esc(r.notes || '')}">${esc(noteShort)}</div>
            </td>
            <td>
              <strong>${esc(r.metal || '未报告')}</strong>
              <div class="cat-sub">${esc(r.category || '未注明')}</div>
            </td>
            <td>
              <div>${r.electrolyte ? esc(r.electrolyte) : '<span class="tag-unreported">未报告</span>'}</div>
              <span class="badge ${phBadge}">${esc(r.phType.split(' ')[0])}</span>
            </td>
            <td>${potCell}</td>
            <td>${feCell}</td>
            <td>${yieldCell}</td>
            <td>${stabCell}</td>
            <td>${scoreCell}</td>
            <td>${srcCell}</td>
            <td>
              <div class="row-actions">
                <button type="button" class="btn-link" data-evidence="${esc(r.id)}">证据</button>
                <button type="button" class="btn-link" data-edit="${esc(r.id)}">编辑</button>
                <button type="button" class="btn-danger-link" data-delete="${esc(r.id)}">删除</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll('.compare-check').forEach((cb) => {
      cb.addEventListener('change', (e) => {
        const id = e.target.getAttribute('data-id');
        const ok = toggleCompareId(id);
        if (!ok) e.target.checked = selectedIds.includes(id);
      });
    });

    tbody.querySelectorAll('[data-evidence]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-evidence');
        const rec = records.find((r) => r.id === id);
        const firstEvKey = ['fe', 'yieldRate', 'potential', 'stability'].find((k) => rec?.evidence?.[k]?.quote) || 'fe';
        openEvidenceModal(id, firstEvKey);
      });
    });

    tbody.querySelectorAll('[data-edit]').forEach((btn) => {
      btn.addEventListener('click', () => openEditModal(btn.getAttribute('data-edit')));
    });

    tbody.querySelectorAll('[data-delete]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-delete');
        const idx = records.findIndex((r) => r.id === id);
        if (idx === -1) return;
        const removed = records[idx];
        const wasSelected = selectedIds.includes(id);
        lastDeleted = { record: removed, index: idx, wasSelected };

        records.splice(idx, 1);
        selectedIds = selectedIds.filter((x) => x !== id);
        saveRecords();
        refreshAll();

        showToast(`已删除「${removed.catalyst}」`, 'warn', '撤销', () => {
          if (!lastDeleted) return;
          records.splice(Math.min(lastDeleted.index, records.length), 0, lastDeleted.record);
          if (lastDeleted.wasSelected && selectedIds.length < 5) {
            selectedIds.push(lastDeleted.record.id);
          }
          lastDeleted = null;
          saveRecords();
          refreshAll();
          showToast('已恢复删除的实验记录', 'success');
        });
      });
    });
  }

  // 编辑/新增实验记录弹窗（保留原始提取值并自动标记“人工校对”）
  function openEditModal(recordId = null) {
    const isNew = !recordId;
    const rec = isNew
      ? {
          id: '',
          catalyst: '',
          metal: '',
          category: '',
          electrolyte: '',
          phType: '未注明',
          potential: null,
          fe: null,
          yieldRate: null,
          rawYieldRate: null,
          rawYieldUnit: '',
          stability: null,
          isPrecious: null,
          year: null,
          source: '',
          location: '',
          notes: ''
        }
      : records.find((r) => r.id === recordId);

    if (!rec) return;
    $('editModalTitle').textContent = isNew ? '手动新增实验数据条目' : `编辑实验记录 · ${rec.catalyst}`;
    $('editId').value = rec.id || '';
    $('editCatalyst').value = rec.catalyst || '';
    $('editMetal').value = rec.metal || '';
    $('editCategory').value = rec.category || '';
    $('editElectrolyte').value = rec.electrolyte || '';
    $('editPhType').value = rec.phType || '未注明';
    $('editPotential').value = isReported(rec.potential) ? String(rec.potential) : '';
    $('editFE').value = isReported(rec.fe) ? String(rec.fe) : '';
    $('editYield').value = isReported(rec.yieldRate) ? String(rec.yieldRate) : '';
    $('editStability').value = isReported(rec.stability) ? String(rec.stability) : '';
    $('editPrecious').value = typeof rec.isPrecious === 'boolean' ? String(rec.isPrecious) : '';
    $('editYear').value = isReported(rec.year) ? String(rec.year) : '';
    $('editSource').value = rec.source || '';
    $('editLocation').value = rec.location || '';
    $('editNotes').value = rec.notes || '';

    if ($('editYieldRawHint')) {
      if (isReported(rec.rawYieldRate) && rec.rawYieldUnit) {
        $('editYieldRawHint').textContent = `已保存原文产率：${fmtNum(rec.rawYieldRate)} ${rec.rawYieldUnit}`;
      } else {
        $('editYieldRawHint').textContent = '';
      }
    }

    $('editModal').classList.remove('hidden');
    $('editCatalyst').focus();
  }

  // ==================== 模块 3：对照矩阵（点击数值查看证据 + 跨工况提示） ====================
  function renderComparisonMatrix(selected) {
    const region = $('comparisonMatrix');
    const warnEl = $('matrixConditionWarning');

    if (!selected.length) {
      if (warnEl) warnEl.classList.add('hidden');
      region.innerHTML =
        '<p class="muted" style="padding:12px 4px;">在数据库中勾选催化剂，在下方散点图中点击气泡，或点击右上角「🏆 一键选 Top 4」。</p>';
      return;
    }

    // 检查所选记录间的可比性差异（pH、电解液、产率归一化基准）
    const phSet = new Set(selected.map((r) => r.phType).filter((p) => p && p !== '未注明'));
    const elecSet = new Set(selected.map((r) => (r.electrolyte || '').trim()).filter(Boolean));
    const hasMassOnly = selected.some(
      (r) => !window.ENO3RR_CHARTS.hasStandardAreaYield(r) && isReported(r.rawYieldRate) && r.rawYieldUnit
    );
    const caveats = [];
    if (phSet.size > 1) caveats.push(`pH 介质不同（${[...phSet].join(' / ')}）`);
    if (elecSet.size > 1) caveats.push(`电解液组成/硝酸盐浓度不同`);
    if (hasMassOnly) caveats.push(`含未折算的质量归一化产率（不参与面积产率对比排名）`);

    if (warnEl) {
      if (selected.length >= 2 && caveats.length) {
        warnEl.innerHTML = `⚠️ <strong>横向比较提示：</strong>当前对比记录存在 ${esc(
          caveats.join('；')
        )}。点击下方数值可查看原文证据与测试条件详情。`;
        warnEl.classList.remove('hidden');
      } else {
        warnEl.classList.add('hidden');
      }
    }

    const scoreObjs = selected.map((r) => window.ENO3RR_CHARTS.computeScores(r, records));
    const validFEs = selected.filter((r) => isReported(r.fe)).map((r) => Number(r.fe));
    const validYields = selected.filter((r) => window.ENO3RR_CHARTS.hasStandardAreaYield(r)).map((r) => Number(r.yieldRate));
    const validPots = selected.filter((r) => isReported(r.potential)).map((r) => Number(r.potential));
    const validStabs = selected.filter((r) => isReported(r.stability)).map((r) => Number(r.stability));
    const validTotals = scoreObjs.filter((s) => !s.insufficient).map((s) => s.total);

    const maxFE = validFEs.length >= 2 ? Math.max(...validFEs) : null;
    const maxYield = validYields.length >= 2 ? Math.max(...validYields) : null;
    const maxPot = validPots.length >= 2 ? Math.max(...validPots) : null;
    const maxStab = validStabs.length >= 2 ? Math.max(...validStabs) : null;
    const maxScore = validTotals.length >= 2 ? Math.max(...validTotals) : null;

    const weightSummary = window.ENO3RR_CHARTS.getWeightSummaryText();

    const table = document.createElement('table');
    table.className = 'data-table comparison-table';
    const header = table.createTHead().insertRow();
    for (const title of ['对比维度', ...selected.map((r) => r.catalyst)]) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = title;
      header.append(th);
    }

    const body = table.createTBody();

    const makeEvidenceCell = (td, record, fieldKey, displayText, isBest) => {
      if (isBest) td.className = 'cell-best';
      const ev = record.evidence?.[fieldKey];
      const hasQuote = Boolean(ev?.quote);
      const isEdited = Boolean(ev?.manualEdited);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'evidence-btn';
      btn.title = '点击查看原文证据与校对状态';

      const mainSpan = document.createElement('span');
      mainSpan.textContent = (isBest ? '★ ' : '') + displayText;
      btn.appendChild(mainSpan);

      if (isEdited) {
        const editBadge = document.createElement('span');
        editBadge.className = 'tag-edited';
        editBadge.textContent = '人工校对';
        btn.appendChild(editBadge);
      }

      const icon = document.createElement('span');
      icon.className = 'ev-dot';
      icon.textContent = hasQuote ? '📄证据' : '🔍详情';
      btn.appendChild(icon);

      btn.addEventListener('click', () => openEvidenceModal(record.id, fieldKey));
      td.appendChild(btn);
    };

    const rowsSpec = [
      {
        label: '活性金属 / 类型',
        render: (td, r) => {
          td.textContent = `${r.metal || '未报告'} · ${r.category || '未注明'}`;
        }
      },
      {
        label: '电解液体系',
        render: (td, r) => {
          td.textContent = r.electrolyte || '未报告';
        }
      },
      {
        label: '酸碱介质',
        render: (td, r) => {
          td.textContent = r.phType || '未注明';
        }
      },
      {
        label: '工作电位（较正标 ★）',
        render: (td, r) => {
          const best = maxPot !== null && isReported(r.potential) && Number(r.potential) === maxPot;
          const txt = isReported(r.potential) ? `${fmtNum(r.potential)} V vs. RHE` : '未报告';
          makeEvidenceCell(td, r, 'potential', txt, best);
        }
      },
      {
        label: '氨法拉第效率 FE',
        render: (td, r) => {
          const best = maxFE !== null && isReported(r.fe) && Number(r.fe) === maxFE;
          const txt = isReported(r.fe) ? `${fmtNum(r.fe)}%` : '未报告';
          makeEvidenceCell(td, r, 'fe', txt, best);
        }
      },
      {
        label: '氨产率',
        render: (td, r) => {
          const isStd = window.ENO3RR_CHARTS.hasStandardAreaYield(r);
          const best = maxYield !== null && isStd && Number(r.yieldRate) === maxYield;
          const txt = window.ENO3RR_CHARTS.formatYieldText(r);
          makeEvidenceCell(td, r, 'yieldRate', txt, best);
        }
      },
      {
        label: '运行稳定性',
        render: (td, r) => {
          const best = maxStab !== null && isReported(r.stability) && Number(r.stability) === maxStab;
          const txt = isReported(r.stability) ? `${fmtNum(r.stability)} h` : '未报告';
          makeEvidenceCell(td, r, 'stability', txt, best);
        }
      },
      {
        label: '综合评分',
        subLabel: `权重：${weightSummary}`,
        render: (td, r, i) => {
          const s = scoreObjs[i];
          if (s.insufficient) {
            td.innerHTML = `<span class="badge badge-muted">数据不足</span> <span class="cat-sub">缺：${esc(
              s.missingDims.join('、')
            )}</span>`;
          } else {
            const best = maxScore !== null && s.total === maxScore;
            if (best) td.className = 'cell-best';
            td.textContent = `${best ? '★ ' : ''}${s.total} 分`;
          }
        }
      },
      {
        label: '文献来源 / 页码',
        render: (td, r) => {
          const src = (r.source || '').trim() || '待补充';
          const loc = (r.location || '').trim();
          td.textContent = loc ? `${src} (${loc})` : src;
        }
      }
    ];

    for (const spec of rowsSpec) {
      const row = body.insertRow();
      const th = document.createElement('th');
      th.scope = 'row';
      if (spec.subLabel) {
        th.innerHTML = `<div>${esc(spec.label)}</div><div class="cat-sub" style="font-weight:400;">${esc(spec.subLabel)}</div>`;
      } else {
        th.textContent = spec.label;
      }
      row.append(th);
      selected.forEach((rec, idx) => {
        const td = row.insertCell();
        spec.render(td, rec, idx);
      });
    }

    region.replaceChildren(table);
  }

  function renderBasket() {
    const container = $('compareBasketChips');
    const selectedRecords = records.filter((r) => selectedIds.includes(r.id));

    renderComparisonMatrix(selectedRecords);
    try {
      localStorage.setItem(BASKET_KEY, JSON.stringify(selectedIds));
    } catch { /* ignore */ }

    if (!selectedRecords.length) {
      container.innerHTML = '<span class="muted">暂未选择催化剂（可在数据库勾选、点击散点图气泡或点击右侧一键选择）</span>';
      return;
    }

    container.innerHTML = selectedRecords
      .map(
        (r) => `
        <span class="chip">
          ${esc(r.catalyst)} (${isReported(r.fe) ? `${esc(fmtNum(r.fe))}%` : 'FE未报告'})
          <button type="button" data-remove-chip="${esc(r.id)}" aria-label="移出 ${esc(r.catalyst)}" title="移出对比篮">×</button>
        </span>
      `
      )
      .join('');

    container.querySelectorAll('[data-remove-chip]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-remove-chip');
        selectedIds = selectedIds.filter((x) => x !== id);
        refreshAll();
      });
    });
  }

  function renderAllCharts() {
    const xMode = $('scatterXMode').value;
    const showPareto = $('togglePareto').checked;
    const selectedRecords = records.filter((r) => selectedIds.includes(r.id));

    const scatterRes = window.ENO3RR_CHARTS.renderScatterChart(
      'scatterCanvas',
      records,
      selectedIds,
      xMode,
      showPareto,
      (clickedRec) => {
        toggleCompareId(clickedRec.id);
      }
    );

    if ($('scatterSubDesc')) {
      const omitNote =
        scatterRes && scatterRes.omittedCount > 0
          ? `（另有 ${scatterRes.omittedCount} 条记录因缺少当前坐标轴指标或产率未折算面积基准而未绘制）`
          : '';
      $('scatterSubDesc').innerHTML = `气泡大小反映运行稳定性，<strong>直接点击气泡</strong>即可加入或移出对比篮${esc(omitNote)}`;
    }

    if ($('radarWeightDesc')) {
      $('radarWeightDesc').textContent = `当前权重：${window.ENO3RR_CHARTS.getWeightSummaryText()}`;
    }

    window.ENO3RR_CHARTS.renderRadarChart('radarCanvas', selectedRecords, records);
    window.ENO3RR_CHARTS.renderGroupChart('groupCanvas', records);

    $('aiReportContent').innerHTML = window.ENO3RR_ANALYZER.generateLocalAnalysis(selectedRecords, records);
  }

  function syncWeightSlidersFromModel() {
    const w = window.ENO3RR_CHARTS.SCORE_WEIGHTS;
    const map = [
      ['fe', 'wValFe'],
      ['yield', 'wValYield'],
      ['potential', 'wValPot'],
      ['stability', 'wValStab'],
      ['cost', 'wValCost']
    ];
    for (const [key, labelId] of map) {
      const pct = Math.round((w[key] || 0) * 100);
      const input = document.querySelector(`[data-weight-key="${key}"]`);
      if (input) input.value = pct;
      if ($(labelId)) $(labelId).textContent = `${pct}%`;
    }
  }

  // ==================== 模块 4：构效核回归预测与实验推荐 ====================
  function renderPredictorPanel() {
    if (!window.ENO3RR_PREDICTOR || !$('predSummaryCards')) return;
    const querySpec = {
      metal: $('predMetal').value.trim() || 'Cu-Co',
      category: $('predCategory').value,
      phType: $('predPhType').value,
      nitrateM: parseFloat($('predNitrateM').value) || 0.1,
      potential: parseFloat($('predPotential').value) || -0.32
    };
    if ($('predPotLabel')) {
      $('predPotLabel').textContent = `${querySpec.potential.toFixed(2)} V vs. RHE`;
    }

    const pred = window.ENO3RR_PREDICTOR.predictAtCondition(querySpec, records);
    const badge = $('predConfidenceBadge');
    const summaryEl = $('predSummaryCards');
    const neighborsWrap = $('predNeighborsWrap');

    if (!pred.ok) {
      badge.textContent = '有效样本不足';
      badge.className = 'badge badge-warn';
      summaryEl.innerHTML = `<p class="muted span-2">${esc(pred.reason)}</p>`;
      neighborsWrap.innerHTML = '';
      return;
    }

    const confTextMap = {
      high: `相似样本支撑充分 (N_eff = ${pred.nEff})`,
      medium: `中等样本支撑 (N_eff = ${pred.nEff})`,
      low: `相似工况样本稀疏 (N_eff = ${pred.nEff}，区间仅供参考)`
    };
    badge.textContent = confTextMap[pred.confidenceLevel] || `N_eff = ${pred.nEff}`;
    badge.className = `badge ${
      pred.confidenceLevel === 'high' ? 'badge-success' : pred.confidenceLevel === 'medium' ? 'badge-info' : 'badge-warn'
    }`;

    const sweep = window.ENO3RR_PREDICTOR.sweepPotentialWindow(querySpec, records);
    const recWindow = sweep.ok ? sweep.recommendedWindow : '待补充样本';

    summaryEl.innerHTML = `
      <div class="pred-kpi-item">
        <span>核回归估计 FE_NH3（非实测值）</span>
        <strong class="text-primary">${pred.feMean}% <small class="muted">± ${pred.feStd}%</small></strong>
      </div>
      <div class="pred-kpi-item">
        <span>估计面积氨产率（非实测值）</span>
        <strong class="text-success">${pred.yieldMean} <small class="muted">± ${pred.yieldStd} ${esc(STD_UNIT)}</small></strong>
      </div>
      <div class="pred-kpi-item">
        <span>推算氨分电流密度 j_NH3</span>
        <strong>${pred.jNH3Mean} <small class="muted">mA cm⁻²</small></strong>
      </div>
      <div class="pred-kpi-item">
        <span>推荐优先探索电位窗口</span>
        <strong class="text-accent">${esc(recWindow)}</strong>
      </div>
    `;

    if (sweep.ok) {
      window.ENO3RR_PREDICTOR.renderSweepChart('predictSweepCanvas', sweep, querySpec.potential);
    }

    neighborsWrap.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>相似参考催化剂（训练集完整样本共 ${pred.poolSize} 条）</th>
            <th>金属 / 类型</th>
            <th>实测电解液与介质</th>
            <th>实测电位</th>
            <th>实测 FE</th>
            <th>实测面积产率</th>
            <th>核相似度 / 权重占比</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${pred.topNeighbors
            .map(
              ({ record: r, similarityPct, weightSharePct }) => `
            <tr>
              <td><strong>${esc(r.catalyst)}</strong></td>
              <td>${esc(r.metal || '未报告')} · <span class="cat-sub">${esc(r.category || '未注明')}</span></td>
              <td>${esc(r.electrolyte || '未报告')} <span class="cat-sub">(${esc(r.phType)})</span></td>
              <td>${fmtNum(r.potential)} V</td>
              <td class="text-primary"><strong>${fmtNum(r.fe)}%</strong></td>
              <td class="text-success"><strong>${fmtNum(r.yieldRate)}</strong> <span class="cat-sub">${esc(STD_UNIT)}</span></td>
              <td><span class="score-pill">${similarityPct}%</span> <span class="cat-sub">（权重 ${weightSharePct}%）</span></td>
              <td>
                <button type="button" class="btn-link" data-pred-add-compare="${esc(r.id)}">${
                selectedIds.includes(r.id) ? '已在对比篮' : '+ 加入对比'
              }</button>
              </td>
            </tr>
          `
            )
            .join('')}
        </tbody>
      </table>
    `;

    neighborsWrap.querySelectorAll('[data-pred-add-compare]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-pred-add-compare');
        if (!selectedIds.includes(id)) toggleCompareId(id);
        renderPredictorPanel();
      });
    });
  }

  function refreshAll() {
    updateKPIs();
    renderTable();
    renderBasket();
    if ($('tab-compare').classList.contains('active')) {
      renderAllCharts();
    }
    if ($('tab-predict') && $('tab-predict').classList.contains('active')) {
      renderPredictorPanel();
    }
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      const isActive = btn.dataset.tab === tabName;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', String(isActive));
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `tab-${tabName}`);
    });
    if (tabName === 'compare') {
      renderAllCharts();
    } else if (tabName === 'predict') {
      renderPredictorPanel();
    }
  }

  // ==================== 导出与安全预检导入 (CSV / JSON / Markdown) ====================
  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  function exportCSV() {
    const headers = [
      'Catalyst',
      'Metal',
      'Category',
      'Electrolyte',
      'pH',
      'Potential_V_vs_RHE',
      'FE_NH3_percent',
      'YieldRate',
      'YieldUnit',
      'RawYieldRate',
      'RawYieldUnit',
      'Loading_mg_cm2',
      'Stability_h',
      'IsPrecious',
      'Year',
      'Source',
      'Location',
      'Notes',
      'Quote_Potential',
      'Quote_FE',
      'Quote_Yield'
    ];
    const cellVal = (v) => (v === null || v === undefined ? '' : String(v));
    const rows = records.map((r) =>
      [
        r.catalyst,
        r.metal,
        r.category,
        r.electrolyte,
        r.phType,
        cellVal(r.potential),
        cellVal(r.fe),
        cellVal(r.yieldRate),
        r.yieldUnit || '',
        cellVal(r.rawYieldRate),
        r.rawYieldUnit || '',
        cellVal(r.loadingMgCm2),
        cellVal(r.stability),
        typeof r.isPrecious === 'boolean' ? String(r.isPrecious) : '',
        cellVal(r.year),
        r.source || '',
        r.location || '',
        r.notes || '',
        r.evidence?.potential?.quote || '',
        r.evidence?.fe?.quote || '',
        r.evidence?.yieldRate?.quote || ''
      ]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(',')
    );
    downloadFile('eNO3RR_dataset.csv', '\uFEFF' + [headers.join(','), ...rows].join('\n'), 'text/csv;charset=utf-8;');
    showToast(`已导出 ${records.length} 条记录至 CSV（保留原值、原单位与未报告状态）`, 'success');
  }

  function splitCSVRow(line) {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (inQuotes) throw new Error('引号未闭合');
    out.push(cur);
    return out.map((s) => s.trim());
  }

  function recordDuplicateKey(r) {
    return [
      String(r.catalyst || '').trim().toLowerCase(),
      String(r.electrolyte || '').trim().toLowerCase(),
      isReported(r.potential) ? String(Number(r.potential)) : 'null',
      isReported(r.fe) ? String(Number(r.fe)) : 'null',
      isReported(r.yieldRate)
        ? `std:${Number(r.yieldRate)}`
        : isReported(r.rawYieldRate)
        ? `raw:${Number(r.rawYieldRate)}:${r.rawYieldUnit}`
        : 'null'
    ].join('|');
  }

  /**
   * 在临时内存中严格校验单条导入记录，绝不污染原数据库
   */
  function validateRawImportItem(item, locLabel, idxNum) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: `${locLabel}：记录结构不是有效对象` };
    }
    const cat = String(item.catalyst ?? '').trim();
    if (!cat) {
      return { error: `${locLabel}：缺少必填字段「催化剂名称 (Catalyst)」` };
    }
    if (/^[-+]?\d+(?:\.\d+)?$/.test(cat)) {
      return { error: `${locLabel}（"${cat}"）：催化剂名称不能为纯数字` };
    }

    const checkNumField = (rawVal, fieldLabel, minVal, maxVal, integerOnly = false) => {
      if (rawVal === null || rawVal === undefined || String(rawVal).trim() === '') {
        return { ok: true, value: null };
      }
      if (typeof rawVal === 'boolean') {
        return { ok: false, reason: `${fieldLabel} 类型错误（不能为布尔值）` };
      }
      const n = Number(String(rawVal).trim());
      if (!Number.isFinite(n)) {
        return { ok: false, reason: `${fieldLabel}（「${rawVal}」）不是有效数字` };
      }
      if (integerOnly && !Number.isInteger(n)) {
        return { ok: false, reason: `${fieldLabel}（「${rawVal}」）须为整数` };
      }
      if (minVal !== null && n < minVal) {
        return { ok: false, reason: `${fieldLabel}（${n}）低于合理下限 ${minVal}` };
      }
      if (maxVal !== null && n > maxVal) {
        return { ok: false, reason: `${fieldLabel}（${n}）超出合理上限 ${maxVal}` };
      }
      return { ok: true, value: n };
    };

    const potCheck = checkNumField(item.potential, '工作电位', -5, 2);
    if (!potCheck.ok) return { error: `${locLabel}（${cat}）：${potCheck.reason}` };

    const feCheck = checkNumField(item.fe, '法拉第效率 FE', 0, 100);
    if (!feCheck.ok) return { error: `${locLabel}（${cat}）：${feCheck.reason}` };

    const stabCheck = checkNumField(item.stability, '运行稳定性', 0, 100000);
    if (!stabCheck.ok) return { error: `${locLabel}（${cat}）：${stabCheck.reason}` };

    const yearCheck = checkNumField(item.year, '发表年份', 1950, 2100, true);
    if (!yearCheck.ok) return { error: `${locLabel}（${cat}）：${yearCheck.reason}` };

    const loadCheck = checkNumField(item.loadingMgCm2, '催化剂负载量', 0, 1000);
    if (!loadCheck.ok) return { error: `${locLabel}（${cat}）：${loadCheck.reason}` };

    const yStdCheck = checkNumField(item.yieldRate, '氨产率', 0, 1e6);
    if (!yStdCheck.ok) return { error: `${locLabel}（${cat}）：${yStdCheck.reason}` };

    const yRawCheck = checkNumField(item.rawYieldRate, '原文氨产率', 0, 1e8);
    if (!yRawCheck.ok) return { error: `${locLabel}（${cat}）：${yRawCheck.reason}` };

    // 校验产率单位与统一标准化
    let yieldRate = null;
    let yieldUnit = STD_UNIT;
    let rawYieldRate = null;
    let rawYieldUnit = '';

    const unitToUse = String(item.rawYieldUnit || item.yieldUnit || '').trim();
    const valToConvert = yRawCheck.value !== null ? yRawCheck.value : yStdCheck.value;

    if (valToConvert !== null) {
      const norm = window.ENO3RR_EXTRACTOR.normalizeYield(valToConvert, unitToUse || STD_UNIT, loadCheck.value);
      if (!norm.validUnit) {
        return { error: `${locLabel}（${cat}）：${norm.note || `无效产率单位 "${unitToUse}"`}` };
      }
      rawYieldRate = norm.rawValue;
      rawYieldUnit = norm.rawUnit;
      yieldRate = norm.value;
      yieldUnit = norm.unit;
    } else if (unitToUse && unitToUse !== STD_UNIT) {
      const checkU = window.ENO3RR_EXTRACTOR.normalizeYield(1, unitToUse, null);
      if (!checkU.validUnit) {
        return { error: `${locLabel}（${cat}）：无效产率单位「${unitToUse}」` };
      }
    }

    let isPrecious = null;
    if (typeof item.isPrecious === 'boolean') isPrecious = item.isPrecious;
    else if (String(item.isPrecious ?? '').trim() !== '') {
      const ps = String(item.isPrecious).trim().toLowerCase();
      if (['true', '1', '是', 'yes'].includes(ps)) isPrecious = true;
      else if (['false', '0', '否', 'no'].includes(ps)) isPrecious = false;
      else return { error: `${locLabel}（${cat}）：是否贵金属字段（「${item.isPrecious}」）无法识别` };
    }

    const evidence = item.evidence && typeof item.evidence === 'object' ? { ...item.evidence } : {};
    if (item._quotePotential && potCheck.value !== null && !evidence.potential) {
      evidence.potential = { quote: item._quotePotential, match: '', extractedValue: potCheck.value, extractedUnit: 'V vs. RHE', manualEdited: false };
    }
    if (item._quoteFE && feCheck.value !== null && !evidence.fe) {
      evidence.fe = { quote: item._quoteFE, match: '', extractedValue: feCheck.value, extractedUnit: '%', manualEdited: false };
    }
    if (item._quoteYield && (yieldRate !== null || rawYieldRate !== null) && !evidence.yieldRate) {
      evidence.yieldRate = { quote: item._quoteYield, match: '', extractedValue: yieldRate, extractedRawValue: rawYieldRate, extractedRawUnit: rawYieldUnit, manualEdited: false };
    }

    const cleanRec = normalizeLegacyRecord(
      {
        id: item.id || `cat-imp-${Date.now()}-${idxNum}`,
        catalyst: cat,
        metal: String(item.metal ?? '').trim(),
        category: String(item.category ?? '').trim(),
        electrolyte: String(item.electrolyte ?? '').trim(),
        phType: String(item.phType ?? '').trim() || '未注明',
        potential: potCheck.value,
        fe: feCheck.value,
        yieldRate,
        yieldUnit,
        rawYieldRate,
        rawYieldUnit,
        loadingMgCm2: loadCheck.value,
        stability: stabCheck.value,
        isPrecious,
        year: yearCheck.value,
        source: String(item.source ?? '').trim(),
        location: String(item.location ?? '').trim(),
        notes: String(item.notes ?? '').trim(),
        evidence
      },
      idxNum
    );

    return { record: cleanRec };
  }

  /**
   * 预检 CSV 或 JSON 文本（纯函数，零副作用）
   */
  function preflightImportText(text, filename, existingRecords) {
    const errors = [];
    const rawItems = [];
    const isCSV = filename.toLowerCase().endsWith('.csv');

    if (isCSV) {
      const rawLines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
      let headerCols = null;
      for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
        const line = rawLines[lineIdx];
        if (!line.trim()) continue;
        const lineNo = lineIdx + 1;
        let cols;
        try {
          cols = splitCSVRow(line);
        } catch (err) {
          errors.push(`第 ${lineNo} 行：CSV 语法错误（${err.message}）`);
          continue;
        }
        if (!headerCols) {
          headerCols = cols.map((h) => h.toLowerCase().trim());
          if (!headerCols.some((h) => h.includes('catalyst') || h.includes('催化剂'))) {
            errors.push(`第 ${lineNo} 行：缺少表头列 Catalyst（催化剂名称）`);
            break;
          }
          continue;
        }
        const col = (names) => {
          for (const n of names) {
            const i = headerCols.findIndex((h) => h === n || h.includes(n));
            if (i !== -1 && cols[i] !== undefined) return cols[i];
          }
          return '';
        };
        rawItems.push({
          locLabel: `第 ${lineNo} 行`,
          data: {
            catalyst: col(['catalyst', '催化剂']),
            metal: col(['metal', '金属']),
            category: col(['category', '类型']),
            electrolyte: col(['electrolyte', '电解液']),
            phType: col(['ph', '酸碱']),
            potential: col(['potential', '电位']),
            fe: col(['fe_nh3', 'fe', '法拉第']),
            yieldRate: col(['yieldrate', '氨产率', '产率']),
            yieldUnit: col(['yieldunit', '产率单位', '单位']),
            rawYieldRate: col(['rawyieldrate', '原文产率']),
            rawYieldUnit: col(['rawyieldunit', '原文单位']),
            loadingMgCm2: col(['loading', '负载量']),
            stability: col(['stability', '稳定性']),
            isPrecious: col(['isprecious', '贵金属']),
            year: col(['year', '年份']),
            source: col(['source', '来源']),
            location: col(['location', '页码']),
            notes: col(['notes', '备注']),
            _quotePotential: col(['quote_potential']),
            _quoteFE: col(['quote_fe']),
            _quoteYield: col(['quote_yield'])
          }
        });
      }
      if (!headerCols && !errors.length) {
        errors.push('文件为空，未检测到有效表头与数据');
      }
    } else {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        return {
          validNew: [],
          duplicates: [],
          allValid: [],
          errors: [`JSON 语法解析失败：${err.message}`]
        };
      }
      if (!Array.isArray(parsed)) {
        return {
          validNew: [],
          duplicates: [],
          allValid: [],
          errors: ['JSON 根节点必须为实验记录数组 ([...])']
        };
      }
      parsed.forEach((obj, idx) => {
        rawItems.push({ locLabel: `记录 #${idx + 1}`, data: obj });
      });
      if (!rawItems.length) {
        errors.push('JSON 数组为空，没有可导入的记录');
      }
    }

    const existingKeys = new Set(existingRecords.map(recordDuplicateKey));
    const seenInFile = new Set();
    const validNew = [];
    const duplicates = [];
    const allValid = [];

    rawItems.forEach((entry, i) => {
      const res = validateRawImportItem(entry.data, entry.locLabel, i + 1);
      if (res.error) {
        errors.push(res.error);
        return;
      }
      const key = recordDuplicateKey(res.record);
      allValid.push(res.record);
      if (existingKeys.has(key) || seenInFile.has(key)) {
        duplicates.push(res.record);
      } else {
        seenInFile.add(key);
        validNew.push(res.record);
      }
    });

    return { validNew, duplicates, allValid, errors };
  }

  function openImportPreviewModal(filename, report) {
    pendingImportState = report;
    $('importModalTitle').textContent = `导入预检 · ${filename}`;

    const hasErrors = report.errors.length > 0;
    const errHtml = hasErrors
      ? `
        <div class="mt-10">
          <strong style="color:var(--danger);font-size:0.84rem;">❌ 发现 ${report.errors.length} 处校验错误（为保护现有数据库 ${records.length} 条记录与对比篮 ${selectedIds.length} 项保持原样，本次导入已拦截）：</strong>
          <ul class="import-error-list mt-8">
            ${report.errors.map((e) => `<li>${esc(e)}</li>`).join('')}
          </ul>
        </div>
      `
      : `<p class="status-banner mt-10">✅ 全部条目已通过格式、数值范围与单位校验。请选择下方导入方式后确认写入。</p>`;

    $('importSummaryBox').innerHTML = `
      <div class="import-stats">
        <div class="import-stat-card">
          <span class="cat-sub">可新增记录</span>
          <strong class="text-success">${report.validNew.length}</strong>
        </div>
        <div class="import-stat-card">
          <span class="cat-sub">重复记录</span>
          <strong class="text-accent">${report.duplicates.length}</strong>
        </div>
        <div class="import-stat-card">
          <span class="cat-sub">错误记录</span>
          <strong style="color:var(--danger);">${report.errors.length}</strong>
        </div>
      </div>
      ${errHtml}
    `;

    const modeSection = $('importModeSection');
    const confirmBtn = $('btnConfirmImport');
    const replaceRadio = document.querySelector('input[name="importMode"][value="merge"]');
    if (replaceRadio) replaceRadio.checked = true;
    $('chkConfirmReplaceAll').checked = false;
    $('replaceConfirmRow').classList.add('hidden');

    if (hasErrors) {
      modeSection.classList.add('hidden');
      confirmBtn.disabled = true;
      confirmBtn.textContent = '存在错误（已阻止写入）';
    } else if (report.allValid.length === 0) {
      modeSection.classList.add('hidden');
      confirmBtn.disabled = true;
      confirmBtn.textContent = '无可导入记录';
    } else {
      modeSection.classList.remove('hidden');
      confirmBtn.disabled = false;
      confirmBtn.textContent = `确认合并新增 (${report.validNew.length} 条)`;
    }

    $('importModal').classList.remove('hidden');
  }

  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(okMsg, 'success');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(okMsg, 'success');
    }
  }

  // ==================== 事件绑定 ====================
  function bindEvents() {
    const tabBtns = Array.from(document.querySelectorAll('.tab-btn'));
    tabBtns.forEach((btn, idx) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : -1) + tabBtns.length) % tabBtns.length;
          tabBtns[nextIdx].focus();
          switchTab(tabBtns[nextIdx].dataset.tab);
        }
      });
    });

    // 首屏双核心入口
    $('btnHeroSample').addEventListener('click', () => {
      switchTab('extract');
      loadSampleAndExtract(0);
      showToast('已在同一视图载入示例原句、提取结果与待校对提示', 'info');
    });

    // 一键演示完整流程
    $('btnOneClickDemo').addEventListener('click', () => {
      switchTab('extract');
      loadSampleAndExtract(0);
      showToast('步骤 1/2：已完成示例文献抽取与原句溯源高亮', 'info');

      setTimeout(() => {
        const catName = $('extCatalyst').value.trim();
        const existing = records.find((r) => r.catalyst === catName);
        if (!existing) {
          addExtractedRecord(true);
        } else {
          if (!selectedIds.includes(existing.id)) {
            if (selectedIds.length >= 5) selectedIds.pop();
            selectedIds.unshift(existing.id);
          }
          refreshAll();
          switchTab('compare');
          showToast(`步骤 2/2：已载入「${catName}」进入多维图表与原文证据对照`, 'success');
        }
      }, 900);
    });

    // 原文高亮词点击或键盘定位右侧表单字段
    function focusTargetFromMark(e) {
      const mark = e.target.closest('[data-target-input]');
      if (!mark) return;
      const input = $(mark.getAttribute('data-target-input'));
      if (!input) return;
      input.focus();
      input.classList.remove('input-flash');
      void input.offsetWidth;
      input.classList.add('input-flash');
    }
    $('highlightedText').addEventListener('click', focusTargetFromMark);
    $('highlightedText').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        focusTargetFromMark(e);
      }
    });

    // 数据库列排序
    document.querySelectorAll('.sort-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-sort');
        if (sortState.key === key) {
          sortState.asc = !sortState.asc;
        } else {
          sortState.key = key;
          sortState.asc = false;
        }
        document.querySelectorAll('.sort-btn').forEach((b) => {
          b.classList.toggle('active', b === btn);
          b.textContent = b === btn ? (sortState.asc ? '↑' : '↓') : '⇅';
        });
        renderTable();
      });
    });

    // 主题切换
    $('btnToggleTheme').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark');
      if ($('tab-compare').classList.contains('active')) {
        renderAllCharts();
      }
      if ($('tab-predict') && $('tab-predict').classList.contains('active')) {
        renderPredictorPanel();
      }
    });

    // 本地提取与 LLM 提取
    $('btnExtractLocal').addEventListener('click', runLocalExtraction);

    $('btnExtractLLM').addEventListener('click', async () => {
      const raw = $('paperTextInput').value.trim();
      if (!raw) return showStatus('请先输入或加载一段文献文本。', true);
      if (!apiConfig.apiKey || !apiConfig.baseUrl) {
        openApiModal();
        return showStatus('请先配置大语言模型接口，或直接使用离线免 Key 本地智能提取。', true);
      }
      const host = getServiceHostLabel(apiConfig.baseUrl);
      showStatus(`🤖 正在将当前文本发送至 ${host} (${apiConfig.model}) 进行结构化提取...`);
      try {
        const result = await window.ENO3RR_EXTRACTOR.extractWithLLM(
          raw,
          apiConfig,
          $('paperSourceInput').value.trim(),
          $('paperLocationInput').value.trim()
        );
        const localShadow = window.ENO3RR_EXTRACTOR.extractLocally(
          raw,
          $('paperSourceInput').value.trim(),
          $('paperLocationInput').value.trim()
        );
        handleExtractionResult(result, raw);
        if ((result.candidates?.length || 1) === 1 && (localShadow.candidates?.length || 1) === 1) {
          renderDualChannelDiff(localShadow.record, result.record);
        }
        showStatus(`🤖 大模型 (${apiConfig.model}) 提取并完成双通道交叉校验！请对照原句核验后入库。`);
      } catch (err) {
        showStatus(err.message, true);
      }
    });

    $('extractedForm').addEventListener('input', updateReview);

    // 清空提取区
    $('btnClearInput').addEventListener('click', () => {
      $('paperSourceInput').value = '';
      $('paperLocationInput').value = '';
      $('paperTextInput').value = '';
      $('uploadFileName').textContent = '支持点击选择或拖拽文本型 PDF 论文（本地离线解析前 8 页，不上传服务器）';
      extractionSession = {
        rawText: '',
        candidates: [],
        selectedCandidateIdx: -1,
        baseline: null,
        yieldMeta: { rawYieldRate: null, rawYieldUnit: '', yieldUnit: STD_UNIT, loadingMgCm2: null }
      };
      clearFormFieldsOnly();
      $('candidateSelectorBox').classList.add('hidden');
      $('reviewFields').classList.add('hidden');
      $('reviewSummary').classList.add('hidden');
      $('highlightBox').classList.add('hidden');
      $('extractStatus').classList.add('hidden');
    });

    // 论文上传与拖拽
    $('fileUploadPaper').addEventListener('change', async (e) => {
      await handlePaperFile(e.target.files?.[0]);
      e.target.value = '';
    });

    const dropZone = $('dropZoneUpload');
    ['dragenter', 'dragover'].forEach((evtName) => {
      dropZone.addEventListener(evtName, (e) => {
        e.preventDefault();
        dropZone.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach((evtName) => {
      dropZone.addEventListener(evtName, (e) => {
        e.preventDefault();
        dropZone.classList.remove('dragover');
      });
    });
    dropZone.addEventListener('drop', (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (file) handlePaperFile(file);
    });

    // 能斯特参比电极电位换算器 (Ag/AgCl, SCE, Hg/HgO -> V vs. RHE)
    if ($('btnToggleRHE')) {
      $('btnToggleRHE').addEventListener('click', () => {
        $('rheConverterBox').classList.toggle('hidden');
        if (!$('rheInputPh').value) {
          const phSel = $('extPhType').value;
          if (phSel.includes('碱性')) $('rheInputPh').value = '14';
          else if (phSel.includes('中性')) $('rheInputPh').value = '7';
          else if (phSel.includes('酸性')) $('rheInputPh').value = '0.3';
        }
      });
      $('btnApplyRHE').addEventListener('click', () => {
        const eMeas = parseOptionalNumber($('rheInputPot').value);
        const refType = $('rheRefType').value;
        const phVal = parseOptionalNumber($('rheInputPh').value);
        if (eMeas === null || phVal === null) {
          showStatus('请填写实测电位数值与溶液 pH 值后再执行 RHE 折算。', true);
          return;
        }
        const eRHE = window.ENO3RR_VALIDATOR.convertToRHE(eMeas, refType, phVal);
        if (eRHE === null) {
          showStatus('溶液 pH 超出合理范围 [-1, 16]，请核对。', true);
          return;
        }
        $('extPotential').value = String(eRHE);
        $('rheConverterBox').classList.add('hidden');
        updateReview();
        showStatus(`✅ 已按 25 °C 能斯特方程将 ${eMeas} V (vs. ${refType}, pH=${phVal}) 折算为 ${eRHE} V vs. RHE。`);
      });
    }

    // 模块 4：构效预测与实验推荐交互绑定
    if ($('btnRunPredict')) {
      $('btnRunPredict').addEventListener('click', renderPredictorPanel);
      ['predMetal', 'predCategory', 'predPhType', 'predNitrateM', 'predPotential'].forEach((id) => {
        $(id)?.addEventListener('input', renderPredictorPanel);
        $(id)?.addEventListener('change', renderPredictorPanel);
      });
      document.querySelectorAll('#predQuickPresets [data-pred-metal]').forEach((pill) => {
        pill.addEventListener('click', () => {
          document.querySelectorAll('#predQuickPresets .sample-pill').forEach((p) => p.classList.toggle('active', p === pill));
          $('predMetal').value = pill.getAttribute('data-pred-metal');
          $('predCategory').value = pill.getAttribute('data-pred-cat');
          $('predPhType').value = pill.getAttribute('data-pred-ph');
          $('predNitrateM').value = pill.getAttribute('data-pred-conc');
          $('predPotential').value = pill.getAttribute('data-pred-pot');
          renderPredictorPanel();
        });
      });
    }

    // 多基准产率单位换算器（统一共用 normalizeYield，保留原值、原单位与全有效数字）
    $('btnToggleConverter').addEventListener('click', () => {
      $('unitConverterBox').classList.toggle('hidden');
      const isMass = /cat/.test($('convFromUnit').value);
      $('convLoadingVal').classList.toggle('hidden', !isMass);
    });
    $('convFromUnit').addEventListener('change', () => {
      const isMass = /cat/.test($('convFromUnit').value);
      $('convLoadingVal').classList.toggle('hidden', !isMass);
    });
    $('btnApplyConvert').addEventListener('click', () => {
      const rawVal = parseOptionalNumber($('convInputVal').value);
      const unit = $('convFromUnit').value;
      const loading = parseOptionalNumber($('convLoadingVal').value);
      if (rawVal === null || rawVal < 0) {
        showStatus('请输入大于或等于 0 的原文氨产率数值。', true);
        return;
      }
      const converted = window.ENO3RR_EXTRACTOR.normalizeYield(rawVal, unit, loading);
      if (!converted.validUnit) {
        showStatus(converted.note, true);
        return;
      }
      extractionSession.yieldMeta = {
        rawYieldRate: converted.rawValue,
        rawYieldUnit: converted.rawUnit,
        yieldUnit: converted.unit,
        loadingMgCm2: loading
      };
      if (converted.value !== null) {
        $('extYield').value = String(converted.value);
        $('unitConverterBox').classList.add('hidden');
        showStatus(`✅ ${converted.note || `已换算为 ${fmtNum(converted.value)} ${STD_UNIT}`}`);
      } else {
        // 质量归一化产率且未填负载量：保留原值与原单位，不写入面积产率输入框
        $('extYield').value = '';
        showStatus(`ℹ️ ${converted.note}`);
      }
      updateReview();
    });

    // 高清图表导出
    document.querySelectorAll('[data-export-chart]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const canvasId = btn.getAttribute('data-export-chart');
        const filename = btn.getAttribute('data-export-name') || 'chart.png';
        const canvas = $(canvasId);
        if (!canvas) return;
        const dataUrl = window.ENO3RR_CHARTS.canvasToPNG(canvas) || canvas.toDataURL('image/png', 1.0);
        const link = document.createElement('a');
        link.href = dataUrl;
        link.download = filename;
        link.click();
        showToast(`已导出图表 ${filename}`, 'success');
      });
    });

    // 提取表单提交
    $('extractedForm').addEventListener('submit', (e) => {
      e.preventDefault();
      addExtractedRecord(false);
    });
    $('btnAddAndCompare').addEventListener('click', () => addExtractedRecord(true));

    // 原文证据弹窗关闭
    $('btnCloseEvidenceModal').addEventListener('click', () => $('evidenceModal').classList.add('hidden'));
    $('btnCloseEvidenceBtn').addEventListener('click', () => $('evidenceModal').classList.add('hidden'));

    // 编辑/手动新增弹窗（检测人工修改并保留原始提取值）
    $('btnAddManual').addEventListener('click', () => openEditModal(null));
    $('btnCloseEditModal').addEventListener('click', () => $('editModal').classList.add('hidden'));
    $('btnCancelEdit').addEventListener('click', () => $('editModal').classList.add('hidden'));
    $('editRecordForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const id = $('editId').value;
      const oldRec = id ? records.find((r) => r.id === id) : null;
      const ev = oldRec?.evidence ? JSON.parse(JSON.stringify(oldRec.evidence)) : {};

      const newPot = parseOptionalNumber($('editPotential').value);
      const newFE = parseOptionalNumber($('editFE').value);
      const newYield = parseOptionalNumber($('editYield').value);
      const newStab = parseOptionalNumber($('editStability').value);
      const newLoc = $('editLocation').value.trim();

      const trackManualEdit = (key, oldVal, nextVal, unitStr) => {
        if (!oldRec) return;
        if (oldVal === nextVal) return;
        if (ev[key]) {
          ev[key].manualEdited = true;
          if (newLoc) ev[key].location = newLoc;
        } else {
          ev[key] = {
            quote: '',
            match: '',
            extractedValue: oldVal,
            extractedUnit: unitStr,
            location: newLoc,
            manualEdited: true
          };
        }
      };

      trackManualEdit('potential', oldRec?.potential ?? null, newPot, 'V vs. RHE');
      trackManualEdit('fe', oldRec?.fe ?? null, newFE, '%');
      trackManualEdit('yieldRate', oldRec?.yieldRate ?? null, newYield, STD_UNIT);
      trackManualEdit('stability', oldRec?.stability ?? null, newStab, 'h');

      const precStr = $('editPrecious').value;
      const isPrecious = precStr === 'true' ? true : precStr === 'false' ? false : null;

      let yieldUnit = STD_UNIT;
      let rawYieldRate = newYield;
      let rawYieldUnit = newYield !== null ? STD_UNIT : '';

      if (oldRec) {
        if (newYield === oldRec.yieldRate) {
          yieldUnit = oldRec.yieldUnit || STD_UNIT;
          rawYieldRate = oldRec.rawYieldRate;
          rawYieldUnit = oldRec.rawYieldUnit || '';
        } else if (newYield !== null && isReported(oldRec.rawYieldRate) && oldRec.rawYieldUnit) {
          rawYieldRate = oldRec.rawYieldRate;
          rawYieldUnit = oldRec.rawYieldUnit;
        }
      }

      const payload = normalizeLegacyRecord({
        id: id || 'cat-' + Date.now(),
        catalyst: $('editCatalyst').value.trim(),
        metal: $('editMetal').value.trim(),
        category: $('editCategory').value.trim(),
        electrolyte: $('editElectrolyte').value.trim(),
        phType: $('editPhType').value,
        potential: newPot,
        fe: newFE,
        yieldRate: newYield,
        yieldUnit,
        rawYieldRate,
        rawYieldUnit,
        loadingMgCm2: oldRec?.loadingMgCm2 ?? null,
        stability: newStab,
        isPrecious,
        year: parseOptionalNumber($('editYear').value),
        source: $('editSource').value.trim(),
        location: newLoc,
        notes: $('editNotes').value.trim(),
        evidence: ev
      });

      if (id) {
        const idx = records.findIndex((r) => r.id === id);
        if (idx !== -1) records[idx] = payload;
        showToast(`已保存对「${payload.catalyst}」的修改`, 'success');
      } else {
        records.unshift(payload);
        showToast(`已新增「${payload.catalyst}」`, 'success');
      }
      saveRecords();
      $('editModal').classList.add('hidden');
      refreshAll();
    });

    // 筛选与跳转
    $('clearFilters').addEventListener('click', () => {
      $('filterSearch').value = '';
      $('filterPh').value = $('filterMetalType').value = 'all';
      $('filterMinFE').value = '0';
      $('filterMinFELabel').textContent = '0%';
      renderTable();
      $('filterSearch').focus();
    });
    $('viewSelection').addEventListener('click', () => {
      switchTab('compare');
      $('comparisonMatrix').focus();
    });

    $('filterSearch').addEventListener('input', renderTable);
    $('filterPh').addEventListener('change', renderTable);
    $('filterMetalType').addEventListener('change', renderTable);
    $('filterMinFE').addEventListener('input', (e) => {
      $('filterMinFELabel').textContent = `${e.target.value}%`;
      renderTable();
    });

    // 导出、安全预检导入与受保护重置
    $('btnExportCSV').addEventListener('click', exportCSV);
    $('btnExportJSON').addEventListener('click', () => {
      downloadFile('eNO3RR_dataset.json', JSON.stringify(records, null, 2), 'application/json');
      showToast(`已导出 ${records.length} 条记录至 JSON`, 'success');
    });

    $('fileImportJSON').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const report = preflightImportText(text, file.name, records);
        openImportPreviewModal(file.name, report);
      } catch (err) {
        showToast('读取导入文件失败：' + err.message, 'error');
      } finally {
        e.target.value = '';
      }
    });

    // 导入模式切换（合并 vs 整库替换确认）
    document.querySelectorAll('input[name="importMode"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        if (!pendingImportState || pendingImportState.errors.length) return;
        const mode = document.querySelector('input[name="importMode"]:checked')?.value || 'merge';
        const isReplace = mode === 'replace';
        $('replaceConfirmRow').classList.toggle('hidden', !isReplace);
        if (isReplace) {
          $('btnConfirmImport').disabled = !$('chkConfirmReplaceAll').checked;
          $('btnConfirmImport').textContent = `确认整库替换 (${pendingImportState.allValid.length} 条)`;
        } else {
          $('btnConfirmImport').disabled = false;
          $('btnConfirmImport').textContent = `确认合并新增 (${pendingImportState.validNew.length} 条)`;
        }
      });
    });

    $('chkConfirmReplaceAll').addEventListener('change', (e) => {
      const mode = document.querySelector('input[name="importMode"]:checked')?.value;
      if (mode === 'replace' && pendingImportState && !pendingImportState.errors.length) {
        $('btnConfirmImport').disabled = !e.target.checked;
      }
    });

    $('btnConfirmImport').addEventListener('click', () => {
      if (!pendingImportState || pendingImportState.errors.length) return;
      const mode = document.querySelector('input[name="importMode"]:checked')?.value || 'merge';
      if (mode === 'replace') {
        if (!$('chkConfirmReplaceAll').checked) return;
        records = [...pendingImportState.allValid];
        selectedIds = records.slice(0, 4).map((r) => r.id);
        saveRecords();
        refreshAll();
        showToast(`已完成整库替换，当前共 ${records.length} 条记录`, 'success');
      } else {
        if (pendingImportState.validNew.length > 0) {
          records = [...pendingImportState.validNew, ...records];
          saveRecords();
          refreshAll();
        }
        showToast(
          `安全合并完成：新增 ${pendingImportState.validNew.length} 条，跳过重复 ${pendingImportState.duplicates.length} 条（原有对比篮保持不变）`,
          'success'
        );
      }
      pendingImportState = null;
      $('importModal').classList.add('hidden');
    });

    $('btnCloseImportModal').addEventListener('click', () => {
      pendingImportState = null;
      $('importModal').classList.add('hidden');
    });
    $('btnCancelImport').addEventListener('click', () => {
      pendingImportState = null;
      $('importModal').classList.add('hidden');
    });

    $('btnResetData').addEventListener('click', () => {
      if (!window.confirm(`确定要将数据库恢复为 16 条预置数据吗？当前库中的新增或修改内容将被覆盖。`)) return;
      records = window.ENO3RR_PRESET_DATA.map(normalizeLegacyRecord);
      selectedIds = records.slice(0, 4).map((r) => r.id);
      saveRecords();
      refreshAll();
      showToast('已恢复 16 条预置代表性数据集', 'info');
    });

    // 图表与权重调节
    $('scatterXMode').addEventListener('change', renderAllCharts);
    $('togglePareto').addEventListener('change', renderAllCharts);
    $('btnQuickSelectTop').addEventListener('click', () => {
      const eligible = records
        .map((r) => ({ r, s: window.ENO3RR_CHARTS.computeScores(r, records) }))
        .filter((x) => !x.s.insufficient)
        .sort((a, b) => b.s.total - a.s.total);
      selectedIds = eligible.slice(0, 4).map((x) => x.r.id);
      refreshAll();
      showToast(`已在指标齐全的记录中按当前权重选出 Top ${selectedIds.length}`, 'success');
    });
    $('btnClearBasket').addEventListener('click', () => {
      selectedIds = [];
      refreshAll();
    });

    $('btnToggleWeights').addEventListener('click', () => {
      $('weightTunerPanel').classList.toggle('hidden');
      syncWeightSlidersFromModel();
    });

    document.querySelectorAll('[data-weight-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const presetKey = btn.getAttribute('data-weight-preset');
        const preset = window.ENO3RR_CHARTS.WEIGHT_PRESETS[presetKey];
        if (!preset) return;
        const applied = window.ENO3RR_CHARTS.setScoreWeights(preset);
        try {
          localStorage.setItem(WEIGHTS_KEY, JSON.stringify(applied));
        } catch { /* ignore */ }
        syncWeightSlidersFromModel();
        refreshAll();
        showToast(`已切换评价权重：${btn.textContent}`, 'info');
      });
    });

    document.querySelectorAll('[data-weight-key]').forEach((slider) => {
      slider.addEventListener('input', () => {
        const raw = {};
        document.querySelectorAll('[data-weight-key]').forEach((s) => {
          raw[s.getAttribute('data-weight-key')] = parseFloat(s.value) || 0;
        });
        const applied = window.ENO3RR_CHARTS.setScoreWeights(raw);
        try {
          localStorage.setItem(WEIGHTS_KEY, JSON.stringify(applied));
        } catch { /* ignore */ }
        syncWeightSlidersFromModel();
        refreshAll();
      });
    });

    // 报告复制与导出
    $('btnCopyMatrixMd').addEventListener('click', () => {
      const selected = records.filter((r) => selectedIds.includes(r.id));
      if (!selected.length) return showToast('请先选择至少 1 个催化剂', 'warn');
      const md = window.ENO3RR_ANALYZER.generateMarkdownReport(selected, records);
      copyText(md, '已复制 Markdown 对比表与分析摘要');
    });

    $('btnDownloadReportMd').addEventListener('click', () => {
      const selected = records.filter((r) => selectedIds.includes(r.id));
      if (!selected.length) return showToast('请先选择至少 1 个催化剂', 'warn');
      const md = window.ENO3RR_ANALYZER.generateMarkdownReport(selected, records);
      downloadFile('eNO3RR_Comparison_Report.md', md, 'text/markdown;charset=utf-8;');
      showToast('已下载 eNO3RR_Comparison_Report.md', 'success');
    });

    $('btnCopyReportText').addEventListener('click', () => {
      const text = $('aiReportContent').innerText.trim();
      if (!text) return;
      copyText(text, '已复制对比分析报告文本');
    });

    $('btnAnalyzeLocal').addEventListener('click', () => {
      const selectedRecords = records.filter((r) => selectedIds.includes(r.id));
      $('aiReportContent').innerHTML = window.ENO3RR_ANALYZER.generateLocalAnalysis(selectedRecords, records);
      showToast('已更新本地对比分析报告', 'success');
    });

    $('btnAnalyzeLLM').addEventListener('click', async () => {
      const selectedRecords = records.filter((r) => selectedIds.includes(r.id));
      if (selectedRecords.length < 2) {
        $('aiReportContent').innerHTML = '<p class="muted">请至少选择 2 组催化剂再调用 LLM 深度分析。</p>';
        return;
      }
      if (!apiConfig.apiKey || !apiConfig.baseUrl) {
        openApiModal();
        return;
      }
      const host = getServiceHostLabel(apiConfig.baseUrl);
      $('aiReportContent').innerHTML = `<p class="muted">🤖 正在将所选催化剂摘要发送至 ${esc(host)} (${esc(
        apiConfig.model
      )}) 生成分析报告...</p>`;
      try {
        const html = await window.ENO3RR_ANALYZER.generateLLMAnalysis(selectedRecords, apiConfig);
        $('aiReportContent').innerHTML = html;
      } catch (err) {
        $('aiReportContent').innerHTML = `<p style="color:var(--danger);">${esc(err.message)}</p>`;
      }
    });

    // API 配置弹窗（默认仅当前会话保存）
    function openApiModal() {
      $('apiBaseUrl').value = apiConfig.baseUrl || 'https://api.deepseek.com/v1';
      $('apiModel').value = apiConfig.model || 'deepseek-chat';
      $('apiKey').value = apiConfig.apiKey || '';
      $('chkRememberApiKey').checked = Boolean(apiConfig.persisted);
      $('apiTestStatus').classList.add('hidden');
      $('apiModal').classList.remove('hidden');
    }

    $('btnOpenApiModal').addEventListener('click', openApiModal);
    $('btnCloseApiModal').addEventListener('click', () => $('apiModal').classList.add('hidden'));

    document.querySelectorAll('[data-api-url]').forEach((pill) => {
      pill.addEventListener('click', () => {
        $('apiBaseUrl').value = pill.getAttribute('data-api-url');
        $('apiModel').value = pill.getAttribute('data-api-model');
        $('apiKey').focus();
      });
    });

    $('btnTestApiConfig').addEventListener('click', async () => {
      const cfg = {
        baseUrl: $('apiBaseUrl').value.trim(),
        model: $('apiModel').value.trim() || 'deepseek-chat',
        apiKey: $('apiKey').value.trim()
      };
      const banner = $('apiTestStatus');
      if (!cfg.baseUrl || !cfg.apiKey) {
        banner.textContent = '请先填写 Base URL 与 API Key。';
        banner.className = 'status-banner error';
        banner.classList.remove('hidden');
        return;
      }
      banner.textContent = `🔌 正在连接 ${getServiceHostLabel(cfg.baseUrl)} 测试...`;
      banner.className = 'status-banner';
      banner.classList.remove('hidden');
      try {
        const reply = await window.ENO3RR_EXTRACTOR.callChatCompletion(
          cfg,
          [{ role: 'user', content: 'Reply with OK only.' }],
          0
        );
        banner.textContent = `✅ 连接成功！服务响应：${reply.slice(0, 30)}`;
        banner.className = 'status-banner';
      } catch (err) {
        banner.textContent = err.message;
        banner.className = 'status-banner error';
      }
    });

    $('btnSaveApiConfig').addEventListener('click', () => {
      const persist = $('chkRememberApiKey').checked;
      apiConfig = {
        baseUrl: $('apiBaseUrl').value.trim(),
        model: $('apiModel').value.trim() || 'deepseek-chat',
        apiKey: $('apiKey').value.trim(),
        persisted: persist
      };
      const cleanPayload = JSON.stringify({
        baseUrl: apiConfig.baseUrl,
        model: apiConfig.model,
        apiKey: apiConfig.apiKey
      });
      try {
        sessionStorage.setItem(API_SESSION_KEY, cleanPayload);
        if (persist && apiConfig.apiKey) {
          localStorage.setItem(API_PERSIST_KEY, cleanPayload);
        } else {
          localStorage.removeItem(API_PERSIST_KEY);
        }
      } catch { /* ignore */ }

      updateEngineBadgeAndDisclosure();
      $('apiModal').classList.add('hidden');
      showToast(persist ? '已在本机浏览器长期保存 API 配置' : 'API 配置已应用于当前会话（关闭页面即清除）', 'success');
    });

    $('btnClearApiConfig').addEventListener('click', () => {
      apiConfig = { baseUrl: '', model: '', apiKey: '', persisted: false };
      try {
        sessionStorage.removeItem(API_SESSION_KEY);
        localStorage.removeItem(API_PERSIST_KEY);
      } catch { /* ignore */ }
      updateEngineBadgeAndDisclosure();
      $('apiModal').classList.add('hidden');
      showToast('已清除外部模型配置，当前仅使用本地离线引擎', 'info');
    });

    // 弹窗遮罩与 Esc 关闭
    document.querySelectorAll('.modal').forEach((modal) => {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.classList.add('hidden');
      });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal:not(.hidden)').forEach((m) => m.classList.add('hidden'));
      }
    });
  }

  // 启动应用（首次打开展示示例 1 的同屏提取结果）
  loadState();
  updateEngineBadgeAndDisclosure();
  renderSamplePills();
  bindEvents();
  refreshAll();
  loadSampleAndExtract(0);
})();
