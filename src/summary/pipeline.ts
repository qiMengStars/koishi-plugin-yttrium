import crypto from 'node:crypto'
import type { LlmClient } from '../llm/client'
import type { YttriumRepository } from '../db/repository'
import type {
  EnrichedMessage,
  IridiumServiceApi,
  ReportLinkItem,
  ReportMediaItem,
  ReportMiscItem,
  ReportQuoteGroup,
  ReportQuoteLine,
  ReportTopicModel,
  ReportType,
  ReportViewModel,
  SummaryConfig,
  TokenUsage,
} from '../types'
import { raceWithSignal } from '../utils/runtime'
import {
  formatMessageSemantics,
  normalizeSearchText,
  sanitizeDisplayName,
  sanitizeHttpUrl,
  stripInvisibleAndControl,
} from '../utils/sanitize'
import {
  formatDateLabel,
  preprocessMessages,
  totalReactionCount,
} from './preprocess'

export interface GenerateSummaryInput {
  guildId: string
  from: number
  to: number
  reportType?: ReportType
  createdBy?: string | null
  force?: boolean
  minMessagesOverride?: number
  signal?: AbortSignal
}

export type GenerateSummaryResult =
  | { skipped: true; reason: 'below_min_messages'; totalMessages: number }
  | {
      skipped: false
      viewModel: ReportViewModel
      usage: TokenUsage
      repaired: boolean
      visionAnalyzed: number
    }

interface RawLlmQuote {
  msgSeqs: number[]
  excerpt?: string
}

interface RawLlmTopic {
  title: string
  summary: string
  tags: string[]
  anchorSeqs: number[]
  quotes: RawLlmQuote[]
  linkIds: number[]
  featuredMediaIds: string[]
}

interface RawLlmMisc {
  kind: 'quote' | 'link' | 'note'
  text: string
  msgSeq?: number
  linkId?: number
}

interface RawLlmReport {
  title: string
  overview: string
  topics: RawLlmTopic[]
  misc: RawLlmMisc[]
}

const STATIC_SUMMARY_SYSTEM_PROMPT = `你是群聊洞察编辑「Yttrium（钇）」。请把给定的群聊记录整理为结构化 JSON 总结。

核心要求：
1. 话题内聚融合：按话题脉络（起因 → 关键观点/转折 → 结论/现状）重组并行交错的群聊。属于某个话题的金句/名场面、链接/资源与关键图片，必须归入该话题内部，不要机械拆成独立大板块。
2. 零成本语义 Tag 回补：每个话题必须输出 3–8 个规范化 tags（将群内黑话、代称、缩写翻译为标准检索词）。
3. 元数据引用规则：
   - 金句仅输出 msgSeqs（单条或 2–4 条对白消息编号，即每行开头的 #数字）以及可选短摘录 excerpt；禁止编造不存在的消息编号。
   - 链接仅引用给定【链接清单】中的 id（linkIds），不要凭空编造 URL。
   - 图片仅引用消息行内出现的 [图id:xxxxxxxx] 前缀（featuredMediaIds），每个热点话题最多选 2 张。
4. 只输出合法 JSON 对象，字段如下：
{
  "title": "简明日期/主题标题",
  "overview": "2–3 句精炼总览导语",
  "topics": [
    {
      "title": "规范化话题标题",
      "summary": "3–6 行清晰脉络摘要",
      "tags": ["关键词1", "同义词2", "黑话对应标准词3"],
      "anchorSeqs": [101, 108],
      "quotes": [{ "msgSeqs": [102, 103], "excerpt": "可选短摘录" }],
      "linkIds": [1],
      "featuredMediaIds": ["ab12cd34"]
    }
  ],
  "misc": [
    { "kind": "quote" | "link" | "note", "text": "无法归入具体话题的零散高价值内容", "msgSeq": 200, "linkId": 2 }
  ]
}`

const STATIC_CHUNK_SYSTEM_PROMPT = `你是群聊分段提炼助手。请从当前这一段群聊记录中提取所有值得保留的话题、金句消息编号、链接 id、关键图前缀与语义 tags。
不要丢弃有价值的短结论或高反应名场面。仅输出合法 JSON：
{
  "title": "分段标题",
  "overview": "分段简述",
  "topics": [
    {
      "title": "话题标题",
      "summary": "简洁脉络摘要",
      "tags": ["关键词1", "同义词2"],
      "anchorSeqs": [101, 108],
      "quotes": [{ "msgSeqs": [102], "excerpt": "可选短摘录" }],
      "linkIds": [],
      "featuredMediaIds": []
    }
  ],
  "misc": []
}`

