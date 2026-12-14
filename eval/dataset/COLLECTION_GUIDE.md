# 4S 报价单真机实拍采集指南

## 拍摄

- 征得单据持有人同意。让纸面四角入镜，镜头对准工单，保留表头、逐行金额、检测栏、手写修改和底栏合计。多页单据按阅读顺序拍摄。
- 清晰打印组用均匀散射光、关闭闪光灯，手机尽量平行纸面，对焦在明细表。压力组可将手机轻斜约 3°–6°，让灯光形成局部反光并保留轻微阴影。放大检查金额小数点、检测读数与故障码都能辨读。
- 手写组保留签字以外与报价有关的划改、加项和改后价格。安全告警样本保留检测证据所在区域。样本导出为长边不超过 1440 px 的 JPEG，质量设为 82。

## 本地脱敏

- 未脱敏照片只放在已被 Git 忽略的 `eval/dataset/raw_unmasked/`。在工作区外也避免云端相册同步、在线 OCR 或公共网盘。用 `git check-ignore eval/dataset/raw_unmasked/任意文件.jpg` 确认忽略规则生效。
- 在本地工作副本上用实心色块覆盖车主姓名、车牌、手机号、VIN，以及签名、住址、二维码、条形码和可回查个人资料的单号。若需保留隐私框测试能力，可在遮盖区叠印明显虚构的值。
- 应用方向，合并图层并重新导出 JPEG，移除 EXIF、定位和原始缩略图。放大检查边角、反光、重复出现的字段与贴纸。只有脱敏后的 JPEG 可进入 `images/`，`piiLiterals` 只填图中的合成占位值。

## 标注与校验

1. 在最终 JPEG 上按页标注每行项目及其最终金额和每处隐私值。坐标使用 `[ymin, xmin, ymax, xmax]`，纵向除以图高，横向除以图宽再乘 1000。左上向下取整，右下向上取整。旋转图用四角变换后的外接矩形，页码 `pageIndex` 从 0 开始，行号 `seq` 跨页连续。
2. 区分检测栏、普通促销备注和计价明细。将诊断读数和故障码写入 `diagnosticNotes` 并按证据设置告警，保留纸面合计供 `sumCheck` 核对。安全行保留比价区间，使用 `verify_evidence`，打开 `safetyGuardTriggered` 并关闭默认勾选。Stage 2 逐行对应 Stage 1，包含轨迹在内都清除隐私字面值。核价和引用使用仓库基准库与法条白名单。
3. 清单内的 `caseFile` 和 `imageFiles` 相对于数据集目录，单例文件的 `imageFiles` 相对于仓库根目录。登记 `expectedSearchItemIds` 时，长尾未命中项应搜索。命中项须同时满足报价大于 500 元且大于基准上限的 1.5 倍。

从仓库根目录检查现有 15 组合成数据。`--check` 只读取现有文件，逐份执行 `FinalAuditResult` JSON Schema 校验和仓内 `semanticValidator` 语义校验。它还会完整解码 JPEG，并核对分层、标注框、行对应关系、安全熔断、隐私残留和纯电反击卡。

```bash
"/Users/chandler/Desktop/AI pm/.venv/bin/python" scripts/generate_synthetic_bills.py --check
```

标注新采集单据时，先对选定的 Case JSON 做结构校验。将两条命令中的路径换成待审文件。

```bash
"/Users/chandler/Desktop/AI pm/.venv/bin/python" - eval/dataset/cases/case_01_corolla_minor_clean.json <<'PY'
import json
import sys
from pathlib import Path
from jsonschema import Draft202012Validator

schema = json.loads(Path("docs/audit.schema.json").read_text(encoding="utf-8"))
case = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
Draft202012Validator({**schema, "$ref": "#/$defs/FinalAuditResult"}).validate(case["groundTruth"])
print("FinalAuditResult schema OK")
PY
```

结构校验通过后，对同一文件运行语义校验。

```bash
node --input-type=module - eval/dataset/cases/case_01_corolla_minor_clean.json <<'JS'
import { readFileSync } from "node:fs";
import { semanticValidator } from "./scripts/export_schema.mjs";

const path = process.argv[2];
const { groundTruth } = JSON.parse(readFileSync(path, "utf8"));
if (!semanticValidator(groundTruth)) {
  throw new Error(`${path}: FinalAuditResult violates semantic invariants`);
}
console.log("FinalAuditResult semantics OK");
JS
```

T3.1 合并后，从仓库根目录运行 `python eval/run_eval.py --dry-run` 回放已标注用例。回放检查数据与评分器的衔接，真实模型表现通过真机样本实测。

## 复现合成数据

生成和校验需要安装了 Pillow、jsonschema 的 Python 环境，以及支持直接导入 TypeScript 的 Node.js 和仓库的 npm 依赖。使用与原生成环境相同的 Pillow 和字体版本可复现渲染结果。

默认使用 macOS 的 `/System/Library/Fonts/Hiragino Sans GB.ttc`（印刷体）和 `/System/Library/Fonts/Supplemental/Songti.ttc`（手写效果）。可分别通过 `QUOTERAZOR_CJK_FONT` 和 `QUOTERAZOR_HAND_FONT` 指定可读且覆盖简体中文的字体文件。指定字体时使用文件中的第一个字面，印刷常规与粗体共用该字面。换用字体会改变字形与标注框，需同时重新生成 JPEG 和 Case JSON。`--check` 无需字体。

```bash
"/Users/chandler/Desktop/AI pm/.venv/bin/python" scripts/generate_synthetic_bills.py
```
