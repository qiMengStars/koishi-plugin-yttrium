import type { IridiumServiceApi } from '../types'
import { normalizeSearchText, stripInvisibleAndControl } from './sanitize'

export type GuildResolveResult =
  | {
      status: 'matched'
      guildId: string
      displayName: string
      matchedBy: 'alias' | 'id' | 'name' | 'history'
    }
  | {
      status: 'ambiguous'
      candidates: Array<{ guildId: string; latestName: string; matchedName: string }>
    }
  | {
      status: 'not_found'
      available: Array<{ guildId: string; latestName: string }>
    }

function getDisplayName(iridium: IridiumServiceApi, guildId: string): string {
  const history = iridium.getGuildHistory(guildId)
  const latest = history.names[0]?.name
  const cleaned = latest ? stripInvisibleAndControl(latest) : ''
  return cleaned || guildId
}

/**
 * Resolves a guild query strictly without blind guessing:
 * 1. Custom alias exact match (NFKC + invisible-stripped)
 * 2. Exact guild ID match (score 100)
 * 3. Unique latest-name exact/partial match or unique historical match
 * Returns `ambiguous` when multiple guilds tie or partially match.
 */
export function resolveGuildTarget(
  query: string,
  iridium: IridiumServiceApi,
  guildAliases: Record<string, string> = {},
): GuildResolveResult {
  const trimmed = query.trim()
  const normQuery = normalizeSearchText(trimmed)
  if (!normQuery) {
    return {
      status: 'not_found',
      available: iridium
        .listGuilds()
        .slice(0, 15)
        .map((g) => ({ guildId: g.guildId, latestName: stripInvisibleAndControl(g.latestName) || g.guildId })),
    }
  }

  for (const [alias, targetId] of Object.entries(guildAliases)) {
    if (normalizeSearchText(alias) === normQuery && targetId.trim()) {
      const guildId = targetId.trim()
      return {
        status: 'matched',
        guildId,
        displayName: getDisplayName(iridium, guildId),
        matchedBy: 'alias',
      }
    }
  }

  const hits = iridium.resolveGuildByName(trimmed)
  if (hits.length === 0) {
    return {
      status: 'not_found',
      available: iridium
        .listGuilds()
        .slice(0, 15)
        .map((g) => ({ guildId: g.guildId, latestName: stripInvisibleAndControl(g.latestName) || g.guildId })),
    }
  }

  if (hits[0].matchScore === 100) {
    return {
      status: 'matched',
      guildId: hits[0].guildId,
      displayName: stripInvisibleAndControl(hits[0].latestName) || hits[0].guildId,
      matchedBy: 'id',
    }
  }

  if (hits.length === 1) {
    return {
      status: 'matched',
      guildId: hits[0].guildId,
      displayName: stripInvisibleAndControl(hits[0].latestName) || hits[0].guildId,
      matchedBy: hits[0].isLatestName ? 'name' : 'history',
    }
  }

  if (hits[0].matchScore === 90 && hits[1].matchScore < 90) {
    return {
      status: 'matched',
      guildId: hits[0].guildId,
      displayName: stripInvisibleAndControl(hits[0].latestName) || hits[0].guildId,
      matchedBy: 'name',
    }
  }

  return {
    status: 'ambiguous',
    candidates: hits.slice(0, 10).map((h) => ({
      guildId: h.guildId,
      latestName: stripInvisibleAndControl(h.latestName) || h.guildId,
      matchedName: stripInvisibleAndControl(h.matchedName) || h.guildId,
    })),
  }
}

export function formatGuildResolveError(query: string, res: Exclude<GuildResolveResult, { status: 'matched' }>): string {
  if (res.status === 'ambiguous') {
    const list = res.candidates
      .map((c) => `- ${c.latestName}（${c.guildId}）`)
      .join('\n')
    return `「${query}」匹配到多个群，请指定完整群号或更精确的群名：\n${list}`
  }
  if (res.available.length === 0) {
    return `未找到群「${query}」，本地数据库暂无已记录群。`
  }
  const list = res.available
    .map((g) => `- ${g.latestName}（${g.guildId}）`)
    .join('\n')
  return `未找到群「${query}」。已记录群：\n${list}`
}
