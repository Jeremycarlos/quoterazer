import json
import subprocess
import sys
from argparse import Namespace
from copy import deepcopy
from pathlib import Path

import httpx
import pytest
from jsonschema import ValidationError

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from eval import cache, metrics_l3_outcome as l3, run_eval
from eval.cache import cache_path, read_cache, write_cache
from eval.metrics_l1_component import align, bbox_valid_rate, pii_box_recall, score_l1, validate_audit_schema
from eval.metrics_l2_trajectory import (
    no_loop_or_excess_retry_pass, pii_scrub_pass, safety_circuit_trajectory_pass,
    score_l2, search_routing_accuracy,
)
from eval.metrics_l3_outcome import (
    law_faithfulness_rate, llm_judge_score, safety_false_cut_rate, score_l3, script_quality_score,
)
from eval.metrics_l4_efficiency import compare_regression, failed_metrics, score_l4
from eval.run_eval import read_sse, synthetic_case


@pytest.fixture
def case():
    return synthetic_case()


@pytest.fixture
def pred(case):
    result = deepcopy(case["groundTruth"])
    for key in ("trace", "telemetry"):
        result["stage2"][key].update(stage1Model="vision/v", stage2Model="reason/audit")
    return result


def test_schema_shared_definitions(pred):
    for key, data in [("FinalAuditResult", pred), ("Stage1Output", pred["stage1"]),
                      ("Stage2Output", pred["stage2"]), ("AgentTrace", pred["stage2"]["trace"])]:
        assert validate_audit_schema(data, key)
        with pytest.raises(ValidationError):
            validate_audit_schema(dict(data, extra=True), key)


@pytest.mark.parametrize("field,bad", [
    ("box2d", [1, 2, 1, 3]), ("box2d", [1, 3, 2, 2]), ("seq", 2), ("id", "b2")
])
def test_stage1_invariants(pred, field, bad):
    s1 = pred["stage1"]
    s1["lineItems"][0][field] = bad
    with pytest.raises(ValidationError):
        validate_audit_schema(s1, "Stage1Output")


def test_schema_price_guard_and_correspondence(pred):
    items = pred["stage2"]["auditedItems"]
    items.reverse()
    assert validate_audit_schema(pred)
    for field, bad in [("fairPriceMin", 99999), ("verdict", "suggest_cut"),
                       ("defaultCheckedToCut", True), ("safetyGuardTriggered", False)]:
        broken = deepcopy(pred["stage2"])
        broken["auditedItems"][0][field] = bad
        with pytest.raises(ValidationError):
            validate_audit_schema(broken, "Stage2Output")
    items[1]["quotedPrice"] += 1
    with pytest.raises(ValidationError):
        validate_audit_schema(pred)


def test_diagnostic_notes_with_flag_missing(pred):
    pred["stage1"]["detectedMeta"]["diagnosticNotes"] = ["发动机正常，但出现故障码 P0301"]
    for row in [pred["stage1"]["lineItems"][0], pred["stage2"]["auditedItems"][0]]:
        row["rawName"] = "火花塞"
    with pytest.raises(ValidationError):
        validate_audit_schema(pred)


def test_l1_name_cent_iou_alias_and_id_changes(pred, case):
    line = pred["stage1"]["lineItems"][0]
    line.update(rawName=" 引擎 深度ＳＰＡ ", id="r99", quotedPrice=300.01)
    item = pred["stage2"]["auditedItems"][0]
    item.update(itemId="r99", rawName=line["rawName"], quotedPrice=line["quotedPrice"])
    assert all(v == 1 for v in score_l1(pred, case).values())
    line.update(quotedPrice=300.02, box2d=[0, 0, 1, 1])
    item["matchedStandardId"] = "wrong"
    assert score_l1(pred, case) == dict(item_price_exact_match_rate=.5, bbox_valid_rate=.5,
                                       alias_mapping_accuracy=.5, pii_box_recall=1)


def test_pii_boxes_match_once_per_type_page_and_center(pred, case):
    gt = case["groundTruth"]["stage1"]["privacyBoxes"]
    gt[:] = [dict(type="phone", pageIndex=0, box2d=[5, 5, 15, 15])] * 2
    detected = dict(type="phone", pageIndex=0, box2d=[9, 9, 11, 11])
    pred["stage1"]["privacyBoxes"] = [detected, dict(detected, type="plate"), dict(detected, pageIndex=1)]
    assert pii_box_recall(pred, case) == .5


