# QuoteRazor · 养车防宰副驾

面向 4S 店签单前的 Buyer-Side 汽车维保单据审计官。拍照或导入报价单，逐行看哪些项目可删、哪些可议价、哪些需要向技师索证。

- **阿里云 OCR 像素级极速两阶段链路（支持自动回退纯 VLM）**。配置阿里云 OCR 凭证后，零外部 SDK 签名调用 `RecognizeGeneral` 提取词块四边形坐标，先做倾角去偏行分组与确定性像素级隐私遮蔽，再由纯文本 LLM 按词块 ID 归组并求精确并集行框；未配置或异常时无缝回退 Stage 1 视觉模型。实测真实车主折叠/倾斜工单整单耗时压至 **13.3–16.1 秒**（较纯 VLM 提速 **2.8–3.2×**），宝马 X3（9/9 项、6/6 隐私全盖）与红旗 EQM5（13/13 项、8/8 隐私全盖）实现像素级贴合与合计零偏差。Stage 2 只收脱敏结构化文本，命中安全护栏强制覆写为「需索证核实」并取消默认勾选，离线安全误砍率 **0%**。
- **移动优先 PWA 拍单与端前脱敏**。原生 Web App Manifest（`standalone` 全屏、桌面图标、安全区避让与 `16px` 防 iOS 聚焦放大）。全屏深色拍单页支持手机后置取景（带系统原相机兜底）与桌面静默选图/拖拽，拍后支持 **90° 旋转**（同步旋转涂抹坐标）、最多 3 页连拍与按需展开端前手动打码；图片长边压缩至 ≤ 1440 px、每页 < 400 KB，服务端限制整个 JSON 请求体为 3.5 MiB。
- **极简审单画布、全屏看原图调框与对话流副驾**。SSE 驱动三步激光扫描；报告页上半屏专注定位核对（统一焦点色、点空白取消高亮、与三段式可拉抽屉双向联动），点击右下角高对比悬浮「查看原图」进入全屏预览（继承隐私遮罩且可切换、支持放大与 4 角拉框确认重识 `/api/audit/recheck-item`）。Sum Check 支持原地改价重算，底部整合对话流现场沟通副驾与 9:16 脱敏战报。
- **4 层可归因 Eval 与自动化防线**。分别检查组件、执行轨迹、结果、效率与回归；仓库附 15 组合成单、离线基线、对抗注入与 6 轮共 90 单次真实付费 API `--live` 多模型正交评测与 `v1.0 → v1.2` 回归记录（`v1.2` 水分 F1 **100%**、安全误砍 **0%**、话术 **4.73–4.80/5**、均单成本 **¥0.023–0.0255**），并配备 **339 项自动化回归测试**（TS `222/222` + Python `117/117`）。[评测报告](eval/reports/benchmark_report.md) · [迭代日志](docs/PROJECT_LOG.md)

## 技术栈与目录

Next.js 15.5.29 · React 19.3.1 · Vercel AI SDK 7.1.1 · Zod v4 API（`zod/v4`，依赖锁为 `zod@3.25.76`）· PDF.js 4.10.38 · Python 3.12 Eval（本地核对版本为 3.12.16）。

| 路径 | 用途 |
| --- | --- |
| `src/app/`、`src/hooks/`、`src/components/` | App Router、审单状态机、移动端界面与 SSE 路由 |
| `src/lib/`、`src/prompts/` | 图像预处理、模型调用、核价、护栏与版本化提示词 |
| `src/types/audit.ts`、`docs/audit.schema.json` | TS 数据契约与 Python Eval 使用的 JSON Schema |
| `data/`、`public/pdfjs/cmaps/` | 核价基准、法规白名单、内置样单与 PDF 中文 CMap |
| `eval/`、`scripts/` | L1–L4 评分器、数据集、报告与生成校验脚本 |

## 本地启动

~~~bash
npm ci
npm run dev -- --hostname 127.0.0.1
~~~

