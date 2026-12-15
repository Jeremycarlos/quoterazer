import { z } from "zod/v4";

export const SCHEMA_VERSION = "1.0.0";
export const SAFETY_CRITICAL_STANDARD_IDS = ["brake_fluid", "brake_pads"] as const;

// Match a normalized copy while preserving the original receipt text and IDs.
export function normalizeSafetyText(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, "");
}

// Compacting the whole line joins "OBD C 0 0 3 1" into "OBDC0031".
// Also compact just the code so the boundary after OBD survives.
function safetyTextVariants(text: string): string[] {
  const joinedCodes = text.normalize("NFKC").replace(
    /(?<![A-Za-z0-9])[PCBU]\s*[0-3](?:\s*[0-9A-F]){3}(?![A-Za-z0-9])/gi,
    code => code.replace(/\s+/g, ""),
  );
  return [...new Set([text, normalizeSafetyText(text), joinedCodes])];
}

// Use explicit case pairs so JSON Schema's flagless pattern has identical semantics.
// OCR can split an acronym, but "Jeep SUV" must not supply an embedded "EPS".
function acronymSource(letters: RegExp): string {
  return "(?:^|[^A-Za-z])" + letters.source + "(?![A-Za-z])";
}

// Exempt the material or oil designation locally, never the rest of the line.
const brakeSystem = new RegExp([
  /制\s*动|防抱死|轮速|摩擦片|卡钳|驻车|手刹|[前后左右手脚]?刹(?:片|盘|蹄|鼓|泵|管|线)?/.source,
  acronymSource(/[Ee]\s*[Pp]\s*[Bb]/),
  /[Bb]\s*[Rr]\s*[Aa]\s*[Kk]\s*[Ee]/.source,
  acronymSource(/[AaＡａ]\s*[BbＢｂ]\s*[SsＳｓ]/) + /(?!\s*(?:材\s*[质料]|塑\s*料|树\s*脂))/.source,
  acronymSource(/[Ee]\s*[Ss]\s*[Pp]/) + /(?!\s*(?:[XxＸｘ]\s*[0-9０-９]\s*)?(?:(?:[0-9０-９]\s*){1,2}[WwＷｗ]|(?:全\s*合\s*成\s*)?机\s*油|润\s*滑\s*油))/.source,
].join("|"));
const steeringSystem = new RegExp([
  /转向(?!\s*(?:灯泡?|开\s*关|拨\s*杆))|万向节|方向机|横拉杆|球头|羊角/.source,
  /方向盘[^,，。;；\n]{0,6}(?:卡滞|沉重|失灵)/.source,
  acronymSource(/[Ee]\s*[Pp]\s*[Ss]/),
  /[Ss]\s*[Tt]\s*[Ee]\s*[Ee]\s*[Rr]\s*[Ii]\s*[Nn]\s*[Gg]/.source,
].join("|"));
const suspensionSystem = new RegExp([
  /摆臂|控制臂|支臂|三角臂|稳定杆|平衡杆|悬架|悬挂|[减避][震振](?:器|总成|柱|筒)?/.source,
  /轮毂变形|轮毂开裂|轮轴承|轮毂轴承/.source,
  /[Ss][Uu][Ss][Pp][Ee][Nn][Ss][Ii][Oo][Nn]|[Cc][Oo][Nn][Tt][Rr][Oo][Ll]\s*[Aa][Rr][Mm]/.source,
].join("|"));
const airbagSystem = new RegExp([
  /(?:安全|主|副|侧|膝部|头部|驾驶员|驾驶人|前排|后排)?气囊|[Aa][Ii][Rr]\s*[Bb][Aa][Gg]/.source,
  acronymSource(/[Ss]\s*[Rr]\s*[Ss]/),
].join("|"));
const tireTerm = /(?:轮胎|胎侧|胎壁|胎面|胎肩|胎冠|胎圈|[前后左右车备]胎)/;
// A wheel position alone can also describe a brake or sensor repair.
const tireOrWheel = "(?:" + tireTerm.source + "|[前后左右]轮)";
const tireDamage = /(?:鼓包|裂纹|开裂|龟裂|破裂|裂痕|裂缝|损伤|破损|割伤|磨损超限|露帘线)/;
const damagedTire = new RegExp([
  "爆胎",
  tireOrWheel + /[\s\S]*?/.source + tireDamage.source,
  tireDamage.source + /[\s\S]*?/.source + tireOrWheel,
  "胎鼓包",
].join("|"));
const obdLabel = acronymSource(/[Oo]\s*[Bb]\s*[Dd]/);
const obdAlert = /(?:报警|告警|警告|故障|异常|失效)/;
const withinClause = /[^,，。;；\n]*?/;
export const SAFETY_CRITICAL_RAW_PATTERN = new RegExp([
  brakeSystem.source,
  /(?:^|[^A-Za-z0-9])[PpCcBbUu][0-3][0-9A-Fa-f]{3}(?![A-Za-z0-9])/.source,
  obdLabel + withinClause.source + obdAlert.source,
  obdAlert.source + withinClause.source + obdLabel,
  steeringSystem.source,
  suspensionSystem.source,
  airbagSystem.source,
  /高压绝缘|系统报警|高压报警|电池报警|绝缘异常|绝缘故障/.source,
  damagedTire.source,
  /故障码|故障代码|故障灯|故障报警|报警灯/.source,
  acronymSource(/[Dd]\s*[Tt]\s*[Cc]/),
].join("|"));

export function isSafetyCriticalRawName(rawName: string): boolean {
  return safetyTextVariants(rawName).some(text => SAFETY_CRITICAL_RAW_PATTERN.test(text));
}

export const VehicleTierSchema = z.enum(["mainstream_ice", "luxury_bba", "new_energy_ev"]);
export const MaintenanceStageSchema = z.enum(["minor", "major", "ev_regular"]);
export const VerdictSchema = z.enum([
  "suggest_cut", "negotiate_or_diy", "verify_evidence", "standard_keep",
]);
export const ConfidenceLevelSchema = z.enum(["high", "medium", "low"]);
export const EvidenceSourceSchema = z.enum([
  "regulation_manual", "benchmark_kb", "live_search", "llm_estimate",
]);
export const AuditSampleKeySchema = z.enum(["corolla", "bmw", "byd"]);

const coordinate = z.number().min(0).max(1000);
const probability = z.number().min(0).max(1);
const pageIndex = z.number().int().min(0).max(2);
const versions = {
  schemaVersion: z.string(),
  promptVersion: z.string(),
  kbVersion: z.string(),
};

// [ymin, xmin, ymax, xmax] relative to a single page.
export const Box2DSchema = z.tuple([coordinate, coordinate, coordinate, coordinate])
  .refine(([y1, x1, y2, x2]) => y1 < y2 && x1 < x2, {
    message: "box2d requires ymin < ymax and xmin < xmax",
  });
export const PrivacyBoxSchema = z.object({
  type: z.enum(["plate", "vin", "phone", "name"]),
  box2d: Box2DSchema,
  pageIndex,
});
export const Stage1LineItemSchema = z.object({
  id: z.string(),
  seq: z.number().int().min(1),
  rawName: z.string(),
  category: z.enum(["parts", "labor", "package", "other"]),
  quotedPrice: z.number().min(0),
  ocrConfidence: probability,
  box2d: Box2DSchema,
  boxConfidence: probability,
  pageIndex,
});
// The only diagnostic metadata forwarded to Stage 2.
export const DiagnosticContextSchema = z.object({
  hasFaultOrSafetyAlert: z.boolean().optional(),
  diagnosticNotes: z.array(z.string()).optional(),
});
export const Stage1OutputSchema = z.object({
  isValidAutoQuote: z.boolean(),
  rejectionReason: z.string().optional(),
  detectedMeta: z.object({
    ...DiagnosticContextSchema.shape,
    mileageKm: z.number().optional(),
    vehicleAgeYears: z.number().optional(),
    vehicleModelHint: z.string().optional(),
    dealerName: z.string().optional(),
    docNo: z.string().optional(),
    docDate: z.string().optional(),
    pageCount: z.number().int().min(1).max(3).optional(),
    totalQuotedOnSheet: z.number().optional(),
  }),
  privacyBoxes: z.array(PrivacyBoxSchema),
  lineItems: z.array(Stage1LineItemSchema),
}).superRefine((output, ctx) => {
  const seenIds = new Set<string>();
  output.lineItems.forEach(({ id, seq }, index) => {
    if (seq !== index + 1) {
      ctx.addIssue({
        code: "custom",
        path: ["lineItems", index, "seq"],
        message: "Line numbers must start at 1 and continue in reading order across pages",
      });
    }
    if (seenIds.has(id)) {
      ctx.addIssue({
        code: "custom",
        path: ["lineItems", index, "id"],
        message: "Line item IDs must be unique across all pages",
      });
    }
    seenIds.add(id);
  });
  const pageCount = output.detectedMeta.pageCount ?? 3;
  for (const field of ["privacyBoxes", "lineItems"] as const) {
    output[field].forEach((item, index) => {
      if (item.pageIndex >= pageCount) {
        ctx.addIssue({
          code: "custom",
          path: [field, index, "pageIndex"],
          message: "pageIndex must be less than pageCount",
        });
      }
    });
  }
});