function asIntArray(value: unknown, maxLen: number): number[] {
  if (!Array.isArray(value)) return []
  const out: number[] = []
  for (const item of value) {
    const n = typeof item === 'number' ? Math.trunc(item) : Number.parseInt(String(item).replace(/^#/, ''), 10)
    if (Number.isFinite(n) && n > 0 && !out.includes(n)) {
      out.push(n)
      if (out.length >= maxLen) break
    }
  }
  return out
}

function asStringArray(value: unknown, maxLen: number): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const cleaned = stripInvisibleAndControl(item)
    if (cleaned && !out.includes(cleaned)) {
      out.push(cleaned)
      if (out.length >= maxLen) break
    }
  }
  return out
}

function validateLlmReport(raw: unknown): RawLlmReport {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Root must be a JSON object')
  }
  const obj = raw as Record<string, unknown>
  const overview = typeof obj.overview === 'string' ? stripInvisibleAndControl(obj.overview) : ''
  const title = typeof obj.title === 'string' ? stripInvisibleAndControl(obj.title) : ''

  if (!Array.isArray(obj.topics)) {
    throw new Error('Field "topics" must be an array')
  }

  const topics: RawLlmTopic[] = obj.topics.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`topics[${idx}] must be an object`)
    }
    const t = item as Record<string, unknown>
    const tTitle = typeof t.title === 'string' ? stripInvisibleAndControl(t.title) : ''
    const tSummary = typeof t.summary === 'string' ? stripInvisibleAndControl(t.summary) : ''
    if (!tTitle || !tSummary) {
      throw new Error(`topics[${idx}] requires non-empty "title" and "summary"`)
    }

    const quotes: RawLlmQuote[] = Array.isArray(t.quotes)
      ? t.quotes
          .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === 'object'))
          .map((q) => ({
            msgSeqs: asIntArray(q.msgSeqs ?? q.msg_seqs, 4),
            excerpt: typeof q.excerpt === 'string' ? stripInvisibleAndControl(q.excerpt) : undefined,
          }))
          .filter((q) => q.msgSeqs.length > 0 || (q.excerpt && q.excerpt.length > 0))
      : []

    return {
      title: tTitle,
      summary: tSummary,
      tags: asStringArray(t.tags ?? t.aliases, 10),
      anchorSeqs: asIntArray(t.anchorSeqs ?? t.anchors ?? t.anchor_seqs, 20),
      quotes: quotes.slice(0, 4),
      linkIds: asIntArray(t.linkIds ?? t.link_ids, 10),
      featuredMediaIds: asStringArray(t.featuredMediaIds ?? t.featured_media_ids, 4).map((s) =>
        s.toLowerCase(),
      ),
    }
  })

  const misc: RawLlmMisc[] = Array.isArray(obj.misc)
    ? obj.misc
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
        .map((m) => {
          const kind: 'quote' | 'link' | 'note' =
            m.kind === 'quote' || m.kind === 'link' ? m.kind : 'note'
          const text = typeof m.text === 'string' ? stripInvisibleAndControl(m.text) : ''
          const msgSeqRaw = typeof m.msgSeq === 'number' ? m.msgSeq : undefined
          const linkIdRaw = typeof m.linkId === 'number' ? m.linkId : undefined
          return { kind, text, msgSeq: msgSeqRaw, linkId: linkIdRaw }
        })
        .filter((m) => m.text.length > 0)
        .slice(0, 8)
    : []

  return { title, overview, topics, misc }
}

function mergeUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const cached = (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0)
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(cached > 0 ? { cachedTokens: cached } : {}),
  }
}

function fuzzyFindMsgByExcerpt(excerpt: string, messages: EnrichedMessage[]): EnrichedMessage | null {
  const normExcerpt = normalizeSearchText(excerpt)
  if (!normExcerpt || normExcerpt.length < 2) return null

  let best: { msg: EnrichedMessage; score: number } | null = null
  for (const msg of messages) {
    const normBody = normalizeSearchText(formatMessageSemantics(msg))
    if (!normBody) continue

    let score = 0
    if (normBody.includes(normExcerpt)) {
      score = 100 + Math.min(20, normExcerpt.length)
    } else if (normExcerpt.length >= 4 && normBody.length >= 4 && normExcerpt.includes(normBody)) {
      score = 80
    } else {
      // Character bigram overlap fallback
      const targetBigrams = new Set<string>()
      for (let i = 0; i < normExcerpt.length - 1; i += 1) {
        targetBigrams.add(normExcerpt.slice(i, i + 2))
      }
      if (targetBigrams.size > 0) {
        let hit = 0
        for (const bg of targetBigrams) {
          if (normBody.includes(bg)) hit += 1
        }
        const ratio = hit / targetBigrams.size
        if (ratio >= 0.55) {
          score = Math.round(ratio * 70)
        }
      }
    }

    if (score > 0 && (!best || score > best.score)) {
      best = { msg, score }
    }
  }
  return best?.msg ?? null
}

