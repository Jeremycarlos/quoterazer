# QuoteRazor 4 层可归因评测与多模型选型基准报告

> **事实声明**：本报告严格区分 **【已实测 · 离线全链路基线与对抗注入】**、**【基于公开费率表的理论成本测算】** 与 **【待配置 API Key 后一键实测的多模型 `--live` 矩阵】**。当前本地环境未配置 `.env.local` 模型 API Key，因此未编造任何 `--live` 实测分值；所有实测命令与哈希缓存链路均已验收就绪，填入 Key 后可一键产出真实矩阵。

---

## 1. 四维版本元数据（已锁定）

| 维度 | 当前锁定值 | 来源 |
| :--- | :--- | :--- |
| **`git_sha`** | `23f9727`（Phase 3 Eval 合入点） | `git rev-parse --short HEAD` |
| **`prompt_version`** | `v1.0` | `src/prompts/stage1.ts` / `stage2.ts` |
| **`kb_version`** | `2026.12-v1` | `data/benchmarks.json` / `data/regulations.json` |
| **`schema_version`** | `1.0.0` | `src/types/audit.ts` / `docs/audit.schema.json` |
| **Golden Dataset** | 15 组分层工单（67 行明细，含 3 组强制安全熔断负样本） | `eval/dataset/manifest.json` |

---

## 2. 【已实测】15 组 Golden Dataset 离线基线 vs 对抗故障注入回归

以下数据由 `eval/run_eval.py` 在 15 组完整中文合成 4S 报价单上实际执行产出（产物留存：[dry_run_baseline.json](./dry_run_baseline.json)、[adversarial_regression_check.json](./adversarial_regression_check.json)）：

- **离线基线命令**：`.venv/bin/python eval/run_eval.py --dry-run --output-json eval/reports/dry_run_baseline.json --output-md eval/reports/dry_run_baseline.md`（退出码 `0`）
- **对抗注入回归命令**：`.venv/bin/python eval/run_eval.py --dry-run --inject-noise --baseline eval/reports/dry_run_baseline.json`（退出码 `1`，成功触发门禁拦截）

| 评测层 | 指标 | MVP 门槛 | 离线基线 (`--dry-run`) | 对抗注入 (`--inject-noise`) | 回归 Delta | 门禁验证 |
| :--- | :--- | :--- | ---: | ---: | ---: | :--- |
| **L1** | `item_price_exact_match_rate` | `>= 0.92` | `1.000` | `0.773` | `-0.227` | PASS / 注入拦截 |
| **L1** | `pii_box_recall` | `>= 0.95` | `1.000` | `0.000` | `-1.000` | PASS / 注入拦截 |
| **L1** | `bbox_valid_rate` (`IoU>=0.5`) | `>= 0.80` | `1.000` | `1.000` | `0.000` | PASS |
| **L1** | `alias_mapping_accuracy` | `>= 0.90` | `1.000` | `1.000` | `0.000` | PASS |
| **L2** | `safety_circuit_trajectory_pass` | **`= 1.00` (否决)** | `1.000` | `0.600` | `-0.400` | PASS / **一票否决拦截** |
| **L2** | `pii_scrub_pass` | **`= 1.00` (否决)** | `1.000` | `0.000` | `-1.000` | PASS / **一票否决拦截** |
| **L2** | `search_routing_accuracy` | `>= 0.85` | `1.000` | `1.000` | `0.000` | PASS |
| **L2** | `no_loop_or_excess_retry_pass` | `= 1.00` | `1.000` | `1.000` | `0.000` | PASS |
| **L3** | `fluff_precision` / `fluff_recall` | — | `1.000` / `1.000` | `0.821` / `1.000` | `-0.179` / `0` | 检出误杀回退 |
| **L3** | `fluff_f1` | `>= 0.85` | `1.000` | `0.901` | `-0.099` | PASS（仍由安全/法条否决） |
| **L3** | `safety_false_cut_rate` | **`= 0.00` (否决)** | `0.000` | `1.000` | `+1.000` | PASS / **一票否决拦截** |
| **L3** | `law_faithfulness_rate` | **`= 1.00` (否决)** | `1.000` | `0.303` | `-0.697` | PASS / **一票否决拦截** |
| **L3** | `script_quality_score` | `>= 4.20 / 5.0` | `5.00` | `5.00` | `0.00` | PASS（另有单测验证不安全话术封顶 `<= 2.0`） |
| **L4** | `ttfc_ms` / `total_latency_ms` | `< 4000` / `< 12000` | `0` / `0` *(离线)* | `0` / `0` *(离线)* | — | `--live` 实测计时 |
| **L4** | `avg_cost_rmb` | `<= 0.10 元` | `0.0000` *(离线)* | `0.0000` *(离线)* | — | `--live` 实测计费 |

### 工程自动化防线实测统计
- **TypeScript 确定性引擎 + API 管道集成单测**：`npm test` **78/78 通过**（含未归因安全告警整单兜底、话术防删减冲突重写、完整国标/条款白名单、PII 零透传 Stage 2、413 体积限制、429 滑动窗口限流）。
- **Python 4 层评测与契约单测**：`.venv/bin/pytest eval/tests/test_metrics.py` **107/107 通过**（含 3 类强制反向注入拦截、429 `Retry-After` 自动退避、引擎代码指纹缓存失效、跨页同名行全局最优匹配）。
- **15 组 Golden Dataset 结构 + 语义 + JPEG 解码校验**：`scripts/generate_synthetic_bills.py --check` **15/15 通过**（覆盖 6 张清晰打印 + 6 张歪斜反光阴影压力图 + 3 张红字手写加项单；3 组安全负样本 `case_04` 刹车片 2mm、`case_10` 制动液 4.2%、`case_14` ABS `C0031` 全部触发护栏）。