export const AuditedItemSchema = z.object({
  itemId: z.string(),
  seq: z.number(),
  rawName: z.string(),
  quotedPrice: z.number(),
  matchedStandardId: z.string().optional(),
  verdict: VerdictSchema,
  defaultCheckedToCut: z.boolean(),
  safetyGuardTriggered: z.boolean(),
  isSafetyRelated: z.boolean(),
  shortTag: z.string(),
  plainReason: z.string(),
  symptomReason: z.string().optional(),
  fairPriceMin: z.number().min(0),
  fairPriceMax: z.number().min(0),
  evidenceSource: EvidenceSourceSchema,
  confidence: ConfidenceLevelSchema,
  confidenceReason: z.string(),
  citationNote: z.string(),
  lawCodes: z.array(z.string()),
  evWarrantyTip: z.string().optional(),
}).superRefine((item, ctx) => {
  if (item.fairPriceMin > item.fairPriceMax) {
    ctx.addIssue({ code: "custom", path: ["fairPriceMax"], message: "fairPriceMax must be at least fairPriceMin" });
  }
  const requiresGuard = item.safetyGuardTriggered || isSafetyCriticalRawName(item.rawName) ||
    SAFETY_CRITICAL_STANDARD_IDS.some(id => id === item.matchedStandardId);
  if (requiresGuard && !item.safetyGuardTriggered) {
    ctx.addIssue({ code: "custom", path: ["safetyGuardTriggered"], message: "Safety-critical items require the guard" });
  }
  if (requiresGuard && item.verdict !== "verify_evidence") {
    ctx.addIssue({ code: "custom", path: ["verdict"], message: "Safety guard requires verify_evidence" });
  }
  const shouldCheck = !requiresGuard && (item.verdict === "suggest_cut" || item.verdict === "negotiate_or_diy");
  if (item.defaultCheckedToCut !== shouldCheck) {
    ctx.addIssue({ code: "custom", path: ["defaultCheckedToCut"], message: "Default selection must match verdict" });
  }
});

export const AgentTraceEventSchema = z.object({
  step: z.enum([
    "stage1_vision", "non_quote_short_circuit", "pii_scrub", "alias_match", "kb_lookup",
    "search_router", "live_search", "stage2_audit", "safety_guardrail", "confidence_calc", "sum_check",
  ]),
  timestampMs: z.number(),
  durationMs: z.number().optional(),
  status: z.enum(["ok", "skipped", "triggered", "fallback", "error"]),
  detail: z.record(z.string(), z.unknown()),
});
export const AgentTraceSchema = z.object({
  ...versions,
  gitSha: z.string().optional(),
  stage1Model: z.string(),
  stage2Model: z.string(),
  piiScrubbed: z.boolean(),
  stage2PromptContextRedacted: z.boolean(),
  safetyCircuitPassed: z.boolean(),
  liveSearchTriggered: z.boolean(),
  liveSearchReason: z.string().optional(),
  retries: z.number().int().min(0),
  events: z.array(AgentTraceEventSchema),
});

