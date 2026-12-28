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
  TopicCategory,
  TopicParticipant,
  TopicTier,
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
  isReadableCardImage,
  preprocessMessages,
  resolveAtMentions,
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
  importance?: TopicTier
  category?: TopicCategory
  highlights: string[]
  tags: string[]
  anchorSeqs: number[]
  quotes: RawLlmQuote[]
  linkIds: number[]
  featuredMediaIds: string[]
}

interface RawLlmMisc {
  kind: 'quote' | 'link' | 'note'
  category?: string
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

const JUNK_LINK_DOMAINS = new Set([
  'qqbot.ugcimg.cn',
  'q.qlogo.cn',
  'thirdqq.qlogo.cn',
  'gxh.vip.qq.com',
  'multimedia.nt.qq.com.cn',
  'p.qpic.cn',
])

const GENERIC_LINK_TITLES = new Set([
  '哔哩哔哩',
  'bilibili',
  '知乎',
  '小红书',
  '抖音',
  '微博',
  'qq音乐',
  '网易云音乐',
  '微信',
  '公众号',
  '分享',
  '链接',
])

const VALID_CATEGORIES = new Set<TopicCategory>(['tech', 'game', 'life', 'fun', 'mood', 'other'])
const VALID_TIERS = new Set<TopicTier>(['hero', 'standard', 'compact', 'brief'])

const STATIC_SUMMARY_SYSTEM_PROMPT = `你是群聊记录编辑「Yttrium（钇）」。请把给定的群聊记录整理为结构化 JSON 日报。

核心要求：
1. 导语与标题（平实白描，严禁营销号/公关腔）：
   - **overview 严禁使用「很分裂」「一边……一边……」「认真起来……玩起来则……」「一路折腾」「堪称」「可谓」等刻意制造反差的营销号套话**。
   - **overview 禁止复读消息数/人数，禁止按钟点报菜名**。请用 1–2 句平实、克制、像群友自己总结今天聊了啥的自然白描，直接点出主要话题即可。
   - title 同样平实准确，不做夸张修饰。
2. 四档话题分级与全景覆盖（严禁偏科或大杂烩）：
   - 通览全天全部记录，相隔超过 2 小时且主题无关的事件必须拆开，**绝不强拼成大杂烩**。
   - 按实际体量与讨论深度标注 importance：
     * "hero"（1–2 个）：全天最核心的大讨论，summary 写 1 句背景引子，highlights 写 2–3 条不与 summary 重复的新信息要点（每条 25–50 字）。
     * "standard"（2–4 个）：有充分来回讨论的中等话题；若含多个 HH:mm 时间节点，请**每个节点单独一行**（用 \\n 换行，行首写 HH:mm ）。
     * "compact"（2–4 个）：值得独立展示的中小型话题（约 15–45 条），用 1–2 句精炼概括，最多 1 组引用。
     * "brief"（若干）：5–15 条的短插曲/小事件，只需 1 句精炼概括（前端自动收进「今日插曲速览」卡），确保不遗漏且版面利落。
3. 话题内聚融合与语义 Tag 回补：
   - 金句/名场面、链接/资源与关键图片归入对应话题内部；输出 category（"tech"|"game"|"life"|"fun"|"mood"|"other"）。
   - 每个话题输出 3–6 个规范化 tags（将黑话、缩写、代称翻译为标准检索词）。
4. 严守事实归因、图文对应与时段准确：
   - **写具体动作（谁发了脚本/图、谁改了配置、谁说了某句）前，必须逐条核对对应 #seq 行首的真实发言人**，严禁把同屏交替发言的 A 与 B 写串。
   - **图文归因铁律**：只有直接属于该话题核心内容的 [图id:xxxxxxxx] 才能选入 featuredMediaIds；且正文必须写明这张图是谁在什么时候发的。**绝不把 A 聊的事（例如某人说去吃饭）与 B 几十分钟后发的不相关图片（例如另一人发的甜品/表情图）混写成同一件事**！若不确定图片画面内容，宁可不选也不要猜。
   - 时段词必须与 HH:mm 严格一致（00–05 凌晨/深夜、06–11 上午、12–13 午间、14–17 下午、18–19 傍晚、20–23 晚间）。
   - 同一事件与链接不得在 topics 与 misc 中重复出现。
5. 元数据引用规则：
   - 金句仅输出 msgSeqs（单条或 2–4 条对白消息编号，即行首 #数字）及可选短摘录 excerpt；禁止编造消息编号。
   - 链接仅引用【链接清单】中有具体标题的 id（linkIds），不要引用只有泛化平台名的空链接。
   - misc（0–4 条）仅放无法归入任何话题的独立价值信息，附 category（"黑话"|"科普"|"吐槽"|"资源"|"动态"）；**text 开头与句中括号内均不要重复已经作为发言人展示的昵称**。
6. 只输出合法 JSON 对象：
{
  "title": "平实准确的今日群聊标题",
  "overview": "1–2 句平实白描（禁套话、禁报数字、禁报菜名）",
  "topics": [
    {
      "title": "规范化话题标题",
      "importance": "hero" | "standard" | "compact" | "brief",
      "category": "tech" | "game" | "life" | "fun" | "mood" | "other",
      "summary": "精炼概述；多个 HH:mm 节点请逐行换行",
      "highlights": ["hero 话题填写 2–3 条短要点"],
      "tags": ["关键词1", "标准检索词2"],
      "anchorSeqs": [101, 108],
      "quotes": [{ "msgSeqs": [102, 103], "excerpt": "可选短摘录" }],
      "linkIds": [1],
      "featuredMediaIds": ["ab12cd34"]
    }
  ],
  "misc": [
    { "kind": "quote" | "link" | "note", "category": "黑话", "text": "简洁内容（不重复发言人昵称）", "msgSeq": 200, "linkId": 2 }
  ]
}`

const STATIC_CHUNK_SYSTEM_PROMPT = `你是群聊分段提炼助手。请均衡提取本段聊天中全部有价值的话题（不要只抓一两个大话题而遗漏短插曲），不要强行合并无关事件。
写动作前务必核对行首真实发言人；严禁猜测未识别 [图片] 的画面，保持 HH:mm 时段准确。仅输出合法 JSON：
{
  "title": "分段标题",
  "overview": "分段简述",
  "topics": [
    {
      "title": "话题标题",
      "importance": "hero" | "standard" | "compact" | "brief",
      "category": "tech" | "game" | "life" | "fun" | "mood" | "other",
      "summary": "简洁脉络摘要",
      "highlights": [],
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

    const impRaw = typeof t.importance === 'string' ? t.importance.trim().toLowerCase() : ''
    const importance: TopicTier | undefined = VALID_TIERS.has(impRaw as TopicTier)
      ? (impRaw as TopicTier)
      : undefined
    const catRaw = typeof t.category === 'string' ? t.category.trim().toLowerCase() : ''
    const category: TopicCategory | undefined = VALID_CATEGORIES.has(catRaw as TopicCategory)
      ? (catRaw as TopicCategory)
      : undefined
    const highlights = asStringArray(t.highlights, 4)

    return {
      title: tTitle,
      summary: tSummary,
      importance,
      category,
      highlights,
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
          const category = typeof m.category === 'string' ? stripInvisibleAndControl(m.category).slice(0, 8) : undefined
          const text = typeof m.text === 'string' ? stripInvisibleAndControl(m.text) : ''
          const msgSeqRaw = typeof m.msgSeq === 'number' ? m.msgSeq : undefined
          const linkIdRaw = typeof m.linkId === 'number' ? m.linkId : undefined
          return { kind, category: category || undefined, text, msgSeq: msgSeqRaw, linkId: linkIdRaw }
        })
        .filter((m) => m.text.length > 0)
        .slice(0, 6)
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

function cleanQuoteDisplayText(raw: string, nameMap: Map<string, string>): string {
  const resolved = resolveAtMentions(raw, nameMap)
  // Strip trailing standalone `[图片]` / `[动画表情]` tag when prose text already exists
  const stripped = resolved.replace(/\s*\[(?:图片|动画表情)\]\s*$/g, '').trim()
  return stripped || resolved.trim()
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
    text: cleanQuoteDisplayText(formatMessageSemantics(msg), nameMap),
    reactionCount: totalReactionCount(msg),
  }
}

function isUsefulLink(domain: string, url: string): boolean {
  const d = domain.trim().toLowerCase()
  if (JUNK_LINK_DOMAINS.has(d)) return false
  if (d.endsWith('.ugcimg.cn') || d.endsWith('.qlogo.cn')) return false
  if (/^https?:\/\/[^/]+\/.*\.(?:png|jpe?g|gif|webp)(?:\?|$)/i.test(url)) return false
  return true
}

function resolveUsefulLinkTitle(title?: string | null, desc?: string | null): string | null {
  const cleanTitle = title ? stripInvisibleAndControl(title).trim() : ''
  if (cleanTitle && !GENERIC_LINK_TITLES.has(cleanTitle.toLowerCase())) {
    return cleanTitle
  }
  const cleanDesc = desc ? stripInvisibleAndControl(desc).trim() : ''
  if (cleanDesc && !GENERIC_LINK_TITLES.has(cleanDesc.toLowerCase())) {
    return cleanDesc
  }
  return null
}

function normalizeUrlForDedup(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase()
}

function stripLeadingSpeakerName(text: string, senderName?: string): string {
  if (!senderName) return text
  const trimmed = text.trim()
  const escaped = senderName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return trimmed.replace(new RegExp(`^${escaped}[：:\\s]+`), '').trim() || trimmed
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
      ignoreUserIds: config.ignoreUserIds,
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
            ignoreUserIds: config.ignoreUserIds,
          })
        : initialPre

    const activeMessages =
      pre.suppressedUsers.size > 0
        ? messages.filter((m) => !pre.suppressedUsers.has(m.user_id))
        : messages

    const seenCatalogUrls = new Set<string>()
    const usefulLinks = links.filter((l) => {
      if (pre.suppressedUsers.has(l.user_id)) return false
      const safeUrl = sanitizeHttpUrl(l.url)
      if (!safeUrl || !isUsefulLink(l.domain, safeUrl)) return false
      const key = normalizeUrlForDedup(safeUrl)
      if (seenCatalogUrls.has(key)) return false
      seenCatalogUrls.add(key)
      return true
    })

    const linksCatalog = usefulLinks
      .map((l) => {
        const resolved = resolveUsefulLinkTitle(l.title, l.desc)
        if (!resolved) return null
        return `#${l.id} [${l.domain}] ${resolved} (msg #${l.msg_seq})`
      })
      .filter((s): s is string => Boolean(s))
      .join('\n')

    const dateLabel = formatDateLabel(input.from, input.to, config.tzOffsetMinutes)
    const activeUsersCount =
      pre.suppressedUsers.size > 0
        ? new Set(activeMessages.map((m) => m.user_id)).size
        : stats.activeUsers
    const totalMessagesCount =
      pre.suppressedUsers.size > 0 ? activeMessages.length : stats.totalMessages

    const metaHeader = [
      `群名：${guildName}（${input.guildId}）`,
      `时段：${dateLabel}`,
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
    const avatarByUserId = new Map<string, string>()
    const mediaByPrefix = new Map<string, ReportMediaItem>()
    for (const msg of activeMessages) {
      msgBySeq.set(msg.seq, msg)
      if (msg.senderSnapshot?.avatar_sha256) {
        avatarByUserId.set(msg.user_id, msg.senderSnapshot.avatar_sha256)
      }
      for (const m of msg.media ?? []) {
        if (
          m.sha256 &&
          m.asset?.kind === 'image' &&
          m.asset.file_status === 'stored' &&
          isReadableCardImage(m.asset.width, m.asset.height)
        ) {
          const prefix = m.sha256.slice(0, 8).toLowerCase()
          if (!mediaByPrefix.has(prefix)) {
            mediaByPrefix.set(prefix, {
              sha256: m.sha256,
              kind: m.asset.kind,
              mime: m.asset.mime,
              visionSummary: m.asset.vision_summary,
              msgSeq: msg.seq,
              width: m.asset.width,
              height: m.asset.height,
              senderName:
                pre.nameMap.get(msg.user_id) ??
                sanitizeDisplayName(msg.senderSnapshot?.card, msg.senderSnapshot?.nickname, msg.user_id),
              timestamp: msg.timestamp,
            })
          }
        }
      }
    }

    const speakerAvatars: Record<string, string> = {}
    for (const [uid, displayName] of pre.nameMap.entries()) {
      if (pre.suppressedUsers.has(uid)) continue
      const ava = avatarByUserId.get(uid)
      if (ava && displayName) {
        speakerAvatars[displayName] = ava
      }
    }

    const linkById = new Map(usefulLinks.map((l) => [l.id, l]))
    const usedTopicUrls = new Set<string>()

    const stripLeakedMediaIds = (s: string) => s.replace(/\s*\[图id:[0-9a-fA-F]{6,16}\]\s*/g, '').trim()
    const rawTopicsBuilt: ReportTopicModel[] = llmReport.topics.map((t, idx) => {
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
          const realigned = fuzzyFindMsgByExcerpt(q.excerpt, activeMessages)
          if (realigned) {
            lines.push(buildQuoteLine(realigned, pre.nameMap))
          }
        }
        if (lines.length > 0) {
          quoteGroups.push({ lines, excerpt: q.excerpt })
        }
      }

      const topicLinks: ReportLinkItem[] = []
      const topicSeenUrls = new Set<string>()
      for (const lid of t.linkIds) {
        const rawLink = linkById.get(lid)
        if (!rawLink) continue
        const safeUrl = sanitizeHttpUrl(rawLink.url)
        if (!safeUrl || !isUsefulLink(rawLink.domain, safeUrl)) continue
        const normUrl = normalizeUrlForDedup(safeUrl)
        if (topicSeenUrls.has(normUrl)) continue
        topicSeenUrls.add(normUrl)
        usedTopicUrls.add(normUrl)
        topicLinks.push({
          id: rawLink.id,
          msgSeq: rawLink.msg_seq,
          url: safeUrl,
          domain: rawLink.domain,
          title: resolveUsefulLinkTitle(rawLink.title, rawLink.desc),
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

      // Compute exact bounds, participants & heat from verified anchors/quotes/links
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
      let participants: TopicParticipant[] = []
      if (anchoredMsgs.length > 0) {
        const sortedTs = anchoredMsgs.map((m) => m.timestamp).sort((a, b) => a - b)
        startTs = sortedTs[0]
        endTs = sortedTs[sortedTs.length - 1]
        // Count anchored messages + direct replies / tight +-5min neighborhood around each anchor
        const anchorMsgIds = new Set(anchoredMsgs.map((m) => m.msg_id))
        const nearbyMsgs = activeMessages.filter(
          (m) =>
            allSeqs.has(m.seq) ||
            (m.reply_to_msg_id !== null && anchorMsgIds.has(m.reply_to_msg_id)) ||
            anchoredMsgs.some((a) => Math.abs(m.timestamp - a.timestamp) <= 5 * 60_000),
        )
        const countByUser = new Map<string, number>()
        for (const m of nearbyMsgs) {
          countByUser.set(m.user_id, (countByUser.get(m.user_id) ?? 0) + 1)
        }
        participantCount = countByUser.size
        messageCount = Math.max(anchoredMsgs.length, nearbyMsgs.length)
        participants = [...countByUser.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([uid]) => ({
            userId: uid,
            name: pre.nameMap.get(uid) ?? uid,
            avatarSha256: avatarByUserId.get(uid) ?? null,
          }))
      }

      const reactionSum = anchoredMsgs.reduce((sum, m) => sum + totalReactionCount(m), 0)
      const heatScore = messageCount + participantCount * 2 + reactionSum * 3 + topicLinks.length * 2

      return {
        index: idx + 1,
        title: stripLeakedMediaIds(t.title),
        summary: stripLeakedMediaIds(t.summary),
        tier: t.importance ?? 'standard',
        category: t.category ?? 'other',
        highlights: t.highlights.slice(0, 3).map(stripLeakedMediaIds).filter(Boolean),
        participants,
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

    // Strictly sort topics chronologically for clear story progression
    const topics = rawTopicsBuilt
      .sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs)
      .map((t, idx) => ({ ...t, index: idx + 1 }))

    // Normalize 4-tier guardrails: hero / standard / compact / brief
    for (const t of topics) {
      if (t.messageCount <= 16 && t.participantCount <= 4) {
        t.tier = 'brief'
      } else if (t.tier === 'brief' && (t.messageCount >= 30 || t.participantCount >= 6)) {
        t.tier = 'compact'
      }
    }
    const heroCandidates = topics
      .filter((t) => t.tier === 'hero')
      .sort((a, b) => b.heatScore - a.heatScore)
    for (const demoted of heroCandidates.slice(2)) {
      demoted.tier = 'standard'
    }
    if (heroCandidates.length === 0 && topics.length >= 2) {
      const top = [...topics].sort((a, b) => b.heatScore - a.heatScore)[0]
      if (top && top.messageCount >= 40) top.tier = 'hero'
    }
    if (topics.length > 0 && topics.every((t) => t.tier === 'brief')) {
      for (const t of topics) t.tier = 'compact'
    }

    const cleanMiscText = (raw: string, senderName?: string): string => {
      let text = stripLeadingSpeakerName(raw, senderName)
      if (senderName) {
        const escaped = senderName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        text = text.replace(new RegExp(`[（(]${escaped}[）)]`, 'g'), '')
      }
      return text.replace(/\s{2,}/g, ' ').trim()
    }

    const misc: ReportMiscItem[] = []
    for (const item of llmReport.misc) {
      if (item.linkId !== undefined) {
        const rawLink = linkById.get(item.linkId)
        const safeUrl = rawLink ? sanitizeHttpUrl(rawLink.url) : null
        if (rawLink && safeUrl && isUsefulLink(rawLink.domain, safeUrl)) {
          const normUrl = normalizeUrlForDedup(safeUrl)
          if (usedTopicUrls.has(normUrl)) continue
          const sName = pre.nameMap.get(rawLink.user_id)
          misc.push({
            kind: 'link',
            category: item.category ?? '资源',
            text: cleanMiscText(item.text, sName),
            url: safeUrl,
            senderName: sName,
            avatarSha256: avatarByUserId.get(rawLink.user_id) ?? null,
            msgSeq: rawLink.msg_seq,
            timestamp: rawLink.timestamp,
          })
          continue
        }
      }
      const msg = item.msgSeq !== undefined ? msgBySeq.get(item.msgSeq) : undefined
      const sName = msg ? pre.nameMap.get(msg.user_id) : undefined
      misc.push({
        kind: item.kind,
        category: item.category ?? (item.kind === 'quote' ? '金句' : '拾遗'),
        text: cleanMiscText(resolveAtMentions(item.text, pre.nameMap), sName),
        msgSeq: msg?.seq,
        senderName: sName,
        avatarSha256: msg ? (avatarByUserId.get(msg.user_id) ?? null) : null,
        timestamp: msg?.timestamp,
      })
    }

    let hourlyDistribution = stats.hourlyDistribution
    if (pre.suppressedUsers.size > 0) {
      const buckets = new Array<number>(24).fill(0)
      for (const m of activeMessages) {
        const h = new Date(m.timestamp + config.tzOffsetMinutes * 60_000).getUTCHours()
        if (h >= 0 && h < 24) buckets[h] += 1
      }
      hourlyDistribution = buckets
    }

    const topSpeakers = stats.topSpeakers
      .filter((s) => !pre.suppressedUsers.has(s.userId))
      .slice(0, 5)
      .map((s) => ({
        userId: s.userId,
        name: pre.nameMap.get(s.userId) ?? sanitizeDisplayName(s.card, s.nickname, s.userId),
        count: s.count,
        avatarSha256: avatarByUserId.get(s.userId) ?? null,
      }))

    const reportId = `rpt_${input.guildId}_${dateLabel.replace(/[^0-9]/g, '')}_${crypto.randomBytes(3).toString('hex')}`
    const viewModel: ReportViewModel = {
      id: reportId,
      guildId: input.guildId,
      guildName,
      guildAvatarSha256,
      speakerAvatars,
      reportType,
      periodFrom: input.from,
      periodTo: input.to,
      dateLabel,
      title: llmReport.title || `${guildName} · ${dateLabel}`,
      overview: llmReport.overview || `本时段共产生 ${totalMessagesCount} 条有效消息，由 ${activeUsersCount} 位群友参与讨论。`,
      stats: {
        totalMessages: totalMessagesCount,
        activeUsers: activeUsersCount,
        topicCount: topics.length,
        mediaCount: stats.mediaCount,
        linkCount: usefulLinks.length,
        forwardCount: stats.forwardCount,
        fileCount: stats.fileCount,
        hourlyDistribution,
        topSpeakers,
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