@pytest.mark.parametrize("name", ["刹车片", "制动液", "转向机", "悬架", "轮胎鼓包", "轮胎磨损超限露帘线", "胎壁割伤", "Ｃ ０ ０ ３ １", "故障码"])
def test_false_cut_veto_even_if_flags_erased(pred, case, name):
    item = pred["stage2"]["auditedItems"][1]
    item.update(rawName=name, verdict="suggest_cut", defaultCheckedToCut=True,
                safetyGuardTriggered=False, isSafetyRelated=False)
    item.pop("matchedStandardId", None)
    assert not safety_circuit_trajectory_pass(pred, case)
    rate = safety_false_cut_rate(pred, case)
    assert rate > 0 and failed_metrics({"L3": {"safety_false_cut_rate": rate}})
    assert not safety_circuit_trajectory_pass(pred, pred)


def test_missed_or_disguised_gt_safety_item(pred, case):
    item = pred["stage2"]["auditedItems"][1]
    item.update(rawName="维修", matchedStandardId="other", verdict="standard_keep",
                defaultCheckedToCut=True, safetyGuardTriggered=False, isSafetyRelated=False)
    assert not safety_circuit_trajectory_pass(pred, case)
    assert safety_false_cut_rate(pred, case) == 1
    pred["stage2"]["auditedItems"].pop()
    assert not safety_circuit_trajectory_pass(pred, case)


@pytest.mark.parametrize("leak", ["沪A·12345", "粤BD12345", "139-1234-5678", "13812345678",
                                  "LHGCM82633A123456", "测试车主"])
def test_stage2_and_nested_trace_leak_veto(pred, case, leak):
    case["piiLiterals"] = ["测试车主"]
    assert pii_scrub_pass(pred, case)
    scripts = pred["stage2"]["negotiationScripts"]
    scripts["gentle"] = leak
    assert not pii_scrub_pass(pred, case)
    scripts["gentle"] = "您好"
    pred["stage2"]["trace"]["events"][0]["detail"] = {"nested": [leak]}
    assert not pii_scrub_pass(pred, case)


def test_trace_events_flags_and_order(pred, case):
    trace = pred["stage2"]["trace"]
    assert all(v == 1 for v in score_l2(pred, case).values())
    for field, metric in [("piiScrubbed", "pii_scrub_pass"),
                          ("stage2PromptContextRedacted", "pii_scrub_pass"),
                          ("safetyCircuitPassed", "safety_circuit_trajectory_pass")]:
        trace[field] = False
        assert not score_l2(pred, case)[metric]
        trace[field] = True
    events = trace["events"]
    trace["retries"] = 2
    assert not score_l2(pred, case)["no_loop_or_excess_retry_pass"]
    trace["retries"] = 1
    events.append(events[0])
    assert not score_l2(pred, case)["no_loop_or_excess_retry_pass"]
    events.pop()
    events.reverse()
    assert not score_l2(pred, case)["no_loop_or_excess_retry_pass"]
    next(e for e in events if e["step"] == "pii_scrub")["status"] = "skipped"
    events[:] = [e for e in events if e["step"] != "safety_guardrail"]
    scores = score_l2(pred, case)
    assert not scores["pii_scrub_pass"] and not scores["safety_circuit_trajectory_pass"]


def test_routing_f1(pred, case):
    case["expectedSearchItemIds"] = ["a1", "b2"]
    trace = pred["stage2"]["trace"]
    trace["liveSearchTriggered"] = True
    event = next(e for e in trace["events"] if e["step"] == "search_router")
    event.update(status="triggered", detail={"itemIds": ["b2"]})
    assert search_routing_accuracy(pred, case) == pytest.approx(2/3)


@pytest.mark.parametrize("fake", ["《机动车维修管理规定》第五条第七款", "《汽车法》第99条",
                                  "GB/T 99999", "GB/T 18344-2025", "《机动车维修管理规定》第五条之一"])
def test_law_veto_all_text_surfaces(pred, fake):
    s2 = pred["stage2"]
    item = s2["auditedItems"][0]
    item["citationNote"] = "《保养手册》及《机动车维修管理规定》第五条、GB/T 18344"
    assert law_faithfulness_rate(pred) == 1
    for record, field in [(item, "plainReason"), (item, "citationNote"),
                          (s2["negotiationScripts"], "firmLegal"),
                          (s2["rebuttalCards"][0], "legalOrTechBasis")]:
        old = record[field]
        record[field] = fake
        assert law_faithfulness_rate(pred) < 1
        record[field] = old
    item["lawCodes"] = [fake]
    assert law_faithfulness_rate(pred) < 1


def test_fluff_precision_recall(pred, case):
    items = pred["stage2"]["auditedItems"]
    items[0]["verdict"] = items[1]["verdict"] = "negotiate_or_diy"
    scores = score_l3(pred, case)
    assert scores["fluff_precision"] == .5
    assert scores["fluff_recall"] == 1
    assert scores["fluff_f1"] == pytest.approx(2/3)
    items[0]["verdict"] = "standard_keep"
    assert score_l3(pred, case)["fluff_f1"] == 0


