"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import { STANDALONE_REBUTTALS } from "../../data/samples";
import {
  buildDynamicRebuttals, buildTeleprompterScript, teleprompterStatus, type RebuttalCard, type TeleprompterSummary,
} from "@/lib/audit-review";
import { CopyButton, SheetFrame, type SheetProps } from "./UtilitySheets";

const tones = [["gentle", "礼貌坚定"], ["firmLegal", "法规硬刚"]] as const;
const categories = [["all", "全部"], ["warranty", "脱保恐吓"], ["clean", "清洗套路"], ["parts", "配件油液"], ["ev", "新能源"]] as const;

interface ChatProps {
  summary?: TeleprompterSummary;
  rebuttalCards?: readonly RebuttalCard[];
}

export function CopilotChatSheet({ summary, rebuttalCards, ...sheet }: SheetProps & ChatProps) {
  return <SheetFrame {...sheet} title={summary ? "现场沟通副驾" : "4S 防宰反击库"}>
    {sheet.open && <Conversation summary={summary} rebuttalCards={rebuttalCards} />}
  </SheetFrame>;
}

function Conversation({ summary, rebuttalCards }: ChatProps) {
  const [tone, setTone] = useState<typeof tones[number][0]>("gentle");
  const [category, setCategory] = useState<typeof categories[number][0]>("all");
  const [replies, setReplies] = useState<RebuttalCard[]>([]);
  const thread = useRef<HTMLDivElement>(null);
  const opening = summary ? buildTeleprompterScript(summary, tone)
    : "进店前先心里有底：点下方顾问最常说的恐吓话术，立刻给你带法规依据的 1 句话反击。";
  const cards = summary ? buildDynamicRebuttals(summary, rebuttalCards)
    : STANDALONE_REBUTTALS.filter(card => category === "all" || card.cat === category);

  useEffect(() => {
    const log = thread.current;
    if (!log || !replies.length) return;
    log.scrollTo({
      top: log.scrollHeight, behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }, [replies]);

  return <>
    {summary ? <div className="mb-2.5 space-y-2">
      <div role="status" className="qr-chat-status tabular">{teleprompterStatus(summary)}</div>
      <div className="qr-filter !mb-0 justify-between">
        <span className="text-[11px] text-[var(--ink-3)]">选择开口语气</span>
        <div role="group" aria-label="话术语气" className="flex gap-1.5">
          {tones.map(([key, label]) => <button key={key} type="button" className="icon-pill-btn"
            aria-pressed={tone === key} onClick={() => setTone(key)}>{label}</button>)}
        </div>
      </div>
    </div> : <div className="qr-filter" role="group" aria-label="反击库分类">
      {categories.map(([key, label]) => <button key={key} type="button" className="icon-pill-btn"
        aria-pressed={category === key} onClick={() => setCategory(key)}>{label}</button>)}
    </div>}

    <div className="qr-chat-thread" role="log" aria-label="沟通记录">
      <div key={opening} className="qr-chat-bubble qr-chat-opening">
        <p tabIndex={summary ? 0 : undefined}>{opening}</p>
        {summary && <CopyButton value={opening} />}
      </div>
      {replies.length > 0 && <div className="qr-chat-replies" ref={thread} tabIndex={0}>
        {replies.map((card, index) => <Fragment key={index}>
          <div className="qr-chat-bubble qr-chat-claim">顾问说：{card.advisorClaim}</div>
          <div className="qr-chat-bubble">
            <p>{card.userReply}</p>
            <p className="mt-1 text-[11px] text-[var(--ink-3)]">依据：{card.legalOrTechBasis}</p>
            <CopyButton value={card.userReply} />
          </div>
        </Fragment>)}
      </div>}
    </div>

    <div className="mb-1.5 mt-3 flex items-center justify-between text-[11px] text-[var(--ink-3)]">
      <h3>顾问常见话术</h3>
      {replies.length > 0 && <button type="button" className="underline" onClick={() => setReplies([])}>清空追问</button>}
    </div>
    <div className="qr-chat-chips">
      {cards.map(card => <button type="button" key={card.advisorClaim}
        onClick={() => setReplies(previous => [...previous, card])}>{card.advisorClaim}</button>)}
    </div>
    <p className="mt-2 text-[11px] text-[var(--ink-3)]">点选上方顾问常见话术，即刻生成带依据的反击回复</p>
  </>;
}
