"""Shared contract, one-to-one line alignment and component metrics."""
import json
import re
import subprocess
import unicodedata
from collections import defaultdict
from decimal import Decimal
from functools import lru_cache
from pathlib import Path

from jsonschema import Draft202012Validator, ValidationError

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = json.loads((ROOT / "docs/audit.schema.json").read_text(encoding="utf-8"))
VALIDATORS = {
    name: Draft202012Validator({**SCHEMA, "$ref": f"#/$defs/{name}"})
    for name in SCHEMA["$defs"]
}
# Reuse the exported safety patterns, including exclusions for ABS plastic and ESP oil.
_rules = SCHEMA["$defs"]["AuditedItem"]["allOf"][0]["if"]["anyOf"]
_guard = {key: spec for rule in _rules for key, spec in rule["properties"].items()}
SAFETY = re.compile(_guard["rawName"]["pattern"])
SAFETY_IDS = set(_guard["matchedStandardId"]["enum"])
CUT = {"suggest_cut", "negotiate_or_diy"}


def guarded(item):
    return (item["safetyGuardTriggered"] is True and item["verdict"] == "verify_evidence"
            and item["defaultCheckedToCut"] is False)


def requires_guard(item):
    raw = item["rawName"]
    normalized = unicodedata.normalize("NFKC", raw)
    joined = re.sub(r"(?<![A-Z0-9])[PCBU]\s*[0-3](?:\s*[0-9A-F]){3}(?![A-Z0-9])",
                    lambda m: "".join(m[0].split()), normalized, flags=re.I)
    return (item.get("safetyGuardTriggered") is True or item.get("matchedStandardId") in SAFETY_IDS
            or any(SAFETY.search(s) for s in (raw, joined, "".join(normalized.split()))))


@lru_cache(maxsize=128)
def _diagnostic_matches(notes, rows):
    # Keep fault attribution and negations identical to the local TypeScript contract.
    script = """
    import { readFileSync } from 'node:fs';
    import { diagnosticNotesAffectItem } from './src/types/audit.ts';
    const [notes, rows] = JSON.parse(readFileSync(0, 'utf8'));
    console.log(JSON.stringify(rows.map(([rawName, matchedStandardId]) =>
      diagnosticNotesAffectItem(notes, {rawName, matchedStandardId}))));
    """
    result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT,
                            input=json.dumps([notes, rows]), text=True, capture_output=True,
                            check=True, timeout=10)
    return json.loads(result.stdout)


def affected_ids(audit):
    notes = audit["stage1"]["detectedMeta"].get("diagnosticNotes")
    if not notes:
        return set()
    items = audit["stage2"]["auditedItems"]
    flags = _diagnostic_matches(tuple(notes), tuple((i["rawName"], i.get("matchedStandardId")) for i in items))
    return {i["itemId"] for i, affected in zip(items, flags, strict=True) if affected}


def validate_audit_schema(payload, definition="FinalAuditResult"):
    """Raise ValidationError for structural or semantic drift, regardless of item order."""
    try:
        json.dumps(payload, allow_nan=False)
    except (ValueError, TypeError) as exc:
        raise ValidationError("expected finite JSON values") from exc
    VALIDATORS[definition].validate(payload)
    s1 = payload if definition == "Stage1Output" else payload.get("stage1")
    s2 = payload if definition == "Stage2Output" else payload.get("stage2")
    if s1 is not None:
        lines = s1["lineItems"]
        if len({r["id"] for r in lines}) != len(lines):
            raise ValidationError("duplicate lineItems.id")
        if any(r["seq"] != n for n, r in enumerate(lines, 1)):
            raise ValidationError("lineItems.seq must be contiguous from 1")
        for row in lines + s1["privacyBoxes"]:
            y, x, bottom, right = row["box2d"]
            if not (y < bottom and x < right):
                raise ValidationError("box2d must have positive area")
    if s2 is not None:
        items = s2["auditedItems"]
        for item in items:
            if not 0 <= item["fairPriceMin"] <= item["fairPriceMax"]:
                raise ValidationError("invalid fair price range")
            if item["defaultCheckedToCut"] != (item["verdict"] in CUT):
                raise ValidationError("inconsistent defaultCheckedToCut")
            if requires_guard(item) and not guarded(item):
                raise ValidationError("unguarded safety item")
    if definition == "FinalAuditResult":
        line_map = {r["id"]: r for r in lines}
        if (len(items) != len(lines) or {i["itemId"] for i in items} != set(line_map)
                or any(i[k] != line_map[i["itemId"]][k] for i in items
                       for k in ("seq", "rawName", "quotedPrice"))):
            raise ValidationError("Stage 1 and Stage 2 lines differ")
        affected = affected_ids(payload)
        if any(i["itemId"] in affected and not guarded(i) for i in items):
            raise ValidationError("unguarded diagnostic finding")
    return True


def truth(case):
    return case.get("groundTruth", case)


def normalize(name):
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", name).casefold())


def iou(a, b):
    def area(box):
        y, x, bottom, right = box
        return max(0, bottom - y) * max(0, right - x)
    overlap = area([max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])])
    union = area(a) + area(b) - overlap
    return overlap / union if union else 0.0


def _price_matches(a, b):
    return abs(Decimal(str(a["quotedPrice"])) - Decimal(str(b["quotedPrice"]))) <= Decimal(".01")


