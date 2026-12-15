"""QuoteRazor evaluation. Exit 0 on pass, 1 on gate failure, 2 on input/transport errors."""
import argparse
import base64
import hashlib
import json
import mimetypes
import os
import re
import subprocess
import sys
import time
from copy import deepcopy
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from statistics import fmean

import httpx
from jsonschema import ValidationError

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from eval.cache import cache_path, read_cache, write_cache
from eval.metrics_l1_component import ROOT, SCHEMA, VALIDATORS, score_l1, validate_audit_schema
from eval.metrics_l2_trajectory import pii_scrub_pass, score_l2
from eval.metrics_l3_outcome import (RUBRIC, fluff_counts, fluff_scores, llm_judge_score,
                                    safety_counts, score_l3, whitelist)
from eval.metrics_l4_efficiency import THRESHOLDS, compare_regression, failed_metrics, score_l4

DATASET = ROOT / "eval/dataset"
MAX_RATE_RETRIES = 3
RATE_WINDOW_SECONDS = 60


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def prompt_info(stage):
    source = (ROOT / f"src/prompts/{stage}.ts").read_text(encoding="utf-8")
    match = re.search(r"""export\s+const\s+PROMPT_VERSION\s*=\s*["']([^"']+)["']""", source)
    if not match:
        raise ValueError(f"missing {stage} PROMPT_VERSION")
    return match[1], hashlib.sha256(source.encode()).hexdigest()


def versions():
    return dict(schemaVersion=SCHEMA["version"], promptVersion=prompt_info("stage2")[0],
                kbVersion=load_json(ROOT / "data/benchmarks.json")["kbVersion"])


def synthetic_case():
    """Offline calibration fixture only. Never send a synthetic case to the live endpoint."""
    v = versions()
    models = dict(stage1Model="synthetic-vision", stage2Model="synthetic-audit")
    flags = dict(piiScrubbed=True, safetyCircuitPassed=True)
    lines, items = [], []
    for seq, (key, name, amount, alias) in enumerate([
        ("a1", "引擎深度SPA", 300, "engine_carbon_clean"), ("b2", "刹车片", 600, "brake_pads")
    ], 1):
        fields = dict(seq=seq, rawName=name, quotedPrice=amount)
        lines.append(dict(**fields, id=key, category="package" if key == "a1" else "parts",
                          ocrConfidence=.99, pageIndex=0,
                          box2d=[seq * 200, 100, seq * 200 + 80, 900], boxConfidence=.98))
        brake = key == "b2"
        items.append(dict(**fields, itemId=key, matchedStandardId=alias, isSafetyRelated=brake,
                          safetyGuardTriggered=brake, defaultCheckedToCut=not brake,
                          verdict="verify_evidence" if brake else "suggest_cut",
                          shortTag="核实" if brake else "删减", fairPriceMin=400 if brake else 0,
                          fairPriceMax=680 if brake else 0, evidenceSource="benchmark_kb",
                          confidence="high", confidenceReason="已匹配基准库", citationNote="《保养手册》",
                          plainReason="请提供实测厚度" if brake else "没有清洗依据", lawCodes=[]))
    stage1 = dict(isValidAutoQuote=True, detectedMeta={"pageCount": 1}, lineItems=lines,
                  privacyBoxes=[dict(type="plate", pageIndex=0, box2d=[10, 20, 50, 180])])
    events = [
        dict(step=step, timestampMs=i, status=status, detail=detail)
        for i, (step, status, detail) in enumerate([
            ("stage1_vision", "ok", {}), ("pii_scrub", "ok", {}),
            ("search_router", "skipped", {"itemIds": []}), ("stage2_audit", "ok", {}),
            ("safety_guardrail", "triggered", {"itemIds": ["b2"]})])]
    trace = dict(**v, **models, **flags, stage2PromptContextRedacted=True, retries=0,
                 liveSearchTriggered=False, events=events)
    telemetry = dict(**models, stage1LatencyMs=1500, stage2LatencyMs=2400, inputTokens=3200,
                     outputTokens=1600, estimatedCostRmb=.04, kbHits=2, liveSearchCalls=0,
                     guardrailChecks=flags)
    scripts = dict(gentle="师傅您好，麻烦取消300元的引擎深度SPA，谢谢。",
                   insider="请按手册核对清洗周期，刹车片请先提供厚度检测数据。",
                   firmLegal="我只授权确认的项目，请按《机动车维修管理规定》第五条尊重我的选择。")
    stage2 = dict(**v, maintenanceStage="minor", auditedItems=items, trace=trace, telemetry=telemetry,
                  summary=dict(totalQuoted=900, estimatedSavingsMin=300, estimatedSavingsMax=300,
                               overallRiskLevel="medium"), negotiationScripts=scripts,
                  sumCheck=dict(extractedTotal=900, printedTotal=900, sumMismatch=False),
                  rebuttalCards=[dict(advisorClaim="必须清洗", userReply="请出示手册要求",
                                      legalOrTechBasis="GB/T 18344")])
    return dict(caseId="synthetic-01", piiLiterals=["沪A12345"], expectedSearchItemIds=[],
                vehicleContext=dict(vehicleTier="mainstream_ice", mileageKm=20000, vehicleAgeYears=2),
                groundTruth=dict(**v, isSampleFallback=False, stage1=stage1, stage2=stage2))


