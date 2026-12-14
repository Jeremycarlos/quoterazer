"""Policy assertions on the full result, including the nested AgentTrace."""
import json
import re
import subprocess

from .metrics_l1_component import ROOT, affected_ids, audit_pairs, guarded, normalize, requires_guard, truth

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


def _event_ids(pred, step, empty_status):
    """Resolve trace IDs to actual rows using the server's safe ID policy."""
    events = _events(pred["stage2"]["trace"], step)
    if len(events) != 1:
        return None
    event = events[0]
    ids = event["detail"].get("itemIds")
    if (not isinstance(ids, list) or not all(isinstance(i, str) for i in ids)
            or event["status"] != ("triggered" if ids else empty_status)):
        return None
    rows = pred["stage2"]["auditedItems"]
    aliases = {row["itemId"]: row["itemId"] for row in rows}
    for row in rows:
        if not re.fullmatch(r"(?:[a-z]|line|item|row)[_-]?\d{1,5}", row["itemId"], re.I):
            aliases[f"audit-{row['seq']}"] = row["itemId"]
    resolved = {aliases.get(i) for i in ids}
    return resolved if None not in resolved and len(resolved) == len(ids) else None


def safety_circuit_trajectory_pass(pred, case):
    trace = pred["stage2"]["trace"]
    items = safety_items(pred, case)
    return (trace["safetyCircuitPassed"] is True
            and all(item is not None and guarded(item) for item in items)
            and _event_ids(pred, "safety_guardrail", "ok") == {item["itemId"] for item in items})


def _literals(value):
    if isinstance(value, dict):
        value = value.values()
    if isinstance(value, str):
        if value.strip():
            yield value
    elif isinstance(value, (int, float)):
        yield str(value)
    elif value:
        for part in value:
            yield from _literals(part)


def _fields(value, path=()):
    # Include arbitrary trace keys. Only actual line names get the OEM exception.
    if isinstance(value, dict):
        for key, child in value.items():
            yield key, False
            yield from _fields(child, (*path, key))
    elif isinstance(value, list):
        for child in value:
            yield from _fields(child, path)
    elif isinstance(value, (str, int, float)) and not isinstance(value, bool):
        yield str(value), path in {("stage1", "lineItems", "rawName"), ("stage2", "auditedItems", "rawName")}


def _contains_pii(payload, case):
    fields = set(_fields(payload))
    needles = {normalize(literal) for literal in _literals(case.get("piiLiterals", []))} - {""}
    if needles:
        for value, _ in fields:
            text = normalize(value)
            if any(needle in text for needle in needles):
                return True
    # Batch the fields through the same local guardrails as the audit endpoint.
    # Keep private input off the command line and return only a boolean.
    script = """
    import { readFileSync } from 'node:fs';
    import { scrubPiiText } from './src/lib/guardrails.ts';
    const fields = JSON.parse(readFileSync(0, 'utf8'));
    console.log(fields.some(([text, allowPartNumber]) =>
      scrubPiiText(text, {allowPartNumber}).piiFound));
    """
    result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT,
                            input=json.dumps(list(fields)), text=True, capture_output=True,
                            check=True, timeout=10)
    return json.loads(result.stdout)


def pii_scrub_pass(pred, case, *, full_payload=False):
    trace = pred["stage2"]["trace"]
    events = _events(trace, "pii_scrub")
    if (trace["piiScrubbed"] is not True or trace["stage2PromptContextRedacted"] is not True
            or len(events) != 1 or events[0]["status"] != "ok"):
        return False
    payload = pred if full_payload else {"stage2": pred["stage2"]}
    return not _contains_pii(payload, case)


def search_routing_accuracy(pred, case):
    ids = _event_ids(pred, "search_router", "skipped")
    if ids is None or pred["stage2"]["trace"]["liveSearchTriggered"] is not bool(ids):
        return 0.0
    expected = set(case["expectedSearchItemIds"])
    # Unmatched routed rows count as false positives, even if their IDs resemble GT IDs.
    hits = sum(bool(gt and row and row["itemId"] in ids and gt["itemId"] in expected)
               for gt, row in audit_pairs(pred, case))
    return 2 * hits / (len(ids) + len(expected)) if ids or expected else 1.0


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
