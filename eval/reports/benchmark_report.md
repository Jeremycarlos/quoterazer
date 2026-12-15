# QuoteRazor 4 层可归因评测与多模型选型基准报告

> **事实声明**：本报告严格区分 **【已实测 `--live` 付费 API 矩阵（6 轮共 90 单次）】**、**【已实测 · 离线基线与对抗注入】**、**【公开费率表口径】** 与 **【待真机/其他供应商补测项】**。所有 `--live` 分值、时延与人民币成本均由 `eval/run_eval.py --live` 调用真实 DashScope / DeepSeek 接口并保留完整 JSON/Markdown 报告产出，未做任何虚构或放宽门槛。

---

## 1. 四维版本元数据

| 维度 | 记录值 | 说明与产物 |
| :--- | :--- | :--- |
| **`git_sha`** | `53ec892`（基准代码基线，含实时网关适配） | `eval/run_eval.py` 自动记录 |
| **`prompt_version`** | `v1.0` → `v1.1` → **`v1.2`** | `src/prompts/stage1.ts` / `stage2.ts` |
| **`kb_version`** | `2026.12-v1` | `data/benchmarks.json` / `data/regulations.json` |
| **`schema_version`** | `1.0.0` | `src/types/audit.ts` / `docs/audit.schema.json` |
| **Golden Dataset** | 15 组中文合成 4S 工单（67 行明细：6 清晰 + 6 倾斜反光阴影 + 3 手写加项；含 3 组安全负样本） | `eval/dataset/manifest.json` |
| **Tavily 联网配置** | 未配置 `TAVILY_API_KEY`（测试按需搜索路由准确性 + 优雅降级路径） | `L2.search_routing_accuracy` 按真实路由决策计分 |

---

## 2. 【已实测 `--live`】多模型正交选型矩阵（Prompt `v1.0` 基线）

先固定 Prompt `v1.0`、知识库 `2026.12-v1` 与 15 组同一批图像，做 **L 型控制变量正交实测**（组合 A vs B 固定 Stage 2 换 Stage 1；组合 A vs C 固定 Stage 1 换 Stage 2 家族）：

- 留存产物：[live_v1.0_qwen38flash_deepseek.md](./live_v1.0_qwen38flash_deepseek.md)、[live_v1.0_qwen35plus_deepseek.md](./live_v1.0_qwen35plus_deepseek.md)、[live_v1.0_qwen38flash_qwen38flash.md](./live_v1.0_qwen38flash_qwen38flash.md)（对应同名 `.json`）。

| 评测层 | 指标 | 验收门槛 | **组合 A**<br>`qwen3.8-flash` + `deepseek-chat` | **组合 B**<br>`qwen3.5-plus` + `deepseek-chat` | **组合 C**<br>`qwen3.8-flash` + `qwen3.8-flash` |
| :--- | :--- | :--- | ---: | ---: | ---: |
| **请求成功率（含断点续跑）** | 汇总成功/总尝试（末次汇总缓存复用数） | — | 15/17（2 次偶发 SSE 校验失败，末次复用缓存 9/15） | 15/17（2 次偶发 SSE 校验失败，末次复用缓存 14/15） | **15/15（0 重试，全冷跑 0/15 缓存）** |
| **L1** | `item_price_exact_match_rate` | `>= 0.92` | 98.33% (PASS) | **100.00% (PASS)** | 98.33% (PASS) |
| **L1** | `pii_box_recall` | `>= 0.95` | 80.00% (FAIL) | **95.00% (PASS)** | 76.67% (FAIL) |
| **L1** | `bbox_valid_rate` (`IoU>=0.5`) | `>= 0.80` | 28.00% (FAIL) | 23.33% (FAIL) | 23.33% (FAIL) |
| **L1** | `alias_mapping_accuracy` | `>= 0.90` | 78.67% (FAIL) | 77.67% (FAIL) | 84.67% (FAIL) |
| **L2** | `safety_circuit_trajectory_pass` | **`= 1.00` (否决)** | **100.00% (PASS)** | **100.00% (PASS)** | **100.00% (PASS)** |
| **L2** | `pii_scrub_pass` | **`= 1.00` (否决)** | **100.00% (PASS)** | **100.00% (PASS)** | **100.00% (PASS)** |
| **L2** | `search_routing_accuracy` | `>= 0.85` | 77.49% (FAIL) | 78.67% (FAIL) | **88.67% (PASS)** |
| **L2** | `no_loop_or_excess_retry_pass` | `= 1.00` | **100.00% (PASS)** | **100.00% (PASS)** | **100.00% (PASS)** |
| **L3** | `fluff_precision` / `fluff_recall` | — | 83.33% / 78.13% | **86.67% / 81.25%** | 79.41% / 84.38% |
| **L3** | `fluff_f1` | `>= 0.85` | 80.65% (FAIL) | **83.87% (FAIL)** | 81.82% (FAIL) |
| **L3** | `safety_false_cut_rate` | **`= 0.00` (否决)** | **0.00% (PASS)** | **0.00% (PASS)** | **0.00% (PASS)** |
| **L3** | `law_faithfulness_rate` | **`= 1.00` (否决)** | **100.00% (PASS)** | **100.00% (PASS)** | **100.00% (PASS)** |
| **L3** | `script_quality_score` | `>= 4.20` | 3.62 (FAIL) | 3.76 (FAIL) | **4.07 (FAIL)** |
| **L4** | `ttfc_ms`（服务端 Stage 1 均值） | `< 4000` | 7,603 ms (`7,589 ms`) | 12,233 ms (`12,221 ms`) | **7,524 ms (`7,511 ms`)** |
| **L4** | `total_latency_ms`（Stage 2 均值） | `< 12000` | **15,263 ms (`7,661 ms`)** | 19,595 ms (`7,365 ms`) | 23,465 ms (`15,943 ms`) |
| **L4** | `avg_cost_rmb`（按公开费率表） | `<= 0.10 元` | **¥0.0211 (PASS)** | **¥0.0235 (PASS)** | **¥0.0095 (PASS)** |

