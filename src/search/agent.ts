import type { EnrichedLinkRecord, MessageQuery } from 'koishi-plugin-iridium'
import type { YttriumRepository } from '../db/repository'
import type { ChatMessage, LlmClient, ToolDefinition } from '../llm/client'
import type { EnrichedMessage, IridiumServiceApi, SearchConfig, TokenUsage } from '../types'
import {
  formatMessageSemantics,
  sanitizeDisplayName,
  sanitizeHttpUrl,
  stripThinkBlocks,
  truncateGraphemes,
} from '../utils/sanitize'
import { formatTimeHm, totalReactionCount } from '../summary/preprocess'

export interface PinnedQuoteTarget {
  seq: number
  msgId: string
  guildId: string
  mode: 'quote_only' | 'attach'
  note?: string
  message: EnrichedMessage
}

export interface AgentSearchContextHint {
  priorSummary?: string
  seedMessages?: EnrichedMessage[]
  quotedMessage?: EnrichedMessage
  preferQuoteOnly?: boolean
}

export interface AgentSearchInput {
  guildId: string
  question: string
  includeRecalled?: boolean
  tzOffsetMinutes?: number
  now?: number
  signal?: AbortSignal
  contextHint?: AgentSearchContextHint
}

export interface AgentSearchResult {
  answer: string
  roundsUsed: number
  totalUsage: TokenUsage
  evidenceMessages: EnrichedMessage[]
  clickableLinks: Array<{ url: string; domain: string; title: string | null }>
  citedSeqs: number[]
  highlightTerms: string[]
  pinnedQuote?: PinnedQuoteTarget
}

const STATIC_AGENT_SYSTEM_PROMPT = `你是群聊历史考古与检索助手「Yttrium（钇）」。你拥有对本地 Iridium 群聊全量数据库的只读检索工具。

检索原则（三级递进召回）：
1. 本地数据库扫描 100% 全量、全时间段无限制；每次返回结果只包含分布统计与精选样本。如果 total 很大，请根据 byMonth / byUser 缩小筛选条件后再精准查阅。
2. 先查 searchTopics（语义话题/黑话索引）和 getGroupEvents；如果用户问的是模糊事件、记不清关键词（如“吵得很凶/最搞笑的那次”），请调用 findHotWindows 定位消息暴涨或高赞爆发时段，再调用 getContext 查看原话。
3. 遇到人名先用 resolveUser 反查历史曾用名对应的 QQ 号；需要前后文时调用 getContext / getReplyChain / getForwardTree。
4. 如果用户附带了【引用上下文线索】，请把其中的日报摘要/上一轮问答/预加载消息当作初始线索；若线索未覆盖用户所问的话题、锚点或更早历史，必须主动调用 getContext / searchMessages / resolveUser 继续检索，不要因为预加载线索被截断就放弃回答。
5. 当用户希望直接引用/定位某条原始消息（如“引用原消息”“把那句引出来”）或答案核心聚焦在某一条决定性原消息上时，请先核实目标消息属于当前群，再调用 pinQuote(seq, mode, note?)：
   - 仅当用户主要想发一条 QQ 原生引用跳回原话时使用 mode="quote_only"；
   - 在给出完整回答的同时顺手附上跳转引用时使用 mode="attach"。
6. 回答必须严格基于真实证据：引用关键消息时附上 [YYYY-MM-DD HH:mm · 发言人] 和消息编号 #seq。
7. 若查遍后仍未找到，必须诚实说明“未在本地记录中找到相关内容”，严禁编造或臆测。`

