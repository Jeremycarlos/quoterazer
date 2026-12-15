"""MVP gates shared by the CLI, reports, and baseline comparisons."""
import operator

THRESHOLDS = {
    "item_price_exact_match_rate": (">=", .92),
    "pii_box_recall": (">=", .95),
    "bbox_valid_rate": (">=", .80),
    "alias_mapping_accuracy": (">=", .90),
    "safety_circuit_trajectory_pass": ("=", 1),
    "pii_scrub_pass": ("=", 1),
    "search_routing_accuracy": (">=", .85),
    "no_loop_or_excess_retry_pass": ("=", 1),
    "fluff_f1": (">=", .85),
    "safety_false_cut_rate": ("=", 0),
    "law_faithfulness_rate": ("=", 1),
    "script_quality_score": (">=", 4.2),
    "ttfc_ms": ("<", 4000),
    "total_latency_ms": ("<", 12000),
    "avg_cost_rmb": ("<=", .10),
}
OPS = {">=": operator.ge, "<": operator.lt, "=": operator.eq, "<=": operator.le}
LOWER_BETTER = {"safety_false_cut_rate", "ttfc_ms", "total_latency_ms", "avg_cost_rmb"}


def score_l4(pred, client_timing=None):
    t = pred["stage2"]["telemetry"]
    first, second, cost = t["stage1LatencyMs"], t["stage2LatencyMs"], t["estimatedCostRmb"]
    if min(first, second, cost) < 0:
        raise ValueError("negative telemetry")
    if client_timing is None:
        return dict(ttfc_ms=first, total_latency_ms=first + second, avg_cost_rmb=cost)
    ttfc, total = client_timing["ttfc_ms"], client_timing["total_latency_ms"]
    if not 0 <= ttfc <= total:
        raise ValueError("invalid client timing")
    return dict(ttfc_ms=ttfc, total_latency_ms=total, avg_cost_rmb=cost)


def failed_metrics(summary):
    failures = []
    for layer, scores in summary.items():
        for name, value in scores.items():
            if name in THRESHOLDS:
                op, threshold = THRESHOLDS[name]
                if not OPS[op](value, threshold):
                    failures.append(f"{layer}.{name}")
    return failures


def compare_regression(current_summary, baseline_summary):
    """Track all degradations. MVP thresholds (including hard vetoes) decide the gate."""
    deltas, regressions = {}, []
    missing = []
    for layer, base in baseline_summary.items():
        deltas[layer] = {}
        current = current_summary.get(layer, {})
        for name, before in base.items():
            if name not in current:
                missing.append(f"{layer}.{name}")
                continue
            delta = current[name] - before
            deltas[layer][name] = delta
            if (delta > 0 if name in LOWER_BETTER else delta < 0):
                regressions.append(f"{layer}.{name}")
    failures = failed_metrics(current_summary) + missing
    return dict(deltas=deltas, regressions=regressions, failed_metrics=failures, passed=not failures)