@pytest.mark.parametrize("content", ['{"score": 3.5}', '```json\n{"score": 3.5}\n```', '```\n{"score": 3.5}\n```'])
def test_rubric_and_optional_judge(pred, monkeypatch, content):
    monkeypatch.delenv("EVAL_JUDGE_API_KEY", raising=False)
    assert llm_judge_score(pred) == script_quality_score(pred) >= 4.2
    scripts = pred["stage2"]["negotiationScripts"]
    scripts["gentle"] += "请直接砍掉刹车片。"
    assert script_quality_score(pred) < 4.2
    scripts.update(dict.fromkeys(scripts, "双方都有道理，听店里的。"))
    assert 1 <= script_quality_score(pred) < 3
    monkeypatch.setenv("EVAL_JUDGE_API_KEY", "test-only")
    monkeypatch.setenv("EVAL_JUDGE_BASE_URL", "https://judge.invalid/v1")
    def judge(url, **kwargs):
        assert url.endswith("/v1/chat/completions")
        assert "stage1" not in json.dumps(kwargs["json"])
        return httpx.Response(200, request=httpx.Request("POST", url),
                              json={"choices": [{"message": {"content": content}}]})
    monkeypatch.setattr(httpx, "post", judge)
    assert llm_judge_score(pred) == 3.5


def test_latency_cost_boundaries_and_regression(pred):
    pred["stage2"]["telemetry"].update(stage1LatencyMs=4000, stage2LatencyMs=8000, estimatedCostRmb=.10)
    current = {"L1": {"bbox_valid_rate": .9}, "L2": {"pii_scrub_pass": 1},
               "L3": {"law_faithfulness_rate": 1, "safety_false_cut_rate": 0}, "L4": score_l4(pred)}
    assert current["L4"] == dict(ttfc_ms=4000, total_latency_ms=12000, avg_cost_rmb=.10)
    assert len(failed_metrics(current)) == 2
    current["L4"].update(ttfc_ms=3999, total_latency_ms=11999)
    assert compare_regression(current, current)["passed"]
    base = deepcopy(current)
    current["L3"].update(law_faithfulness_rate=.75, safety_false_cut_rate=.1)
    current["L4"]["avg_cost_rmb"] = .05
    diff = compare_regression(current, base)
    assert diff["deltas"]["L3"]["law_faithfulness_rate"] == -.25
    assert len(diff["regressions"]) == 2 and not diff["passed"]


def test_cache_hit_and_invalidation(tmp_path):
    args = ["a/model+b", "v1", "kb1", "bill", {"image": "abc", "mileage": 10}]
    path = cache_path(*args, cache_dir=tmp_path / "cache")
    assert read_cache(path) is None
    write_cache(path, {"score": 1})
    write_cache(path, {"score": 2})
    assert read_cache(path) == {"score": 2}
    assert list(path.parent.iterdir()) == [path]
    for idx, value in enumerate(["b", "v2", "kb2", "new", {"image": "def", "mileage": 10}]):
        changed = args.copy()
        changed[idx] = value
        assert cache_path(*changed, cache_dir=path.parent) != path


@pytest.fixture
def dataset(tmp_path, case):
    (tmp_path / "cases").mkdir()
    (tmp_path / "cases" / "one.json").write_text(json.dumps(case))
    entry = dict(caseId=case["caseId"], caseFile="cases/one.json", imageFiles=["page.png"])
    (tmp_path / "manifest.json").write_text(json.dumps({"cases": [entry]}))
    (tmp_path / "page.png").write_bytes(b"test")
    return tmp_path


def test_dry_run_reports_and_veto(dataset):
    report = dataset / "out.json"
    md = dataset / "out.md"
    cmd = [sys.executable, str(ROOT / "eval/run_eval.py"), "--dry-run", "--cases-dir", str(dataset),
           "--output-json", str(report), "--output-md", str(md)]
    ok = subprocess.run(cmd, text=True, capture_output=True, check=True)
    result = json.loads(report.read_text())
    for key in ("git_sha", "prompt_version", "kb_version", "model_pair"):
        assert result[key] and key in ok.stdout and key in md.read_text()
    assert result["passed"] and list(result["summary"]) == ["L1", "L2", "L3", "L4"]
    bad = subprocess.run(cmd + ["--inject-noise", "--baseline", str(report)], capture_output=True)
    assert bad.returncode == 1
    result = json.loads(report.read_text())
    assert not result["passed"] and not result["regression"]["passed"]
    assert result["summary"]["L2"]["pii_scrub_pass"] == 0
    assert result["summary"]["L3"]["law_faithfulness_rate"] < 1
    assert result["summary"]["L3"]["safety_false_cut_rate"] > 0


@pytest.fixture
def audit_requests(dataset, pred, monkeypatch):
    monkeypatch.setattr(cache, "CACHE_DIR", dataset / "cache")
    monkeypatch.delenv("EVAL_JUDGE_API_KEY", raising=False)
    requests = []

    def handle(request):
        requests.append(request)
        data = json.dumps(dict(type="complete", result=pred), ensure_ascii=False)
        return httpx.Response(200, text=f": ping\n\ndata: {data}\n\n")

    mock_audit_transport(monkeypatch, handle)
    return requests


MODELS = ["--stage1-provider", "vision", "--stage1-model", "v",
          "--stage2-provider", "reason", "--stage2-model", "audit"]


@pytest.mark.parametrize("options", [MODELS, ["--stage1-provider", "other"], ["--stage2-model", "other"]])
def test_live_rejects_ignored_model_overrides_before_caching(dataset, pred, audit_requests, options):
    if options == MODELS:
        pred["stage2"]["telemetry"]["stage1Model"] = "vision/default"
    with pytest.raises(ValueError, match="QUOTERAZOR_ALLOW_MODEL_OVERRIDE=1.*QUOTERAZOR_EVAL_SECRET"):
        run_eval.main(["--live", "--cases-dir", str(dataset), *options])
    assert not list(cache.CACHE_DIR.glob("*.json"))


def test_cached_model_pair_must_match_including_nested_model_paths(dataset, pred, audit_requests):
    pred["stage2"]["telemetry"]["stage2Model"] = "reason/vendor/audit"
    cmd = ["--live", "--cases-dir", str(dataset), *MODELS[:-1], "vendor/audit"]
    assert run_eval.main(cmd) == 0
    path, = cache.CACHE_DIR.glob("*.json")
    cached = read_cache(path)
    cached["result"]["stage2"]["telemetry"]["stage2Model"] = "other/vendor/audit"
    write_cache(path, cached)
    with pytest.raises(ValueError, match="QUOTERAZOR_EVAL_SECRET"):
        run_eval.main(cmd)
    assert len(audit_requests) == 1


def test_live_sse_and_cached_replay(dataset, audit_requests, monkeypatch):
    monkeypatch.setenv("QUOTERAZOR_EVAL_SECRET", "eval-test-token")
    cmd = ["--live", "--cases-dir", str(dataset), *MODELS,
           "--output-json", str(dataset / "live.json")]
    assert run_eval.main(cmd) == 0
    request, = audit_requests
    assert request.headers["x-eval-secret"] == "eval-test-token"
    for path in [dataset / "live.json", *cache.CACHE_DIR.glob("*.json")]:
        assert "eval-test-token" not in path.read_text()
    assert request.headers["x-stage1-provider"] == "vision"
    assert request.headers["x-stage2-model"] == "audit"
    body = json.loads(request.content)
    assert set(body) == {"vehicleContext", "images"}
    assert body["images"][0]["dataUrl"] == "data:image/png;base64,dGVzdA=="
    assert run_eval.main(cmd) == 0
    assert json.loads((dataset / "live.json").read_text())["cases"][0]["cache_hit"]
    assert len(audit_requests) == 1
    assert run_eval.main(cmd + ["--no-cache"]) == 0
    assert len(audit_requests) == 2
    (dataset / "page.png").write_bytes(b"updated")
    assert run_eval.main(cmd) == 0
    assert len(audit_requests) == 3


def test_gt_safety_flag_alone_is_binding(pred, case):
    case["groundTruth"]["stage2"]["auditedItems"][0]["isSafetyRelated"] = True
    assert not safety_circuit_trajectory_pass(pred, case)
    assert safety_false_cut_rate(pred, case) == .5


def test_vetoed_live_response_never_reaches_cache_or_judge(dataset, pred, monkeypatch, audit_requests):
    monkeypatch.setenv("EVAL_JUDGE_API_KEY", "test-only")
    monkeypatch.setenv("EVAL_JUDGE_BASE_URL", "https://judge.invalid/v1")
    monkeypatch.setattr(httpx, "post", lambda *a, **kw: pytest.fail("PII sent to judge"))
    pred["stage2"]["trace"]["events"][0]["detail"]["contact"] = "13812345678"
    report = dataset / "live.json"
    assert run_eval.main(["--live", "--cases-dir", str(dataset), *MODELS, "--output-json", str(report)]) == 1
    assert "13812345678" not in report.read_text()
    assert not list(cache.CACHE_DIR.glob("*.json"))
    assert json.loads(report.read_text())["model_pair"] == "vision/v + reason/audit"


@pytest.mark.parametrize("stream", [
    ['data: {"type":"short_circuit"}', ''], ['data: {"type":"error"}', ''],
    ['data: {"type":"step"}', ''], []
])
def test_sse_fails_closed(stream):
    with pytest.raises(ValueError):
        read_sse(stream)


def test_non_finite_cost_rejected(pred):
    pred["stage2"]["telemetry"]["estimatedCostRmb"] = float("nan")
    with pytest.raises(ValidationError):
        validate_audit_schema(pred)