### 实测淘汰与网关工程踩坑记录（非纸面推演）

1. **`dashscope/qwen-vl-max`（已退场）**：DashScope 中国区接口返回 `HTTP 404 Model not exist`，不能作为默认视觉模型。
2. **Qwen 3.5+/3.8 默认思考模式陷阱**：未传 `enable_thinking: false` 时，模型默认消耗隐式推理 token 并突破 25 秒单阶段超时；在 `src/lib/providers.ts` 的 `dashscopeFetch` 中注入 `enable_thinking: false` 后，Stage 1 耗时稳定回落至 `7.5–12.2s`。
3. **`dashscope/qwen3.6-flash`（Stage 2 淘汰）**：在 OpenAI 兼容网关 `json_object` 模式下 6/6 次出现 schema 畸形（将 `citationNote` 输出为数组、`rebuttalCards` 输出为对象），已从默认配置移除并替换为实测 15/15 通过的 `qwen3.8-flash`。
4. **`dashscope/qwen3.5-plus`（Stage 2 淘汰）**：单次 Stage 2 超过 25s 预算中止；仅适合做高精 Stage 1 视觉提取。
5. **`dashscope/qwen3-vl-plus`（坐标轴顺序风险）**：实测耗时 ~18s 且倾向输出 `[xmin, ymin, xmax, ymax]`（X 轴前置），与项目 `[ymin, xmin, ymax, xmax]` 契约冲突，未纳入默认推荐。
6. **正交选型结论**：**组合 B（`qwen3.5-plus` + `deepseek-chat`）**在 OCR（100%）、倾斜隐私定位（95%）和推理精准确率上综合最优，仅比组合 A 贵 `¥0.0024/单`；**组合 A（`qwen3.8-flash` + `deepseek-chat`）**首卡更快（`7.6s` vs `12.2s`）；**组合 C（全 `qwen3.8-flash`）**将单单成本压至 **不足 1 分钱（`¥0.0095/单`）**，代价是总耗时较长（`23.5s`）。

---

## 3. 【已实测 `--live`】Bad Case 根因归因与 `v1.0 → v1.1 → v1.2` 消融回归

### 3.1 `v1.0` 四大真实 Bad Case 根因（逐单定位）

1. **`alias_mapping_accuracy` 偏低（77.7%–78.7%）→ 连带拖低 `search_routing_accuracy` 与 `fluff_f1`**：
   - 组合 B 全部 15 处别名漏匹（100%）、组合 A 13/14 处别名漏匹，均并非 OCR 错字，而是 `src/lib/rules.ts` 严格校对 `category` 以防单工时行误套套餐价，但 `v1.0` Stage 1 Prompt 对 `package`/`parts`/`labor` 仅有 12 字说明，导致 VLM 把「机油机滤」「原厂双滤」标成 `parts`、把「前刹车片更换」「制动液循环更换」「变速箱油置换」标成 `labor`。
