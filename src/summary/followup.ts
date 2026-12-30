import type { YttriumRepository } from '../db/repository'
import type { LlmClient } from '../llm/client'
import type { AgenticSearchService, AgentSearchResult, PinnedQuoteTarget } from '../search/agent'
import type {
  EnrichedMessage,
  FollowupConfig,
  InteractionDeliveryRecord,
  IridiumServiceApi,
  ReportViewModel,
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
  agentResult?: AgentSearchResult
  pinnedQuote?: PinnedQuoteTarget
}

const QUOTE_ONLY_INTENT_RE = /(?:原始消息引用|引用原消息|原话引用|定位原消息|引出来)/

function extractQueryTerms(question: string): { ascii: string[]; cjkBigrams: string[] } {
  const lower = question.toLowerCase()
  const ascii = [...new Set(lower.match(/[a-z0-9_]{2,}/g) ?? [])]
  const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []
  const cjkSet = new Set<string>()
  for (const run of cjkRuns) {
    if (run.length <= 4) cjkSet.add(run)
    for (let i = 0; i <= run.length - 2; i += 1) {
      cjkSet.add(run.slice(i, i + 2))
    }
  }
  return { ascii, cjkBigrams: [...cjkSet] }
}

export function selectRelevantReportAnchors(
  vm: ReportViewModel,
  question: string,
  maxAnchors = 6,
): number[] {
  const selected: number[] = []
  const addAnchor = (seq: number) => {
    if (Number.isSafeInteger(seq) && seq > 0 && !selected.includes(seq) && selected.length < maxAnchors) {
      selected.push(seq)
    }
  }

  // 1. Explicit #seq references in question take highest priority
  const seqRe = /#(\d+)/g
  let m: RegExpExecArray | null
  while ((m = seqRe.exec(question)) !== null) {
    addAnchor(Number(m[1]))
  }

  // 2. Explicit topic index references (e.g. "话题18", "第18个", "topic 18")
  const explicitTopicIndices = new Set<number>()
  const topicIdxRe = /(?:话题\s*(\d+)|第\s*(\d+)\s*(?:个|条|项)|topic\s*(\d+))/gi
  while ((m = topicIdxRe.exec(question)) !== null) {
    const idx = Number(m[1] || m[2] || m[3])
    if (Number.isSafeInteger(idx) && idx > 0) explicitTopicIndices.add(idx)
  }

  const { ascii, cjkBigrams } = extractQueryTerms(question)

  const scored = vm.topics.map((t) => {
    let score = 0
    if (explicitTopicIndices.has(t.index)) {
      score += 100
    }
    const titleLower = (t.title ?? '').toLowerCase()
    const tagsLower = (t.tags ?? []).join(' ').toLowerCase()
    const summaryLower = (t.summary ?? '').toLowerCase()
    const peopleLower = [
      ...(t.participants ?? []).map((p) => p.name),
      ...(t.quotes ?? []).flatMap((g) => g.lines.map((l) => `${l.senderName} ${l.text}`)),
    ]
      .join(' ')
      .toLowerCase()

    for (const term of ascii) {
      if (titleLower.includes(term)) score += 6
      if (tagsLower.includes(term)) score += 6
      if (peopleLower.includes(term)) score += 4
      if (summaryLower.includes(term)) score += 3
    }
    for (const bg of cjkBigrams) {
      if (titleLower.includes(bg)) score += 4
      if (tagsLower.includes(bg)) score += 4
      if (peopleLower.includes(bg)) score += 3
      if (summaryLower.includes(bg)) score += 2
    }
    return { topic: t, score }
  })

  const matched = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || a.topic.index - b.topic.index)
  const orderedTopics = matched.length > 0 ? matched.map((s) => s.topic) : vm.topics

  for (const t of orderedTopics) {
    if (selected.length >= maxAnchors) break
    for (const seq of t.anchors.slice(0, 3)) {
      addAnchor(seq)
    }
  }

  // Pad remaining slots with other topics if matched topics had fewer than maxAnchors anchors
  if (matched.length > 0 && selected.length < maxAnchors) {
    for (const t of vm.topics) {
      if (selected.length >= maxAnchors) break
      for (const seq of t.anchors.slice(0, 2)) {
        addAnchor(seq)
      }
    }
  }

  return selected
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
  agentSearch?: AgenticSearchService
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
            (t) =>
              `话题${t.index}：${t.title}\n摘要：${t.summary}${t.tags.length ? `\n标签：${t.tags.join('、')}` : ''}\n锚点：${t.anchors.join(',')}`,
          ),
        ].join('\n\n')
        anchorSeqs.push(...selectRelevantReportAnchors(vm, question, 6))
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
    const preferQuoteOnly = QUOTE_ONLY_INTENT_RE.test(question)

    if (this.deps.agentSearch) {
      const agentRes = await this.deps.agentSearch.search({
        guildId: sourceGuildId,
        question: question.trim(),
        tzOffsetMinutes: tzOffset,
        signal: params.signal,
        contextHint: {
          priorSummary,
          seedMessages: ordered,
          preferQuoteOnly,
        },
      })
      return {
        answer: agentRes.answer,
        citedSeqs: agentRes.citedSeqs,
        sourceGuildId,
        agentResult: agentRes,
        pinnedQuote: agentRes.pinnedQuote,
      }
    }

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