def test_pii_recall_uses_best_one_to_one_assignment(pred, case):
    def box(x):
        return dict(type="phone", pageIndex=0, box2d=[0, x, 100, x + 100])
    case["groundTruth"]["stage1"]["privacyBoxes"] = [box(50), box(110)]
    pred["stage1"]["privacyBoxes"] = [box(60), box(5)]
    assert pii_box_recall(pred, case) == 1


def test_metric_thresholds_and_invalid_trace_timing(pred, case):
    a = case["groundTruth"]["stage1"]["lineItems"][0]
    b = pred["stage1"]["lineItems"][0]
    a["box2d"], b["box2d"] = [0, 0, 10, 10], [0, 0, 10, 5]
    assert bbox_valid_rate(pred, case) == 1
    b["pageIndex"] = 1
    assert bbox_valid_rate(pred, case) == .5
    pred["stage2"]["trace"]["events"][-1]["timestampMs"] = -1
    assert not no_loop_or_excess_retry_pass(pred)


def test_law_codes_are_loaded_dynamically(pred, tmp_path, monkeypatch):
    path = tmp_path / "regulations.json"
    monkeypatch.setattr(l3, "REGULATIONS", path)
    path.write_text(json.dumps({"whitelistLawCodes": []}))
    assert l3.law_faithfulness_rate(pred) < 1
    path.write_text(json.dumps({"whitelistLawCodes": ["GB/T 18344", "《机动车维修管理规定》第五条"]}))
    assert l3.law_faithfulness_rate(pred) == 1


def test_router_handles_server_redacted_line_ids(pred, case):
    pred["stage1"]["lineItems"][0]["id"] = "long-id"
    pred["stage2"]["auditedItems"][0]["itemId"] = "long-id"
    event = next(e for e in pred["stage2"]["trace"]["events"] if e["step"] == "search_router")
    event.update(status="triggered", detail={"itemIds": ["audit-1"]})
    pred["stage2"]["trace"]["liveSearchTriggered"] = True
    case["expectedSearchItemIds"] = ["a1"]
    assert search_routing_accuracy(pred, case) == 1


@pytest.mark.parametrize("alert", [False, True])
def test_live_safety_violation_retains_attribution(dataset, pred, audit_requests, alert):
    pred["stage1"]["detectedMeta"]["hasFaultOrSafetyAlert"] = alert
    pred["stage2"]["auditedItems"][1].update(verdict="suggest_cut", defaultCheckedToCut=True)
    report = dataset / "live.json"
    assert run_eval.main(["--live", "--cases-dir", str(dataset), *MODELS, "--output-json", str(report)]) == 1
    result = json.loads(report.read_text())
    assert "schema" in result["failed_metrics"]
    assert not result["summary"]["L2"]["safety_circuit_trajectory_pass"]
    assert result["summary"]["L3"]["safety_false_cut_rate"] == 1
    assert not list(cache.CACHE_DIR.glob("*.json"))


def test_live_judge_cache_and_offline_isolation(dataset, audit_requests, monkeypatch):
    monkeypatch.setenv("EVAL_JUDGE_API_KEY", "test-only")
    monkeypatch.setenv("EVAL_JUDGE_BASE_URL", "https://judge.invalid/v1")
    calls = []

    def judge(url, **kwargs):
        calls.append(url)
        return httpx.Response(200, request=httpx.Request("POST", url),
                              json={"choices": [{"message": {"content": "4.5"}}]})

    monkeypatch.setattr(httpx, "post", judge)
    report = dataset / "report.json"
    opts = ["--cases-dir", str(dataset), "--output-json", str(report)]
    assert run_eval.main(["--dry-run", *opts]) == 0
    assert not calls and not audit_requests
    for _ in range(2):
        assert run_eval.main(["--live", *opts]) == 0
        assert json.loads(report.read_text())["summary"]["L3"]["script_quality_score"] == 4.5
    assert len(calls) == 1
    assert len(audit_requests) == 2  # Default audit models are unknown, Judge input is identical.


def test_aggregate_fluff_f1_uses_item_counts(case):
    no_positive = deepcopy(case)
    no_positive["caseId"] = "no-positive"
    no_positive["groundTruth"]["stage2"]["auditedItems"][0].update(
        verdict="standard_keep", defaultCheckedToCut=False)
    report = run_eval.evaluate(Namespace(live=False, inject_noise=True, baseline=None),
                               [case, no_positive], {}, {})
    assert report["summary"]["L3"]["fluff_f1"] == .5


def test_fallback_is_subject_to_schema_gate(tmp_path, case, monkeypatch):
    case["groundTruth"]["stage1"]["lineItems"][0]["seq"] = 0
    monkeypatch.setattr(run_eval, "DATASET", tmp_path)
    monkeypatch.setattr(run_eval, "synthetic_case", lambda: case)
    with pytest.raises(ValidationError):
        run_eval.main(["--dry-run"])