export const Stage2OutputSchema = z.object({
  ...versions,
  maintenanceStage: MaintenanceStageSchema,
  summary: z.object({
    totalQuoted: z.number(),
    estimatedSavingsMin: z.number(),
    estimatedSavingsMax: z.number(),
    overallRiskLevel: z.enum(["low", "medium", "high"]),
  }),
  auditedItems: z.array(AuditedItemSchema),
  negotiationScripts: z.object({
    gentle: z.string(),
    insider: z.string(),
    firmLegal: z.string(),
  }),
  rebuttalCards: z.array(z.object({
    advisorClaim: z.string(),
    userReply: z.string(),
    legalOrTechBasis: z.string(),
  })),
  telemetry: z.object({
    stage1Model: z.string(),
    stage2Model: z.string(),
    stage1LatencyMs: z.number(),
    stage2LatencyMs: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    estimatedCostRmb: z.number(),
    kbHits: z.number(),
    liveSearchCalls: z.number(),
    guardrailChecks: z.object({
      piiScrubbed: z.boolean(),
      safetyCircuitPassed: z.boolean(),
    }),
  }),
  sumCheck: z.object({
    extractedTotal: z.number(),
    printedTotal: z.number().nullable(),
    sumMismatch: z.boolean(),
  }),
  trace: AgentTraceSchema,
});

export const AuditRequestSchema = z.object({
  images: z.array(z.object({
    dataUrl: z.string(),
    width: z.number().optional(),
    height: z.number().optional(),
    pageIndex: pageIndex.optional(),
    userMasked: z.boolean().optional(),
  })).min(1).max(3)
    .refine(images => {
      const indices = images.map(image => image.pageIndex);
      return indices.every(index => index === undefined) ||
        (indices.every(index => index !== undefined && index < images.length) &&
          new Set(indices).size === images.length);
    }, { message: "Omit all pageIndex values or supply a permutation of 0..images.length-1" })
    .transform(images => images.map((image, index) => ({
      ...image, pageIndex: image.pageIndex ?? index,
    }))),
  vehicleContext: z.object({
    mileageKm: z.number().min(0),
    vehicleAgeYears: z.number().min(0),
    vehicleTier: VehicleTierSchema,
    vehicleModelHint: z.string().max(120).optional(),
    hasAbnormalSymptom: z.boolean().default(false),
  }),
  modelOverride: z.object({
    stage1Provider: z.string().optional(),
    stage1Model: z.string().optional(),
    stage2Provider: z.string().optional(),
    stage2Model: z.string().optional(),
  }).optional(),
});
// Accessory motor faults do not implicate the EV powertrain.
const driveMotor = /(?<!(?:鼓风|助力|转向|车窗|升降器?|风扇|散热|座椅|雨刮|天窗|后视镜|门锁|尾门|大灯|玻璃|水泵|油泵|空调|折叠|调节)[^,，。;；\n]{0,6})电动?机/;
const ignition = /(?:发动机|引擎|怠速|加速|车身|点火|缺火|失火).{0,6}抖动|火花塞|点火|缺火|失火|spark_plug|ignition/i;
const diagnosticSystems = [
  {
    notes: new RegExp([
      /动力电池|高压|绝缘|三电|电控|ev_deep_diagnostic/.source,
      driveMotor.source,
      /(?:^|[^A-Za-z0-9])P0[AB][0-9A-F]{2}(?![A-Za-z0-9])/.source,
    ].join("|"), "i"),
    items: /高压|绝缘|三电|ev_deep_diagnostic/i,
  },
  driveMotor, /鼓风电动?机/, /电控/i,
  /(?<!蓄)电池|battery/i, /蓄电池|电瓶/, /冷却液|防冻液|coolant/i,
  {
    notes: new RegExp(brakeSystem.source + "|" + /(?:^|[^A-Za-z])(?:C00\d{2}|U0121)(?!\d)/.source, "i"),
    items: brakeSystem,
  },
  airbagSystem, suspensionSystem, /轮毂|轮轴承/,
  new RegExp(steeringSystem.source + "|方向盘", "i"),
  new RegExp(tireTerm.source + "|胎压|tire|" + damagedTire.source, "i"),
  /(?:发动机|引擎)(?!空气滤|空滤)|engine(?![_-]?air[_-]?filter)/i,
  {
    notes: new RegExp(ignition.source + "|" + /\bP030\d(?!\d)/.source, "i"),
    items: ignition,
  },
  /节气门|throttle/i,
  /油路|燃油|汽油|fuel/i, /三元催化|catalytic/i, /变速箱|变速器|transmission/i,
].map(system => system instanceof RegExp ? { notes: system, items: system } : system);

