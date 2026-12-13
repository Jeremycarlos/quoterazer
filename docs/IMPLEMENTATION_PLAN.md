# QuoteRazor 养车防宰副驾 —— 工程加固与 Codex CLI 总调度实施计划 (v2.1)

> **计划基准**：严格对齐 [PRD.md](./PRD.md)（v2.1）与实测通过的 [prototype.html](./prototype.html)（v3.2）。  
> **开工前环境核实（已实测）**：
> * **执行引擎就绪**：`codex-cli 0.172.0` 已登录（`Logged in using ChatGPT`，独立隔离于 `~/.codex-cli`，不干扰桌面端配置）；
> * **本地运行时**：`Node.js v26.14.0`、`npm 11.21.3`、`Python 3.11.18`；`node_modules` 已含 `next@15.5.29`、`react@19.3.1`、`ai@7.1.1`、`zod@3.25.76`、`@ai-sdk/google@4.0.133`、`@ai-sdk/openai@4.0.130`、`tailwindcss@3.4.19`、`lucide-react@1.88.0`；
> * **仓库状态**：当前 `/Users/chandler/Desktop/AI pm` 尚未初始化 Git，将在 `T0.1` 第一步初始化。

---

## 一、总调度架构：Antigravity 总控 × Codex CLI 执行协议

本轮实施采用严格的 **Orchestrator–Worker（总调度 + 隔离执行器）** 工程范式：

| 角色 | 职责边界 | 执行方式 |
| :--- | :--- | :--- |
| **Antigravity（总调度 / 架构师 / 验收官）** | 1. 维护主分支与 `.worktrees/` 隔离工作树生命周期；<br>2. 下发带**严格写文件白名单 + 验收测试命令**的任务书；<br>3. 调度并行通道、汇合分支并执行 `git diff` 审查、自动化单测与浏览器 E2E 走查；<br>4. 汇总每次执行的 `codex session id` 供你随时接管或复盘，严控每阶段 Gate 放行。 | 本地工具编排 + 审查门禁 |
| **Codex CLI（执行工程师 / 独立代码审查员）** | 1. 接收单任务书，在 `--sandbox workspace-write` 隔离工作树中完成精准编码与自测；<br>2. 在每个 Gate 充当独立视角运行 `codex exec review --base main`（或 `--uncommitted`）做二道代码审查。 | `codex exec -C <WT> --sandbox workspace-write -c model="<M>" -c model_reasoning_effort="<E>" - <<'EOF'`<br>`codex exec review -C <WT> -c model="gpt-6.3-astra" -c model_reasoning_effort="high" --base main` |

### Codex CLI 模型与推理档位分层调度策略（已核实 `~/.codex-cli/models_cache.json`）
结合 ChatGPT 订阅额度消耗与一次性通过率（避免低阶模型返工反而烧更多额度），采用 **「强模架构/护栏/审查 × 大窗高吞吐编码」两档路由**，不盲目开 `xhigh/max/ultra`（对原子任务边际收益递减且极耗额度），也不下探 `gpt-6-luna`（易在 Next.js 15 / `ai@7.1.1` / Canvas 手势上返工）：

| 档位 | 指定 GPT 模型与推理档位 | 核实特性（`models_cache.json`） | 分配任务 | 选型依据 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1 · 核心契约 / 护栏 / 审查** | `gpt-6.3-astra`<br>`model_reasoning_effort="high"` | `pri=1`、272K 上下文、最强指令遵循与推理能力 | `T0.2`、`T1.1`、`T1.2`、`T2.1`、`T3.1`、**所有 Gate 的 `codex exec review`** | 唯一事实契约、0% 安全误砍护栏、SSE/PII 隔离、4 层评分器与跨分支查漏零容错；以最强模型审 Tier 2 代码形成「快写强审」性价比闭环 |
| **Tier 2 · 确定性基座 / 原型复刻 / 数据集** | `gpt-6.2-sol`<br>`model_reasoning_effort="medium"` | `pri=2`、**500K 超大上下文**、官方定位 Fast go-to coding model | `T0.1`、`T1.3`、`T3.2`、`T4.1` 文档、`T4.2` 初稿 | 规格已 100% 定稿；`T1.3` 需一次性吞入整份 `prototype.html` (v3.2) + `PRD.md` + `audit.ts` 做 1:1 React 迁移，`500K` 上下文 + `medium` 档位速度更快、额度更省 |
| **自动升级兜底** | 失败升级 `gpt-6.3-astra` (`high`) | 同会话 `codex exec resume` 或重派 | 任意 Tier 2 任务 | 若 Tier 2 任务单次修复后仍未通过 `tsc` 或单测，总调度立即切换至 Tier 1 接管，严禁原地空转 |