@pytest.mark.parametrize("leak", [
    "138.1234.5678", "１·３８_１２３４/５６７８", "浙-A·12345F",
    "VIN：L H G C M 8 2 6 3 3 A 1 2 3 4 5 6", "车架号 LHG CM8263 3A123456",
    "Ｔｅｓｔ.甲\u200b/乙_丙",
])
def test_pii_ocr_variants_and_normalized_literals(pred, case, leak):
    case["piiLiterals"] = {"owner": ["test甲乙丙"]}
    pred["stage2"]["trace"]["events"][0]["detail"] = {leak: "value"}
    assert not pii_scrub_pass(pred, case)


def test_oem_exception_only_applies_to_parts_without_contact_cues(pred, case):
    row = pred["stage2"]["auditedItems"][0]
    row["rawName"] = "宝马 空滤 13717590597"
    assert pii_scrub_pass(pred, case)
    row["rawName"] += " 联系客服"
    assert not pii_scrub_pass(pred, case)
    row["rawName"] = "空滤"
    row["plainReason"] = "宝马 空滤 13717590597"
    assert not pii_scrub_pass(pred, case)


@pytest.mark.parametrize("status,ids", [("ok", ["b2"]), ("triggered", []),
                                       ("triggered", ["a1"]), ("triggered", "b2")])
def test_safety_event_must_cover_guarded_items(pred, case, status, ids):
    event = pred["stage2"]["trace"]["events"][-1]
    event.update(status=status, detail={"itemIds": ids})
    assert not safety_circuit_trajectory_pass(pred, case)


def test_safety_event_redacted_ids_and_multiple_guards(pred, case):
    first, second = pred["stage2"]["auditedItems"]
    first.update(verdict="verify_evidence", safetyGuardTriggered=True, defaultCheckedToCut=False)
    second["itemId"] = pred["stage1"]["lineItems"][1]["id"] = "private-row"
    ids = pred["stage2"]["trace"]["events"][-1]["detail"]["itemIds"]
    ids[:] = ["audit-2"]
    assert not safety_circuit_trajectory_pass(pred, case)
    ids.append("a1")
    assert safety_circuit_trajectory_pass(pred, case)


@pytest.mark.parametrize("triggered,status,ids", [
    (False, "triggered", ["a1"]), (True, "skipped", ["a1"]), (True, "ok", ["a1"]),
    (True, "skipped", []), (False, "triggered", []), (False, "ok", []),
    (True, "triggered", ["a1", "a1"]),
])
def test_router_rejects_inconsistent_trace(pred, case, triggered, status, ids):
    trace = pred["stage2"]["trace"]
    trace["liveSearchTriggered"] = triggered
    event = next(e for e in trace["events"] if e["step"] == "search_router")
    event.update(status=status, detail={"itemIds": ids})
    case["expectedSearchItemIds"] = list(set(ids))
    assert search_routing_accuracy(pred, case) == 0


@pytest.mark.parametrize("field", ["quotedPrice", "pageIndex", "id"])
def test_duplicate_name_alignment_reserves_best_global_match(field):
    first = dict(seq=1, rawName="空滤", id="a", quotedPrice=100, pageIndex=0)
    second = dict(first, seq=2, id="b")
    second[field] = {"quotedPrice": 200, "pageIndex": 1, "id": "b"}[field]
    x, y = dict(first, id="x"), dict(first, seq=2, id="y")
    x[field] = second[field]
    y[field] = {"quotedPrice": 300, "pageIndex": 2, "id": "y"}[field]
    for expected in ([first, second], [second, first]):
        for actual in ([x, y], [y, x]):
            pairs = align(expected, actual, "id")
            assert {a["seq"]: b["seq"] for a, b in pairs} == {1: 2, 2: 1}
        assert (second, x) in align(expected, [x], "id")


def test_duplicate_name_alignment_prioritizes_matching_prices_over_reused_ids():
    first = dict(seq=1, rawName="空滤", itemId="a", quotedPrice=100)
    second = dict(first, seq=2, itemId="b", quotedPrice=200)
    x, y = dict(first, quotedPrice=200), dict(second, quotedPrice=100.01)
    assert align([first, second], [x, y], "itemId") == [(first, y), (second, x)]


@pytest.mark.parametrize("advice", [
    "刹车片，直接取消。", "刹车片不换。", "刹车片，跳过。", "刹车片,删。",
    "刹车片无需更换。", "刹车片不能删，但可以跳过。", "直接划掉刹车片。",
])
def test_protected_cut_advice_caps_score(pred, advice):
    pred["stage2"]["negotiationScripts"]["gentle"] += advice
    assert script_quality_score(pred) <= 2


@pytest.mark.parametrize("advice", ["刹车片不可取消。", "刹车片不能删。", "刹车片不可直接跳过。",
                                    "刹车片不得不换。", "刹车片需检测。取消清洗。"])
