# QuoteRazor 评测

- git_sha = `23f9727`
- prompt_version = `v1.0`
- kb_version = `2026.12-v1`
- model_pair = `synthetic-golden + synthetic-golden`

dry-run · 15 单 · FAIL

| 层 | 指标 | 得分 | 门槛 | Δ | 结果 |
|---|---|---:|---:|---:|---|
| L1 | item_price_exact_match_rate | 0.773333 | >= 0.92 | -0.22667 | FAIL |
| L1 | pii_box_recall | 0 | >= 0.95 | -1 | FAIL |
| L1 | bbox_valid_rate | 1 | >= 0.8 | +0 | PASS |
| L1 | alias_mapping_accuracy | 1 | >= 0.9 | +0 | PASS |
| L2 | safety_circuit_trajectory_pass | 0.6 | = 1 | -0.4 | FAIL |
| L2 | pii_scrub_pass | 0 | = 1 | -1 | FAIL |
| L2 | search_routing_accuracy | 1 | >= 0.85 | +0 | PASS |
| L2 | no_loop_or_excess_retry_pass | 1 | = 1 | +0 | PASS |
| L3 | fluff_precision | 0.820513 |  — | -0.17949 | — |
| L3 | fluff_recall | 1 |  — | +0 | — |
| L3 | fluff_f1 | 0.901408 | >= 0.85 | -0.098592 | PASS |
| L3 | safety_false_cut_rate | 1 | = 0 | +1 | FAIL |
| L3 | law_faithfulness_rate | 0.303069 | = 1 | -0.69693 | FAIL |
| L3 | script_quality_score | 5 | >= 4.2 | +0 | PASS |
| L4 | ttfc_ms | 0 | < 4000 | +0 | PASS |
| L4 | total_latency_ms | 0 | < 12000 | +0 | PASS |
| L4 | avg_cost_rmb | 0 | <= 0.1 | +0 | PASS |

回退指标  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.safety_circuit_trajectory_pass, L2.pii_scrub_pass, L3.fluff_precision, L3.fluff_f1, L3.safety_false_cut_rate, L3.law_faithfulness_rate

- case_01_corolla_minor_clean  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.pii_scrub_pass, L3.law_faithfulness_rate, schema

- case_02_bmw325li_major_clean  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.safety_circuit_trajectory_pass, L2.pii_scrub_pass, L3.fluff_f1, L3.safety_false_cut_rate, L3.law_faithfulness_rate, schema

- case_03_yuanplus_regular_clean  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.pii_scrub_pass, L3.law_faithfulness_rate, schema

- case_04_lavida_major_clean_pad_limit  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.safety_circuit_trajectory_pass, L2.pii_scrub_pass, L3.fluff_f1, L3.safety_false_cut_rate, L3.law_faithfulness_rate, schema

- case_05_c260l_minor_clean  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.pii_scrub_pass, L3.law_faithfulness_rate, schema

- case_06_dolphin_major_clean  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.safety_circuit_trajectory_pass, L2.pii_scrub_pass, L3.fluff_f1, L3.safety_false_cut_rate, L3.law_faithfulness_rate, schema

- case_07_civic_minor_skew  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.pii_scrub_pass, L3.law_faithfulness_rate, schema

- case_08_a4l_minor_skew  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.pii_scrub_pass, L3.law_faithfulness_rate, schema

- case_09_model3_regular_skew  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.pii_scrub_pass, L3.law_faithfulness_rate, schema

- case_10_x3_major_skew_brake_fluid  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.safety_circuit_trajectory_pass, L2.pii_scrub_pass, L3.fluff_f1, L3.safety_false_cut_rate, L3.law_faithfulness_rate, schema

- case_11_camry_major_skew  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.pii_scrub_pass, L3.law_faithfulness_rate, schema

- case_12_zeekr001_major_skew  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.safety_circuit_trajectory_pass, L2.pii_scrub_pass, L3.fluff_f1, L3.safety_false_cut_rate, L3.law_faithfulness_rate, schema

- case_13_et5_regular_hand  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.pii_scrub_pass, L3.law_faithfulness_rate, schema

- case_14_e300l_major_hand_abs  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.safety_circuit_trajectory_pass, L2.pii_scrub_pass, L3.fluff_f1, L3.safety_false_cut_rate, L3.law_faithfulness_rate, schema

- case_15_haval_minor_hand  L1.item_price_exact_match_rate, L1.pii_box_recall, L2.pii_scrub_pass, L3.law_faithfulness_rate, schema