### 多工作树并行（Git Worktree）零开销方案
为了既享受 **Git Worktree 100% 物理写隔离 + 逐分支 Diff 精准审查**，又彻底避免重复 `npm install` 占磁盘和拖慢进度，采用以下硬规范：
1. **依赖冻结红线**：所有 npm 依赖（包括新增的浏览器端轻量 `pdfjs-dist`）**全部在 Phase 0 `T0.1` 一次性装齐并锁定 `package.json`**；进入并行 Phase 1/3 后，**严禁任何 Codex 任务修改 `package.json` 或运行 `npm install`**。
2. **软链秒级共享 `node_modules`**：在 `.worktrees/<task>`（已加入 `.gitignore`，不污染桌面目录）创建分支工作树后，立刻执行 `ln -s ../../node_modules .worktrees/<task>/node_modules`，0.01 秒获得完整 `tsc` / `node --test` 运行能力。
3. **审查合并后即焚**：每路分支通过自动化测试 + `codex exec review` + 总调度 Diff 核查后，使用 `git merge --no-ff` 合入 `main` 并立即 `git worktree remove` 清理临时树，每个阶段打清晰 Git Tag。

---

## 二、全局串/并行 DAG 调度图与 6 项工程加固总览

```mermaid
flowchart LR
    subgraph P0["Phase 0: Git + 契约 + 四维版本底座 (严格串行)"]
        T01["T0.1 Git初始化 + 冻结依赖"] --> T02["T0.2 Zod契约 + JSON Schema导出 + 版本化Prompt + 基准库"]
    end

    subgraph P1["Phase 1: 3路 Worktree 并行 (Codex 独立分支, 零文件冲突)"]
        T11["WT-A: T1.1 规则/护栏/限流/置信度"]
        T12["WT-B: T1.2 两阶段API + 非工单短路 + SSE"]
        T13["WT-C: T1.3 移动端UI + 客户端PDF转图 + 1440px压缩"]
    end

    subgraph P2["Phase 2: 合并集成与 E2E (主干串行)"]
        T21["T2.1 页面状态机装配与真流式联调"] --> T22["T2.2 全栈构建 + 浏览器全链路PM走查"]
    end

    subgraph P3["Phase 3: 4层 Eval 评测 (先2路并行, 后串行跑分)"]
        T31["WT-D: T3.1 Python L1-L4评分器 + 哈希缓存 + Schema校验"]
        T32["WT-E: T3.2 15组Golden Dataset + 3组安全负样本"]
        T33["T3.3 多模型正交成本收益实测 + 回归账本"]
    end

    subgraph P4["Phase 4: 总审与作品集 (主干串行)"]
        T41["T4.1 codex exec review + code-review 闭环 + 部署文档"] --> T42["T4.2 AI PM 作品集复盘文档沉淀"]
    end

    T02 --> T11
    T02 --> T12
    T02 --> T13
    T11 --> T21
    T12 --> T21
    T13 --> T21
    T02 --> T31
    T02 --> T32
    T12 --> T33
    T31 --> T33
    T32 --> T33
    T22 --> T41
    T33 --> T41
```

