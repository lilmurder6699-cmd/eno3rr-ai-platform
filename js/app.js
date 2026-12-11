/**
 * NO3RR-AI Lab 主应用控制器
 * 负责状态管理、localStorage 持久化、标签切换、AI 提取联动、数据库筛选与交互式图表刷新
 */

(function () {
  const STORAGE_KEY = 'eno3rr_ai_records_v1';
  const API_CONFIG_KEY = 'eno3rr_ai_api_config_v1';

  let records = [];
  let selectedIds = [];
  let apiConfig = { baseUrl: '', model: '', apiKey: '' };
  let sortState = { key: null, asc: false };

  // DOM 快捷函数
  const $ = (id) => document.getElementById(id);

  function loadState() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      records = saved ? JSON.parse(saved) : [...window.ENO3RR_PRESET_DATA];
    } catch {
      records = [...window.ENO3RR_PRESET_DATA];
    }

    try {
      const savedApi = localStorage.getItem(API_CONFIG_KEY);
      if (savedApi) apiConfig = JSON.parse(savedApi);
    } catch {
      apiConfig = { baseUrl: '', model: '', apiKey: '' };
    }

    // 默认选中 4 组典型对比催化剂（覆盖 Cu 单原子、Ru-Cu 串联、Co-Cu 非贵金属串联、Fe 中性体系）
    selectedIds = records.slice(0, 4).map((r) => r.id);
  }

  function saveRecords() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
  }

  function updateEngineBadge() {
    const badge = $('engineBadge');
    if (apiConfig.apiKey && apiConfig.baseUrl) {
      badge.textContent = `LLM 已就绪 (${apiConfig.model || 'Custom'})`;
      badge.className = 'badge badge-success';
    } else {
      badge.textContent = '本地 NLP 引擎（免 Key）';
      badge.className = 'badge badge-info';
    }
  }

  function updateKPIs() {
    $('kpiTotal').textContent = records.length;
    if (records.length) {
      const bestFE = [...records].sort((a, b) => b.fe - a.fe)[0];
      const bestYield = [...records].sort((a, b) => b.yieldRate - a.yieldRate)[0];
      $('kpiMaxFE').textContent = `${bestFE.fe}%`;
      $('kpiMaxFECat').textContent = bestFE.catalyst;
      $('kpiMaxYield').textContent = `${bestYield.yieldRate}`;
      $('kpiMaxYieldCat').textContent = `${bestYield.catalyst} (${bestYield.yieldUnit})`;
    }
    $('kpiSelected').textContent = `${selectedIds.length} / 5`;
  }

  // ==================== 模块 1：AI 提取 ====================
  function renderSamplePills() {
    const container = $('samplePills');
    container.innerHTML = '';
    window.ENO3RR_SAMPLE_PAPERS.forEach((sample, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sample-pill';
      btn.textContent = sample.title;
      btn.addEventListener('click', () => {
        $('paperSourceInput').value = sample.source;
        $('paperTextInput').value = sample.text;
        showStatus(`已加载「${sample.title}」，点击下方按钮即可执行 AI 提取。`);
      });
      container.appendChild(btn);
      if (idx === 0) {
        $('paperSourceInput').value = sample.source;
        $('paperTextInput').value = sample.text;
      }
    });
  }

  function showStatus(msg, isError = false) {
    const el = $('extractStatus');
    el.textContent = msg;
    el.className = `status-banner${isError ? ' error' : ''}`;
    el.classList.remove('hidden');
  }

  function populateExtractedForm(result, rawText) {
    const r = result.record;
    $('extCatalyst').value = r.catalyst;
    $('extMetal').value = r.metal;
    $('extCategory').value = r.category;
    $('extElectrolyte').value = r.electrolyte;
    $('extPhType').value = r.phType;
    $('extPotential').value = r.potential;
    $('extFE').value = r.fe;
    $('extYield').value = r.yieldRate;
    $('extStability').value = r.stability;
    $('extPrecious').value = String(Boolean(r.isPrecious));
    $('extYear').value = r.year;
    $('extSource').value = r.source;
    $('extNotes').value = r.notes;

    // 展示原文高亮溯源
    $('highlightBox').classList.remove('hidden');
    $('confidenceBadge').textContent = `提取置信度 ${result.confidence}% · ${result.mode === 'llm-api' ? 'LLM' : '本地 NLP'}`;
    $('highlightedText').innerHTML = window.ENO3RR_EXTRACTOR.highlightSourceText(rawText, result.highlights);
  }

  function getFormRecord() {
    return {
      id: 'cat-' + Date.now(),
      catalyst: $('extCatalyst').value.trim(),
      metal: $('extMetal').value.trim() || 'Other',
      category: $('extCategory').value.trim() || '纳米复合催化剂',
      electrolyte: $('extElectrolyte').value.trim(),
      phType: $('extPhType').value,
      potential: parseFloat($('extPotential').value) || -0.4,
      fe: parseFloat($('extFE').value) || 0,
      yieldRate: parseFloat($('extYield').value) || 0,
      yieldUnit: 'mg h⁻¹ cm⁻²',
      stability: parseFloat($('extStability').value) || 24,
      isPrecious: $('extPrecious').value === 'true',
      year: parseInt($('extYear').value, 10) || 2025,
      source: $('extSource').value.trim() || 'AI 提取文献',
      notes: $('extNotes').value.trim()
    };
  }

  function addExtractedRecord(alsoCompare = false) {
    const rec = getFormRecord();
    if (!rec.catalyst) {
      showStatus('请先提取或填写催化剂名称。', true);
      return;
    }
    records.unshift(rec);
    saveRecords();

    if (alsoCompare) {
      if (selectedIds.length >= 5) selectedIds.pop();
      selectedIds.unshift(rec.id);
    }

    refreshAll();
    showStatus(`✅ 已成功将「${rec.catalyst}」写入实验数据库${alsoCompare ? '并加入对比篮' : ''}！`);
    if (alsoCompare) {
      switchTab('compare');
    }
  }

  // ==================== 模块 2：实验数据库 ====================
  function getFilteredRecords() {
    const kw = $('filterSearch').value.trim().toLowerCase();
    const ph = $('filterPh').value;
    const metalType = $('filterMetalType').value;
    const minFE = parseFloat($('filterMinFE').value);

    return records.filter((r) => {
      if (r.fe < minFE) return false;
      if (ph !== 'all' && r.phType !== ph) return false;
      if (metalType === 'non-precious' && r.isPrecious) return false;
      if (metalType === 'precious' && !r.isPrecious) return false;
      if (metalType === 'tandem' && !r.metal.includes('-') && !/串联|双原子|异质结/.test(r.category)) {
        return false;
      }
      if (kw) {
        const hay = `${r.catalyst} ${r.metal} ${r.category} ${r.electrolyte} ${r.source} ${r.notes}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }

  function renderTable() {
    const tbody = $('dbTableBody');
    const filtered = getFilteredRecords();
    if (sortState.key) {
      filtered.sort((a, b) => {
        const va = Number(a[sortState.key] ?? 0);
        const vb = Number(b[sortState.key] ?? 0);
        return sortState.asc ? va - vb : vb - va;
      });
    }
    const selectedSet = new Set(selectedIds);

    if (!filtered.length) {
      tbody.innerHTML = '<tr><td colspan="10" style="text-align:center;padding:24px;" class="muted">没有符合筛选条件的实验数据</td></tr>';
      return;
    }

    tbody.innerHTML = filtered
      .map((r) => {
        const checked = selectedSet.has(r.id);
        const phBadge =
          r.phType.includes('碱性')
            ? 'badge-info'
            : r.phType.includes('中性')
            ? 'badge-success'
            : 'badge-warn';

        return `
          <tr class="${checked ? 'row-selected' : ''}">
            <td>
              <input type="checkbox" class="compare-check" data-id="${r.id}" ${checked ? 'checked' : ''} />
            </td>
            <td>
              <div class="cat-name">${r.catalyst}</div>
              <div class="cat-sub">${r.notes ? r.notes.slice(0, 42) + (r.notes.length > 42 ? '…' : '') : ''}</div>
            </td>
            <td>
              <strong>${r.metal}</strong>
              <div class="cat-sub">${r.category}</div>
            </td>
            <td>
              <div>${r.electrolyte}</div>
              <span class="badge ${phBadge}">${r.phType.split(' ')[0]}</span>
            </td>
            <td><strong>${r.potential.toFixed(2)}</strong></td>
            <td><strong class="text-primary">${r.fe.toFixed(1)}%</strong></td>
            <td><strong class="text-success">${r.yieldRate}</strong> <span class="cat-sub">${r.yieldUnit}</span></td>
            <td>${r.stability} h</td>
            <td><span class="cat-sub">${r.source}</span></td>
            <td>
              <button class="btn-danger-link" data-delete="${r.id}">删除</button>
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll('.compare-check').forEach((cb) => {
      cb.addEventListener('change', (e) => {
        const id = e.target.getAttribute('data-id');
        if (e.target.checked) {
          if (selectedIds.length >= 5) {
            e.target.checked = false;
            alert('对比篮最多同时选择 5 组催化剂，请先取消一项。');
            return;
          }
          if (!selectedIds.includes(id)) selectedIds.push(id);
        } else {
          selectedIds = selectedIds.filter((x) => x !== id);
        }
        updateKPIs();
        renderBasket();
        renderTable();
      });
    });

    tbody.querySelectorAll('[data-delete]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const id = e.target.getAttribute('data-delete');
        records = records.filter((r) => r.id !== id);
        selectedIds = selectedIds.filter((x) => x !== id);
        saveRecords();
        refreshAll();
      });
    });
  }

  // ==================== 模块 3：可视化与对比 ====================
  function renderBasket() {
    const container = $('compareBasketChips');
    const selectedRecords = records.filter((r) => selectedIds.includes(r.id));

    if (!selectedRecords.length) {
      container.innerHTML = '<span class="muted">暂未选择催化剂（可在数据库勾选或点击右侧一键选择）</span>';
      return;
    }

    container.innerHTML = selectedRecords
      .map(
        (r) => `
        <span class="chip">
          ${r.catalyst} (${r.fe}%)
          <button type="button" data-remove-chip="${r.id}" title="移出对比篮">×</button>
        </span>
      `
      )
      .join('');

    container.querySelectorAll('[data-remove-chip]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const id = e.target.getAttribute('data-remove-chip');
        selectedIds = selectedIds.filter((x) => x !== id);
        refreshAll();
      });
    });
  }

  function renderAllCharts() {
    const xMode = $('scatterXMode').value;
    const showPareto = $('togglePareto').checked;
    const selectedRecords = records.filter((r) => selectedIds.includes(r.id));

    window.ENO3RR_CHARTS.renderScatterChart('scatterCanvas', records, selectedIds, xMode, showPareto);
    window.ENO3RR_CHARTS.renderRadarChart('radarCanvas', selectedRecords, records);
    window.ENO3RR_CHARTS.renderGroupChart('groupCanvas', records);

    // 同步刷新本地 AI 对比报告
    $('aiReportContent').innerHTML = window.ENO3RR_ANALYZER.generateLocalAnalysis(selectedRecords);
  }

  function refreshAll() {
    updateKPIs();
    renderTable();
    renderBasket();
    if ($('tab-compare').classList.contains('active')) {
      renderAllCharts();
    }
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `tab-${tabName}`);
    });
    if (tabName === 'compare') {
      renderAllCharts();
    }
  }

  // ==================== 导出与导入 ====================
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
    const headers = ['Catalyst', 'Metal', 'Category', 'Electrolyte', 'pH', 'Potential_V_vs_RHE', 'FE_NH3_percent', 'YieldRate', 'YieldUnit', 'Stability_h', 'IsPrecious', 'Year', 'Source'];
    const rows = records.map((r) =>
      [
        r.catalyst,
        r.metal,
        r.category,
        r.electrolyte,
        r.phType,
        r.potential,
        r.fe,
        r.yieldRate,
        r.yieldUnit,
        r.stability,
        r.isPrecious,
        r.year,
        r.source
      ]
        .map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`)
        .join(',')
    );
    downloadFile('eNO3RR_dataset.csv', '\uFEFF' + [headers.join(','), ...rows].join('\n'), 'text/csv;charset=utf-8;');
  }

  // ==================== 事件绑定 ====================
  function bindEvents() {
    // 标签切换
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // 一键演示完整流程
    $('btnOneClickDemo').addEventListener('click', () => {
      switchTab('extract');
      const sample = window.ENO3RR_SAMPLE_PAPERS[0];
      $('paperSourceInput').value = sample.source;
      $('paperTextInput').value = sample.text;
      $('btnExtractLocal').click();
      setTimeout(() => {
        const alreadyExists = records.some((r) => r.catalyst === $('extCatalyst').value.trim());
        if (!alreadyExists) {
          addExtractedRecord(true);
        } else {
          switchTab('compare');
        }
      }, 650);
    });

    // 表格列排序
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
      const root = document.documentElement;
      const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      $('btnToggleTheme').textContent = next === 'dark' ? '☀️ 浅色' : '🌙 深色';
      if ($('tab-compare').classList.contains('active')) {
        renderAllCharts();
      }
    });

    // 本地提取
    $('btnExtractLocal').addEventListener('click', () => {
      const raw = $('paperTextInput').value.trim();
      if (!raw) return showStatus('请先输入或加载一段文献文本。', true);
      const result = window.ENO3RR_EXTRACTOR.extractLocally(raw, $('paperSourceInput').value.trim());
      populateExtractedForm(result, raw);
      showStatus(`⚡ 本地 NLP 引擎提取完成！已自动识别 ${result.highlights.length} 处关键实验参数，请核对右侧表单后入库。`);
    });

    // LLM API 提取
    $('btnExtractLLM').addEventListener('click', async () => {
      const raw = $('paperTextInput').value.trim();
      if (!raw) return showStatus('请先输入或加载一段文献文本。', true);
      if (!apiConfig.apiKey || !apiConfig.baseUrl) {
        $('apiModal').classList.remove('hidden');
        return showStatus('请先在弹窗中配置大语言模型 API Key 与 Base URL，或使用免 Key 本地智能提取。', true);
      }
      showStatus('🤖 正在调用大语言模型进行结构化提取，请稍候...');
      try {
        const result = await window.ENO3RR_EXTRACTOR.extractWithLLM(raw, apiConfig, $('paperSourceInput').value.trim());
        populateExtractedForm(result, raw);
        showStatus(`🤖 大模型 (${apiConfig.model}) 提取完成！请核对右侧结构化字段。`);
      } catch (err) {
        showStatus(err.message, true);
      }
    });

    // 清空
    $('btnClearInput').addEventListener('click', () => {
      $('paperSourceInput').value = '';
      $('paperTextInput').value = '';
      $('uploadFileName').textContent = '支持本地 PDF 论文（自动提取前 3 页文本）或 TXT 摘要';
      $('highlightBox').classList.add('hidden');
      $('extractStatus').classList.add('hidden');
    });

    // PDF / TXT 文献上传解析
    $('fileUploadPaper').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      $('uploadFileName').textContent = `已选择：${file.name}`;
      $('paperSourceInput').value = file.name.replace(/\.(pdf|txt|md)$/i, '');

      try {
        if (file.name.toLowerCase().endsWith('.pdf')) {
          if (typeof pdfjsLib === 'undefined') {
            throw new Error('PDF.js 解析引擎未加载，请检查网络连接或改为粘贴文本。');
          }
          showStatus('📄 正在本地解析 PDF 论文文本（前 3 页），请稍候...');
          pdfjsLib.GlobalWorkerOptions.workerSrc =
            'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
          const buf = await file.arrayBuffer();
          const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
          const maxPages = Math.min(pdf.numPages, 3);
          let extractedText = '';
          for (let i = 1; i <= maxPages; i++) {
            const page = await pdf.getPage(i);
            const content = await page.getTextContent();
            extractedText += content.items.map((it) => it.str).join(' ') + '\n\n';
          }
          $('paperTextInput').value = extractedText.trim();
          showStatus(`📄 PDF 解析完成（共读取 ${maxPages}/${pdf.numPages} 页），正在自动执行智能提取...`);
        } else {
          const text = await file.text();
          $('paperTextInput').value = text.trim();
          showStatus(`📄 已读取文本文件「${file.name}」，正在自动执行智能提取...`);
        }
        $('btnExtractLocal').click();
      } catch (err) {
        showStatus('文件解析失败：' + err.message, true);
      } finally {
        e.target.value = '';
      }
    });

    // 氨产率单位换算器 (M_NH3 = 17.031 g/mol)
    $('btnToggleConverter').addEventListener('click', () => {
      $('unitConverterBox').classList.toggle('hidden');
    });
    $('btnApplyConvert').addEventListener('click', () => {
      const val = parseFloat($('convInputVal').value);
      const unit = $('convFromUnit').value;
      if (Number.isNaN(val) || val < 0) {
        showStatus('请输入有效的非负氨产率数值。', true);
        return;
      }
      let mgVal = val;
      if (unit === 'mmol') mgVal = val * 17.031;
      else if (unit === 'umol') mgVal = (val * 17.031) / 1000;
      else if (unit === 'ug') mgVal = val / 1000;
      $('extYield').value = mgVal.toFixed(2);
      $('unitConverterBox').classList.add('hidden');
      showStatus(`✅ 已按 M(NH₃) = 17.031 g/mol 将 ${val} ${unit} h⁻¹ cm⁻² 换算为 ${mgVal.toFixed(2)} mg h⁻¹ cm⁻²。`);
    });

    // 高清图表 PNG 导出
    document.querySelectorAll('[data-export-chart]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const canvasId = btn.getAttribute('data-export-chart');
        const filename = btn.getAttribute('data-export-name') || 'chart.png';
        const canvas = $(canvasId);
        if (!canvas) return;
        const link = document.createElement('a');
        link.href = canvas.toDataURL('image/png', 1.0);
        link.download = filename;
        link.click();
      });
    });

    // 表单入库
    $('extractedForm').addEventListener('submit', (e) => {
      e.preventDefault();
      addExtractedRecord(false);
    });
    $('btnAddAndCompare').addEventListener('click', () => addExtractedRecord(true));

    // 数据库筛选
    $('filterSearch').addEventListener('input', renderTable);
    $('filterPh').addEventListener('change', renderTable);
    $('filterMetalType').addEventListener('change', renderTable);
    $('filterMinFE').addEventListener('input', (e) => {
      $('filterMinFELabel').textContent = `${e.target.value}%`;
      renderTable();
    });

    // 导入导出与重置
    $('btnExportCSV').addEventListener('click', exportCSV);
    $('btnExportJSON').addEventListener('click', () => {
      downloadFile('eNO3RR_dataset.json', JSON.stringify(records, null, 2), 'application/json');
    });
    $('fileImportJSON').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const imported = JSON.parse(reader.result);
          if (!Array.isArray(imported)) throw new Error('JSON 须为数组格式');
          records = imported;
          selectedIds = records.slice(0, 4).map((r) => r.id);
          saveRecords();
          refreshAll();
          alert(`成功导入 ${records.length} 条实验数据！`);
        } catch (err) {
          alert('导入失败：' + err.message);
        }
      };
      reader.readAsText(file);
    });
    $('btnResetData').addEventListener('click', () => {
      records = [...window.ENO3RR_PRESET_DATA];
      selectedIds = records.slice(0, 4).map((r) => r.id);
      saveRecords();
      refreshAll();
    });

    // 对比与图表控制
    $('scatterXMode').addEventListener('change', renderAllCharts);
    $('togglePareto').addEventListener('change', renderAllCharts);
    $('btnQuickSelectTop').addEventListener('click', () => {
      selectedIds = [...records]
        .sort((a, b) => b.fe + b.yieldRate * 0.4 - (a.fe + a.yieldRate * 0.4))
        .slice(0, 4)
        .map((r) => r.id);
      refreshAll();
    });
    $('btnClearBasket').addEventListener('click', () => {
      selectedIds = [];
      refreshAll();
    });

    $('btnAnalyzeLocal').addEventListener('click', () => {
      const selectedRecords = records.filter((r) => selectedIds.includes(r.id));
      $('aiReportContent').innerHTML = window.ENO3RR_ANALYZER.generateLocalAnalysis(selectedRecords);
    });

    $('btnAnalyzeLLM').addEventListener('click', async () => {
      const selectedRecords = records.filter((r) => selectedIds.includes(r.id));
      if (selectedRecords.length < 2) {
        $('aiReportContent').innerHTML = '<p class="muted">请至少选择 2 组催化剂再调用 LLM 深度分析。</p>';
        return;
      }
      if (!apiConfig.apiKey || !apiConfig.baseUrl) {
        $('apiModal').classList.remove('hidden');
        return;
      }
      $('aiReportContent').innerHTML = '<p class="muted">🤖 正在请求大模型生成构效关系深度对比报告...</p>';
      try {
        const html = await window.ENO3RR_ANALYZER.generateLLMAnalysis(selectedRecords, apiConfig);
        $('aiReportContent').innerHTML = html;
      } catch (err) {
        $('aiReportContent').innerHTML = `<p style="color:var(--danger);">${err.message}</p>`;
      }
    });

    // API 配置弹窗
    $('btnOpenApiModal').addEventListener('click', () => {
      $('apiBaseUrl').value = apiConfig.baseUrl || 'https://api.deepseek.com/v1';
      $('apiModel').value = apiConfig.model || 'deepseek-chat';
      $('apiKey').value = apiConfig.apiKey || '';
      $('apiModal').classList.remove('hidden');
    });
    $('btnCloseApiModal').addEventListener('click', () => $('apiModal').classList.add('hidden'));
    $('btnSaveApiConfig').addEventListener('click', () => {
      apiConfig = {
        baseUrl: $('apiBaseUrl').value.trim(),
        model: $('apiModel').value.trim() || 'deepseek-chat',
        apiKey: $('apiKey').value.trim()
      };
      localStorage.setItem(API_CONFIG_KEY, JSON.stringify(apiConfig));
      updateEngineBadge();
      $('apiModal').classList.add('hidden');
    });
    $('btnClearApiConfig').addEventListener('click', () => {
      apiConfig = { baseUrl: '', model: '', apiKey: '' };
      localStorage.removeItem(API_CONFIG_KEY);
      updateEngineBadge();
      $('apiModal').classList.add('hidden');
    });
  }

  // 启动应用
  loadState();
  updateEngineBadge();
  renderSamplePills();
  bindEvents();
  refreshAll();
})();