function buildQuoteLine(msg: EnrichedMessage, nameMap: Map<string, string>): ReportQuoteLine {
  return {
    msgSeq: msg.seq,
    userId: msg.user_id,
    senderName:
      nameMap.get(msg.user_id) ??
      sanitizeDisplayName(msg.senderSnapshot?.card, msg.senderSnapshot?.nickname, msg.user_id),
    avatarSha256: msg.senderSnapshot?.avatar_sha256 ?? null,
    timestamp: msg.timestamp,
    text: formatMessageSemantics(msg),
    reactionCount: totalReactionCount(msg),
  }
}

export interface SummaryPipelineDeps {
  iridium: IridiumServiceApi
  repo: YttriumRepository
  llm: LlmClient
  config: SummaryConfig
}

export class SummaryPipeline {
  constructor(private readonly deps: SummaryPipelineDeps) {}

  async generate(input: GenerateSummaryInput): Promise<GenerateSummaryResult> {
    const { iridium, repo, llm, config } = this.deps
    const reportType = input.reportType ?? 'manual'

    // Stage 1: Fetch facts & stats from Iridium
    const stats = iridium.getGuildActivityStats(input.guildId, input.from, input.to, {
      tzOffsetMinutes: config.tzOffsetMinutes,
      topLimit: 8,
    })

    const minMessages = input.minMessagesOverride ?? config.minMessagesForSummary

    if (!input.force && stats.totalMessages < minMessages) {
      return {
        skipped: true,
        reason: 'below_min_messages',
        totalMessages: stats.totalMessages,
      }
    }

    const messages = this.fetchAllMessages(input.guildId, input.from, input.to)
    if (!input.force && messages.length < minMessages) {
      return {
        skipped: true,
        reason: 'below_min_messages',
        totalMessages: messages.length,
      }
    }

    const links = iridium.queryLinks({
      guildIds: [input.guildId],
      from: input.from,
      to: input.to,
      order: 'asc',
      limit: 200,
    })
    const events = iridium.getGroupEvents({
      guildIds: [input.guildId],
      from: input.from,
      to: input.to,
      limit: 200,
    })
    // Replay essence_add / essence_remove chronologically using payload_json.msgId
    const essenceMsgIds = new Set<string>()
    const orderedEvents = [...events].sort((a, b) => a.timestamp - b.timestamp || a.id - b.id)
    for (const ev of orderedEvents) {
      if (ev.type === 'essence_add' || ev.type === 'essence_remove') {
        try {
          const payload = JSON.parse(ev.payload_json) as { msgId?: string | number }
          const mid = payload?.msgId !== undefined ? String(payload.msgId) : ''
          if (!mid) continue
          if (ev.type === 'essence_add') essenceMsgIds.add(mid)
          else essenceMsgIds.delete(mid)
        } catch {
          // Ignore malformed event payload
        }
      } else if (ev.type === 'essence' && ev.target_id) {
        essenceMsgIds.add(String(ev.target_id))
      }
    }

    const guildHistory = iridium.getGuildHistory(input.guildId)
    const guildName = guildHistory.names[0]?.name
      ? stripInvisibleAndControl(guildHistory.names[0].name) || input.guildId
      : input.guildId
    const guildAvatarSha256 = guildHistory.avatars[0]?.sha256 ?? null

    const slot = llm.resolveSlot('summary')

    // Initial candidate discovery for Stage 2 on-demand vision
    const initialPre = preprocessMessages(messages, {
      tzOffsetMinutes: config.tzOffsetMinutes,
      maxInputTokens: slot.maxInputTokens,
      silenceGapMinutes: config.silenceGapMinutes,
      chunkOverlapMessages: config.chunkOverlapMessages,
      maxOnDemandVisionPerReport: config.maxOnDemandVisionPerReport,
      essenceMsgIds,
    })

    // Stage 2: Smart on-demand vision with per-image & total budget guards
    const visionAnalyzed = await this.runOnDemandVision(
      messages,
      initialPre.visionCandidates.map((c) => c.sha256),
      input.signal,
    )

    // Re-format once vision summaries have been populated
    const pre =
      visionAnalyzed > 0
        ? preprocessMessages(messages, {
            tzOffsetMinutes: config.tzOffsetMinutes,
            maxInputTokens: slot.maxInputTokens,
            silenceGapMinutes: config.silenceGapMinutes,
            chunkOverlapMessages: config.chunkOverlapMessages,
            maxOnDemandVisionPerReport: config.maxOnDemandVisionPerReport,
            essenceMsgIds,
          })
        : initialPre

    const linksCatalog = links
      .map((l) => {
        const safeUrl = sanitizeHttpUrl(l.url)
        if (!safeUrl) return null
        const title = l.title ? stripInvisibleAndControl(l.title) : l.domain
        return `#${l.id} [${l.domain}] ${title} (msg #${l.msg_seq})`
      })
      .filter((s): s is string => Boolean(s))
      .join('\n')

    const dateLabel = formatDateLabel(input.from, input.to, config.tzOffsetMinutes)
    const metaHeader = [
      `群名：${guildName}（${input.guildId}）`,
      `时段：${dateLabel}`,
      `统计：${stats.totalMessages} 条消息 / ${stats.activeUsers} 位活跃群友`,
      `语气要求：${config.tonePrompt}`,
    ].join('\n')

    // Stage 3: Single-pass or multi-chunk synthesis with zero-cost semantic tag backfill
    let totalUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    let repaired = false
    let modelName = slot.model
    let llmReport: RawLlmReport

    if (pre.chunks.length <= 1) {
      const userPrompt = [
        metaHeader,
        '',
        '【聊天记录】',
        pre.chunks[0]?.text ?? '',
        ...(linksCatalog ? ['', '【链接清单】', linksCatalog] : []),
      ].join('\n')

      const res = await llm.chatJson<RawLlmReport>({
        role: 'summary',
        systemPrompt: STATIC_SUMMARY_SYSTEM_PROMPT,
        userPrompt,
        validate: validateLlmReport,
        signal: input.signal,
      })
      llmReport = res.data
      totalUsage = res.usage
      repaired = res.repaired
      modelName = res.model
    } else {
      const partials: RawLlmReport[] = []
      for (const chunk of pre.chunks) {
        const chunkPrompt = [
          metaHeader,
          `分段：第 ${chunk.index + 1}/${pre.chunks.length} 段`,
          '',
          '【本段聊天记录】',
          chunk.text,
          ...(linksCatalog ? ['', '【链接清单】', linksCatalog] : []),
        ].join('\n')
        const res = await llm.chatJson<RawLlmReport>({
          role: 'summary',
          systemPrompt: STATIC_CHUNK_SYSTEM_PROMPT,
          userPrompt: chunkPrompt,
          validate: validateLlmReport,
          signal: input.signal,
        })
        partials.push(res.data)
        totalUsage = mergeUsage(totalUsage, res.usage)
        repaired = repaired || res.repaired
        modelName = res.model
      }

      const mergePrompt = [
        metaHeader,
        '请将以下各分段提取的话题合并去重、按热度与重要性排序，产出完整日报 JSON。',
        '',
        JSON.stringify(partials),
        ...(linksCatalog ? ['', '【链接清单】', linksCatalog] : []),
      ].join('\n')

      const finalRes = await llm.chatJson<RawLlmReport>({
        role: 'summary',
        systemPrompt: STATIC_SUMMARY_SYSTEM_PROMPT,
        userPrompt: mergePrompt,
        validate: validateLlmReport,
        signal: input.signal,
      })
      llmReport = finalRes.data
      totalUsage = mergeUsage(totalUsage, finalRes.usage)
      repaired = repaired || finalRes.repaired
      modelName = finalRes.model
    }

    // Deterministic backfill from Iridium records
    const msgBySeq = new Map<number, EnrichedMessage>()
    const mediaByPrefix = new Map<string, ReportMediaItem>()
    for (const msg of messages) {
      msgBySeq.set(msg.seq, msg)
      for (const m of msg.media ?? []) {
        if (m.sha256 && m.asset?.kind === 'image' && m.asset.file_status === 'stored') {
          const prefix = m.sha256.slice(0, 8).toLowerCase()
          if (!mediaByPrefix.has(prefix)) {
            mediaByPrefix.set(prefix, {
              sha256: m.sha256,
              kind: m.asset.kind,
              mime: m.asset.mime,
              visionSummary: m.asset.vision_summary,
              msgSeq: msg.seq,
            })
          }
        }
      }
    }

    const linkById = new Map(links.map((l) => [l.id, l]))

    const topics: ReportTopicModel[] = llmReport.topics.map((t, idx) => {
      const validAnchors = t.anchorSeqs.filter((s) => msgBySeq.has(s))

      const quoteGroups: ReportQuoteGroup[] = []
      for (const q of t.quotes) {
        const lines: ReportQuoteLine[] = []
        for (const seq of q.msgSeqs) {
          const found = msgBySeq.get(seq)
          if (found) lines.push(buildQuoteLine(found, pre.nameMap))
        }
        // Realign via excerpt if model drifted a sequence ID
        if (lines.length === 0 && q.excerpt) {
          const realigned = fuzzyFindMsgByExcerpt(q.excerpt, messages)
          if (realigned) {
            lines.push(buildQuoteLine(realigned, pre.nameMap))
          }
        }
        if (lines.length > 0) {
          quoteGroups.push({ lines, excerpt: q.excerpt })
        }
      }

      const topicLinks: ReportLinkItem[] = []
      for (const lid of t.linkIds) {
        const rawLink = linkById.get(lid)
        if (!rawLink) continue
        const safeUrl = sanitizeHttpUrl(rawLink.url)
        if (!safeUrl) continue
        topicLinks.push({
          id: rawLink.id,
          msgSeq: rawLink.msg_seq,
          url: safeUrl,
          domain: rawLink.domain,
          title: rawLink.title ? stripInvisibleAndControl(rawLink.title) : null,
          desc: rawLink.desc ? stripInvisibleAndControl(rawLink.desc) : null,
          senderName:
            pre.nameMap.get(rawLink.user_id) ??
            sanitizeDisplayName(rawLink.sender_card, rawLink.sender_nickname, rawLink.user_id),
          timestamp: rawLink.timestamp,
        })
      }

      const topicMedia: ReportMediaItem[] = []
      for (const pref of t.featuredMediaIds) {
        const key = pref.slice(0, 8).toLowerCase()
        const media = mediaByPrefix.get(key)
        if (media && !topicMedia.some((m) => m.sha256 === media.sha256)) {
          topicMedia.push(media)
          if (topicMedia.length >= 2) break
        }
      }

      // Compute exact bounds & heat from verified anchors/quotes/links
      const allSeqs = new Set<number>(validAnchors)
      for (const g of quoteGroups) for (const l of g.lines) allSeqs.add(l.msgSeq)
      for (const l of topicLinks) allSeqs.add(l.msgSeq)
      for (const m of topicMedia) allSeqs.add(m.msgSeq)

      const anchoredMsgs = [...allSeqs]
        .map((s) => msgBySeq.get(s))
        .filter((m): m is EnrichedMessage => Boolean(m))

      let startTs = input.from
      let endTs = input.to
      let participantCount = 0
      let messageCount = anchoredMsgs.length
      if (anchoredMsgs.length > 0) {
        const sortedTs = anchoredMsgs.map((m) => m.timestamp).sort((a, b) => a - b)
        startTs = sortedTs[0]
        endTs = sortedTs[sortedTs.length - 1]
        // Count anchored messages + direct replies / tight +-5min neighborhood around each anchor
        // instead of sweeping unrelated messages across the full [minTs, maxTs] span
        const anchorMsgIds = new Set(anchoredMsgs.map((m) => m.msg_id))
        const nearbyMsgs = messages.filter(
          (m) =>
            allSeqs.has(m.seq) ||
            (m.reply_to_msg_id !== null && anchorMsgIds.has(m.reply_to_msg_id)) ||
            anchoredMsgs.some((a) => Math.abs(m.timestamp - a.timestamp) <= 5 * 60_000),
        )
        participantCount = new Set(nearbyMsgs.map((m) => m.user_id)).size
        messageCount = Math.max(anchoredMsgs.length, nearbyMsgs.length)
      }

      const reactionSum = anchoredMsgs.reduce((sum, m) => sum + totalReactionCount(m), 0)
      const heatScore = messageCount + participantCount * 2 + reactionSum * 3 + topicLinks.length * 2

      return {
        index: idx + 1,
        title: t.title,
        summary: t.summary,
        heatScore,
        participantCount,
        messageCount,
        startTs,
        endTs,
        tags: t.tags,
        anchors: [...allSeqs].sort((a, b) => a - b),
        quotes: quoteGroups.slice(0, 2),
        links: topicLinks.slice(0, 4),
        media: topicMedia,
      }
    })

    const misc: ReportMiscItem[] = []
    for (const item of llmReport.misc) {
      if (item.linkId !== undefined) {
        const rawLink = linkById.get(item.linkId)
        const safeUrl = rawLink ? sanitizeHttpUrl(rawLink.url) : null
        if (rawLink && safeUrl) {
          misc.push({
            kind: 'link',
            text: item.text,
            url: safeUrl,
            senderName: pre.nameMap.get(rawLink.user_id),
            msgSeq: rawLink.msg_seq,
            timestamp: rawLink.timestamp,
          })
          continue
        }
      }
      const msg = item.msgSeq !== undefined ? msgBySeq.get(item.msgSeq) : undefined
      misc.push({
        kind: item.kind,
        text: item.text,
        msgSeq: msg?.seq,
        senderName: msg ? pre.nameMap.get(msg.user_id) : undefined,
        timestamp: msg?.timestamp,
      })
    }

    const reportId = `rpt_${input.guildId}_${dateLabel.replace(/[^0-9]/g, '')}_${crypto.randomBytes(3).toString('hex')}`
    const viewModel: ReportViewModel = {
      id: reportId,
      guildId: input.guildId,
      guildName,
      guildAvatarSha256,
      reportType,
      periodFrom: input.from,
      periodTo: input.to,
      dateLabel,
      title: llmReport.title || `${guildName} · ${dateLabel}`,
      overview: llmReport.overview || `本时段共产生 ${stats.totalMessages} 条消息，由 ${stats.activeUsers} 位群友参与讨论。`,
      stats: {
        totalMessages: stats.totalMessages,
        activeUsers: stats.activeUsers,
        topicCount: topics.length,
        mediaCount: stats.mediaCount,
        linkCount: stats.linkCount,
        forwardCount: stats.forwardCount,
        fileCount: stats.fileCount,
        hourlyDistribution: stats.hourlyDistribution,
        topSpeakers: stats.topSpeakers.map((s) => ({
          userId: s.userId,
          name: pre.nameMap.get(s.userId) ?? sanitizeDisplayName(s.card, s.nickname, s.userId),
          count: s.count,
        })),
        eventCounts: stats.eventCounts,
      },
      topics,
      misc,
      model: modelName,
      tzOffsetMinutes: config.tzOffsetMinutes,
      createdAt: Date.now(),
      createdBy: input.createdBy ?? null,
    }

    repo.saveReport(viewModel, { tokenUsage: totalUsage })
    return {
      skipped: false,
      viewModel,
      usage: totalUsage,
      repaired,
      visionAnalyzed,
    }
  }