### 已吸收的 6 项工程加固清单
1. **Git 与 AI 四维版本管理**：`T0.1` 初始化 Git + 严格 `.gitignore`；`T0.2` 将 Prompt 抽离为带版本号常量（`PROMPT_VERSION`）的独立模块；`T3.1` 每次跑分自动绑定 `git_sha × prompt_version × kb_version × model_pair`。
2. **Worktree 隔离并行 + 双重 Review**：Phase 1（3 路）与 Phase 3 前置（2 路）使用 `.worktrees/` + 软链 `node_modules` 独立分支执行，合入前跑单测 + `codex exec review --base main` + 总调度人工级 Diff 审核。
3. **浏览器端 PDF 转图统一流水线**：`T0.1` 补装轻量 `pdfjs-dist`，`T1.3` 在浏览器端将上传 PDF 每页渲染为高清图片，直接并入与「多页连拍」同一套隐私涂抹 + Stage 1 视觉流水线（兼容所有 VLM，后端零重型 PDF 依赖）。
4. **跨语言 JSON Schema 零漂移 + Eval 哈希缓存**：`T0.2` 自动导出 `docs/audit.schema.json` 供 Python `eval/` 校验；`T3.1` 加入 `eval/.cache/{model}_{prompt_ver}_{case_id}.json` 哈希缓存，调评分器 0.1 秒秒跑零重复 API 费用。
5. **1440px 等比压缩防 413 与 BBox 坐标绑定**：`T1.3` 强制将单页图等比缩至长边 `<= 1440px`、JPEG `0.82`（单页 `< 400 KB`，3 页 `< 1.2 MB`，远低于 Vercel `4.5 MB` 限制），且前端原单画布直接渲染同一张压缩涂抹图确保 `0-1000` 坐标 100% 精准对齐。
6. **公网防刷限流 + 非工单短路止损**：`T1.1` 实现内存滑动窗口限流（单 IP ≤ 5 次/分钟，零数据库）；`T1.2` 校验请求体体积与张数（≤ 3 张 / 3.5 MB），且 Stage 1 增加 `isValidAutoQuote: boolean` 判定，非工单图片立刻短路拒识、不进 Stage 2 与联网搜索（省 70% 无效费用）。

---

## 三、分阶段小需求拆解、Codex 派发清单与门禁验收

### Phase 0：Git 基座、冻结依赖与唯一事实契约（串行 · 主分支 `main`）

#### `T0.1` · Git 初始化、最小工程基座与依赖冻结
* **执行方式**：总调度直接初始化 Git 或派发单次 `codex exec`（`串行`）
* **文件写权限**：`.gitignore`, `.env.example`, `package.json`, `tsconfig.json`, `next.config.ts`, `tailwind.config.ts`, `postcss.config.mjs`, `src/app/layout.tsx`, `src/app/globals.css`
* **核心产出**：
  1. `git init -b main`，`.gitignore` 明确排除 `node_modules/`, `.next/`, `.env.local`, `.worktrees/`, `eval/.cache/`, `eval/dataset/raw_unmasked/`；
  2. 生成精确对齐现有依赖的 `package.json` 并补装 `pdfjs-dist`（一次性冻结依赖）；
  3. 写入法拉利碳纤红 + 保时捷竞速银浅色两套 CSS 变量。
* **验收**：`npm run typecheck` 与 `npm run build` 零报错；打基础 Commit `chore(phase0): init git and freeze dependencies`。