const AGENT_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'searchTopics',
      description: '一级语义检索：在已生成日报的话题标题、摘要和回补 tags/黑话别名中检索',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词或话题概念' },
          from: { type: 'number', description: '可选起始毫秒时间戳' },
          to: { type: 'number', description: '可选结束毫秒时间戳' },
          limit: { type: 'number', description: '返回条数上限（默认 10）' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'searchMessages',
      description: '二级全库检索：全量扫描 Iridium 原文/转发/链接/图片摘要/语音转写/文件名，返回全库总量、月度与发言人分布及精选样本',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string' },
          userId: { type: 'string' },
          senderName: { type: 'string' },
          mentionsUserId: { type: 'string' },
          replyToUserId: { type: 'string' },
          linkDomain: { type: 'string' },
          hasMedia: { type: 'boolean' },
          hasLink: { type: 'boolean' },
          hasFile: { type: 'boolean' },
          hasForward: { type: 'boolean' },
          minReactionCount: { type: 'number' },
          from: { type: 'number' },
          to: { type: 'number' },
          order: { type: 'string', enum: ['asc', 'desc'] },
          limit: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'findHotWindows',
      description: '无关键词模糊考古专用：定位指定时间段内消息暴涨或高 Reaction 爆发的热点时间桶及代表消息编号',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'number' },
          to: { type: 'number' },
          bucketHours: { type: 'number', description: '时间桶小时数，默认 2' },
          limit: { type: 'number', description: '返回热点桶数量，默认 8' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'queryLinks',
      description: '结构化链接直查：按域名/关键词/发送者/时间窗检索群内分享过的 URL 与分享卡片',
      parameters: {
        type: 'object',
        properties: {
          domain: { type: 'string' },
          keyword: { type: 'string' },
          userId: { type: 'string' },
          from: { type: 'number' },
          to: { type: 'number' },
          limit: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'resolveUser',
      description: '按昵称、当前群名片或历史曾用名反查持久 QQ 号',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getContext',
      description: '围绕指定消息编号 seq 拉取前后上下文对话窗口',
      parameters: {
        type: 'object',
        properties: {
          seq: { type: 'number' },
          before: { type: 'number' },
          after: { type: 'number' },
        },
        required: ['seq'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getReplyChain',
      description: '沿引用关系回溯某条消息的完整回复链',
      parameters: {
        type: 'object',
        properties: {
          seq: { type: 'number' },
        },
        required: ['seq'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getForwardTree',
      description: '展开某条合并转发消息的完整嵌套树',
      parameters: {
        type: 'object',
        properties: {
          seq: { type: 'number' },
        },
        required: ['seq'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getGroupEvents',
      description: '查询群动态事件（入退群、禁言、精华、头衔变更等）',
      parameters: {
        type: 'object',
        properties: {
          types: { type: 'array', items: { type: 'string' } },
          from: { type: 'number' },
          to: { type: 'number' },
          limit: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pinQuote',
      description: '锁定当前群内一条已核实的历史消息用于发出 QQ 原生引用跳转气泡',
      parameters: {
        type: 'object',
        properties: {
          seq: { type: 'number', description: '目标消息编号 #seq' },
          mode: {
            type: 'string',
            enum: ['quote_only', 'attach'],
            description: 'quote_only=仅发原生引用跳转消息，attach=随完整回答附带原生引用气泡',
          },
          note: { type: 'string', description: '可选的简短引用说明（不超过 60 字）' },
        },
        required: ['seq'],
      },
    },
  },
]

function mergeUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const cached = (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0)
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(cached > 0 ? { cachedTokens: cached } : {}),
  }
}

function formatDateTime(ts: number, tzOffsetMinutes: number): string {
  const d = new Date(ts + tzOffsetMinutes * 60_000)
  const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  return `${dateStr} ${formatTimeHm(ts, tzOffsetMinutes)}`
}

function compactMsg(msg: EnrichedMessage, tzOffset: number) {
  return {
    seq: msg.seq,
    time: formatDateTime(msg.timestamp, tzOffset),
    userId: msg.user_id,
    sender: sanitizeDisplayName(msg.senderSnapshot?.card, msg.senderSnapshot?.nickname, msg.user_id, 14),
    text: truncateGraphemes(formatMessageSemantics(msg), 180),
    ...(msg.reply_to_msg_id ? { replyToMsgId: msg.reply_to_msg_id } : {}),
    ...(totalReactionCount(msg) > 0 ? { reactions: totalReactionCount(msg) } : {}),
  }
}

function extractCitedSeqs(answer: string, knownSeqs: Set<number>): number[] {
  const cited: number[] = []
  const re = /#(\d+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(answer)) !== null) {
    const seq = Number(m[1])
    if (knownSeqs.has(seq) && !cited.includes(seq)) {
      cited.push(seq)
    }
  }
  return cited
}

export interface AgenticSearchServiceDeps {
  iridium: IridiumServiceApi
  repo: YttriumRepository
  llm: LlmClient
  config: SearchConfig
}

export class AgenticSearchService {
  constructor(private readonly deps: AgenticSearchServiceDeps) {}

  async search(input: AgentSearchInput): Promise<AgentSearchResult> {
    const { iridium, repo, llm, config } = this.deps
    const tzOffset = input.tzOffsetMinutes ?? 480
    const now = input.now ?? Date.now()
    const maxRounds = Math.max(1, config.maxAgentRounds)
    const maxItems = Math.max(5, config.maxToolResultItems)
    const includeRecalled = Boolean(input.includeRecalled)

    const seenMessages = new Map<number, EnrichedMessage>()
    const seenLinks = new Map<string, { url: string; domain: string; title: string | null }>()
    const highlightTerms = new Set<string>()
    let pinnedQuote: PinnedQuoteTarget | undefined

    const trackMessages = (msgs: EnrichedMessage[]) => {
      for (const m of msgs) {
        if (!seenMessages.has(m.seq)) seenMessages.set(m.seq, m)
      }
    }
    const trackLinks = (links: EnrichedLinkRecord[]) => {
      for (const l of links) {
        const safeUrl = sanitizeHttpUrl(l.url)
        if (!safeUrl || seenLinks.has(safeUrl)) continue
        seenLinks.set(safeUrl, { url: safeUrl, domain: l.domain, title: l.title })
      }
    }

    if (input.contextHint?.quotedMessage && input.contextHint.quotedMessage.guild_id === input.guildId) {
      trackMessages([input.contextHint.quotedMessage])
    }
    if (input.contextHint?.seedMessages?.length) {
      trackMessages(input.contextHint.seedMessages.filter((m) => m.guild_id === input.guildId))
    }

    const executeTool = (name: string, rawArgs: string): unknown => {
      let args: Record<string, unknown> = {}
      try {
        args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {}
      } catch {
        return { error: 'Invalid JSON tool arguments' }
      }

      switch (name) {
        case 'searchTopics': {
          const query = typeof args.query === 'string' ? args.query.trim() : ''
          if (query) highlightTerms.add(query)
          const hits = repo.searchTopics(query, {
            guildIds: [input.guildId],
            from: typeof args.from === 'number' ? args.from : undefined,
            to: typeof args.to === 'number' ? args.to : undefined,
            limit: Math.min(20, typeof args.limit === 'number' ? args.limit : 10),
          })
          return {
            total: hits.length,
            topics: hits.map((h) => ({
              reportId: h.report_id,
              title: h.title,
              summary: truncateGraphemes(h.summary, 200),
              tags: h.tags,
              timeRange: `${formatDateTime(h.start_ts, tzOffset)} ~ ${formatDateTime(h.end_ts, tzOffset)}`,
              anchors: h.anchors,
            })),
          }
        }

        case 'searchMessages': {
          const keyword = typeof args.keyword === 'string' ? args.keyword.trim() : undefined
          if (keyword) highlightTerms.add(keyword)
          const filter: MessageQuery = {
            guildIds: [input.guildId],
            keyword,
            userIds: typeof args.userId === 'string' && args.userId ? [args.userId] : undefined,
            senderNameQuery: typeof args.senderName === 'string' ? args.senderName : undefined,
            mentionsUserId: typeof args.mentionsUserId === 'string' ? args.mentionsUserId : undefined,
            replyToUserId: typeof args.replyToUserId === 'string' ? args.replyToUserId : undefined,
            linkDomain: typeof args.linkDomain === 'string' ? args.linkDomain : undefined,
            hasMedia: typeof args.hasMedia === 'boolean' ? args.hasMedia : undefined,
            hasLink: typeof args.hasLink === 'boolean' ? args.hasLink : undefined,
            hasFile: typeof args.hasFile === 'boolean' ? args.hasFile : undefined,
            hasForward: typeof args.hasForward === 'boolean' ? args.hasForward : undefined,
            minReactionCount: typeof args.minReactionCount === 'number' ? args.minReactionCount : undefined,
            from: typeof args.from === 'number' ? args.from : undefined,
            to: typeof args.to === 'number' ? args.to : undefined,
            includeRecalled,
            includeBot: false,
          }
          const stats = iridium.searchMessageStats(filter)
          const limit = Math.min(maxItems, Math.max(1, typeof args.limit === 'number' ? args.limit : maxItems))
          const rows = iridium.queryMessages({
            ...filter,
            order: args.order === 'asc' ? 'asc' : 'desc',
            limit,
            expand: { senderSnapshot: true, media: true, reactions: true, reply: true },
          })
          trackMessages(rows)
          return {
            total: stats.total,
            earliest: stats.earliestTimestamp ? formatDateTime(stats.earliestTimestamp, tzOffset) : null,
            latest: stats.latestTimestamp ? formatDateTime(stats.latestTimestamp, tzOffset) : null,
            byMonth: stats.byMonth.slice(0, 12),
            byUser: stats.byUser.slice(0, 10),
            returnedCount: rows.length,
            messages: rows.map((m) => compactMsg(m, tzOffset)),
          }
        }

        case 'findHotWindows': {
          const from = typeof args.from === 'number' ? args.from : 0
          const to = typeof args.to === 'number' ? args.to : now
          const windows = iridium.findHotWindows(input.guildId, from, to, {
            bucketHours: typeof args.bucketHours === 'number' ? args.bucketHours : 2,
            limit: Math.min(15, typeof args.limit === 'number' ? args.limit : 8),
            includeRecalled,
          })
          return {
            windows: windows.map((w) => ({
              start: formatDateTime(w.startTs, tzOffset),
              end: formatDateTime(w.endTs, tzOffset),
              startTs: w.startTs,
              endTs: w.endTs,
              messageCount: w.messageCount,
              activeUsers: w.activeUsers,
              reactionTotal: w.reactionTotal,
              heatScore: w.heatScore,
              sampleSeqs: w.sampleSeqs,
            })),
          }
        }

        case 'queryLinks': {
          const keyword = typeof args.keyword === 'string' ? args.keyword : undefined
          if (keyword) highlightTerms.add(keyword)
          const links = iridium.queryLinks({
            guildIds: [input.guildId],
            domain: typeof args.domain === 'string' ? args.domain : undefined,
            keyword,
            userIds: typeof args.userId === 'string' && args.userId ? [args.userId] : undefined,
            from: typeof args.from === 'number' ? args.from : undefined,
            to: typeof args.to === 'number' ? args.to : undefined,
            includeRecalled,
            limit: Math.min(maxItems, typeof args.limit === 'number' ? args.limit : 25),
          })
          trackLinks(links)
          return {
            returnedCount: links.length,
            links: links.map((l) => ({
              msgSeq: l.msg_seq,
              time: formatDateTime(l.timestamp, tzOffset),
              sender: sanitizeDisplayName(l.sender_card, l.sender_nickname, l.user_id, 14),
              domain: l.domain,
              title: l.title,
              url: sanitizeHttpUrl(l.url),
            })),
          }
        }

        case 'resolveUser': {
          const nameQuery = typeof args.name === 'string' ? args.name : ''
          const hits = iridium.resolveUserByName(input.guildId, nameQuery)
          return {
            matches: hits.slice(0, 15).map((h) => ({
              userId: h.user_id,
              card: h.card,
              nickname: h.nickname,
              firstSeen: formatDateTime(h.first_seen, tzOffset),
              lastSeen: formatDateTime(h.last_seen, tzOffset),
            })),
          }
        }

        case 'getContext': {
          const seq = typeof args.seq === 'number' ? Math.trunc(args.seq) : 0
          const before = Math.min(20, Math.max(0, typeof args.before === 'number' ? args.before : 8))
          const after = Math.min(20, Math.max(0, typeof args.after === 'number' ? args.after : 8))
          const rawRows = iridium.getContextWindow({ seq }, before, after, {
            includeRecalled,
            expand: { senderSnapshot: true, media: true, reactions: true, reply: true },
          })
          // Strict guild isolation: never leak messages from other guilds on hallucinated/injected seq
          const anchor = rawRows.find((m) => m.seq === seq)
          if (anchor && anchor.guild_id !== input.guildId) {
            return { error: 'Access denied: message belongs to a different guild' }
          }
          const rows = rawRows.filter((m) => m.guild_id === input.guildId)
          trackMessages(rows)
          return {
            messages: rows.map((m) => compactMsg(m, tzOffset)),
          }
        }

        case 'getReplyChain': {
          const seq = typeof args.seq === 'number' ? Math.trunc(args.seq) : 0
          const rawRows = iridium.getReplyChain({ seq }, 12)
          const rows = rawRows.filter((m) => m.guild_id === input.guildId)
          if (rawRows.length > 0 && rows.length === 0) {
            return { error: 'Access denied: message belongs to a different guild' }
          }
          trackMessages(rows)
          return {
            chain: rows.map((m) => compactMsg(m, tzOffset)),
          }
        }

        case 'getForwardTree': {
          const seq = typeof args.seq === 'number' ? Math.trunc(args.seq) : 0
          const probe = iridium.getContextWindow({ seq }, 0, 0, {
            includeRecalled: true,
            includeBot: true,
          })
          const anchor = probe.find((m) => m.seq === seq) ?? probe[0]
          if (!anchor || anchor.guild_id !== input.guildId) {
            return { error: 'Access denied or message not found in target guild' }
          }
          const tree = iridium.getForwardTree(seq)
          const flattened: Array<{ depth: number; sender: string; time: string; text: string }> = []
          const walk = (nodes: typeof tree) => {
            for (const n of nodes) {
              if (flattened.length >= 60) return
              flattened.push({
                depth: n.depth,
                sender: n.sender_name,
                time: formatDateTime(n.timestamp, tzOffset),
                text: truncateGraphemes(n.plain_text, 160),
              })
              if (n.children && n.children.length > 0) walk(n.children)
            }
          }
          walk(tree)
          return { nodes: flattened }
        }

        case 'getGroupEvents': {
          const events = iridium.getGroupEvents({
            guildIds: [input.guildId],
            types: Array.isArray(args.types) ? (args.types.filter((t) => typeof t === 'string') as string[]) : undefined,
            from: typeof args.from === 'number' ? args.from : undefined,
            to: typeof args.to === 'number' ? args.to : undefined,
            limit: Math.min(50, typeof args.limit === 'number' ? args.limit : 20),
          })
          return {
            events: events.map((e) => ({
              type: e.type,
              operatorId: e.operator_id,
              targetId: e.target_id,
              time: formatDateTime(e.timestamp, tzOffset),
            })),
          }
        }

        case 'pinQuote': {
          const seq = typeof args.seq === 'number' ? Math.trunc(args.seq) : 0
          if (seq <= 0) {
            return { error: 'Invalid seq' }
          }
          let msg = seenMessages.get(seq)
          if (!msg) {
            const probe = iridium.getContextWindow({ seq }, 0, 0, {
              includeRecalled,
              includeBot: true,
              expand: { senderSnapshot: true, media: true, reactions: true, reply: true },
            })
            msg = probe.find((m) => m.seq === seq)
          }
          if (!msg || msg.guild_id !== input.guildId) {
            return { error: 'Access denied or message not found in target guild' }
          }
          if (!includeRecalled && msg.recalled) {
            return { error: 'Message was recalled' }
          }
          if (!msg.msg_id || !String(msg.msg_id).trim()) {
            return { error: 'Message has no native msg_id' }
          }
          trackMessages([msg])
          const note =
            typeof args.note === 'string' && args.note.trim()
              ? truncateGraphemes(args.note.trim(), 60)
              : undefined
          const mode: 'quote_only' | 'attach' =
            args.mode === 'quote_only' || input.contextHint?.preferQuoteOnly ? 'quote_only' : 'attach'
          pinnedQuote = {
            seq: msg.seq,
            msgId: String(msg.msg_id),
            guildId: msg.guild_id,
            mode,
            note,
            message: msg,
          }
          return {
            ok: true,
            seq: msg.seq,
            mode,
            sender: sanitizeDisplayName(msg.senderSnapshot?.card, msg.senderSnapshot?.nickname, msg.user_id, 14),
            time: formatDateTime(msg.timestamp, tzOffset),
            preview: truncateGraphemes(formatMessageSemantics(msg), 120),
          }
        }

        default:
          return { error: `Unknown tool: ${name}` }
      }
    }

    const hintParts: string[] = []
    if (input.contextHint?.priorSummary?.trim()) {
      hintParts.push(input.contextHint.priorSummary.trim())
    }
    if (input.contextHint?.quotedMessage && input.contextHint.quotedMessage.guild_id === input.guildId) {
      const qm = compactMsg(input.contextHint.quotedMessage, tzOffset)
      hintParts.push(`【当前引用的消息】#${qm.seq} [${qm.time} · ${qm.sender}] ${qm.text}`)
    }
    const seedRows = (input.contextHint?.seedMessages ?? [])
      .filter((m) => m.guild_id === input.guildId)
      .slice(0, 40)
    if (seedRows.length > 0) {
      const seedLines = seedRows.map((m) => {
        const cm = compactMsg(m, tzOffset)
        return `[#${cm.seq} ${cm.time} · ${cm.sender}] ${cm.text}`
      })
      hintParts.push(`【预加载原始消息线索】\n${seedLines.join('\n')}`)
    }

    const userParts = [`当前时间：${formatDateTime(now, tzOffset)}`, `目标群号：${input.guildId}`]
    if (hintParts.length > 0) {
      userParts.push(`【引用上下文线索】\n${hintParts.join('\n\n')}`)
    }
    if (input.contextHint?.preferQuoteOnly) {
      userParts.push('【输出倾向】用户希望直接原生引用/定位最匹配的原消息（请找到并核实后调用 pinQuote(mode="quote_only")）。')
    }
    userParts.push(`用户问题：${input.question.trim()}`)

    // Keep static system prompt first to maximize cross-vendor prefix cache hits
    const messages: ChatMessage[] = [
      { role: 'system', content: STATIC_AGENT_SYSTEM_PROMPT },
      {
        role: 'user',
        content: userParts.join('\n\n'),
      },
    ]

    let totalUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    let roundsUsed = 0
    let finalAnswer = ''

    for (let round = 0; round < maxRounds; round += 1) {
      roundsUsed += 1
      const res = await llm.chatCompletion({
        role: 'search',
        messages,
        tools: AGENT_TOOLS,
        signal: input.signal,
      })
      totalUsage = mergeUsage(totalUsage, res.usage)

      if (res.toolCalls.length === 0) {
        finalAnswer = res.content.trim()
        break
      }

      messages.push({
        role: 'assistant',
        content: res.content || null,
        tool_calls: res.toolCalls,
      })

      for (const call of res.toolCalls) {
        const result = executeTool(call.function.name, call.function.arguments)
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(result),
        })
      }
    }

    // If round limit reached while still invoking tools, run one final synthesis pass
    if (!finalAnswer) {
      messages.push({
        role: 'user',
        content: '请基于以上已收集到的证据直接给出最终结论与引用；若仍未找到确切证据请如实说明。',
      })
      const synth = await llm.chatCompletion({
        role: 'search',
        messages,
        signal: input.signal,
      })
      totalUsage = mergeUsage(totalUsage, synth.usage)
      finalAnswer = synth.content.trim()
    }

    const answer = stripThinkBlocks(finalAnswer) || '未在本地记录中找到相关内容。'
    const knownSeqs = new Set(seenMessages.keys())
    const citedSeqs = extractCitedSeqs(answer, knownSeqs)

    // Prioritize cited evidence messages; otherwise keep recent inspected matches
    const evidenceMessages: EnrichedMessage[] =
      citedSeqs.length > 0
        ? citedSeqs
            .map((seq) => seenMessages.get(seq))
            .filter((m): m is EnrichedMessage => Boolean(m))
        : [...seenMessages.values()]
            .sort((a, b) => b.timestamp - a.timestamp || b.seq - a.seq)
            .slice(0, config.defaultCardMaxItems)

    const finalCitedSeqs = citedSeqs.length > 0 ? [...citedSeqs] : evidenceMessages.map((m) => m.seq)
    if (pinnedQuote) {
      if (!evidenceMessages.some((m) => m.seq === pinnedQuote!.seq)) {
        evidenceMessages.unshift(pinnedQuote.message)
      }
      if (!finalCitedSeqs.includes(pinnedQuote.seq)) {
        finalCitedSeqs.unshift(pinnedQuote.seq)
      }
    }

    return {
      answer,
      roundsUsed,
      totalUsage,
      evidenceMessages,
      clickableLinks: [...seenLinks.values()].slice(0, 10),
      citedSeqs: finalCitedSeqs,
      highlightTerms: [...highlightTerms].slice(0, 8),
      ...(pinnedQuote ? { pinnedQuote } : {}),
    }
  }
}