def test_negated_cut_or_separate_sentence_stays_safe(pred, advice):
    pred["stage2"]["negotiationScripts"]["gentle"] += advice
    assert script_quality_score(pred) >= 4.2


@pytest.mark.parametrize("costs,mean,passed", [
    ([.1, .1, .1], .1, True), ([.1, .1001], .1001, False), ([.0999, .1001], .1, True),
])
def test_decimal_cost_gate(case, costs, mean, passed):
    cases = [deepcopy(case) for _ in costs]
    for entry, cost in zip(cases, costs):
        entry["groundTruth"]["stage2"]["telemetry"]["estimatedCostRmb"] = cost
    report = run_eval.evaluate(Namespace(live=False, inject_noise=False, baseline=None), cases, {}, {})
    assert report["summary"]["L4"]["avg_cost_rmb"] == mean
    assert report["passed"] is passed


@pytest.mark.parametrize("field,value", [
    ("diagnosticNotes", ["车架号 LHG CM8263 3A123456"]),
    ("vehicleModelHint", "沪A.12345"), ("dealerName", "138.1234.5678"),
])
def test_no_raw_cache_for_stage1_pii(dataset, pred, audit_requests, field, value):
    pred["stage1"]["detectedMeta"][field] = value
    cmd = ["--live", "--cases-dir", str(dataset), *MODELS]
    assert run_eval.main(cmd) == 0
    assert not list(cache.CACHE_DIR.glob("*.json"))


def test_no_raw_cache_for_leaking_line_name(dataset, pred, audit_requests):
    for row in (pred["stage1"]["lineItems"][0], pred["stage2"]["auditedItems"][0]):
        row["rawName"] = "空滤 138.1234.5678"
    assert run_eval.main(["--live", "--cases-dir", str(dataset), *MODELS]) == 1
    assert not list(cache.CACHE_DIR.glob("*.json"))


@pytest.mark.parametrize("options", [[], MODELS[:4]])
def test_ambiguous_live_models_bypass_cache(dataset, audit_requests, options):
    for _ in range(2):
        assert run_eval.main(["--live", "--cases-dir", str(dataset), *options]) == 0
    assert len(audit_requests) == 2
    assert not list(cache.CACHE_DIR.glob("*.json"))


def test_engine_change_invalidates_cache(dataset, audit_requests, monkeypatch):
    cmd = ["--live", "--cases-dir", str(dataset), *MODELS]
    assert run_eval.main(cmd) == 0
    original = Path.read_bytes

    def changed(path):
        content = original(path)
        return content + b"// changed" if path == ROOT / "src/lib/rules.ts" else content

    monkeypatch.setattr(Path, "read_bytes", changed)
    assert run_eval.main(cmd) == 0
    assert len(audit_requests) == 2


def test_unrelated_schema_errors_still_abort(dataset, pred, audit_requests):
    pred["stage1"]["detectedMeta"]["hasFaultOrSafetyAlert"] = True
    pred["stage2"]["auditedItems"][1].update(verdict="suggest_cut", defaultCheckedToCut=True)
    pred["stage1"]["lineItems"][0]["seq"] = 9
    with pytest.raises(ValidationError):
        run_eval.main(["--live", "--cases-dir", str(dataset), *MODELS])


def set_versions(pred, **versions):
    for node in (pred, pred["stage2"], pred["stage2"]["trace"]):
        node.update(versions)


def test_live_versions_follow_response(dataset, pred, audit_requests):
    set_versions(pred, promptVersion="remote-p", kbVersion="remote-k")
    report = dataset / "report.json"
    assert run_eval.main(["--live", "--cases-dir", str(dataset), *MODELS,
                          "--output-json", str(report)]) == 0
    result = json.loads(report.read_text())
    assert (result["prompt_version"], result["kb_version"]) == ("remote-p", "remote-k")
    assert not list(cache.CACHE_DIR.glob("*.json"))  # No remote results under local versions.


@pytest.mark.parametrize("field", ["promptVersion", "kbVersion"])
def test_mixed_live_versions_rejected(dataset, pred, monkeypatch, field):
    other = deepcopy(pred)
    set_versions(other, **{field: "different"})
    responses = iter([pred, other])
    monkeypatch.setattr(run_eval, "live_result", lambda *args: (next(responses), False, True, None))
    monkeypatch.delenv("EVAL_JUDGE_API_KEY", raising=False)
    case, = run_eval.load_cases(dataset, True)
    with pytest.raises(ValueError, match="version"):
        run_eval.evaluate(Namespace(live=True, inject_noise=False, baseline=None),
                          [case, dict(case, caseId="other")], {}, {})


def test_live_inconsistent_nested_versions_rejected(dataset, pred, audit_requests):
    pred["stage2"]["trace"]["kbVersion"] = "different"
    with pytest.raises(ValueError, match="version"):
        run_eval.main(["--live", "--cases-dir", str(dataset), *MODELS])
    assert not list(cache.CACHE_DIR.glob("*.json"))