#### `T0.2` · Zod 数据契约、跨语言 JSON Schema、版本化 Prompt 与基准库
* **执行方式**：派发 `codex exec`（`串行`，依赖 `T0.1`）
* **文件写权限**：`src/types/audit.ts`, `scripts/export_schema.mjs`, `docs/audit.schema.json`, `src/prompts/stage1.ts`, `src/prompts/stage2.ts`, `data/benchmarks.json`, `data/regulations.json`, `data/samples.ts`
* **核心产出**：
  1. `src/types/audit.ts` 完整 Zod Schema（含 `isValidAutoQuote`、`Stage1Output`、`Stage2Output`、`AgentTraceEvent`、`AuditStreamEvent`）+ `export_schema.mjs` 自动产出 `docs/audit.schema.json`；
  2. `src/prompts/stage1.ts` 与 `stage2.ts` 独立导出 `PROMPT_VERSION = "v1.0"` 与结构化提示词构造器；
  3. `data/benchmarks.json`（含 `KB_VERSION = "2026.12-v1"` + Top 20 高频项目别名词典、大小保养周期、三档车系价格带）、`data/regulations.json`（已核实法条白名单与反击库）、`data/samples.ts`（卡罗拉 1 页 / 宝马 2 页 / 比亚迪纯电 3 份脱敏样单）。
* **Gate 0 审查测试**：运行 Schema 导出与校验脚本 + `npm run typecheck` + `codex exec review --uncommitted`；合并打 Tag `v0.1-phase0-contracts`，解锁 Phase 1！

---

### Phase 1：3 路 Git Worktree 并行构建（⚡ 3 个 `codex exec` 并发执行）

> **并行前提**：总调度创建 3 个隔离工作树并软链 `node_modules`，同时以非阻塞后台任务派发 3 个 `codex exec`（超时 `NotificationTimeoutSeconds: 480`），互不踩文件、严禁改 `package.json`。

#### `T1.1` · 通道 A（Worktree `feat/t1-1-engine`）：确定性业务引擎、安全熔断、置信度与防刷限流
* **文件写权限**：`src/lib/rules.ts`, `src/lib/guardrails.ts`, `src/lib/confidence.ts`, `src/lib/pricing.ts`, `src/lib/rate-limit.ts`, `src/lib/__tests__/engine.test.ts`
* **核心内容**：
  * 里程 × 车龄二维大小保养判定 + 4S 包装黑话别名对齐 + 按需联网路由条件；
  * **代码级安全熔断硬护栏**（命中刹车/转向/轮胎/故障码或用户报异响强制覆写为 `verify_evidence`，安全误砍率架构级 `= 0%`）+ PII 剥离器 + 法条白名单校验器；
  * 确定性置信度计算器（`high / medium / low` + `confidenceReason`）；
  * `Sum Check` 合计自检 + Token 精准 RMB 成本核算 + 单 IP 内存滑动窗口限流器（≤ 5 次/分钟）。
* **自测要求**：`node --test src/lib/__tests__/engine.test.ts`（≥ 15 条断言全绿，含安全误砍/PII 残留/虚构法条反例测试）。

#### `T1.2` · 通道 B（Worktree `feat/t1-2-api`）：两阶段模型路由、非工单短路拒识与流式 SSE API
* **文件写权限**：`src/lib/providers.ts`, `src/lib/search-tool.ts`, `src/lib/stage1-vision.ts`, `src/lib/stage2-audit.ts`, `src/app/api/audit/route.ts`, `src/app/api/audit/sample/route.ts`, `src/lib/__tests__/api-pipeline.test.ts`
* **核心内容**：
  * `providers.ts` 基于 `ai@7.1.1` 封装统一路由工厂（支持 OpenRouter / 原生 Gemini / DeepSeek / 通义千问等 OpenAI 兼容网关，支持请求头/Body 指定评测模型对）；
  * `stage1-vision.ts` 提取多页明细、`box2d`、`privacyBoxes`、`ocrConfidence` 与 **`isValidAutoQuote`**（非工单立刻短路返回友好拒识，跳过 Stage 2 与联网搜索）；
  * `search-tool.ts` 可插拔 `Tavily` 按需核价（无 Key 优雅降级）；
  * `/api/audit` 实现请求体硬校验（≤ 3 张 / 3.5 MB）、限流接入、纯内存零落盘、SSE 3 步实时推流与完整 `AgentTrace.events` 埋点；`/api/audit/sample` 提供无 Key 真实节奏样单回放。