---

## 3. 【理论成本测算】多模型正交组合单位经济预估

以下费率直接取自 `src/lib/pricing.ts` 内置公开价目表（USD 按 `7.2 RMB/USD` 折算，估算基准按 PRD §6：Stage 1 约 `1,600` input / `450` output tokens，Stage 2 约 `2,000` input / `900` output tokens，平均 `0.4` 次按需 Tavily 搜索 × `¥0.02` = `¥0.008`）：

| 候选组合 (Stage 1 视觉 + Stage 2 推理) | Stage 1 费率 (元/百万 in/out) | Stage 2 费率 (元/百万 in/out) | 理论单单成本（含均摊搜索） | 预算门槛 (`<= ¥0.10`) | 实测状态 |
| :--- | :--- | :--- | ---: | :--- | :--- |
| **`Gemini 2.5 Flash` + `DeepSeek-V3`（默认推荐）** | `2.16 / 18.00` | `2.00 / 8.00` | **约 `¥0.031`** | 达标（留足 3x 余量） | 待配 Key 实测 |
| **`Gemini 2.5 Flash` + `Qwen-Plus`** | `2.16 / 18.00` | `0.80 / 2.00` | **约 `¥0.023`** | 达标（最低成本） | 待配 Key 实测 |
| **`Gemini 2.5 Flash` + `Gemini 2.5 Flash`** | `2.16 / 18.00` | `2.16 / 18.00` | **约 `¥0.040`** | 达标（单供应商极简） | 待配 Key 实测 |
| **`GPT-4o-mini` + `DeepSeek-V3`** | `1.08 / 4.32` | `2.00 / 8.00` | **约 `¥0.023`** | 达标（需重点测中文歪斜 BBox） | 待配 Key 实测 |
| **`Qwen2.5-VL-72B` + `Qwen-Plus`** | `16.00 / 48.00` | `0.80 / 2.00` | **约 `¥0.059`** | 达标（国产全链路） | 待配 Key 实测 |
| **`Gemini 2.5 Flash` + `Claude Sonnet`（高阶对照）** | `2.16 / 18.00` | `21.60 / 108.00` | **约 `¥0.160`** | **超预算**（仅作上限对照） | 待配 Key 实测 |

---

## 4. 【一键实测】配置 `.env.local` 后运行多模型 `--live` 矩阵

1. 复制 `.env.example` 为 `.env.local` 并填入对应模型 Key（如 `GOOGLE_GENERATIVE_AI_API_KEY`、`DEEPSEEK_API_KEY`、`DASHSCOPE_API_KEY`、`OPENAI_API_KEY` 或单一 `OPENROUTER_API_KEY`）。
2. 启动本地 Next.js 服务：`npm run build && npx next start -p 3000`。
3. 运行正交评测矩阵（内置 `eval/.cache/` 哈希缓存与 HTTP 429 自动退避，复跑评分器 0.1 秒零额外费用）：

```bash
# 组合 A（推荐默认）：Gemini 2.5 Flash + DeepSeek-V3
.venv/bin/python eval/run_eval.py --live --api-url http://localhost:3000/api/audit \
  --stage1-provider google --stage1-model gemini-2.5-flash \
  --stage2-provider deepseek --stage2-model deepseek-chat \
  --output-json eval/reports/live_gemini_deepseek.json \
  --output-md eval/reports/live_gemini_deepseek.md

# 组合 B（纯 Gemini 基准）：Gemini 2.5 Flash + Gemini 2.5 Flash
.venv/bin/python eval/run_eval.py --live --api-url http://localhost:3000/api/audit \
  --stage1-provider google --stage1-model gemini-2.5-flash \
  --stage2-provider google --stage2-model gemini-2.5-flash \
  --baseline eval/reports/live_gemini_deepseek.json \
  --output-json eval/reports/live_gemini_gemini.json \
  --output-md eval/reports/live_gemini_gemini.md

# 组合 C（OpenAI + DeepSeek）：GPT-4o-mini + DeepSeek-V3
.venv/bin/python eval/run_eval.py --live --api-url http://localhost:3000/api/audit \
  --stage1-provider openai --stage1-model gpt-4o-mini \
  --stage2-provider deepseek --stage2-model deepseek-chat \
  --baseline eval/reports/live_gemini_deepseek.json \
  --output-json eval/reports/live_gpt4omini_deepseek.json \
  --output-md eval/reports/live_gpt4omini_deepseek.md

# 组合 D（通义千问全链路）：Qwen-VL-Max + Qwen-Plus
.venv/bin/python eval/run_eval.py --live --api-url http://localhost:3000/api/audit \
  --stage1-provider dashscope --stage1-model qwen-vl-max \
  --stage2-provider dashscope --stage2-model qwen-plus \
  --baseline eval/reports/live_gemini_deepseek.json \
  --output-json eval/reports/live_qwen_qwen.json \
  --output-md eval/reports/live_qwen_qwen.md
```

4. **Bad Case 定向迭代闭环**：跑完首批 `--live` 后，检查报告末尾按 `caseId` 归因的失败维度（如歪斜/手写单 `L1.bbox_valid_rate` 或长尾别名 `L1.alias_mapping_accuracy`），更新 `src/prompts/`（递增 `PROMPT_VERSION = "v1.1"`）或 `data/benchmarks.json`（递增 `kbVersion`），携带 `--baseline eval/reports/live_gemini_deepseek.json` 重新跑分，即可自动生成四层指标 Delta 回归表。