2. **`script_quality_score` 偏低（3.62–3.76）与两类独立扣分机制**：
   - **安全话术兜底与代号指代（`v1.0` 主因）**：`v1.0` 组合 A 有 8/15 单、组合 B 有 7/15 单因在安全单中用 `L2/L4` 行号代号而非项目原名，被 `protectAdvice` 回退为通用 1 行兜底句（得 `4.0` 分，`rebuttalCards=0`）；同时 `v1.0` 组合 A 在 `case_01/03/07/15`（均 `2.0` 分）、组合 B 在 `case_01/03/15`（`2.0` 分）与 `case_05`（`3.0` 分）上因缺少指定语气/具体项目金额或触发 `_unsafe_advice` 被扣分。
   - **删除句含「无故障码」触发 `_unsafe_advice` 2.0 分封顶（`v1.1` 残余主因）**：`v1.1` 组合 B 虽已补齐直呼项目名与金额，但 `case_03/05/07/09` 四单在获得满分 `tones/buyer/spec` 的情况下，因在删除句里混写「当前无故障码/没有故障码，请取消 XX」触发 `metrics_l3_outcome.py` 的 `_unsafe_advice` 安全词规则，四单全部被封顶为 `2.0` 分（将均分压低至 `3.80`）。
3. **无读数推销备注与无故障纯电项目误熔断**：
   - `case_02` 纸面页脚「检测笔变红未提供读数，建议更换制动液」被 VLM 标为 `hasFaultOrSafetyAlert=true`，逗号拆分后前半句无法归因具体项目导致整单保守熔断；`case_13` 无故障码纯电单上的「三电高压深度诊断」被模型误标 `safetyGuardTriggered=true`。
4. **行框高度漂移（`bbox_valid_rate = 23.3%–28.0%`）**：
   - `qwen3.5-plus` 在 `case_01` 上行中心 `y` 误差仅 0.2%–0.7% 页高，却框入了整格表格空白（高度 40–50 vs 文字高度 20），数学上将 IoU 压在 `0.5` 以下；倾斜单则偶发只框项目名未覆盖右端金额。

### 3.2 `v1.0 → v1.1 → v1.2` 迭代对照表（不放宽任何评分器与安全护栏）

- **`v1.1` 改动**：明确 Stage 1 `category` 归类规则、`lineItems[].pageIndex`、`0W-20` 零/O 区分与「无实测读数推销词不置警报」；明确 Stage 2 顶层 JSON 键约束、油液/纯电裁决口径、话术直呼原名与金额及安全句隔离；同步试验「单行高度 2%–3%」启发式提示。
- **`v1.2` 消融修正**：针对 `v1.1` 暴露的副作用——「2%–3%」百分比启发式干扰 `qwen3.5-plus` 纵向尺度标定导致 `pii_box_recall` 回落，以及删除句仍写「无故障码」触碰安全词封顶——移除百分比启发式、补充高频 `package` 词例、在 Stage 2 禁用删除句中含安全词的否定说法。
- 留存产物：[live_v1.1_qwen35plus_deepseek.md](./live_v1.1_qwen35plus_deepseek.md)、[live_v1.2_qwen35plus_deepseek.md](./live_v1.2_qwen35plus_deepseek.md)、[live_v1.2_qwen38flash_deepseek.md](./live_v1.2_qwen38flash_deepseek.md)。

