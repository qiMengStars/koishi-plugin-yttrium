import type { YttriumRepository } from '../db/repository'
import type { LlmClient } from '../llm/client'
import type {
  EnrichedMessage,
  FollowupConfig,
  InteractionDeliveryRecord,
  IridiumServiceApi,
} from '../types'
import {
  formatMessageSemantics,
  sanitizeDisplayName,
  stripThinkBlocks,
  truncateGraphemes,
} from '../utils/sanitize'
import { formatTimeHm } from './preprocess'

export interface FollowupTriggerCheck {
  isDirect: boolean
  quoteMsgId?: string
  targetGuildId?: string
  mentionedBot: boolean
  question: string
}

export interface FollowupAnswer {
  answer: string
  citedSeqs: number[]
  sourceGuildId: string
}

const FOLLOWUP_SYSTEM_PROMPT = `你是群聊记录追问助手。请严格基于提供的历史群聊上下文和上一轮摘要回答用户追问。
要求：
1. 只依据给定证据作答，引用关键原话时注明 [YYYY-MM-DD HH:mm · 发言人]；
2. 若上下文中没有相关内容，必须如实说明“当前上下文中未找到相关记录”，禁止编造；
3. 回答简洁清晰，直接切入重点。`

function formatContextLine(msg: EnrichedMessage, tzOffsetMinutes: number): string {
  const d = new Date(msg.timestamp + tzOffsetMinutes * 60_000)
  const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  const hm = formatTimeHm(msg.timestamp, tzOffsetMinutes)
  const who = sanitizeDisplayName(msg.senderSnapshot?.card, msg.senderSnapshot?.nickname, msg.user_id, 14)
  return `[#${msg.seq} ${dateStr} ${hm} · ${who}] ${truncateGraphemes(formatMessageSemantics(msg), 220)}`
}

export interface FollowupServiceDeps {
  iridium: IridiumServiceApi
  repo: YttriumRepository
  llm: LlmClient
  config: FollowupConfig
  tzOffsetMinutes?: number
}

export class FollowupService {
  constructor(private readonly deps: FollowupServiceDeps) {}

  findTriggerDelivery(params: FollowupTriggerCheck): InteractionDeliveryRecord | null {
    if (!this.deps.config.enabled) return null
    if (!params.quoteMsgId || !params.question.trim()) return null

    // Anti-false-trigger guard: in group chats, quoting a report/search reply requires @bot
    if (!params.isDirect && this.deps.config.requireAtInGroup && !params.mentionedBot) {
      return null
    }

    return this.deps.repo.findDeliveryBySentMsgId(
      params.quoteMsgId,
      params.isDirect ? undefined : params.targetGuildId,
    )
  }

  async answerFollowup(params: {
    delivery: InteractionDeliveryRecord
    question: string
    signal?: AbortSignal
  }): Promise<FollowupAnswer> {
    const { iridium, repo, llm, config } = this.deps
    const tzOffset = this.deps.tzOffsetMinutes ?? 480
    const { delivery, question } = params
    const sourceGuildId = delivery.source_guild_id

    let priorSummary = ''
    const anchorSeqs: number[] = []

    if (delivery.kind === 'report') {
      const vm = repo.getReportViewModel(delivery.ref_id)
      if (vm) {
        priorSummary = [
          `【日报标题】${vm.title}`,
          `【总览】${vm.overview}`,
          ...vm.topics.map(
            (t) => `话题${t.index}：${t.title}\n摘要：${t.summary}\n锚点：${t.anchors.join(',')}`,
          ),
        ].join('\n\n')
        for (const t of vm.topics) {
          for (const seq of t.anchors.slice(0, 3)) {
            if (!anchorSeqs.includes(seq)) anchorSeqs.push(seq)
          }
        }
      }
    } else {
      try {
        const ctxData = JSON.parse(delivery.context_json) as {
          question?: string
          answer?: string
          citedSeqs?: number[]
        }
        priorSummary = [
          ctxData.question ? `【上一轮问题】${ctxData.question}` : '',
          ctxData.answer ? `【上一轮回答】${ctxData.answer}` : '',
        ]
          .filter(Boolean)
          .join('\n')
        for (const seq of ctxData.citedSeqs ?? []) {
          if (typeof seq === 'number' && !anchorSeqs.includes(seq)) anchorSeqs.push(seq)
        }
      } catch {
        // Ignore malformed saved context
      }
    }

    const msgMap = new Map<number, EnrichedMessage>()
    const maxMsgs = Math.max(10, config.maxContextMessages)
    for (const seq of anchorSeqs.slice(0, 6)) {
      if (msgMap.size >= maxMsgs) break
      const windowMsgs = iridium.getContextWindow({ seq }, 5, 5, {
        expand: { senderSnapshot: true, reply: true, reactions: true, media: true },
      })
      for (const m of windowMsgs) {
        if (m.guild_id !== sourceGuildId) continue
        if (!msgMap.has(m.seq)) msgMap.set(m.seq, m)
        if (msgMap.size >= maxMsgs) break
      }
    }

    const ordered = [...msgMap.values()].sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq)
    const contextBlock = ordered.map((m) => formatContextLine(m, tzOffset)).join('\n')

    const userPrompt = [
      priorSummary || '（无上一轮摘要）',
      '',
      '【原始群聊上下文】',
      contextBlock || '（未找到关联原始消息）',
      '',
      `【用户追问】${question.trim()}`,
    ].join('\n')

    const res = await llm.chatCompletion({
      role: 'search',
      messages: [
        { role: 'system', content: FOLLOWUP_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
      signal: params.signal,
    })

    return {
      answer: stripThinkBlocks(res.content) || '当前上下文中未找到相关记录。',
      citedSeqs: ordered.map((m) => m.seq),
      sourceGuildId,
    }
  }
}