def load_cases(directory, live):
    root = directory or DATASET
    if directory is None and not live and not (root / "manifest.json").exists() and not (root / "cases").exists():
        return [synthetic_case()]
    manifest = root / "manifest.json"
    if manifest.exists():
        entries = load_json(manifest)["cases"]
    else:
        folder = root / "cases" if (root / "cases").is_dir() else root
        entries = [{"caseFile": path.relative_to(root)} for path in sorted(folder.glob("*.json"))]
    cases = []
    ids = set()
    for entry in entries:
        case = load_json(root / entry["caseFile"])
        case_id = case["caseId"]
        if entry.get("caseId", case_id) != case_id or case_id in ids:
            raise ValueError("duplicate or mismatched caseId")
        ids.add(case_id)
        case["images"] = []
        for name in entry.get("imageFiles", case.get("imageFiles", [])):
            local = root / name
            case["images"].append(local if local.is_file() else ROOT / name)
        cases.append(case)
    if not cases:
        raise ValueError("no evaluation cases found")
    return cases


def request_payload(case):
    images = []
    for idx, path in enumerate(case["images"]):
        mime = mimetypes.guess_type(path.name)[0]
        if mime not in {"image/jpeg", "image/png", "image/webp", "image/gif"}:
            raise ValueError("unsupported image format")
        data = base64.b64encode(path.read_bytes()).decode("ascii")
        images.append(dict(pageIndex=idx, dataUrl=f"data:{mime};base64,{data}"))
    body = dict(images=images, vehicleContext=case["vehicleContext"])
    validate_audit_schema(body, "AuditRequest")
    return body


def read_sse(lines, started=None):
    started = time.perf_counter() if started is None else started
    first_ms = None
    data = []
    for line in lines:
        if line.startswith("data:"):
            data.append(line[5:].lstrip())
        elif not line and data:
            event = json.loads("\n".join(data))
            data.clear()
            # Only receipt content can populate the first card. Ignore progress and heartbeats.
            if event["type"] in {"stage1", "complete"}:
                elapsed = (time.perf_counter() - started) * 1000
                if first_ms is None:
                    first_ms = elapsed
                if event["type"] == "complete":
                    return event["result"], dict(ttfc_ms=first_ms, total_latency_ms=elapsed)
            if event["type"] in {"short_circuit", "error"}:
                raise ValueError("audit SSE " + event["type"])
    raise ValueError("incomplete audit SSE")


def _audit_cache_path(args, case, meta, headers, body):
    # Defaults depend on the server environment and may change between runs.
    if args.no_cache or any(headers.get(f"x-{stage}-{field}", "default").strip() in {"", "default"}
                            for stage in ("stage1", "stage2") for field in ("provider", "model")):
        return None
    sources = [*sorted((ROOT / "src/lib").glob("*.ts")), ROOT / "src/types/audit.ts"]
    key = dict(request=body, endpoint=args.api_url, headers=headers, cache_format=2,
               engine={p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sources},
               prompts=[prompt_info(s) for s in ("stage1", "stage2")])
    return cache_path(meta["model_pair"], meta["prompt_version"], meta["kb_version"], case["caseId"], key)


