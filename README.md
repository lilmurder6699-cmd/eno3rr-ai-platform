# NO3RR-AI Lab：基于人工智能的电催化硝酸盐还原实验数据提取与交互式比较平台

> 浙江工商大学《人工智能基础与应用》课程大作业作品  
> 选题方向：AI + 化学/材料/环境工程（电催化硝酸盐还原制氨 eNO3RR）  
> **在线体验地址**：https://lilmurder6699-cmd.github.io/eno3rr-ai-platform/  
> **GitHub 源码仓库**：https://github.com/lilmurder6699-cmd/eno3rr-ai-platform

## 一、项目简介

电催化硝酸盐还原反应（Electrocatalytic Nitrate Reduction Reaction, **eNO3RR**）能够将含氮废水中的硝酸盐（$\text{NO}_3^-$）在常温常压下转化为高附加值绿氨（$\text{NH}_3$），兼具环境治理与清洁能源合成双重价值。然而，相关文献数量爆发式增长，实验数据高度非结构化且分散在不同期刊与测试工况（pH、电解液、电位）下，人工整理与横向对比成本极高。

**NO3RR-AI Lab** 是一个纯前端、零后端依赖的 AI 辅助科研数据平台，支持：
1. **AI 文献数据智能提取**：支持粘贴中英文文献摘要/实验段落，或**直接上传本地 PDF / TXT 论文（集成 PDF.js 自动解析文本）**，自动提取催化剂名称、活性金属、电解液、工作电位（V vs. RHE）、氨法拉第效率（$\text{FE}_{\text{NH}_3}$）、氨产率、运行稳定性等核心指标；提供**本地智能 NLP 引擎（免 API Key 即开即用）**与**真实大语言模型 API 接入（兼容 DeepSeek / 通义千问 Qwen / OpenAI 等）**双模式，支持原文关键字段高亮溯源、**$\text{NH}_3$ 产率单位换算器**（$\text{mmol}/\mu\text{mol}/\mu\text{g} \to \text{mg}\cdot\text{h}^{-1}\cdot\text{cm}^{-2}$）与人工校对入库。
2. **结构化实验数据库**：内置 16 组代表性 eNO3RR 催化剂实验数据（覆盖单原子、双原子、串联双金属、合金、缺陷氧化物等体系），支持多维筛选、对比篮管理以及 CSV / JSON 导入导出。
3. **多维交互式可视化比较（支持高清 PNG 导出）**：
   - 全数据集**性能散点图 + Pareto 最优前沿曲线**（支持动态切换 X 轴：工作电位 / 氨产率）
   - 选中催化剂**五维归一化雷达图**（法拉第效率、氨产率、低过电位优势、稳定性、非贵金属成本优势）
   - **不同活性金属体系分组统计柱状图**
4. **AI 智能对比分析与构效关系洞察**：自动生成选中催化剂的性能胜出榜单、串联催化/介质差异构效分析及后续实验优化建议（同样支持本地推理与 LLM 深度分析双模式）。

## 二、项目文件结构

```text
eno3rr-ai-platform/
├── index.html          # 主应用入口页面
├── css/
│   └── style.css       # 响应式科研仪表盘样式（支持浅色/深色主题）
├── js/
│   ├── data.js         # 预置 16 组代表性 eNO3RR 实验数据集与 4 篇测试文献
│   ├── extractor.js    # 本地 NLP 规则提取引擎 + OpenAI 兼容 LLM API 提取模块
│   ├── charts.js       # 基于 Chart.js 4 的散点图/Pareto 前沿、雷达图、分组柱状图
│   ├── analyzer.js     # 本地专家推理 + LLM 深度对比分析报告生成模块
│   └── app.js          # 主交互控制器、筛选、对比篮、localStorage 持久化与导入导出
├── README.md           # 项目运行与 GitHub Pages 部署说明
└── 实验报告_基于人工智能的电催化硝酸盐还原实验数据提取与交互式比较平台.md
```

## 三、本地运行说明

本项目为纯静态前端架构（HTML + CSS + ES6 JS），**无需安装任何后端环境或构建工具**：

- **方式 1（推荐）**：在项目目录下启动任意本地静态服务器后用浏览器打开：
  ```bash
  # 使用 Node.js
  npx http-server -p 8765
  # 或使用 Python
  python -m http.server 8765
  ```
  浏览器访问 `http://localhost:8765` 即可。
- **方式 2**：直接双击 `index.html` 在现代浏览器（Chrome / Edge / Safari / Firefox）中打开使用。

## 四、GitHub Pages 一键部署步骤（课程作业提交必看）

1. 登录 [GitHub](https://github.com/)，点击右上角 **New repository** 创建一个公开（Public）仓库，例如命名为 `eno3rr-ai-platform`。
2. 将本文件夹内的所有文件（`index.html`、`css/`、`js/`、`README.md`）上传至仓库根目录（可通过网页端 `Upload files` 直接拖拽，或使用 `git push`）。
3. 进入仓库的 **Settings → Pages**：
   - **Source** 选择 `Deploy from a branch`
   - **Branch** 选择 `main`（或 `master`），目录选择 `/ (root)`，点击 **Save**。
4. 等待 1–2 分钟，页面顶部将出现可公网访问的链接：
   `https://<你的GitHub用户名>.github.io/eno3rr-ai-platform/`
5. 打开该链接确认页面与图表可正常加载，将该链接填入实验报告封面「成果链接」及课程提交页面即可。