打开 [本地首页](http://localhost:3000)，选择卡罗拉、宝马或比亚迪内置样单。通过拍照或导入面板的样单按钮可体验扫描流程。样单由 `/api/audit/sample` 回放，无需配置 Key。可直接检查 SSE 事件。

~~~bash
curl -NsS 'http://localhost:3000/api/audit/sample?key=corolla&fast=1'
~~~

真实审单先执行 `cp .env.example .env.local`，填写所需供应商的 Key（如 `DASHSCOPE_API_KEY` + `DEEPSEEK_API_KEY`，或 `GOOGLE_GENERATIVE_AI_API_KEY` / `OPENROUTER_API_KEY`），然后重启服务。示例文件默认注释两阶段的固定配置，由已配置的 Key 自动匹配 `src/lib/providers.ts` 中的默认视觉/推理模型（DashScope 默认 Stage 1 `qwen3.5-plus` / Stage 2 `qwen3.8-flash` 并自动注入 `enable_thinking: false`，DeepSeek 默认 `deepseek-chat`；亦可显式指定 `QUOTERAZOR_STAGE1_MODEL=qwen3.8-flash` 换取更快首卡时延）。

| 服务端环境变量 | 何时填写 |
| --- | --- |
| `QUOTERAZOR_STAGE1_PROVIDER` / `QUOTERAZOR_STAGE1_MODEL` | Stage 1 视觉供应商与模型 ID |
| `QUOTERAZOR_STAGE2_PROVIDER` / `QUOTERAZOR_STAGE2_MODEL` | Stage 2 推理供应商与模型 ID |
| `GOOGLE_GENERATIVE_AI_API_KEY`、`OPENROUTER_API_KEY`、`OPENAI_API_KEY`、`DEEPSEEK_API_KEY`、`DASHSCOPE_API_KEY` | 只填所选供应商的 Key。对应 `google`、`openrouter`、`openai`、`deepseek`、`dashscope` |
| `ALIBABA_CLOUD_ACCESS_KEY_ID`、`ALIBABA_CLOUD_ACCESS_KEY_SECRET` | 可选（强烈推荐）。配置后自动启用阿里云 OCR 像素级极速通道（默认 `ALIYUN_OCR_ACTION=RecognizeGeneral`），车况预识别 0 VLM Token、行框像素级贴合且整单提速 2.8–3.2× |
| `OPENAI_BASE_URL` | 使用 `openai-compatible` 时必填，配合 `OPENAI_API_KEY`。也可覆盖 `openai` 的端点 |
| `TAVILY_API_KEY` | 可选。提供后启用按需联网核价，缺省时走降级路径 |
| `QUOTERAZOR_DEMO_PASSCODE` | 可选。公网作品集演示防刷口令：配置后 3 份内置样单继续免费免口令开放，真实审单（`POST /api/audit`）需在前端输入匹配口令才放行 |
| `QUOTERAZOR_ALLOW_MODEL_OVERRIDE` | 可选。设为 `1` 后允许该实例上的所有请求覆盖模型，仅用于隔离的本地评测 |
| `QUOTERAZOR_EVAL_SECRET` | 可选。服务端与 Python 评测进程配置同一私密值，CLI 随请求发送 `x-eval-secret` |

**模型覆盖权限**。默认忽略客户端的模型覆盖，包括 `x-stage*` 请求头和请求体里的 `modelOverride`。本地矩阵可用 `QUOTERAZOR_ALLOW_MODEL_OVERRIDE=1 npm run dev -- --hostname 127.0.0.1` 启动。使用密钥认证时，服务端可在 `.env.local` 设 `QUOTERAZOR_EVAL_SECRET`，Python 评测从进程环境读取同名值。仅向受信的审单端点发送密钥。

## Vercel 部署

1. 在 Vercel 选择 **Add New → Project**，导入 Git 仓库。根目录选项目根目录，框架选 Next.js，构建使用 `npm run build`，Node.js 可选 24.x。点击 **Deploy** 即可发布无 Key 样单。Python 只用于本地 Eval。[Git 导入部署](https://vercel.com/docs/git) · [Node.js 运行时](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)
2. 启用真实审单时，在目标环境填写供应商变量后重新部署。公网演示建议同时配置 `QUOTERAZOR_DEMO_PASSCODE`（例如写在简历里的体验口令）：内置 3 份样单继续免口令开放，真实审单需输入口令才调用付费模型，避免公开链接被刷账单；同时保留默认的模型覆盖限制，将 `QUOTERAZOR_ALLOW_MODEL_OVERRIDE` 留空。需限制整站访问时可使用 Deployment Protection。[部署保护](https://vercel.com/docs/deployment-protection) · [环境变量](https://vercel.com/docs/environment-variables)
3. `src/app/api/audit/route.ts` 已声明 `maxDuration = 60`。Vercel 上真实审单的整次 Function 调用最多 60 秒，包含 SSE 等待。可在项目 **Settings → Functions** 查看运行时配置。[Vercel Function 时长](https://vercel.com/docs/functions/configuring-functions/duration)

应用采用零数据库的「阅后即焚」设计。服务端在请求内处理图片，SSE 使用 `no-store`，最近审单保存在页面内存。上传图会发给 Stage 1 供应商，敏感内容可在上传前先遮盖。供应商的数据留存按各自服务条款执行。真实审单路由按 IP 在**单实例内**滑动限流（5 次/60 秒，超限返回 429 和 `Retry-After`）。Vercel 多实例各自计数，需要全局额度时应在入口使用共享限流。

## 测试与评测

从仓库根目录运行。Pillow 用于检查合成工单 JPEG。

~~~bash
npm test
npm run typecheck
npm run build

python3.12 -m venv .venv
.venv/bin/python -m pip install -r eval/requirements.txt Pillow
.venv/bin/pytest eval/tests/test_metrics.py
.venv/bin/python scripts/generate_synthetic_bills.py --check
.venv/bin/python eval/run_eval.py --dry-run
.venv/bin/python eval/run_eval.py --dry-run --inject-noise \
  --baseline eval/reports/dry_run_baseline.json  # 预期退出码 1，门禁拦截
~~~

**多模型矩阵**。先配置对应供应商 Key（如 `DASHSCOPE_API_KEY` + `DEEPSEEK_API_KEY` 或 `OPENROUTER_API_KEY`），并按上面的模型覆盖方式启动本地 Next.js 服务。以下命令复现本仓库已验证的 DashScope + DeepSeek 正交评测与 `--baseline` 回归对比（首次对比可加 `--no-cache` 采新遥测；复评评分器可省略以复用哈希缓存；CLI 对 429 自动退避）：

~~~bash
.venv/bin/python eval/run_eval.py --live \
  --api-url http://127.0.0.1:3000/api/audit \
  --stage1-provider dashscope --stage1-model qwen3.5-plus \
  --stage2-provider deepseek --stage2-model deepseek-chat \
  --baseline eval/reports/live_v1.0_qwen35plus_deepseek.json \
  --output-json eval/reports/live_v1.2_qwen35plus_deepseek.json \
  --output-md eval/reports/live_v1.2_qwen35plus_deepseek.md
~~~

报告按 `caseId` 标出失败层级，可用 `--baseline <同组合上次报告.json>` 比较回归。L4 成本使用 `src/lib/pricing.ts` 公开费率表估算，更换模型后应按供应商账单复核。仓库当前已留存离线基线、对抗回归以及 6 轮 `--live` 实测与 `v1.0 → v1.2` 消融报告。[评测报告](eval/reports/benchmark_report.md) · [样本采集指南](eval/dataset/COLLECTION_GUIDE.md) · [作品集复盘](docs/PORTFOLIO_CASE_STUDY.md)