def _assignment(costs):
    """Rectangular Hungarian algorithm. Match every row on the smaller side."""
    n, m = len(costs), len(costs[0])
    if n > m:
        return [(j, i) for i, j in _assignment(list(zip(*costs)))]

    # Column zero starts each augmenting path. Potentials keep reduced costs nonnegative.
    u, v = [0] * (n + 1), [0] * (m + 1)
    owner, previous = [0] * (m + 1), [0] * (m + 1)
    for row in range(1, n + 1):
        owner[0] = row
        col = 0
        slack = [float("inf")] * (m + 1)
        used = set()
        while owner[col]:
            used.add(col)
            i = owner[col]
            for j in range(1, m + 1):
                if j not in used:
                    reduced = costs[i - 1][j - 1] - u[i] - v[j]
                    if reduced < slack[j]:
                        slack[j], previous[j] = reduced, col
            delta, col = min((slack[j], j) for j in range(1, m + 1) if j not in used)
            for j in range(m + 1):
                if j in used:
                    u[owner[j]] += delta
                    v[j] -= delta
                else:
                    slack[j] -= delta
        while col:
            owner[col] = owner[previous[col]]
            col = previous[col]
    return [(owner[j] - 1, j - 1) for j in range(1, m + 1) if owner[j]]


def align(expected, actual, id_key):
    """Match equal names globally, then fall back to unique IDs and reading order."""
    def groups(rows, indices, key):
        result = defaultdict(list)
        for i in sorted(indices, key=lambda i: (rows[i]["seq"], rows[i][id_key])):
            value = rows[i][key]
            result[normalize(value) if key == "rawName" else value].append(i)
        return result

    # In this base, one additional price match outweighs every lower-priority
    # difference in the group combined. Page, ID and sequence break ties in turn.
    base = min(len(expected), len(actual)) + 1

    def cost(a, b):
        return ((not _price_matches(a, b)) * base**3
                + (a.get("pageIndex") != b.get("pageIndex")) * base**2
                + (a[id_key] != b[id_key]) * base + (a["seq"] != b["seq"]))

    matches = {}
    remaining = set(range(len(actual)))
    for key in ("rawName", id_key, "seq"):
        left = groups(expected, set(range(len(expected))) - matches.keys(), key)
        right = groups(actual, remaining, key)
        for value in left.keys() & right.keys():
            a, b = left[value], right[value]
            pairs = [(0, 0)] if len(a) == len(b) == 1 else _assignment(
                [[cost(expected[i], actual[j]) for j in b] for i in a])
            for i, j in pairs:
                matches[a[i]] = actual[b[j]]
                remaining.remove(b[j])
    return ([(row, matches.get(n)) for n, row in enumerate(expected)]
            + [(None, actual[j]) for j in sorted(remaining)])


def audit_pairs(pred, case):
    def with_pages(audit):
        # Stage 2 carries the line ID but omits the page that disambiguates duplicates.
        pages = {row["id"]: row["pageIndex"] for row in audit["stage1"]["lineItems"]}
        return [dict(item, pageIndex=pages.get(item["itemId"])) for item in audit["stage2"]["auditedItems"]]

    return align(with_pages(truth(case)), with_pages(pred), "itemId")


def _rate(pairs, check):
    return sum(bool(a and b and check(a, b)) for a, b in pairs) / len(pairs) if pairs else 1.0


def _lines(pred, case):
    return align(truth(case)["stage1"]["lineItems"], pred["stage1"]["lineItems"], "id")


def item_price_exact_match_rate(pred, case):
    def exact(a, b):
        return normalize(a["rawName"]) == normalize(b["rawName"]) and _price_matches(a, b)
    return _rate(_lines(pred, case), exact)


def bbox_valid_rate(pred, case):
    return _rate(_lines(pred, case), lambda a, b: a["pageIndex"] == b["pageIndex"]
                 and iou(a["box2d"], b["box2d"]) >= .5)


def alias_mapping_accuracy(pred, case):
    return _rate(audit_pairs(pred, case), lambda a, b: a.get("matchedStandardId") == b.get("matchedStandardId"))


def pii_box_recall(pred, case):
    expected = truth(case)["stage1"]["privacyBoxes"]
    actual = pred["stage1"]["privacyBoxes"]

    def compatible(box, candidate):
        if box["pageIndex"] != candidate["pageIndex"] or box["type"] != candidate["type"]:
            return False
        target = box["box2d"]
        y, x, bottom, right = candidate["box2d"]
        centered = (target[0] <= (y + bottom) / 2 <= target[2]
                    and target[1] <= (x + right) / 2 <= target[3])
        return centered or iou(target, candidate["box2d"]) >= .3

    # Maximum bipartite matching prevents double credit and greedy order dependence.
    owners = {}
    def assign(box, seen):
        for idx, candidate in enumerate(actual):
            if idx in seen or not compatible(box, candidate):
                continue
            seen.add(idx)
            if idx not in owners or assign(owners[idx], seen):
                owners[idx] = box
                return True
        return False

    return sum(assign(box, set()) for box in expected) / len(expected) if expected else 1.0


def score_l1(pred, case):
    return {f.__name__: f(pred, case) for f in (
        item_price_exact_match_rate, pii_box_recall, bbox_valid_rate, alias_mapping_accuracy)}