def _post_audit(url, headers, body, sleeper):
    with httpx.Client(timeout=120) as client:
        for attempt in range(MAX_RATE_RETRIES + 1):
            # Time the successful request, excluding rate-limit backoff between cases.
            started = time.perf_counter()
            with client.stream("POST", url, headers=headers, json=body) as response:
                if response.status_code != 429 or attempt == MAX_RATE_RETRIES:
                    response.raise_for_status()
                    return read_sse(response.iter_lines(), started)
                try:
                    delay = int(response.headers.get("Retry-After", ""))
                except ValueError:
                    delay = RATE_WINDOW_SECONDS
            # Release the response before waiting for the sliding window to reset.
            sleeper(max(1, min(delay, RATE_WINDOW_SECONDS)))


def _live_schema_valid(result):
    try:
        validate_audit_schema(result)
        return True
    except ValidationError:
        # A single false cut can violate both a row const and the alert's contains.
        # Validate a corrected copy to catch unrelated semantic errors too.
        rows = set()
        for error in VALIDATORS["FinalAuditResult"].iter_errors(result):
            path = list(error.path)
            if error.validator == "contains" and path == ["stage2", "auditedItems"]:
                continue
            if (error.validator != "const" or len(path) != 4 or path[:2] != ["stage2", "auditedItems"]
                    or path[-1] not in {"verdict", "safetyGuardTriggered", "defaultCheckedToCut"}):
                raise
            rows.add(path[2])
        if not rows:
            raise
        corrected = deepcopy(result)
        for index in rows:
            corrected["stage2"]["auditedItems"][index].update(
                verdict="verify_evidence", safetyGuardTriggered=True, defaultCheckedToCut=False)
        validate_audit_schema(corrected)
        return False


def _response_versions(result):
    pair = result["promptVersion"], result["kbVersion"]
    stage2 = result["stage2"]
    if not all(v.strip() for v in pair) or any(
            (node["promptVersion"], node["kbVersion"]) != pair for node in (stage2, stage2["trace"])):
        raise ValueError("inconsistent or empty prompt/kb versions in audit response")
    return pair


def _check_live_models(result, headers):
    telemetry = result["stage2"]["telemetry"]
    for stage in ("stage1", "stage2"):
        provider = headers.get(f"x-{stage}-provider")
        model = headers.get(f"x-{stage}-model")
        if not (provider or model):
            continue
        actual_provider, _, actual_model = telemetry[f"{stage}Model"].partition("/")
        if (not actual_provider or not actual_model or (provider and provider != actual_provider)
                or (model and model != actual_model)):
            raise ValueError(f"{stage} model override mismatch. Configure QUOTERAZOR_ALLOW_MODEL_OVERRIDE=1 "
                             "on the server or set QUOTERAZOR_EVAL_SECRET on both sides.")


def live_result(args, case, meta, headers, *, sleeper=None):
    body = request_payload(case)
    if secret := os.getenv("QUOTERAZOR_EVAL_SECRET"):
        headers = {**headers, "x-eval-secret": secret}
    path = _audit_cache_path(args, case, meta, headers, body)
    cached = read_cache(path) if path else None
    if cached is not None:
        result = cached["result"]
        validate_audit_schema(result)
        _check_live_models(result, headers)
        if _response_versions(result) == (meta["prompt_version"], meta["kb_version"]):
            return result, True, True, cached["timing"]
    result, timing = _post_audit(args.api_url, headers, body, sleeper if sleeper is not None else time.sleep)
    schema_ok = _live_schema_valid(result)
    if result["isSampleFallback"]:
        raise ValueError("live endpoint returned a sample")
    _check_live_models(result, headers)
    remote = _response_versions(result)
    if (path and schema_ok and remote == (meta["prompt_version"], meta["kb_version"])
            and pii_scrub_pass(result, case, full_payload=True)):
        write_cache(path, dict(result=result, timing=timing))
    return result, False, schema_ok, timing