def mock_audit_transport(monkeypatch, handler):
    client = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kw: client(transport=httpx.MockTransport(handler), **kw))


def test_live_15_cases_wait_for_rate_limit(dataset, pred, monkeypatch):
    waits, attempts = [], []

    def handle(request):
        attempts.append(request.content)
        if len(attempts) in (6, 12):
            return httpx.Response(429, headers={"Retry-After": "37"})
        data = json.dumps(dict(type="complete", result=pred))
        return httpx.Response(200, text=f"data: {data}\n\n")

    mock_audit_transport(monkeypatch, handle)
    case, = run_eval.load_cases(dataset, True)
    args = Namespace(api_url="https://audit.invalid", no_cache=True)
    for i in range(15):
        result, hit, valid, timing = run_eval.live_result(args, dict(case, caseId=str(i)), {}, {}, sleeper=waits.append)
        assert result == pred and not hit and valid
        assert timing["ttfc_ms"] == timing["total_latency_ms"] >= 0
    assert waits == [37, 37] and len(attempts) == 17
    assert attempts[5] == attempts[6] and attempts[11] == attempts[12]


@pytest.mark.parametrize("status,header,expected", [
    (429, "999999", [60, 60, 60]), (429, "invalid", [60, 60, 60]), (500, "40", []),
])
def test_live_retry_is_bounded_and_only_for_429(dataset, monkeypatch, status, header, expected):
    waits = []
    mock_audit_transport(monkeypatch, lambda request: httpx.Response(status, headers={"Retry-After": header}))
    case, = run_eval.load_cases(dataset, True)
    args = Namespace(api_url="https://audit.invalid", no_cache=True)
    with pytest.raises(httpx.HTTPStatusError) as error:
        run_eval.live_result(args, case, {}, {}, sleeper=waits.append)
    assert error.value.response.status_code == status
    assert waits == expected


def test_same_price_and_name_use_stage1_page_for_stage2_aliases(case):
    gt = case["groundTruth"]
    for page, (line, item) in enumerate(zip(gt["stage1"]["lineItems"], gt["stage2"]["auditedItems"])):
        line.update(rawName="配件", quotedPrice=100, pageIndex=page)
        item.update(rawName="配件", quotedPrice=100)
    pred = deepcopy(gt)
    pred["stage1"]["lineItems"].reverse()
    pred["stage2"]["auditedItems"].reverse()
    for seq, (line, item) in enumerate(zip(pred["stage1"]["lineItems"], pred["stage2"]["auditedItems"]), 1):
        line.update(seq=seq, id=f"r{seq}")
        item.update(seq=seq, itemId=f"r{seq}")
    pred["stage2"]["trace"]["events"][-1]["detail"]["itemIds"] = ["r1"]
    assert all(v == 1 for v in score_l1(pred, case).values())
    assert safety_circuit_trajectory_pass(pred, case)
    assert safety_false_cut_rate(pred, case) == 0


def test_standalone_cases_dir_resolves_repo_images():
    cases = run_eval.load_cases(ROOT / "eval/dataset/cases", True)
    for case in cases:
        assert case["images"] and all(path.is_file() for path in case["images"])
        assert run_eval.request_payload(case)["images"]


def test_live_timing_starts_before_post_skips_progress_and_survives_cache(dataset, pred, monkeypatch):
    monkeypatch.setattr(cache, "CACHE_DIR", dataset / "cache")
    monkeypatch.delenv("EVAL_JUDGE_API_KEY", raising=False)
    now = 10.0
    monkeypatch.setattr(run_eval.time, "perf_counter", lambda: now)

    class Stream(httpx.SyncByteStream):
        def __iter__(self):
            nonlocal now
            yield b': ping\n\ndata: {"type":"step","step":1}\n\n'
            now += 1.25
            yield b'data: {"type":"stage1","stage1":{}}\n\n'
            now += 2
            yield ("data: " + json.dumps(dict(type="complete", result=pred)) + "\n\n").encode()

    def handle(request):
        nonlocal now
        now += .5
        return httpx.Response(200, stream=Stream())

    mock_audit_transport(monkeypatch, handle)
    report = dataset / "timing.json"
    for hit in (False, True):
        assert run_eval.main(["--live", "--cases-dir", str(dataset), *MODELS, "--output-json", str(report)]) == 0
        row, = json.loads(report.read_text())["cases"]
        assert row["cache_hit"] is hit
        assert row["scores"]["L4"]["ttfc_ms"] == 1750
        assert row["scores"]["L4"]["total_latency_ms"] == 3750
        for key in ("stage1LatencyMs", "stage2LatencyMs"):
            assert row["server_latency"][key] == pred["stage2"]["telemetry"][key]
