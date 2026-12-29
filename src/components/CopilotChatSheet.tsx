"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ArrowUp, Square, X } from "lucide-react";
import { STANDALONE_REBUTTALS } from "../../data/samples";
import {
  buildDynamicRebuttals, buildTeleprompterScript, formatMoney, hasChatDisclosedSymptom, teleprompterStatus,
  type DetectionUsage, type RebuttalCard, type TeleprompterItem, type TeleprompterSummary,
} from "@/lib/audit-review";
import { MAX_CHAT_MESSAGE_LENGTH, MAX_CHAT_TURNS, readCopilotChatStream } from "@/lib/audit-stream";
import type { MaintenanceStage, VehicleTier } from "@/types/audit";
import { resolveAuditBadge, VerdictBadge, type AuditReviewSummary, type ReviewItem } from "./DraggableAuditDrawer";
import { CopyButton, SheetFrame, type SheetProps } from "./UtilitySheets";

const tones = [["gentle", "礼貌坚定"], ["firmLegal", "依据条款"]] as const;
const categories = [["all", "全部"], ["warranty", "质保争议"], ["clean", "附加清洗"], ["parts", "配件油液"], ["ev", "新能源"]] as const;
const MAX_CHAT_CONTEXT_ITEMS = 50;
const PREVISIT_SYMPTOM_CARDS: readonly RebuttalCard[] = [
  {
    advisorClaim: "有异常症状/故障迹象，先顺便把这套养护一起做了吧。",
    userReply: "车子目前有异常症状，请先出示故障码截图、实车检测数据或异常照片，查清根因前暂不打包做额外清洗养护。",
    legalOrTechBasis: "异常车况索证核实 · 查清根因前不混做推销项",
  },
  {
    advisorClaim: "安全件或故障相关项必须现在就换，没时间逐项解释。",
    userReply: "涉及行车安全和异常排查的项目我不直接删减，请对照随车《保养手册》周期并提供分项报价与实测数值，核实后再授权施工。",
    legalOrTechBasis: "《保养手册》与检测数据优先",
  },
];

export interface CopilotAuditMeta {
  model?: string;
  mileageKm?: number;
  vehicleAgeYears?: number;
  vehicleTier?: VehicleTier;
  maintenanceStage?: MaintenanceStage;
}

export interface CopilotChatProps {
  summary?: AuditReviewSummary | TeleprompterSummary;
  rebuttalCards?: readonly RebuttalCard[];
  auditMeta?: CopilotAuditMeta;
  focusedItem?: ReviewItem | null;
  onClearFocusedItem?: () => void;
  demoPasscode?: string;
  onDemoPasscodeChange?: (code: string) => void;
  onChatUsage?: (usage: DetectionUsage) => void;
  chatEndpoint?: string;
}

interface ChatEntry {
  id: string;
  turnId: number;
  role: "user" | "assistant";
  text: string;
  basis?: string;
  streaming?: boolean;
  validated?: boolean;
  error?: boolean;
  failed?: boolean;
  source: "preset" | "ai";
  presetClaim?: string;
  presetReply?: string;
}

function isReviewItem(item: unknown): item is ReviewItem {
  return Boolean(item && typeof item === "object" && "itemId" in item && "seq" in item && "checked" in item);
}

function focusedItemPrompts(item: ReviewItem, symptomActive = false): string[] {
  const shortName = item.rawName.length > 14 ? `${item.rawName.slice(0, 14)}…` : item.rawName;
  if (symptomActive || item.safetyGuardTriggered || item.isSafetyRelated) {
    return [
      `「#${item.seq} ${shortName}」该怎么让技师出示检测证据？`,
      `「#${item.seq}」报价 ${formatMoney(item.price)} 合理吗？`,
      `顾问催着立刻换「#${item.seq}」怎么稳妥回应？`,
    ];
  }
  return [
    `「#${item.seq} ${shortName}」结合车况有必要做吗？`,
    `顾问说不做「#${item.seq}」会出问题/脱保怎么回？`,
    `「#${item.seq}」报价 ${formatMoney(item.price)} 怎么议价？`,
  ];
}