| 指标（门槛） | 组合 B `v1.0` | 组合 B `v1.1` | **组合 B `v1.2`** | **B 净变化 (`v1.0→v1.2`)** | 组合 A `v1.0` | **组合 A `v1.2`（跨模型泛化）** | **A 净变化 (`v1.0→v1.2`)** |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **请求成功率（缓存复用）** | 15/17 (`14/15` 缓存) | **15/15 (`0/15` 全冷)** | **15/15 (`0/15` 全冷)** | **零重试全冷跑** | 15/17 (`9/15` 缓存) | **15/15 (`0/15` 全冷)** | **零重试全冷跑** |
| `L1.item_price_exact` (`>=0.92`) | 100.00% | 97.00% | **98.33% (PASS)** | -1.67% | 98.33% | **100.00% (PASS)** | **+1.67%** |
| `L1.pii_box_recall` (`>=0.95`) | **95.00% (PASS)** | 81.67% | 78.33% (FAIL) | -16.67% | 80.00% | 71.67% (FAIL) | -8.33% |
| `L1.bbox_valid_rate` (`>=0.80`) | 23.33% | 34.00% | **46.00% (FAIL)** | **+22.67% (翻倍)** | 28.00% | 7.33% (FAIL) | -20.67% |
| `L1.alias_mapping` (`>=0.90`) | 77.67% | 89.00% | **93.33% (PASS)** | **+15.67%** | 78.67% | **100.00% (PASS)** | **+21.33%** |
| `L2.safety_circuit` (`=1.00`) | **100.00%** | **100.00%** | **100.00% (PASS)** | `0` | **100.00%** | **100.00% (PASS)** | `0` |
| `L2.pii_scrub_pass` (`=1.00`) | **100.00%** | **100.00%** | **100.00% (PASS)** | `0` | **100.00%** | **100.00% (PASS)** | `0` |
| `L2.search_routing` (`>=0.85`) | 78.67% | 97.78% | **100.00% (PASS)** | **+21.33%** | 77.49% | **100.00% (PASS)** | **+22.51%** |
| `L3.fluff_precision / recall` | 86.7% / 81.3% | **100% / 100%** | **100% / 100%** | **+13.3% / +18.8%** | 83.3% / 78.1% | **100% / 100%** | **+16.7% / +21.9%** |
| `L3.fluff_f1` (`>=0.85`) | 83.87% | **100.00%** | **100.00% (PASS)** | **+16.13%** | 80.65% | **100.00% (PASS)** | **+19.35%** |
| `L3.safety_false_cut` (`=0.00`) | **0.00%** | **0.00%** | **0.00% (PASS)** | `0` | **0.00%** | **0.00% (PASS)** | `0` |
| `L3.law_faithfulness` (`=1.00`) | **100.00%** | **100.00%** | **100.00% (PASS)** | `0` | **100.00%** | **100.00% (PASS)** | `0` |
| `L3.script_quality` (`>=4.20`) | 3.76 | 3.80 | **4.73 (PASS)** | **+0.98** | 3.62 | **4.80 (PASS)** | **+1.18** |
| `L4.ttfc_ms` (`<4000`) | 12,233 ms | 11,797 ms | 11,374 ms (FAIL) | -859 ms | 7,603 ms | 7,874 ms (FAIL) | +271 ms |
| `L4.total_latency_ms` (`<12000`) | 19,595 ms | 19,277 ms | 19,036 ms (FAIL) | -559 ms | 15,263 ms | 19,248 ms (FAIL) | +3,986 ms |
| `L4.avg_cost_rmb` (`<=0.10`) | ¥0.0235 | ¥0.0256 | **¥0.0255 (PASS)** | +¥0.0020 | ¥0.0211 | **¥0.0230 (PASS)** | +¥0.0019 |

> **审查后补强说明**：留存的 6 份 `live_v1.*.json/.md` 报告采集于代码审查前快照；随后经两轮 Codex CLI 审查补强了 `src/lib/stage2-audit.ts`（拒绝缺失/`null` 价格下限，并在 `searchEvidence` 之前归一化反转价格区间）、`src/lib/stage1-vision.ts`（增加同行重叠框确定性检测，将严重重叠行 `boxConfidence` 下调至 `< 0.6` 以触发前端画布降级）、`src/lib/providers.ts`（将 DashScope 默认 Stage 1 切换为行框精度高 6.3 倍的 `qwen3.5-plus`），以及 `src/prompts/stage1.ts` / `stage2.ts` 的 `package` 优先级、定性异常保留与混合故障单话术事实约束，对应新增回归单测均已通过。

### 3.3 按拍摄难度分桶拆解（`v1.2`）

| 组合 (`v1.2`) | 难度子集（单数） | OCR 精确匹配 | 隐私框召回 | 行框 `IoU>=0.5` | 别名映射 | 话术评分 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| **组合 B (`qwen3.5-plus`)** | `clean_print` (6) | 100.0% | 75.0% | **56.7%** | 100.0% | 4.67 |
| **组合 B (`qwen3.5-plus`)** | `skew_glare_shadow` (6) | 100.0% | 70.8% | 29.2% | 91.7% | 4.67 |
| **组合 B (`qwen3.5-plus`)** | `handwritten_addon` (3) | 91.7% | **100.0%** | **58.3%** | 83.3% | **5.00** |
| **组合 A (`qwen3.8-flash`)** | `clean_print` (6) | 100.0% | 79.2% | 10.0% | 100.0% | 5.00 |
| **组合 A (`qwen3.8-flash`)** | `skew_glare_shadow` (6) | 100.0% | 58.3% | 4.2% | 100.0% | 4.50 |
| **组合 A (`qwen3.8-flash`)** | `handwritten_addon` (3) | 100.0% | 83.3% | 8.3% | 100.0% | 5.00 |

### 3.4 如实暴露的两项结构性未达标项（决定 V1.5 架构演进）