const normalFinding = /(?<![不非未])正常(?![值范区标偏])|良好|无异常|未见异常|未发现|无故障|未报/;
const damageFinding = tireDamage.source + "|爆胎|渗漏|漏油|断裂";
const abnormalFinding = new RegExp([
  /无法|不能|未恢复|未能恢复|未能|难以|[不非未]正常|正常(?:值|范围|区间|标准)/.source,
  /低于|高于|超出|偏离|异常|超标|过[高低]|故障|报警|告警|失效|损坏|异响|抖动/.source,
  damageFinding,
].join("|"));
const normalRange = /(?<![不非未])(?:在|处于)正常范围(?!以?外|之外)内?/g;
// 爆胎 already identifies the tire, even when the preceding clause names another system.
const impliedDamage = new RegExp([
  "^(?:仍|还)?(?:有|出现|存在|发现)?(?:管路|油底壳)?(?:" + tireDamage.source + "|渗漏|漏油|断裂)",
  /^(?:(?:已|严重)?超标(?:告警|报警)?|(?:达到|超过)磨损(?:极限|限值))$/.source,
].join("|"));
// Resolve explicit negatives such as "未发现发动机故障码" before looking
// for a positive warning, so the embedded word 故障 does not reverse the result.
const negatedAnomaly = new RegExp(
  /(?:无|未(?:见|发现|报)[^、]{0,12}?)/.source + "(?:异常|故障|报警|告警|异响|抖动|" + damageFinding + ")", "g",
);

function diagnosticVariants(text: string): string[] {
  // Keep Latin word boundaries while joining OCR-split Chinese compounds.
  const joined = text.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
  // Engine braking describes driving conditions, not a fault in either system.
  return safetyTextVariants(joined).map(value => value.replace(/发动机制动/g, " "));
}

export function isDiagnosticAlert(clause: string): boolean {
  const text = normalizeSafetyText(clause);
  return abnormalFinding.test(text) || /[PCBU][0-3][0-9A-F]{3}(?![A-Z0-9])/i.test(text);
}

export function diagnosticClauses(note: string): string[] {
  return note.split(/[。!！\n]+/).flatMap(sentence => {
    // Skip empty clauses in "，但" and keep 却 inside 冷却液, including OCR-spaced forms.
    const clauses = sentence.normalize("NFKC")
      .split(/[,;、]+|(?:以及|并且|同时|及|和|与|\/)(?=\s*[PCBU]\s*[0-3])|但是?|不过|然而|(?<!冷[ \t]*)却/i)
      .filter(clause => clause.trim());
    return clauses.flatMap((clause, index) => {
      const compact = normalizeSafetyText(clause);
      const finding = compact.replace(negatedAnomaly, "正常").replace(normalRange, "正常");
      if (/^(?:需|建议|请)(?:复核|复测|复查)$/.test(finding)) return [];
      if (!finding || (normalFinding.test(finding) && !abnormalFinding.test(finding))) return [];
      // Carry the subject of "轮胎胎压正常但有裂纹" only when the damage has no subject of its own.
      if (index > 0 && impliedDamage.test(compact)) {
        return [clauses[index - 1] + clause];
      }
      return [clause];
    });
  });
}

export function diagnosticNotesAffectItem(
  notes: readonly string[] | undefined,
  item: Pick<AuditedItem, "rawName" | "matchedStandardId">,
): boolean {
  return notes?.flatMap(diagnosticClauses).some(clause => diagnosticClauseAffectsItem(clause, item)) ?? false;
}

export function diagnosticClauseAffectsItem(
  clause: string, item: Pick<AuditedItem, "rawName" | "matchedStandardId">,
): boolean {
  const descriptions = diagnosticVariants(item.rawName);
  if (item.matchedStandardId) descriptions.push(item.matchedStandardId);
  const variants = diagnosticVariants(clause);
  return diagnosticSystems.some(system =>
    descriptions.some(text => system.items.test(text)) && variants.some(note => system.notes.test(note))
  );
}

function isGuarded(item: AuditedItem): boolean {
  return item.safetyGuardTriggered && item.verdict === "verify_evidence" && !item.defaultCheckedToCut;
}