export function buildBoundedAuditContext(
  summary: AuditReviewSummary | TeleprompterSummary | undefined,
  auditMeta: CopilotAuditMeta | undefined,
  focusedItem: ReviewItem | null | undefined,
) {
  if (!summary) return undefined;
  const allRows = summary.items.map((item, idx) => {
    if (isReviewItem(item)) {
      return {
        itemId: item.itemId,
        seq: item.seq,
        rawName: item.rawName.slice(0, 120),
        price: item.price,
        verdict: item.verdict,
        checked: item.checked,
        safetyGuardTriggered: item.safetyGuardTriggered,
        isSafetyRelated: item.isSafetyRelated,
        fairPriceMin: item.fairPriceMin,
        fairPriceMax: item.fairPriceMax,
        plainReason: focusedItem?.itemId === item.itemId ? item.plainReason.slice(0, 240) : undefined,
      };
    }
    return {
      itemId: `row-${idx + 1}`,
      seq: idx + 1,
      rawName: item.rawName.slice(0, 120),
      price: item.price,
      verdict: item.verdict,
      checked: (summary.checked as readonly TeleprompterItem[]).includes(item),
      safetyGuardTriggered: item.safetyGuardTriggered,
      isSafetyRelated: item.isSafetyRelated,
      fairPriceMin: 0,
      fairPriceMax: 0,
      plainReason: undefined,
    };
  });

  // Bound to <= 50 rows while strictly retaining focused item, all safety rows, and priority rows.
  let selected = allRows;
  if (allRows.length > MAX_CHAT_CONTEXT_ITEMS) {
    const picked = new Set<string>();
    const add = (row: (typeof allRows)[number]) => {
      if (picked.size < MAX_CHAT_CONTEXT_ITEMS) picked.add(row.itemId);
    };
    const focused = focusedItem ? allRows.find(row => row.itemId === focusedItem.itemId) : undefined;
    if (focused) add(focused);
    for (const row of allRows) {
      if (row.safetyGuardTriggered || row.isSafetyRelated) add(row);
    }
    for (const row of allRows) {
      if (row.checked || row.verdict !== "standard_keep") add(row);
    }
    for (const row of allRows) add(row);
    selected = allRows.filter(row => picked.has(row.itemId));
  }

  return {
    vehicleModelHint: auditMeta?.model?.slice(0, 120),
    mileageKm: auditMeta?.mileageKm,
    vehicleAgeYears: auditMeta?.vehicleAgeYears,
    vehicleTier: auditMeta?.vehicleTier,
    maintenanceStage: auditMeta?.maintenanceStage,
    symptomActive: summary.symptomActive,
    extractedTotal: summary.extractedTotal,
    printedTotal: summary.printedTotal ?? null,
    sumMismatch: Boolean(summary.sumMismatch),
    storePay: summary.storePay,
    storeSavings: summary.storeSavings,
    items: selected,
    focusedItemId: focusedItem && selected.some(row => row.itemId === focusedItem.itemId) ? focusedItem.itemId : undefined,
  };
}

export function CopilotChatSheet({
  summary, rebuttalCards, auditMeta, focusedItem, onClearFocusedItem,
  demoPasscode, onDemoPasscodeChange, onChatUsage, chatEndpoint, ...sheet
}: SheetProps & CopilotChatProps) {
  return <SheetFrame {...sheet} title={summary ? "现场沟通副驾" : "现场沟通话术"}>
    {sheet.open && <Conversation
      summary={summary}
      rebuttalCards={rebuttalCards}
      auditMeta={auditMeta}
      focusedItem={focusedItem}
      onClearFocusedItem={onClearFocusedItem}
      demoPasscode={demoPasscode}
      onDemoPasscodeChange={onDemoPasscodeChange}
      onChatUsage={onChatUsage}
      chatEndpoint={chatEndpoint}
    />}
  </SheetFrame>;
}