  private fetchAllMessages(guildId: string, from: number, to: number): EnrichedMessage[] {
    const pageSize = 500
    const all: EnrichedMessage[] = []
    let offset = 0
    while (true) {
      const page = this.deps.iridium.queryMessages({
        guildIds: [guildId],
        from,
        to,
        order: 'asc',
        limit: pageSize,
        offset,
        expand: {
          reply: true,
          media: true,
          reactions: true,
          senderSnapshot: true,
          forwardTree: true,
        },
      })
      all.push(...page)
      if (page.length < pageSize) break
      offset += page.length
    }
    return all
  }

  private async runOnDemandVision(
    messages: EnrichedMessage[],
    sha256s: string[],
    externalSignal?: AbortSignal,
  ): Promise<number> {
    if (sha256s.length === 0) return 0
    const { iridium, config } = this.deps
    const deadline = Date.now() + config.visionTotalBudgetMs
    let updated = 0

    for (const sha of sha256s) {
      if (externalSignal?.aborted || Date.now() >= deadline) break
      const remaining = Math.max(500, deadline - Date.now())
      const timeoutMs = Math.min(config.visionTimeoutMs, remaining)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const summary = await raceWithSignal(iridium.ensureVisionSummary(sha), controller.signal)
        if (summary && summary.trim().length > 0) {
          for (const msg of messages) {
            for (const m of msg.media ?? []) {
              if (m.sha256 === sha && m.asset) {
                m.asset.vision_summary = summary
                m.asset.vision_status = 'done'
              }
            }
          }
          updated += 1
        }
      } catch {
        // Vision failures must degrade gracefully without blocking report generation
      } finally {
        clearTimeout(timer)
      }
    }

    return updated
  }
}