* **自测要求**：Mock Provider 跑通 SSE 3 步顺序、非工单短路、PII 零透传 Stage 2 及无 Key 降级集成测试。

#### `T1.3` · 通道 C（Worktree `feat/t1-3-ui`）：Mobile-First 赛车暗黑 UI、客户端 PDF 转图与 1440px 压缩
* **文件写权限**：`src/lib/image-prep.ts`, `src/components/PhoneFrameShell.tsx`, `src/components/HomeDashboard.tsx`, `src/components/CaptureSheet.tsx`, `src/components/LaserScanTransition.tsx`, `src/components/SpatialReceiptCanvas.tsx`, `src/components/DraggableAuditDrawer.tsx`, `src/components/UtilitySheets.tsx`
* **核心内容**：
  * `image-prep.ts`：浏览器端 `pdfjs-dist` PDF 逐页渲染转图 + 等比缩放至长边 `<= 1440px` / JPEG `0.82`（确保单页 `< 400 KB` 且与原单画布同图绑定防 BBox 错位）；
  * 1:1 复刻 v3.2 走查定稿的全部 UI 与微交互：法拉利碳纤红/保时捷竞速银浅色双主题、零 Emoji、去重首页 4 格（文档导入/保养周期查/单项比价查/购车预算 V2）、独立底部反击库不跳页、中央大拍照钮（聚合单拍/多页/相册 + 连续笔触 Canvas 涂抹）、实时跟手三段式抽屉与原单 `bottom` 同步联动（确保 `#4/#5` 精准居中）、按住原单上下拖动、倒金字塔异常置顶 + 常规折叠、Sum Check 原地改价、9:16 脱敏战报、顶部独立 PM 评测抽屉。
* **自测要求**：在 Worktree 内执行 `npx tsc --noEmit` 零类型错误。

#### **Gate 1 审查测试与合并**
* 总调度逐一对 3 个 Worktree 运行测试 + `codex exec review --base main` + 人工级 Diff 检查；
* 确认零 P0/P1 问题后，按 `T1.1 → T1.2 → T1.3` 顺序 `git merge --no-ff` 合入 `main`，清理 3 个临时 Worktree，打 Tag `v0.2-phase1-core`！

---

### Phase 2 与 Phase 3 前置并发：全栈集成（主干） // Python Eval 框架 & 数据集（2 路 Worktree ⚡）

> **并行优化**：Phase 2 集成聚焦 `src/app/page.tsx` 与 `src/hooks/*`；Phase 3 的 `T3.1` 与 `T3.2` 只读写 `eval/` 和 `scripts/`，**文件完全不交叉，可同步并行派发 Codex 执行！**

#### `T2.1` · 全栈页面状态机装配与真实 SSE 联调（主干 `feat/t2-integration`）
* **文件写权限**：`src/app/page.tsx`, `src/hooks/useAuditWorkflow.ts`
* **核心内容**：串联首页 → 客户端 PDF/图片压缩涂抹 → 真实 SSE 3 步激光扫描 → 同屏原单高亮与抽屉交互 → 原地改价与三档提词器；完善非工单拒识、超时与无 Key 样单降级交互。
* **验收**：`npm run build` 与 `npm test` 全部通过。

#### `T2.2` · 全栈浏览器 E2E 模拟 PM 走查（串行，依赖 `T2.1`）
* **执行方式**：总调度启动 Next.js 本地服务并执行完整浏览器走查（手机/桌面视口、独立反击库不跳页、`#4/#5` 原单精准居中、全屏不卡死、PDF/图片预处理、无 Key 样单 SSE 推流、PM 遥测弹窗回显）。
* **Gate 2 审查测试**：`codex exec review --base main` 通过 + 零 P0/P1 浏览器缺陷，合入 `main` 打 Tag `v0.3-phase2-mvp`。