function Conversation({
  summary, rebuttalCards, auditMeta, focusedItem, onClearFocusedItem,
  demoPasscode = "", onDemoPasscodeChange, onChatUsage, chatEndpoint = "/api/audit/chat",
}: CopilotChatProps) {
  const [tone, setTone] = useState<typeof tones[number][0]>("gentle");
  const [category, setCategory] = useState<typeof categories[number][0]>("all");
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [draft, setDraft] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [passcodePrompt, setPasscodePrompt] = useState(false);
  const [localPasscode, setLocalPasscode] = useState(demoPasscode);
  const [failedRetry, setFailedRetry] = useState<{ turnId: number; prompt: string } | null>(null);
  const thread = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeTurnRef = useRef<number | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    setLocalPasscode(demoPasscode);
  }, [demoPasscode]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const chatDisclosedSymptom = useMemo(
    () => entries.some(entry => entry.source === "ai" && entry.role === "user" && hasChatDisclosedSymptom(entry.text)),
    [entries],
  );
  // Propagate chat-disclosed symptoms into local scripts/presets without mutating report checkboxes.
  const effectiveSummary = useMemo(() => {
    if (!summary || !chatDisclosedSymptom || summary.symptomActive) return summary;
    return {
      ...summary,
      symptomActive: true,
      storeSavings: 0,
      storePay: summary.extractedTotal,
    };
  }, [summary, chatDisclosedSymptom]);

  const opening = effectiveSummary ? buildTeleprompterScript(effectiveSummary, tone)
    : chatDisclosedSymptom
      ? "已识别到您描述的异常症状，以下快捷参考已自动切为「索证核实」口径：请先向技师索取故障码截图或实测检测数据，查清根因前不建议直接删减安全/排查项。"
      : "进店前随时提问：可直接输入顾问原话或保养疑问，也可点选下方常见场景获取带依据的回应参考。";
  const cards = effectiveSummary ? buildDynamicRebuttals(effectiveSummary, rebuttalCards)
    : chatDisclosedSymptom ? PREVISIT_SYMPTOM_CARDS
      : STANDALONE_REBUTTALS.filter(card => category === "all" || card.cat === category);
  const aiTurnsUsed = entries.filter(entry => entry.source === "ai" && entry.role === "user" && !entry.failed).length;
  const reachedTurnLimit = aiTurnsUsed >= MAX_CHAT_TURNS;
  const focusedPrompts = focusedItem ? focusedItemPrompts(focusedItem, Boolean(effectiveSummary?.symptomActive)) : [];
  const focusedBadge = focusedItem ? resolveAuditBadge(focusedItem) : null;

  useEffect(() => {
    const log = thread.current;
    if (!log || !entries.length) return;
    const scrollToBottom = () => {
      log.scrollTo({
        top: log.scrollHeight,
        behavior: streaming || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? "auto" : "smooth",
      });
    };
    scrollToBottom();
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(scrollToBottom) : 0;
    return () => {
      if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
    };
  }, [entries, streaming]);

  function stopStreaming() {
    abortRef.current?.abort();
    abortRef.current = null;
    const stoppedTurnId = activeTurnRef.current;
    activeTurnRef.current = null;
    setStreaming(false);
    if (stoppedTurnId !== null) {
      setEntries(previous => previous.map(entry => {
        if (entry.turnId !== stoppedTurnId) return entry;
        if (entry.role === "user") return { ...entry, failed: true };
        return {
          ...entry,
          streaming: false,
          validated: false,
          error: true,
          failed: true,
          text: "已停止生成，未完成合规校验的内容不会保留，可重新提问。",
        };
      }));
    }
  }

  function clearConversation() {
    abortRef.current?.abort();
    abortRef.current = null;
    activeTurnRef.current = null;
    setStreaming(false);
    setEntries([]);
    setPasscodePrompt(false);
    setFailedRetry(null);
  }

  function appendPresetCard(card: RebuttalCard) {
    if (streaming) return;
    const turnId = ++seqRef.current;
    setEntries(previous => [
      ...previous,
      {
        id: `u-${turnId}`, turnId, role: "user", text: `顾问说：${card.advisorClaim}`,
        validated: true, source: "preset", presetClaim: card.advisorClaim, presetReply: card.userReply,
      },
      {
        id: `a-${turnId}`, turnId, role: "assistant", text: card.userReply,
        basis: card.legalOrTechBasis, validated: true, source: "preset",
        presetClaim: card.advisorClaim, presetReply: card.userReply,
      },
    ]);
  }

  async function sendQuestion(
    rawText: string,
    options?: { overridePasscode?: string; replaceTurnId?: number; clearDraft?: boolean },
  ) {
    const text = rawText.trim();
    if (!text || streaming) return;
    const effectiveEntries = options?.replaceTurnId === undefined
      ? entries
      : entries.filter(entry => entry.turnId !== options.replaceTurnId);
    const activeAiTurns = effectiveEntries.filter(
      entry => entry.source === "ai" && entry.role === "user" && !entry.failed,
    ).length;
    if (activeAiTurns >= MAX_CHAT_TURNS || text.length > MAX_CHAT_MESSAGE_LENGTH) return;

    const historyForApi = effectiveEntries
      .filter(entry => entry.source === "ai" && !entry.error && !entry.failed && entry.validated && entry.text.trim())
      .map(entry => ({ role: entry.role, content: entry.text }))
      .slice(-(MAX_CHAT_TURNS * 2 - 2));
    // Carry the latest viewed preset card separately (bounded to schema limits) so follow-ups keep safety context without evicting AI turns.
    const latestPresetEntry = [...effectiveEntries].reverse().find(entry => entry.source === "preset" && entry.presetClaim);
    const activePreset = latestPresetEntry?.presetClaim
      ? {
        advisorClaim: latestPresetEntry.presetClaim.trim().slice(0, 200),
        ...(latestPresetEntry.presetReply ? { userReply: latestPresetEntry.presetReply.trim().slice(0, 600) } : {}),
      }
      : undefined;
    const turnId = ++seqRef.current;
    const userId = `ai-u-${turnId}`;
    const assistantId = `ai-a-${turnId}`;
    activeTurnRef.current = turnId;
    if (options?.clearDraft) setDraft("");
    setPasscodePrompt(false);
    setFailedRetry(null);
    setEntries([
      ...effectiveEntries,
      { id: userId, turnId, role: "user", text, validated: true, source: "ai" },
      { id: assistantId, turnId, role: "assistant", text: "", streaming: true, validated: false, source: "ai" },
    ]);
    setStreaming(true);

    const controller = new AbortController();
    abortRef.current = controller;
    const effectivePasscode = (options?.overridePasscode ?? localPasscode).trim();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    };
    if (effectivePasscode) headers["x-demo-passcode"] = encodeURIComponent(effectivePasscode);

    const failTurn = (message: string) => {
      setEntries(previous => previous.map(entry => {
        if (entry.turnId !== turnId) return entry;
        if (entry.role === "user") return { ...entry, failed: true };
        return { ...entry, text: message, streaming: false, validated: false, error: true, failed: true };
      }));
    };

    const effectiveSymptomDisclosed =
      effectiveEntries.some(entry => entry.source === "ai" && entry.role === "user" && hasChatDisclosedSymptom(entry.text)) ||
      hasChatDisclosedSymptom(text);
    const requestSummary = summary && effectiveSymptomDisclosed && !summary.symptomActive
      ? { ...summary, symptomActive: true, storeSavings: 0, storePay: summary.extractedTotal }
      : summary;

    try {
      const response = await fetch(chatEndpoint, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          messages: [...historyForApi, { role: "user", content: text }],
          auditContext: buildBoundedAuditContext(requestSummary, auditMeta, focusedItem),
          ...(activePreset ? { activePreset } : {}),
          ...(effectiveSymptomDisclosed ? { symptomDisclosed: true } : {}),
        }),
      });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        const err = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        const needPasscode = response.status === 401 && err?.code === "PASSCODE_REQUIRED";
        if (needPasscode) {
          setPasscodePrompt(true);
          setFailedRetry({ turnId, prompt: text });
        }
        const fallbackMsg = typeof err?.message === "string" && err.message
          ? err.message
          : response.status === 429
            ? "提问过于频繁，请稍后再试。"
            : response.status === 503
              ? "当前未配置实时对话模型，您仍可使用上方开场话术与快捷沟通场景。"
              : "副驾暂时繁忙，请稍后重试，或点选上方快捷场景查看参考话术。";
        failTurn(fallbackMsg);
        return;
      }

      let gotDone = false;
      for await (const event of readCopilotChatStream(response, controller.signal)) {
        if (controller.signal.aborted) return;
        if (event.type === "delta") {
          setEntries(previous => previous.map(entry =>
            entry.id === assistantId ? { ...entry, text: entry.text + event.text } : entry,
          ));
        } else if (event.type === "done") {
          gotDone = true;
          setEntries(previous => previous.map(entry =>
            entry.id === assistantId
              ? { ...entry, text: event.text, streaming: false, validated: true, error: false, failed: false }
              : entry,
          ));
          if (event.usage) onChatUsage?.(event.usage);
        } else if (event.type === "error") {
          gotDone = true;
          if (event.usage && (event.usage.inputTokens > 0 || event.usage.outputTokens > 0 || event.usage.estimatedCostRmb > 0)) {
            onChatUsage?.(event.usage);
          }
          failTurn(event.message || "副驾暂时繁忙，请稍后重试。");
        }
      }
      if (!gotDone && !controller.signal.aborted) {
        failTurn("连接已中断，未完成合规校验，请重试。");
      }
    } catch {
      if (!controller.signal.aborted) {
        failTurn("网络异常，请重试或点选上方快捷场景查看参考话术。");
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        if (activeTurnRef.current === turnId) activeTurnRef.current = null;
        setStreaming(false);
      }
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void sendQuestion(draft, { clearDraft: true });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void sendQuestion(draft, { clearDraft: true });
    }
  }

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "28px";
    if (draft) {
      const next = Math.min(84, Math.max(28, el.scrollHeight));
      el.style.height = `${next}px`;
      el.style.overflowY = el.scrollHeight > 84 ? "auto" : "hidden";
    } else {
      el.style.overflowY = "hidden";
    }
  }, [draft]);

  const placeholder = reachedTurnLimit
    ? `已达 ${MAX_CHAT_TURNS} 轮上限，请先清空追问`
    : focusedItem
      ? `追问 #${focusedItem.seq} ${focusedItem.rawName.slice(0, 8)}…`
      : summary
        ? "输入顾问原话或追问项目…"
        : "输入顾问原话或维保疑问…";

  return <div className="qr-chat-shell">
    {effectiveSummary ? <div className="mb-2 space-y-1.5 shrink-0">
      <div role="status" className="qr-chat-status tabular">{teleprompterStatus(effectiveSummary)}</div>
      <div className="qr-filter !mb-0 justify-between">
        <span className="text-[11px] text-[var(--ink-3)]">开场话术语气</span>
        <div role="group" aria-label="话术语气" className="flex gap-1.5">
          {tones.map(([key, label]) => <button key={key} type="button" className="icon-pill-btn"
            aria-pressed={tone === key} onClick={() => setTone(key)}>{label}</button>)}
        </div>
      </div>
      {focusedItem && focusedBadge && <div className="qr-chat-focus-bar" role="status">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] font-semibold text-[var(--brand)] shrink-0">聚焦追问</span>
            <VerdictBadge verdict={focusedItem.verdict} tone={focusedBadge.tone} label={focusedBadge.label} />
          </div>
          <p className="mt-0.5 truncate text-[12px] font-semibold text-[var(--ink-1)]">
            #{focusedItem.seq} {focusedItem.rawName} · <span className="tabular">{formatMoney(focusedItem.price)}</span>
          </p>
        </div>
        {onClearFocusedItem && <button type="button" className="icon-pill-btn shrink-0" aria-label="取消聚焦该项目" onClick={onClearFocusedItem}>
          <X size={11} aria-hidden="true" />
        </button>}
      </div>}
    </div> : chatDisclosedSymptom ? <div role="status" className="qr-chat-status mb-2 shrink-0">
      异常症状索证模式 · 已切换仅核实话术
    </div> : <div className="qr-filter shrink-0" role="group" aria-label="反击库分类">
      {categories.map(([key, label]) => <button key={key} type="button" className="icon-pill-btn"
        aria-pressed={category === key} onClick={() => setCategory(key)}>{label}</button>)}
    </div>}

    <div className="qr-chat-thread" role="log" aria-label="沟通记录" aria-live="polite">
      {(summary || entries.length === 0) && <div key={opening} className="qr-chat-bubble qr-chat-opening">
        <p tabIndex={summary ? 0 : undefined}>{opening}</p>
        {summary && <CopyButton value={opening} />}
      </div>}
      {entries.length > 0 && <div className="qr-chat-replies" ref={thread} tabIndex={0}>
        {entries.map(entry => entry.role === "user"
          ? <div key={entry.id} className="qr-chat-bubble qr-chat-claim">{entry.text}</div>
          : <div key={entry.id} className={`qr-chat-bubble ${entry.error ? "qr-chat-error" : ""}`}>
              <p className="whitespace-pre-wrap">
                {entry.text || (entry.streaming ? "副驾思考中…" : "")}
                {entry.streaming && <span className="qr-chat-cursor" aria-hidden="true" />}
              </p>
              {entry.basis && <p className="mt-1 text-[11px] text-[var(--ink-3)]">依据：{entry.basis}</p>}
              {!entry.streaming && !entry.error && entry.validated && entry.text.trim() && <CopyButton value={entry.text} />}
            </div>,
        )}
      </div>}
    </div>

    <div className="qr-chat-dock shrink-0">
      <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--ink-3)]">
        <h3>{focusedPrompts.length ? "针对该项目快速追问" : "常见沟通场景"}</h3>
        <div className="flex items-center gap-2.5">
          {aiTurnsUsed > 0 && <span className="tabular">{aiTurnsUsed}/{MAX_CHAT_TURNS} 轮</span>}
          {entries.length > 0 && <button type="button" className="underline" onClick={clearConversation}>清空追问</button>}
        </div>
      </div>

      {focusedPrompts.length > 0 && <div className="qr-chat-chips qr-chat-focus-chips mb-1.5">
        {focusedPrompts.map(prompt => <button type="button" key={prompt} disabled={streaming || reachedTurnLimit}
          onClick={() => void sendQuestion(prompt)}>{prompt}</button>)}
      </div>}

      <div className="qr-chat-chips">
        {cards.map(card => <button type="button" key={card.advisorClaim} disabled={streaming}
          onClick={() => appendPresetCard(card)}>{card.advisorClaim}</button>)}
      </div>

      {passcodePrompt && <div className="qr-chat-passcode">
        <input
          type="password"
          autoComplete="off"
          className="qr-input !h-8 !min-h-8 !text-xs flex-1"
          placeholder="输入简历所附体验口令以启用 AI 对话"
          aria-label="输入体验口令"
          value={localPasscode}
          onChange={event => {
            setLocalPasscode(event.target.value);
            onDemoPasscodeChange?.(event.target.value);
          }}
        />
        <button
          type="button"
          className="icon-pill-btn shrink-0"
          disabled={!localPasscode.trim() || streaming}
          onClick={() => {
            onDemoPasscodeChange?.(localPasscode);
            if (failedRetry) {
              void sendQuestion(failedRetry.prompt, {
                overridePasscode: localPasscode,
                replaceTurnId: failedRetry.turnId,
              });
            } else {
              setPasscodePrompt(false);
            }
          }}
        >
          验证并发送
        </button>
      </div>}

      <form className="qr-chat-composer" onSubmit={handleSubmit}>
        <textarea
          ref={inputRef}
          rows={1}
          maxLength={MAX_CHAT_MESSAGE_LENGTH}
          className="qr-chat-input"
          aria-label="输入追问或顾问原话"
          placeholder={placeholder}
          disabled={reachedTurnLimit}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        {streaming ? (
          <button type="button" className="qr-chat-send qr-chat-stop" aria-label="停止生成" onClick={stopStreaming}>
            <Square size={13} aria-hidden="true" />
          </button>
        ) : (
          <button type="submit" className="qr-chat-send" aria-label="发送"
            disabled={!draft.trim() || reachedTurnLimit}>
            <ArrowUp size={15} strokeWidth={2.4} aria-hidden="true" />
          </button>
        )}
      </form>
      <div className="mt-1 flex items-center justify-between text-[10.5px] text-[var(--ink-3)]">
        <span>AI 实时副驾 · 严守安全熔断与白名单法条，不自动改动勾选状态</span>
        {draft.length >= 400 && <span className="tabular shrink-0">{draft.length}/{MAX_CHAT_MESSAGE_LENGTH}</span>}
      </div>
    </div>
  </div>;
}