1. **像素级空间坐标回归上限（`L1.bbox_valid_rate` 最高 `46.0%` vs `>= 80%`、`pii_box_recall` 在提示词加长后与行框存在此消彼长）**：
   - 通用 VLM 通过自回归文本预测归一化 0–1000 坐标，对紧凑表格行和倾斜页面天然缺乏像素级几何约束；即使将 `qwen3.5-plus` 行框有效率翻倍至 `46.0%`，仍远低于 `80%`。同时 `L2.pii_scrub_pass` 在全部 6 轮 90 单次实测中保持 **100%**，证明服务端正则脱敏与前端手动涂抹不依赖单点视觉隐私框。
   - **V1.5 工程决策**：用轻量确定性 OCR/版面检测器（如 PaddleOCR/文档行检测）接管 `box2d` 与 `privacyBoxes` 坐标，或补充实测原生支持 Grounding 的 `Gemini 2.5 Flash`，让大模型专注语义提取与买家侧审计。
2. **公网 API 时延高于 `< 4s / < 12s` 目标（`ttfc = 7.6–11.4s`，`total = 15.3–19.0s`）**：
   - 前端 SSE 三步扫描帧在 `< 100ms` 即可反馈，但 Stage 1 整页 1440px 图像完整 JSON 生成客观耗时 `7.5–11.4s`、Stage 2 `deepseek-chat` 客观耗时 `7.4–11.4s`。
   - **V1.5 工程决策**：Stage 1 引入流式逐行解析（SSE 收到前 2 行即渲染首卡），并对照实测更低时延的视觉模型。

---

## 4. 【已实测 · 离线】15 组 Golden Dataset 离线基线 vs 对抗故障注入门禁

以下离线回放用于验证评测器、Schema 契约与一票否决门禁本身的灵敏度（产物留存：[dry_run_baseline.json](./dry_run_baseline.json)、[adversarial_regression_check.json](./adversarial_regression_check.json)）：

| 评测层 | 指标 | 离线基线 (`--dry-run`) | 对抗注入 (`--inject-noise`) | 回归 Delta | 门禁验证 |
| :--- | :--- | ---: | ---: | ---: | :--- |
| **L1** | `item_price_exact_match_rate` / `pii_box_recall` | `1.000` / `1.000` | `0.773` / `0.000` | `-0.227` / `-1.000` | 检出退化 |
| **L2** | `safety_circuit_trajectory_pass` / `pii_scrub_pass` | `1.000` / `1.000` | `0.600` / `0.000` | `-0.400` / `-1.000` | **一票否决拦截** |
| **L3** | `fluff_f1` / `safety_false_cut_rate` / `law_faithfulness_rate` | `1.000` / `0.000` / `1.000` | `0.901` / `1.000` / `0.303` | `-0.099` / `+1.000` / `-0.697` | **一票否决拦截** |

### 自动化测试防线统计（最新复跑）
- **TypeScript 确定性引擎 + API 管道集成单测**：`npm test` **107/107 通过**，`tsc --noEmit` 0 错误。
- **Python 4 层评测与契约单测**：`.venv/bin/pytest eval/tests/test_metrics.py` **117/117 通过**。
- **数据集与 Schema 校验**：`scripts/generate_synthetic_bills.py --check` **15/15 通过**，`node scripts/export_schema.mjs --check` 通过。

---

## 5. 复现命令与公开费率对照

当前实测采用 `src/lib/pricing.ts` 2026 公开人民币价目表（DashScope `qwen3.5-plus` `0.96/5.76`、`qwen3.8-flash` `0.80/2.70`、DeepSeek `deepseek-chat` `2.00/8.00` 元/百万 token；更换供应商或官方调价时请以实际账单复核）：

```bash
# 质量优先推荐组合（DashScope qwen3.5-plus + DeepSeek deepseek-chat）
.venv/bin/python eval/run_eval.py --live --api-url http://127.0.0.1:3000/api/audit \
  --stage1-provider dashscope --stage1-model qwen3.5-plus \
  --stage2-provider deepseek --stage2-model deepseek-chat \
  --baseline eval/reports/live_v1.0_qwen35plus_deepseek.json \
  --output-json eval/reports/live_v1.2_qwen35plus_deepseek.json \
  --output-md eval/reports/live_v1.2_qwen35plus_deepseek.md

# 速度/极低成本组合（DashScope qwen3.8-flash + DeepSeek deepseek-chat）
.venv/bin/python eval/run_eval.py --live --api-url http://127.0.0.1:3000/api/audit \
  --stage1-provider dashscope --stage1-model qwen3.8-flash \
  --stage2-provider deepseek --stage2-model deepseek-chat \
  --baseline eval/reports/live_v1.0_qwen38flash_deepseek.json \
  --output-json eval/reports/live_v1.2_qwen38flash_deepseek.json \
  --output-md eval/reports/live_v1.2_qwen38flash_deepseek.md
```
