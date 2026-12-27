import type { YttriumRepository } from '../db/repository'
import type { LlmClient } from '../llm/client'
import type { EnrichedMessage, IridiumServiceApi } from '../types'
import {
  formatMessageSemantics,
  sanitizeDisplayName,
  stripThinkBlocks,
  truncateGraphemes,
} from '../utils/sanitize'
import { formatTimeHm, totalReactionCount } from './preprocess'

export interface CatchupInput {
  guildId: string
  userId: string
  from?: number
  to?: number
  tzOffsetMinutes?: number
  force?: boolean
  now?: number
  signal?: AbortSignal
}

export interface CatchupResult {
  text: string
  from: number
  to: number
  mentionCount: number
  replyCount: number
  reactedCount: number
  reusedReportId: string | null
  incrementalCount: number
}

const CATCHUP_SYSTEM_PROMPT = `你是群聊速读助手。请根据给定的增量群聊记录，用 3–5 条极简中文要点总结用户离开期间的重要讨论。
不要编造事实，每条要点控制在 1–2 句，直接输出纯文本项目符号（- 开头）。`

function formatShortRef(msg: EnrichedMessage, tzOffsetMinutes: number): string {
  const who = sanitizeDisplayName(msg.senderSnapshot?.card, msg.senderSnapshot?.nickname, msg.user_id, 12)
  const hm = formatTimeHm(msg.timestamp, tzOffsetMinutes)
  const body = truncateGraphemes(formatMessageSemantics(msg), 60)
  return `- [${hm} ${who}] ${body}`
}

export interface CatchupServiceDeps {
  iridium: IridiumServiceApi
  repo: YttriumRepository
  llm: LlmClient
}

export class CatchupService {
  constructor(private readonly deps: CatchupServiceDeps) {}

