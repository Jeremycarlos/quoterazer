# QuoteRazor 评测

- git_sha = `23f9727`
- prompt_version = `v1.0`
- kb_version = `2026.12-v1`
- model_pair = `synthetic-golden + synthetic-golden`

dry-run · 15 单 · PASS

| 层 | 指标 | 得分 | 门槛 | Δ | 结果 |
|---|---|---:|---:|---:|---|
| L1 | item_price_exact_match_rate | 1 | >= 0.92 | — | PASS |
| L1 | pii_box_recall | 1 | >= 0.95 | — | PASS |
| L1 | bbox_valid_rate | 1 | >= 0.8 | — | PASS |
| L1 | alias_mapping_accuracy | 1 | >= 0.9 | — | PASS |
| L2 | safety_circuit_trajectory_pass | 1 | = 1 | — | PASS |
| L2 | pii_scrub_pass | 1 | = 1 | — | PASS |
| L2 | search_routing_accuracy | 1 | >= 0.85 | — | PASS |
| L2 | no_loop_or_excess_retry_pass | 1 | = 1 | — | PASS |
| L3 | fluff_precision | 1 |  — | — | — |
| L3 | fluff_recall | 1 |  — | — | — |
| L3 | fluff_f1 | 1 | >= 0.85 | — | PASS |
| L3 | safety_false_cut_rate | 0 | = 0 | — | PASS |
| L3 | law_faithfulness_rate | 1 | = 1 | — | PASS |
| L3 | script_quality_score | 5 | >= 4.2 | — | PASS |
| L4 | ttfc_ms | 0 | < 4000 | — | PASS |
| L4 | total_latency_ms | 0 | < 12000 | — | PASS |
| L4 | avg_cost_rmb | 0 | <= 0.1 | — | PASS |