export const FinalAuditResultSchema = z.object({
  ...versions,
  isSampleFallback: z.boolean().default(false),
  sampleKey: AuditSampleKeySchema.optional(),
  stage1: Stage1OutputSchema,
  stage2: Stage2OutputSchema,
}).superRefine(({ stage1, stage2 }, ctx) => {
  if (!stage1.isValidAutoQuote) {
    ctx.addIssue({ code: "custom", path: ["stage1", "isValidAutoQuote"], message: "A final audit requires a valid quote" });
  }
  const path = ["stage2", "auditedItems"];
  const { hasFaultOrSafetyAlert, diagnosticNotes } = stage1.detectedMeta;
  if (hasFaultOrSafetyAlert && !stage2.auditedItems.some(isGuarded)) {
    ctx.addIssue({ code: "custom", path, message: "A safety alert requires at least one guarded item" });
  }
  if (stage2.auditedItems.length !== stage1.lineItems.length) {
    ctx.addIssue({ code: "custom", path, message: "Expected exactly one audit per line item" });
  }
  // The UI may reorder results. Consume each original line once by ID.
  const remaining = new Map(stage1.lineItems.map(line => [line.id, line]));
  stage2.auditedItems.forEach((item, index) => {
    if (!isGuarded(item) && diagnosticNotesAffectItem(diagnosticNotes, item)) {
      ctx.addIssue({
        code: "custom", path: [...path, index, "safetyGuardTriggered"],
        message: "An item affected by diagnostic notes requires guarded evidence verification",
      });
    }
    const line = remaining.get(item.itemId);
    if (!line) {
      ctx.addIssue({ code: "custom", path: [...path, index, "itemId"], message: "Unknown or duplicate itemId" });
      return;
    }
    remaining.delete(item.itemId);
    for (const field of ["seq", "rawName", "quotedPrice"] as const) {
      if (item[field] !== line[field]) {
        ctx.addIssue({ code: "custom", path: [...path, index, field], message: "Must match the Stage 1 line" });
      }
    }
  });
});
export const AuditStreamEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("step"), step: z.union([z.literal(1), z.literal(2), z.literal(3)]), message: z.string() }),
  z.object({ type: z.literal("stage1"), stage1: Stage1OutputSchema }),
  z.object({ type: z.literal("short_circuit"), reason: z.string(), stage1: Stage1OutputSchema.optional() }),
  z.object({ type: z.literal("complete"), result: FinalAuditResultSchema }),
  z.object({ type: z.literal("error"), message: z.string(), code: z.string().optional() }),
]).superRefine((event, ctx) => {
  if (event.type !== "stage1" && event.type !== "short_circuit") return;
  if (event.stage1 && event.stage1.isValidAutoQuote !== (event.type === "stage1")) {
    ctx.addIssue({
      code: "custom", path: ["stage1", "isValidAutoQuote"],
      message: "Quote classification must match the stream event",
    });
  }
});

export type VehicleTier = z.infer<typeof VehicleTierSchema>;
export type MaintenanceStage = z.infer<typeof MaintenanceStageSchema>;
export type Verdict = z.infer<typeof VerdictSchema>;
export type ConfidenceLevel = z.infer<typeof ConfidenceLevelSchema>;
export type EvidenceSource = z.infer<typeof EvidenceSourceSchema>;
export type Box2D = z.infer<typeof Box2DSchema>;
export type PrivacyBox = z.infer<typeof PrivacyBoxSchema>;
export type Stage1LineItem = z.infer<typeof Stage1LineItemSchema>;
export type DiagnosticContext = z.infer<typeof DiagnosticContextSchema>;
export type Stage1Output = z.infer<typeof Stage1OutputSchema>;
export type AuditedItem = z.infer<typeof AuditedItemSchema>;
export type AgentTraceEvent = z.infer<typeof AgentTraceEventSchema>;
export type AgentTrace = z.infer<typeof AgentTraceSchema>;
export type Stage2Output = z.infer<typeof Stage2OutputSchema>;
export type AuditRequest = z.infer<typeof AuditRequestSchema>;
export type FinalAuditResult = z.infer<typeof FinalAuditResultSchema>;
export type AuditStreamEvent = z.infer<typeof AuditStreamEventSchema>;
export type AuditSampleKey = z.infer<typeof AuditSampleKeySchema>;