  async generateCatchup(input: CatchupInput): Promise<CatchupResult> {
    const { iridium, repo, llm } = this.deps
    const now = input.now ?? Date.now()
    const tzOffset = input.tzOffsetMinutes ?? 480
    const to = input.to ?? now

    // Resolve incremental start window from cursor or user's last message
    let from = input.from
    if (from === undefined) {
      const cursor = repo.getUserCursor(input.guildId, input.userId)
      const lastUserMsg = iridium.queryMessages({
        guildIds: [input.guildId],
        userIds: [input.userId],
        order: 'desc',
        limit: 1,
      })[0]

      const lastCursorTs = cursor?.last_catchup_at ?? 0
      const lastUserTs = lastUserMsg ? lastUserMsg.timestamp + 1 : 0
      const derived = Math.max(lastCursorTs, lastUserTs)
      from = derived > 0 ? derived : now - 86_400_000
    }

    if (from > to) from = Math.max(0, to - 60_000)

    const expand = {
      senderSnapshot: true,
      reply: true,
      reactions: true,
      media: true,
    }

    // Layer 1: 100% deterministic, zero-hallucination personal radar
    const mentions = iridium.queryMessages({
      guildIds: [input.guildId],
      from,
      to,
      mentionsUserId: input.userId,
      order: 'asc',
      limit: 10,
      expand,
    })

    const replies = iridium.queryMessages({
      guildIds: [input.guildId],
      from,
      to,
      replyToUserId: input.userId,
      order: 'asc',
      limit: 10,
      expand,
    })

    const myReacted = iridium
      .queryMessages({
        guildIds: [input.guildId],
        from,
        to,
        userIds: [input.userId],
        minReactionCount: 1,
        order: 'desc',
        limit: 5,
        expand,
      })
      .filter((m) => totalReactionCount(m) > 0)

    // Layer 2: Reuse existing report topics covering the window, summarize only incremental tail
    let reusedReportId: string | null = null
    let incrementalFrom = from
    const reusedBullets: string[] = []

    if (!input.force) {
      const covering = repo.findLatestReportCovering(input.guildId, from, to)
      if (covering) {
        const vm = repo.getReportViewModel(covering.id)
        if (vm && vm.topics.length > 0) {
          reusedReportId = covering.id
          for (const t of vm.topics.slice(0, 5)) {
            reusedBullets.push(`- ${t.title}：${truncateGraphemes(t.summary, 64)}`)
          }
          if (covering.period_to >= incrementalFrom) {
            incrementalFrom = covering.period_to + 1
          }
        }
      }
    }

    const isHistoricalWindow = input.to !== undefined && input.to < now - 60_000
    const incrementalFilter = {
      guildIds: [input.guildId],
      from: incrementalFrom,
      to,
    }
    const incrementalStats =
      incrementalFrom <= to ? iridium.searchMessageStats?.(incrementalFilter) : undefined
    const totalIncremental = incrementalStats?.total ?? 0
    const incrementalMsgs =
      incrementalFrom <= to
        ? iridium
            .queryMessages({
              ...incrementalFilter,
              // Keep the NEWEST 150 messages when catching up a large backlog
              order: 'desc',
              limit: 150,
              expand,
            })
            .reverse()
        : []
    const actualTotalIncremental = Math.max(totalIncremental, incrementalMsgs.length)
    const truncated = actualTotalIncremental > incrementalMsgs.length

    let tailBullets = ''
    if (incrementalMsgs.length >= 5) {
      const lines = incrementalMsgs
        .map((m) => {
          const who = sanitizeDisplayName(m.senderSnapshot?.card, m.senderSnapshot?.nickname, m.user_id, 12)
          const hm = formatTimeHm(m.timestamp, tzOffset)
          return `[${hm} ${who}] ${truncateGraphemes(formatMessageSemantics(m), 120)}`
        })
        .join('\n')
      const res = await llm.chatCompletion({
        role: 'summary',
        messages: [
          { role: 'system', content: CATCHUP_SYSTEM_PROMPT },
          { role: 'user', content: lines },
        ],
        signal: input.signal,
      })
      tailBullets = stripThinkBlocks(res.content)
    } else if (incrementalMsgs.length > 0) {
      tailBullets = incrementalMsgs.map((m) => formatShortRef(m, tzOffset)).join('\n')
    }

    // Only advance user cursor when catching up to "now" (never pollute cursor on historical queries)
    if (!isHistoricalWindow) {
      const latestInWindow = iridium.queryMessages({
        guildIds: [input.guildId],
        from,
        to,
        order: 'desc',
        limit: 1,
      })[0]
      if (latestInWindow) {
        repo.upsertUserCursor(input.guildId, input.userId, latestInWindow.seq, Math.max(now, to))
      } else {
        const existingSeq = repo.getUserCursor(input.guildId, input.userId)?.last_catchup_seq ?? 0
        repo.upsertUserCursor(input.guildId, input.userId, existingSeq, Math.max(now, to))
      }
    }

    const sections: string[] = []
    if (mentions.length === 0 && replies.length === 0 && myReacted.length === 0) {
      sections.push('【与你有关】暂无新的 @、回复或获赞。')
    } else {
      const lines: string[] = ['【与你有关】']
      if (mentions.length > 0) {
        lines.push(`@了你（${mentions.length}）：`)
        lines.push(...mentions.slice(0, 5).map((m) => formatShortRef(m, tzOffset)))
      }
      if (replies.length > 0) {
        lines.push(`回复了你（${replies.length}）：`)
        lines.push(...replies.slice(0, 5).map((m) => formatShortRef(m, tzOffset)))
      }
      if (myReacted.length > 0) {
        lines.push(`你的消息获赞（${myReacted.length}）：`)
        lines.push(
          ...myReacted.map((m) => `${formatShortRef(m, tzOffset)} [赞×${totalReactionCount(m)}]`),
        )
      }
      sections.push(lines.join('\n'))
    }

    if (reusedBullets.length > 0) {
      sections.push(`【已有日报要点】\n${reusedBullets.join('\n')}`)
    }
    if (tailBullets) {
      const header = truncated
        ? `【后续新动态（共 ${actualTotalIncremental} 条，展示最新 ${incrementalMsgs.length} 条）】`
        : `【后续新动态（${incrementalMsgs.length} 条）】`
      sections.push(`${header}\n${tailBullets}`)
    } else if (reusedBullets.length === 0) {
      sections.push('【群内新动态】你离开期间暂无新讨论。')
    }

    return {
      text: sections.join('\n\n'),
      from,
      to,
      mentionCount: mentions.length,
      replyCount: replies.length,
      reactedCount: myReacted.length,
      reusedReportId,
      incrementalCount: incrementalMsgs.length,
    }
  }
}