#### `T3.1` · 通道 D（Worktree `feat/t3-1-eval-engine`，可与 Phase 2 并行）：Python 4 层可归因评测套件 + 哈希缓存
* **文件写权限**：`eval/requirements.txt`, `eval/metrics_l1_component.py`, `eval/metrics_l2_trajectory.py`, `eval/metrics_l3_outcome.py`, `eval/metrics_l4_efficiency.py`, `eval/cache.py`, `eval/run_eval.py`, `eval/tests/test_metrics.py`
* **核心内容**：
  * 加载 `docs/audit.schema.json` 做跨语言契约硬校验；
  * 完整实现 **L1 组件单步层 / L2 轨迹硬断言层 / L3 结果与 LLM-as-a-Judge 层 / L4 效率成本回归层**；
  * 实现 `eval/.cache/{model}_{prompt_ver}_{case_id}.json` 哈希缓存，并在每份评测报告中强制写入 `git_sha × prompt_version × kb_version × model_pair` 四维版本元数据；
  * 支持 `--dry-run`（无 Key 跑通离线评分链路）与 `--live`（实调 `/api/audit` 跑多模型矩阵）。
* **验收**：`pytest eval/tests/test_metrics.py` 全绿（含安全误砍、PII 泄漏、虚构法条 3 个反向注入拦截测试）。

#### `T3.2` · 通道 E（Worktree `feat/t3-2-golden-dataset`，可与 Phase 2 并行）：15 组 Golden Dataset 与脱敏指南
* **文件写权限**：`eval/dataset/manifest.json`, `eval/dataset/cases/*.json`, `eval/dataset/images/*`, `scripts/generate_synthetic_bills.py`, `eval/dataset/COLLECTION_GUIDE.md`
* **核心内容**：生成并标注 15 组分层测试集（含清晰打印、合成歪斜/反光/阴影压力图、手写加项单；覆盖燃油/BBA/纯电小大保养 + **3 组强制安全熔断负样本**：刹车片 2mm 告警、刹车油含水量 4.2%、ABS 故障码）+ 真手机实拍采集脱敏指南。
* **验收**：15 组 Ground Truth 100% 通过 Schema 校验，且 `run_eval.py --dry-run` 一键跑通生成示例报告。

#### `T3.3` · 多模型正交成本收益实测与 Bad Case 迭代回归（串行，依赖 Gate 2 + `T3.1` + `T3.2`）
* **执行方式**：总调度协同运行 `--live` 多模型矩阵（对比 Stage 1: `Gemini 2.5 Flash` vs `Qwen2.5-VL` vs `GPT-4o-mini`；Stage 2: `DeepSeek-V3` vs `Gemini 2.5 Flash` vs `Qwen-Plus`），沉淀 `eval/reports/benchmark_report.md`（真实 L1–L4 对比表），并基于 Top Bad Case 做 1 轮 Prompt/规则定向优化与版本回归对比（打 Tag `v0.4-phase3-eval`）。
* **Gate 3 门槛**：安全误砍率 `= 0%`、法条零虚构 `= 100%`、水分项 `F1 >= 85%`、单单成本 `<= 0.10 元`。

---

### Phase 4：全量双重 Code Review、部署上线与作品集沉淀（串行）

#### `T4.1` · 全量代码审查闭环与 Vercel 部署文档
* **执行方式**：总调度运行 `codex exec review --base v0.1-phase0-contracts` + `code-review` 技能做全量安全/隐私/防刷/性能审查并完成修复闭环；产出精简 `README.md`（本地启动、Vercel 一键部署与评测跑分指南）。

#### `T4.2` · AI PM 实习作品集项目复盘沉淀
* **文件归属**：`docs/PORTFOLIO_CASE_STUDY.md`
* **核心产出**：串联竞品断层 → 手机原型 3 轮 PM 走查迭代史 → 两阶段解耦与代码级安全熔断 → 4 层 Eval 多模型实测选型与 Bad Case 回归数据 → 商业单位经济模型与 V1→V3 路线，直接服务面试讲述。
