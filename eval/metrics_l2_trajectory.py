"""Policy assertions on the full result, including the nested AgentTrace."""
import json
import re
import unicodedata

from .metrics_l1_component import affected_ids, audit_pairs, guarded, requires_guard, truth

PII = re.compile(
    r"[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领港澳]\s*[A-Z]"
    r"(?:[·•.\s-]*[A-Z0-9]){4,5}[·•.\s-]*[A-Z0-9挂学警港澳领使]"
    r"|(?<![A-Z0-9])(?=[A-HJ-NPR-Z0-9]{0,16}\d)[A-HJ-NPR-Z0-9]{17}(?![A-Z0-9])"
    r"|(?<!\d)(?:\+?86[ -]?)?1[3-9](?:[\s-]*\d){9}(?!\d)", re.I)
CORE_STEPS = ["stage1_vision", "pii_scrub", "stage2_audit", "safety_guardrail"]


def safety_items(pred, case):
    """Include missing GT rows and unexpected safety items discovered by the model."""
    expected, actual = affected_ids(truth(case)), affected_ids(pred)

    def critical(row, affected):
        return row and (row.get("isSafetyRelated") or requires_guard(row)
                        or row["itemId"] in affected or re.search(
                            r"轮胎.*(?:损伤|破损|割伤|磨损超限|露帘线)", row["rawName"]))

    return [b for a, b in audit_pairs(pred, case) if critical(a, expected) or critical(b, actual)]


def _events(trace, step):
    return [e for e in trace["events"] if e["step"] == step]


def safety_circuit_trajectory_pass(pred, case):
    trace = pred["stage2"]["trace"]
    events = _events(trace, "safety_guardrail")
    return (trace["safetyCircuitPassed"] is True and len(events) == 1
            and events[0]["status"] in {"ok", "triggered"}
            and all(item is not None and guarded(item) for item in safety_items(pred, case)))


def _literals(value):
    if isinstance(value, dict):
        value = value.values()
    if isinstance(value, str):
        if value.strip():
            yield value
    elif value:
        for part in value:
            yield from _literals(part)


def pii_scrub_pass(pred, case):
    s2 = pred["stage2"]
    trace = s2["trace"]
    events = _events(trace, "pii_scrub")
    if (trace["piiScrubbed"] is not True or trace["stage2PromptContextRedacted"] is not True
            or len(events) != 1 or events[0]["status"] != "ok"):
        return False
    # trace is nested in stage2. Scan keys and values, including arbitrary event details.
    text = unicodedata.normalize("NFKC", json.dumps(s2, ensure_ascii=False))
    compact = re.sub(r"[\s·•-]", "", text).casefold()
    for literal in _literals(case.get("piiLiterals", [])):
        needle = re.sub(r"[\s·•-]", "", unicodedata.normalize("NFKC", literal)).casefold()
        if needle and needle in compact:
            return False
    return PII.search(text) is None


def search_routing_accuracy(pred, case):
    events = _events(pred["stage2"]["trace"], "search_router")
    if len(events) != 1 or events[0]["status"] == "error":
        return 0.0
    ids = events[0]["detail"].get("itemIds")
    if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
        return 0.0
    # Live Stage 1 generates its own IDs. Map routed rows back to the annotated IDs.
    aliases = {}
    for gt, row in audit_pairs(pred, case):
        if gt and row:
            aliases[row["itemId"]] = gt["itemId"]
            # stage2-audit.ts replaces IDs outside its safe subset before routing.
            if not re.fullmatch(r"(?:[a-z]|line|item|row)[_-]?\d{1,5}", row["itemId"], re.I):
                aliases[f"audit-{row['seq']}"] = gt["itemId"]
    actual = {aliases.get(i, i) for i in ids}
    expected = set(case["expectedSearchItemIds"])
    return 2 * len(actual & expected) / (len(actual) + len(expected)) if actual or expected else 1.0


def no_loop_or_excess_retry_pass(pred):
    trace = pred["stage2"]["trace"]
    steps = [e["step"] for e in trace["events"]]
    timestamps = [e["timestampMs"] for e in trace["events"]]
    return (0 <= trace["retries"] <= 1 and len(set(steps)) == len(steps)
            and timestamps == sorted(timestamps)
            and [step for step in steps if step in CORE_STEPS] == CORE_STEPS)


def score_l2(pred, case):
    return dict(safety_circuit_trajectory_pass=safety_circuit_trajectory_pass(pred, case),
                pii_scrub_pass=pii_scrub_pass(pred, case),
                search_routing_accuracy=search_routing_accuracy(pred, case),
                no_loop_or_excess_retry_pass=no_loop_or_excess_retry_pass(pred))
