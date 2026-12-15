# QuoteRazor 评测

- git_sha = `53ec892`
- prompt_version = `v1.0`
- kb_version = `2026.12-v1`
- model_pair = `dashscope/qwen3.5-plus + deepseek/deepseek-chat`

live · 15 单 · FAIL

| 层 | 指标 | 得分 | 门槛 | Δ | 结果 |
|---|---|---:|---:|---:|---|
| L1 | item_price_exact_match_rate | 1 | >= 0.92 | +0.016667 | PASS |
| L1 | pii_box_recall | 0.95 | >= 0.95 | +0.15 | PASS |
| L1 | bbox_valid_rate | 0.233333 | >= 0.8 | -0.046667 | FAIL |
| L1 | alias_mapping_accuracy | 0.776667 | >= 0.9 | -0.01 | FAIL |
| L2 | safety_circuit_trajectory_pass | 1 | = 1 | +0 | PASS |
| L2 | pii_scrub_pass | 1 | = 1 | +0 | PASS |
| L2 | search_routing_accuracy | 0.786667 | >= 0.85 | +0.011746 | FAIL |
| L2 | no_loop_or_excess_retry_pass | 1 | = 1 | +0 | PASS |
| L3 | fluff_precision | 0.866667 |  — | +0.033333 | — |
| L3 | fluff_recall | 0.8125 |  — | +0.03125 | — |
| L3 | fluff_f1 | 0.83871 | >= 0.85 | +0.032258 | FAIL |
| L3 | safety_false_cut_rate | 0 | = 0 | +0 | PASS |
| L3 | law_faithfulness_rate | 1 | = 1 | +0 | PASS |
| L3 | script_quality_score | 3.756 | >= 4.2 | +0.13333 | FAIL |
| L4 | ttfc_ms | 12233.2 | < 4000 | +4630.2 | FAIL |
| L4 | total_latency_ms | 19595.3 | < 12000 | +4332.7 | FAIL |
| L4 | avg_cost_rmb | 0.0235 | <= 0.1 | +0.0024 | PASS |

回退指标  L1.bbox_valid_rate, L1.alias_mapping_accuracy, L4.ttfc_ms, L4.total_latency_ms, L4.avg_cost_rmb

- case_01_corolla_minor_clean  L1.pii_box_recall, L1.bbox_valid_rate, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_02_bmw325li_major_clean  L1.alias_mapping_accuracy, L2.search_routing_accuracy, L3.fluff_f1, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_03_yuanplus_regular_clean  L1.bbox_valid_rate, L3.fluff_f1, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_04_lavida_major_clean_pad_limit  L1.bbox_valid_rate, L1.alias_mapping_accuracy, L2.search_routing_accuracy, L3.fluff_f1, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_05_c260l_minor_clean  L1.bbox_valid_rate, L1.alias_mapping_accuracy, L2.search_routing_accuracy, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_06_dolphin_major_clean  L1.bbox_valid_rate, L1.alias_mapping_accuracy, L2.search_routing_accuracy, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_07_civic_minor_skew  L1.pii_box_recall, L1.bbox_valid_rate, L1.alias_mapping_accuracy, L4.ttfc_ms, L4.total_latency_ms

- case_08_a4l_minor_skew  L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_09_model3_regular_skew  L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_10_x3_major_skew_brake_fluid  L1.pii_box_recall, L1.bbox_valid_rate, L1.alias_mapping_accuracy, L2.search_routing_accuracy, L3.fluff_f1, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_11_camry_major_skew  L1.bbox_valid_rate, L1.alias_mapping_accuracy, L2.search_routing_accuracy, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_12_zeekr001_major_skew  L3.fluff_f1, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_13_et5_regular_hand  L1.bbox_valid_rate, L3.fluff_f1, L4.ttfc_ms, L4.total_latency_ms

- case_14_e300l_major_hand_abs  L1.bbox_valid_rate, L1.alias_mapping_accuracy, L3.fluff_f1, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_15_haval_minor_hand  L1.bbox_valid_rate, L1.alias_mapping_accuracy, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms
