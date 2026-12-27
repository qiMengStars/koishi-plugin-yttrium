import type { EnrichedLinkRecord, MessageQuery, MessageSearchStats } from 'koishi-plugin-iridium'
import type { EnrichedMessage, IridiumServiceApi } from '../types'
import { parseTimeWindow } from '../utils/time-window'

export interface ParsedSearchQuery {
  raw: string
  keyword?: string
  senderQuery?: string
  mentionsQuery?: string
  replyToQuery?: string
  linkDomain?: string
  hasMedia?: boolean
  hasLink?: boolean
  hasFile?: boolean
  hasForward?: boolean
  minReactionCount?: number
  from?: number
  to?: number
  includeRecalled?: boolean
  includeBot?: boolean
  highlightTerms: string[]
}

export interface FastSearchResult {
  parsed: ParsedSearchQuery
  total: number
  stats: MessageSearchStats
  messages: EnrichedMessage[]
  links: EnrichedLinkRecord[]
}

const MONTH_RANGE_RE = /^(\d{4})-(\d{2})(?:~|\.\.)(\d{4})-(\d{2})$/
const SINGLE_MONTH_RE = /^(\d{4})-(\d{2})$/
const DATE_OR_RANGE_RE = /^\d{4}-\d{2}-\d{2}(?:(?:~|\.\.)\d{4}-\d{2}-\d{2})?$/

function monthBoundsMs(year: number, month1Based: number, tzOffsetMinutes: number): { start: number; end: number } {
  const start = Date.UTC(year, month1Based - 1, 1, 0, 0, 0, 0) - tzOffsetMinutes * 60_000
  const nextMonthStart = Date.UTC(year, month1Based, 1, 0, 0, 0, 0) - tzOffsetMinutes * 60_000
  return { start, end: nextMonthStart - 1 }
}

function parseFlexibleTimeSpec(
  spec: string,
  now: number,
  tzOffsetMinutes: number,
): { from: number; to: number } | null {
  const trimmed = spec.trim()
  const mr = MONTH_RANGE_RE.exec(trimmed)
  if (mr) {
    const left = monthBoundsMs(Number(mr[1]), Number(mr[2]), tzOffsetMinutes)
    const right = monthBoundsMs(Number(mr[3]), Number(mr[4]), tzOffsetMinutes)
    if (left.start <= right.end) return { from: left.start, to: right.end }
    return null
  }
  const sm = SINGLE_MONTH_RE.exec(trimmed)
  if (sm) {
    const b = monthBoundsMs(Number(sm[1]), Number(sm[2]), tzOffsetMinutes)
    return { from: b.start, to: b.end }
  }
  try {
    const win = parseTimeWindow(trimmed, now, tzOffsetMinutes)
    return { from: win.from, to: win.to }
  } catch {
    return null
  }
}

/**
 * Splits a search query string into tokens while preserving quoted segments
 * (supporting both single and double quotes with backslash escapes) and
 * keeping prefix:value pairs intact (e.g. from:"Alice Bob").
 */
export function tokenizeQuery(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  let hasToken = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (escaped) {
      current += ch
      escaped = false
      hasToken = true
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      hasToken = true
      continue
    }
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      hasToken = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }

  if (escaped) current += '\\'
  if (hasToken) tokens.push(current)
  return tokens
}

function splitKeyValue(token: string): { key: string; value: string } | null {
  const match = /^([a-zA-Z@\u4e00-\u9fff_-]+)[:：](.+)$/.exec(token)
  if (!match) return null
  return { key: match[1].toLowerCase(), value: match[2].trim() }
}

function isTruthyFlag(val: string): boolean {
  return /^(?:true|1|yes|on|是)$/i.test(val.trim())
}

export function parseSearchQuery(
  raw: string,
  options?: { now?: number; tzOffsetMinutes?: number },
): ParsedSearchQuery {
  const now = options?.now ?? Date.now()
  const tzOffset = options?.tzOffsetMinutes ?? 480
  const tokens = tokenizeQuery(raw.trim())

  const parsed: ParsedSearchQuery = {
    raw,
    highlightTerms: [],
  }
  const keywordParts: string[] = []

  for (const token of tokens) {
    if (!token) continue
    const kv = splitKeyValue(token)
    if (kv) {
      const { key, value } = kv
      if (!value) continue
      switch (key) {
        case 'from':
        case 'sender':
        case '发送者':
        case '人':
          parsed.senderQuery = value
          continue
        case 'at':
        case '@':
          parsed.mentionsQuery = value
          continue
        case 'reply':
        case '回复':
          parsed.replyToQuery = value
          continue
        case 'domain':
        case '域名':
          parsed.linkDomain = value.toLowerCase()
          continue
        case 'has':
        case '含': {
          const v = value.toLowerCase()
          if (v === 'media' || v === 'image' || v === 'img' || v === '图' || v === '图片') {
            parsed.hasMedia = true
          } else if (v === 'link' || v === 'url' || v === '链接') {
            parsed.hasLink = true
          } else if (v === 'file' || v === '文件') {
            parsed.hasFile = true
          } else if (v === 'forward' || v === 'fwd' || v === '转发') {
            parsed.hasForward = true
          } else {
            keywordParts.push(token)
          }
          continue
        }
        case 'min-react':
        case 'react':
        case '赞': {
          const n = Number.parseInt(value, 10)
          if (Number.isFinite(n) && n > 0) parsed.minReactionCount = n
          continue
        }
        case 'time':
        case 'date':
        case '时间': {
          const range = parseFlexibleTimeSpec(value, now, tzOffset)
          if (range) {
            parsed.from = range.from
            parsed.to = range.to
          }
          continue
        }
        case 'recalled':
        case '撤回':
          parsed.includeRecalled = isTruthyFlag(value)
          continue
        case 'bot':
          parsed.includeBot = isTruthyFlag(value)
          continue
        case 'kw':
        case 'keyword':
        case '关键词':
          keywordParts.push(value)
          continue
        default:
          // Keep unknown colon expressions (like "http://..." or "error:503") as literal keyword
          keywordParts.push(token)
          continue
      }
    }

    if (MONTH_RANGE_RE.test(token) || SINGLE_MONTH_RE.test(token) || DATE_OR_RANGE_RE.test(token)) {
      const range = parseFlexibleTimeSpec(token, now, tzOffset)
      if (range) {
        parsed.from = range.from
        parsed.to = range.to
        continue
      }
    }

    keywordParts.push(token)
  }

  if (keywordParts.length > 0) {
    parsed.keyword = keywordParts.join(' ').trim()
    parsed.highlightTerms = [...new Set(keywordParts.map((p) => p.trim()).filter((p) => p.length > 0))]
  }

  return parsed
}

function resolveUserIdsAcrossGuilds(
  query: string,
  guildIds: string[],
  iridium: IridiumServiceApi,
): string[] {
  const trimmed = query.trim()
  if (!trimmed) return []
  if (/^\d{5,}$/.test(trimmed)) return [trimmed]

  const found = new Set<string>()
  for (const gid of guildIds) {
    for (const hit of iridium.resolveUserByName(gid, trimmed)) {
      found.add(hit.user_id)
    }
  }
  return [...found]
}

export function executeFastSearch(
  iridium: IridiumServiceApi,
  parsed: ParsedSearchQuery,
  params: {
    guildIds: string[]
    limit?: number
    offset?: number
    includeRecalled?: boolean
    includeBot?: boolean
  },
): FastSearchResult {
  const filter: MessageQuery = {
    guildIds: params.guildIds,
    from: parsed.from,
    to: parsed.to,
    keyword: parsed.keyword,
    linkDomain: parsed.linkDomain,
    hasMedia: parsed.hasMedia,
    hasLink: parsed.hasLink,
    hasFile: parsed.hasFile,
    hasForward: parsed.hasForward,
    minReactionCount: parsed.minReactionCount,
    includeRecalled: params.includeRecalled ?? parsed.includeRecalled ?? false,
    includeBot: params.includeBot ?? parsed.includeBot ?? false,
  }

  if (parsed.senderQuery) {
    const ids = resolveUserIdsAcrossGuilds(parsed.senderQuery, params.guildIds, iridium)
    if (ids.length > 0) {
      filter.userIds = ids
    } else {
      filter.senderNameQuery = parsed.senderQuery
    }
  }

  if (parsed.mentionsQuery) {
    const ids = resolveUserIdsAcrossGuilds(parsed.mentionsQuery, params.guildIds, iridium)
    if (ids.length === 0) {
      return {
        parsed,
        total: 0,
        stats: { total: 0, earliestTimestamp: null, latestTimestamp: null, byMonth: [], byUser: [] },
        messages: [],
        links: [],
      }
    }
    filter.mentionsUserId = ids[0]
  }

  if (parsed.replyToQuery) {
    const ids = resolveUserIdsAcrossGuilds(parsed.replyToQuery, params.guildIds, iridium)
    if (ids.length === 0) {
      return {
        parsed,
        total: 0,
        stats: { total: 0, earliestTimestamp: null, latestTimestamp: null, byMonth: [], byUser: [] },
        messages: [],
        links: [],
      }
    }
    filter.replyToUserId = ids[0]
  }

  const stats = iridium.searchMessageStats(filter)
  const messages = iridium.queryMessages({
    ...filter,
    order: 'desc',
    limit: params.limit ?? 30,
    offset: params.offset ?? 0,
    expand: {
      senderSnapshot: true,
      media: true,
      reactions: true,
      reply: true,
      forwardTree: true,
    },
  })

  const links =
    parsed.linkDomain || parsed.hasLink
      ? iridium.queryLinks({
          guildIds: params.guildIds,
          from: parsed.from,
          to: parsed.to,
          userIds: filter.userIds,
          domain: parsed.linkDomain,
          keyword: parsed.keyword,
          includeRecalled: filter.includeRecalled,
          includeBot: filter.includeBot,
          order: 'desc',
          limit: params.limit ?? 30,
        })
      : []

  return {
    parsed,
    total: stats.total,
    stats,
    messages,
    links,
  }
}
