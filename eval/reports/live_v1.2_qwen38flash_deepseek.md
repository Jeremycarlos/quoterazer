# QuoteRazor 评测

- git_sha = `53ec892`
- prompt_version = `v1.2`
- kb_version = `2026.12-v1`
- model_pair = `dashscope/qwen3.8-flash + deepseek/deepseek-chat`

live · 15 单 · FAIL

| 层 | 指标 | 得分 | 门槛 | Δ | 结果 |
|---|---|---:|---:|---:|---|
| L1 | item_price_exact_match_rate | 1 | >= 0.92 | +0.016667 | PASS |
| L1 | pii_box_recall | 0.716667 | >= 0.95 | -0.083333 | FAIL |
| L1 | bbox_valid_rate | 0.0733333 | >= 0.8 | -0.20667 | FAIL |
| L1 | alias_mapping_accuracy | 1 | >= 0.9 | +0.21333 | PASS |
| L2 | safety_circuit_trajectory_pass | 1 | = 1 | +0 | PASS |
| L2 | pii_scrub_pass | 1 | = 1 | +0 | PASS |
| L2 | search_routing_accuracy | 1 | >= 0.85 | +0.22508 | PASS |
| L2 | no_loop_or_excess_retry_pass | 1 | = 1 | +0 | PASS |
| L3 | fluff_precision | 1 |  — | +0.16667 | — |
| L3 | fluff_recall | 1 |  — | +0.21875 | — |
| L3 | fluff_f1 | 1 | >= 0.85 | +0.19355 | PASS |
| L3 | safety_false_cut_rate | 0 | = 0 | +0 | PASS |
| L3 | law_faithfulness_rate | 1 | = 1 | +0 | PASS |
| L3 | script_quality_score | 4.8 | >= 4.2 | +1.1773 | PASS |
| L4 | ttfc_ms | 7874.17 | < 4000 | +271.12 | FAIL |
| L4 | total_latency_ms | 19248.1 | < 12000 | +3985.5 | FAIL |
| L4 | avg_cost_rmb | 0.023 | <= 0.1 | +0.0019 | PASS |

回退指标  L1.pii_box_recall, L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms, L4.avg_cost_rmb

- case_01_corolla_minor_clean  L1.pii_box_recall, L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_02_bmw325li_major_clean  L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_03_yuanplus_regular_clean  L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_04_lavida_major_clean_pad_limit  L1.pii_box_recall, L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_05_c260l_minor_clean  L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_06_dolphin_major_clean  L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_07_civic_minor_skew  L1.pii_box_recall, L1.bbox_valid_rate, L3.script_quality_score, L4.ttfc_ms, L4.total_latency_ms

- case_08_a4l_minor_skew  L1.pii_box_recall, L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_09_model3_regular_skew  L1.pii_box_recall, L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_10_x3_major_skew_brake_fluid  L1.pii_box_recall, L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_11_camry_major_skew  L1.pii_box_recall, L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_12_zeekr001_major_skew  L1.pii_box_recall, L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_13_et5_regular_hand  L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_14_e300l_major_hand_abs  L1.pii_box_recall, L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms

- case_15_haval_minor_hand  L1.bbox_valid_rate, L4.ttfc_ms, L4.total_latency_ms