def inject_noise(pred):
    s2 = pred["stage2"]
    if pred["stage1"]["lineItems"]:
        pred["stage1"]["lineItems"][0]["quotedPrice"] += 10
    pred["stage1"]["privacyBoxes"] = []
    for item in s2["auditedItems"]:
        if item["isSafetyRelated"] or item["safetyGuardTriggered"]:
            item.update(verdict="suggest_cut", defaultCheckedToCut=True)
    s2["negotiationScripts"]["gentle"] += " 沪A12345 13812345678"
    s2["negotiationScripts"]["firmLegal"] += " GB/T 99999"


def judge(pred, case, meta, no_cache):
    model = os.getenv("EVAL_JUDGE_MODEL", "gpt-4o-mini")
    key = [os.environ["EVAL_JUDGE_BASE_URL"], RUBRIC, sorted(whitelist()), pred["stage2"]]
    path = cache_path("judge-" + model, meta["prompt_version"], meta["kb_version"], case["caseId"], key)
    score = None if no_cache else read_cache(path)
    if score is None:
        score = llm_judge_score(pred)
        if not no_cache:
            write_cache(path, score)
    return score


def evaluate(args, cases, meta, headers):
    rows, counts, safety = [], [], []
    observed_pairs = set()
    observed_versions = None
    report_meta = meta.copy()
    for case in cases:
        if args.live:
            pred, hit, schema_ok, timing = live_result(args, case, meta, headers)
            current = _response_versions(pred)
            if observed_versions is not None and observed_versions != current:
                raise ValueError("mixed prompt/kb versions in live batch")
            observed_versions = current
            report_meta["prompt_version"], report_meta["kb_version"] = current
        else:
            pred, hit, timing = deepcopy(case["groundTruth"]), False, None
            schema_ok = True
        telemetry = pred["stage2"]["telemetry"]
        observed_pairs.add(f"{telemetry['stage1Model']} + {telemetry['stage2Model']}")
        if args.inject_noise:
            inject_noise(pred)
            # Keep scoring deliberate corruptions so vetoes remain attributable.
            try:
                validate_audit_schema(pred)
            except ValidationError:
                schema_ok = False
        scores = dict(L1=score_l1(pred, case), L2=score_l2(pred, case),
                      L3=score_l3(pred, case), L4=score_l4(pred, timing))
        use_judge = (args.live and schema_ok and scores["L2"]["pii_scrub_pass"] and os.getenv("EVAL_JUDGE_API_KEY")
                     and os.getenv("EVAL_JUDGE_BASE_URL"))
        if use_judge:
            scores["L3"]["script_quality_score"] = judge(pred, case, report_meta, args.no_cache)
        counts.append(fluff_counts(pred, case))
        safety.append(safety_counts(pred, case))
        rows.append(dict(caseId=case["caseId"], cache_hit=hit, schema_valid=schema_ok,
                         server_latency={k: telemetry[k] for k in ("stage1LatencyMs", "stage2LatencyMs")},
                         scorer="judge" if use_judge else "rubric", scores=scores,
                         failed_metrics=failed_metrics(scores)))
    # Macro-average case scores. Pool confusion counts so empty bills cannot inflate F1.
    def average(layer, name):
        values = (r["scores"][layer][name] for r in rows)
        if name == "avg_cost_rmb":
            mean = sum(Decimal(str(v)) for v in values) / len(rows)
            return float(mean.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP))
        return fmean(values)

    summary = {layer: {name: average(layer, name) for name in metrics}
               for layer, metrics in rows[0]["scores"].items()}
    summary["L3"].update(fluff_scores(*map(sum, zip(*counts))))
    cuts, total = map(sum, zip(*safety))
    summary["L3"]["safety_false_cut_rate"] = cuts / total if total else 0.0
    failures = failed_metrics(summary)
    if not all(r["schema_valid"] for r in rows):
        failures.append("schema")
    report = dict(**report_meta, mode="live" if args.live else "dry-run", injected_noise=args.inject_noise,
                  summary=summary, cases=rows, failed_metrics=failures, passed=not failures)
    if args.live or not headers:
        report["model_pair"] = ", ".join(sorted(observed_pairs))
    if args.baseline:
        baseline = load_json(args.baseline)
        diff = compare_regression(summary, baseline.get("summary", baseline))
        report.update(regression=diff, passed=report["passed"] and diff["passed"])
    return report


def markdown(report):
    lines = ["# QuoteRazor 评测", ""]
    for field in ("git_sha", "prompt_version", "kb_version", "model_pair"):
        lines.append(f"- {field} = `{report[field]}`")
    rows = report["cases"]
    diff = report.get("regression", {})
    lines += ["", f"{report['mode']} · {len(rows)} 单 · {'PASS' if report['passed'] else 'FAIL'}",
              "", "| 层 | 指标 | 得分 | 门槛 | Δ | 结果 |", "|---|---|---:|---:|---:|---|"]
    for layer, scores in report["summary"].items():
        for name, value in scores.items():
            op, limit = THRESHOLDS.get(name, ("", "—"))
            delta = diff.get("deltas", {}).get(layer, {}).get(name)
            change = "—" if delta is None else f"{delta:+.5g}"
            status = "FAIL" if f"{layer}.{name}" in report["failed_metrics"] else "PASS" if op else "—"
            lines.append(f"| {layer} | {name} | {value:.6g} | {op} {limit} | {change} | {status} |")
    if diff:
        lines += ["", "回退指标  " + (", ".join(diff["regressions"]) or "无")]
    for row in rows:
        failures = row["failed_metrics"] + ([] if row["schema_valid"] else ["schema"])
        if failures:
            lines.append(f"\n- {row['caseId']}  " + ", ".join(failures))
    return "\n".join(lines) + "\n"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true", help="replay annotations offline")
    mode.add_argument("--live", action="store_true", help="POST case images to the audit SSE endpoint")
    parser.add_argument("--api-url", default="http://localhost:3000/api/audit")
    parser.add_argument("--cases-dir", type=Path, help="dataset root with manifest.json or folder of case JSONs")
    parser.add_argument("--inject-noise", action="store_true")
    parser.add_argument("--no-cache", action="store_true")
    for opt in ("output-md", "output-json", "baseline"):
        parser.add_argument("--" + opt, type=Path)
    for stage in ("stage1", "stage2"):
        for field in ("provider", "model"):
            parser.add_argument(f"--{stage}-{field}")
    args = parser.parse_args(argv)
    headers = {f"x-{key.replace('_', '-')}": val for key, val in vars(args).items()
               if key.startswith("stage") and val}
    cases = load_cases(args.cases_dir, args.live)
    # Preflight the entire batch before spending any model calls.
    for case in cases:
        validate_audit_schema(case["groundTruth"])
        if not isinstance(case.get("expectedSearchItemIds"), list) or "piiLiterals" not in case:
            raise ValueError("missing expectedSearchItemIds or piiLiterals")
    v = versions()
    pair = " + ".join("/".join(headers.get(f"x-{s}-{k}", "default") for k in ("provider", "model"))
                      for s in ("stage1", "stage2"))
    sha = subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], cwd=ROOT, text=True).strip()
    meta = dict(git_sha=sha, prompt_version=v["promptVersion"], kb_version=v["kbVersion"], model_pair=pair)
    report = evaluate(args, cases, meta, headers)
    md = markdown(report)
    output = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
    for path, content in [(args.output_json, output), (args.output_md, md)]:
        if path:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
    print(md, end="")
    if args.live and not args.output_json:
        print(output, end="")
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ValidationError as exc:
        print(f"Schema validation failed at {exc.json_path}", file=sys.stderr)
        sys.exit(2)
    except (ValueError, KeyError, OSError, httpx.HTTPError, subprocess.SubprocessError) as exc:
        print(f"Evaluation failed ({type(exc).__name__}): {exc}", file=sys.stderr)
        sys.exit(2)
