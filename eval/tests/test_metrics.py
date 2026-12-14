import json
import subprocess
import sys
from copy import deepcopy
from pathlib import Path

import httpx
import pytest
from jsonschema import ValidationError

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from eval import cache, metrics_l3_outcome as l3, run_eval
from eval.cache import cache_path, read_cache, write_cache
from eval.metrics_l1_component import bbox_valid_rate, pii_box_recall, score_l1, validate_audit_schema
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
    return deepcopy(case["groundTruth"])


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


@pytest.mark.parametrize("name", ["刹车片", "制动液", "转向机", "悬架", "轮胎鼓包", "Ｃ ０ ０ ３ １", "故障码"])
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
    events = pred["stage2"]["trace"]["events"]
    next(e for e in events if e["step"] == "search_router")["detail"]["itemIds"] = ["b2"]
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


def test_rubric_and_optional_judge(pred, monkeypatch):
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
                              json={"choices": [{"message": {"content": '{"score": 3.5}'}}]})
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

    real_client = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kw: real_client(transport=httpx.MockTransport(handle), **kw))
    return requests


def test_live_sse_and_cached_replay(dataset, audit_requests):
    cmd = ["--live", "--cases-dir", str(dataset), "--stage1-provider", "vision",
           "--stage1-model", "v", "--stage2-provider", "reason", "--stage2-model", "audit",
           "--output-json", str(dataset / "live.json")]
    assert run_eval.main(cmd) == 0
    request, = audit_requests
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
    assert run_eval.main(["--live", "--cases-dir", str(dataset), "--output-json", str(report)]) == 1
    assert "13812345678" not in report.read_text()
    assert not list(cache.CACHE_DIR.glob("*.json"))
    assert json.loads(report.read_text())["model_pair"] == "synthetic-vision + synthetic-audit"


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
    case["expectedSearchItemIds"] = ["a1"]
    assert search_routing_accuracy(pred, case) == 1


def test_live_safety_violation_retains_attribution(dataset, pred, audit_requests):
    pred["stage2"]["auditedItems"][1].update(verdict="suggest_cut", defaultCheckedToCut=True)
    report = dataset / "live.json"
    assert run_eval.main(["--live", "--cases-dir", str(dataset), "--output-json", str(report)]) == 1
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
    assert len(calls) == len(audit_requests) == 1


def test_aggregate_fluff_f1_uses_item_counts(case):
    from argparse import Namespace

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
