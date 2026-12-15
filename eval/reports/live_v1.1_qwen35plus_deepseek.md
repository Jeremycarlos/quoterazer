# QuoteRazor 评测

- git_sha = `53ec892`
- prompt_version = `v1.1`
- kb_version = `2026.12-v1`
- model_pair = `dashscope/qwen3.5-plus + deepseek/deepseek-chat`

live · 15 单 · FAIL

| 层 | 指标 | 得分 | 门槛 | Δ | 结果 |
|---|---|---:|---:|---:|---|
| L1 | item_price_exact_match_rate | 0.97 | >= 0.92 | -0.03 | PASS |
| L1 | pii_box_recall | 0.816667 | >= 0.95 | -0.13333 | FAIL |
| L1 | bbox_valid_rate | 0.34 | >= 0.8 | +0.10667 | FAIL |
| L1 | alias_mapping_accuracy | 0.89 | >= 0.9 | +0.11333 | FAIL |
| L2 | safety_circuit_trajectory_pass | 1 | = 1 | +0 | PASS |
| L2 | pii_scrub_pass | 1 | = 1 | +0 | PASS |
| L2 | search_routing_accuracy | 0.977778 | >= 0.85 | +0.19111 | PASS |
| L2 | no_loop_or_excess_retry_pass | 1 | = 1 | +0 | PASS |
| L3 | fluff_precision | 1 |  — | +0.13333 | — |
| L3 | fluff_recall | 1 |  — | +0.1875 | — |
| L3 | fluff_f1 | 1 | >= 0.85 | +0.16129 | PASS |
| L3 | safety_false_cut_rate | 0 | = 0 | +0 | PASS |
| L3 | law_faithfulness_rate | 1 | = 1 | +0 | PASS |
| L3 | script_quality_score | 3.8 | >= 4.2 | +0.044 | FAIL |
| L4 | ttfc_ms | 11796.9 | < 4000 | -436.31 | FAIL |
| L4 | total_latency_ms | 19277.2 | < 12000 | -318.14 | FAIL |
| L4 | avg_cost_rmb | 0.0256 | <= 0.1 | +0.0021 | PASS |

回退指标  L1.item_price_exact_match_rate, L1.pii_box_recall, L4.avg_cost_rmb

- case_01_corolla_minor_clean  L1.bbox_valid_rate, L1.alias_mapping_accuracy, L4.ttfc_ms, L4.total_latency_ms

- case_02_bmw325li_major_clean  L1.item_price_exact_match_rate, L1.bbox_valid_rate, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_03_yuanplus_regular_clean  L1.bbox_valid_rate, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_04_lavida_major_clean_pad_limit  L1.alias_mapping_accuracy, L2.search_routing_accuracy, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_05_c260l_minor_clean  L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_06_dolphin_major_clean  L1.pii_box_recall, L1.bbox_valid_rate, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_07_civic_minor_skew  L1.pii_box_recall, L1.bbox_valid_rate, L1.alias_mapping_accuracy, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_08_a4l_minor_skew  L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_09_model3_regular_skew  L1.bbox_valid_rate, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_10_x3_major_skew_brake_fluid  L1.bbox_valid_rate, L1.alias_mapping_accuracy, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_11_camry_major_skew  L1.pii_box_recall, L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_12_zeekr001_major_skew  L1.bbox_valid_rate, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_13_et5_regular_hand  L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_14_e300l_major_hand_abs  L1.item_price_exact_match_rate, L1.alias_mapping_accuracy, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_15_haval_minor_hand  L1.bbox_valid_rate, L1.alias_mapping_accuracy, L4.ttfc_ms, L4.total_latency_ms
