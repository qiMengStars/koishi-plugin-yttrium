import type { EnrichedMessage } from '../types'
import {
  estimateTokens,
  formatMessageSemantics,
  sanitizeDisplayName,
  stripInvisibleAndControl,
} from '../utils/sanitize'

export interface PreprocessedChunk {
  index: number
  startTs: number
  endTs: number
  messageCount: number
  estimatedTokens: number
  text: string
  seqs: number[]
}

export interface VisionCandidate {
  sha256: string
  msgSeq: number
  kind: string
  score: number
}

export interface PreprocessResult {
  nameMap: Map<string, string>
  suppressedUsers: Set<string>
  formattedLines: Array<{ seq: number; timestamp: number; line: string }>
  chunks: PreprocessedChunk[]
  visionCandidates: VisionCandidate[]
  totalEstimatedTokens: number
}

const AT_NUMERIC_RE = /@(\d{5,12})\b/g
const DOUBLE_IMG_RE = /\[图片:\s*\[图片\]\]/g
const DOUBLE_EMOJI_RE = /\[图片:\s*\[动画表情\]\]/g

/**
 * Replaces raw numeric @QQ mentions with resolved display names and strips
 * nested OneBot image placeholder artifacts like `[图片: [图片]]`.
 */
export function resolveAtMentions(text: string, nameMap: Map<string, string>): string {
  return text
    .replace(DOUBLE_IMG_RE, '[图片]')
    .replace(DOUBLE_EMOJI_RE, '[动画表情]')
    .replace(AT_NUMERIC_RE, (full, uid: string) => {
      const name = nameMap.get(uid)
      return name ? `@${name}` : full
    })
}

/**
 * Detects automated template-spam accounts (e.g. noisy third-party RP bots)
 * that repeatedly emit >= 4 long (>= 50 char) messages sharing the same
 * normalized 12-char opening prefix.
 */
export function detectRepetitiveSpamUsers(messages: EnrichedMessage[]): Set<string> {
  const byUserPrefix = new Map<string, Map<string, number>>()
  for (const msg of messages) {
    const raw = (msg.plain_text ?? '').replace(/[\s\p{P}\p{S}]+/gu, '')
    if ([...raw].length < 50) continue
    const prefix = [...raw].slice(0, 12).join('').toLowerCase()
    let counts = byUserPrefix.get(msg.user_id)
    if (!counts) {
      counts = new Map<string, number>()
      byUserPrefix.set(msg.user_id, counts)
    }
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1)
  }

  const spamUsers = new Set<string>()
  for (const [uid, counts] of byUserPrefix.entries()) {
    for (const c of counts.values()) {
      if (c >= 4) {
        spamUsers.add(uid)
        break
      }
    }
  }
  return spamUsers
}

/**
 * Rejects extreme aspect-ratio tall text screenshots (e.g. novel walls) or
 * ultra-wide strips that become unreadable thumbnails inside report cards.
 */
export function isReadableCardImage(width?: number | null, height?: number | null): boolean {
  if (!width || !height || width <= 0 || height <= 0) return true
  const ratio = height / width
  return ratio <= 1.75 && width / height <= 2.8
}

export function formatTimeHm(timestamp: number, tzOffsetMinutes: number): string {
  const shifted = new Date(timestamp + tzOffsetMinutes * 60_000)
  const hh = String(shifted.getUTCHours()).padStart(2, '0')
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function formatDateLabel(from: number, to: number, tzOffsetMinutes: number): string {
  const parts = (ts: number) => {
    const d = new Date(ts + tzOffsetMinutes * 60_000)
    const y = d.getUTCFullYear()
    const m = String(d.getUTCMonth() + 1).padStart(2, '0')
    const day = String(d.getUTCDate()).padStart(2, '0')
    const hh = d.getUTCHours()
    const mm = d.getUTCMinutes()
    const hhStr = String(hh).padStart(2, '0')
    const mmStr = String(mm).padStart(2, '0')
    return {
      y,
      hh,
      mm,
      dateStr: `${y}-${m}-${day}`,
      mdStr: `${m}-${day}`,
      hmStr: `${hhStr}:${mmStr}`,
    }
  }
  const start = parts(from)
  const end = parts(to)
  const isFullCalendarBounds =
    start.hh === 0 && start.mm === 0 && end.hh === 23 && end.mm === 59

  if (start.dateStr === end.dateStr) {
    return isFullCalendarBounds ? start.dateStr : `${start.dateStr} ${start.hmStr} ~ ${end.hmStr}`
  }
  if (isFullCalendarBounds) {
    return `${start.dateStr} ~ ${end.dateStr}`
  }
  if (start.y === end.y) {
    return `${start.dateStr} ${start.hmStr} ~ ${end.mdStr} ${end.hmStr}`
  }
  return `${start.dateStr} ${start.hmStr} ~ ${end.dateStr} ${end.hmStr}`
}

export function totalReactionCount(msg: EnrichedMessage): number {
  let sum = 0
  for (const r of msg.reactions ?? []) {
    if (r.count > 0) sum += r.count
  }
  return sum
}

/**
 * Assigns collision-safe short real nicknames (no opaque U1/U2 aliases).
 * Appends #<last4> only when two distinct userIds share the same cleaned display name.
 */
export function buildCollisionSafeNameMap(messages: EnrichedMessage[]): Map<string, string> {
  const latestBaseName = new Map<string, string>()
  for (const msg of messages) {
    const name = sanitizeDisplayName(
      msg.senderSnapshot?.card,
      msg.senderSnapshot?.nickname,
      msg.user_id,
      14,
    )
    latestBaseName.set(msg.user_id, name)
  }

  const usersByName = new Map<string, string[]>()
  for (const [userId, name] of latestBaseName.entries()) {
    const list = usersByName.get(name) ?? []
    list.push(userId)
    usersByName.set(name, list)
  }

  const result = new Map<string, string>()
  for (const [userId, name] of latestBaseName.entries()) {
    const owners = usersByName.get(name) ?? []
    if (owners.length > 1) {
      const tail = userId.length > 4 ? userId.slice(-4) : userId
      result.set(userId, `${name}#${tail}`)
    } else {
      result.set(userId, name)
    }
  }
  return result
}

const PURE_SHORT_BURST_RE = /^(?:[?？!！~～.。…·666草哈啊哇哦笑死牛啊绝了难绷好耶确实可以行]+|\[表情(?:#\d+)?\]|\[表情:[^\]]{1,12}\])$/u

function isPureBurstMessage(msg: EnrichedMessage, semanticText: string): boolean {
  if (msg.reply_to_msg_id) return false
  if (msg.has_link || msg.has_forward || msg.has_file) return false
  if (totalReactionCount(msg) >= 2) return false
  if (msg.segments.some((s) => s.type === 'at' || s.type === 'reply')) return false
  if (msg.segments.some((s) => s.type === 'image' && msg.media?.some((m) => m.id === s.media_ref_id && m.asset?.kind === 'image'))) {
    // Keep non-sticker normal images untouched
    return false
  }
  const trimmed = stripInvisibleAndControl(semanticText)
  if (!trimmed || [...trimmed].length > 16) return false
  return PURE_SHORT_BURST_RE.test(trimmed)
}

function summarizeBurstRun(run: Array<{ msg: EnrichedMessage; text: string }>): string {
  const uniqueUsers = new Set(run.map((r) => r.msg.user_id))
  const counts = new Map<string, number>()
  for (const item of run) {
    const key = item.text.startsWith('[表情') ? '表情' : item.text
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const topTokens = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([label, cnt]) => (label === '表情' ? `表情×${cnt}` : `"${label}"×${cnt}`))
    .join(', ')
  return `[+${uniqueUsers.size}人集中反应(${run.length}条): ${topTokens}]`
}

export function selectVisionCandidates(
  messages: EnrichedMessage[],
  maxCount: number,
): VisionCandidate[] {
  if (maxCount <= 0) return []

  const replyCounts = new Map<string, number>()
  for (const msg of messages) {
    if (msg.reply_to_msg_id) {
      replyCounts.set(msg.reply_to_msg_id, (replyCounts.get(msg.reply_to_msg_id) ?? 0) + 1)
    }
  }

  const bySha = new Map<string, VisionCandidate>()
  for (const msg of messages) {
    const replies = replyCounts.get(msg.msg_id) ?? 0
    const reacts = totalReactionCount(msg)

    for (const m of msg.media ?? []) {
      const asset = m.asset
      if (!asset || !m.sha256) continue
      if (asset.kind !== 'image') continue
      if (asset.file_status !== 'stored') continue
      if (asset.vision_summary && asset.vision_summary.trim().length > 0) continue

      const score = 10 + replies * 8 + reacts * 5 + (asset.width && asset.height && Math.max(asset.width, asset.height) >= 600 ? 4 : 0)
      const prev = bySha.get(m.sha256)
      if (!prev || score > prev.score) {
        bySha.set(m.sha256, {
          sha256: m.sha256,
          msgSeq: msg.seq,
          kind: asset.kind,
          score,
        })
      }
    }
  }

  return [...bySha.values()]
    .sort((a, b) => b.score - a.score || a.msgSeq - b.msgSeq)
    .slice(0, maxCount)
}

export function preprocessMessages(
  messages: EnrichedMessage[],
  options: {
    tzOffsetMinutes: number
    maxInputTokens: number
    silenceGapMinutes: number
    chunkOverlapMessages: number
    maxOnDemandVisionPerReport: number
    essenceMsgIds?: Set<string>
    ignoreUserIds?: string[]
  },
): PreprocessResult {
  const ordered = [...messages].sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq)
  const nameMap = buildCollisionSafeNameMap(ordered)

  const suppressedUsers = new Set<string>([
    ...(options.ignoreUserIds ?? []).map((id) => id.trim()).filter(Boolean),
    ...detectRepetitiveSpamUsers(ordered),
  ])
  const activeOrdered =
    suppressedUsers.size > 0
      ? ordered.filter((m) => !suppressedUsers.has(m.user_id))
      : ordered

  const seqByMsgId = new Map<string, number>()
  for (const msg of activeOrdered) {
    seqByMsgId.set(msg.msg_id, msg.seq)
  }

  const renderedEntries: Array<{ msg: EnrichedMessage; text: string; burst: boolean }> = activeOrdered.map(
    (msg) => {
      const semantic = resolveAtMentions(formatMessageSemantics(msg), nameMap)
      return {
        msg,
        text: semantic,
        burst: isPureBurstMessage(msg, semantic),
      }
    },
  )

  // Fidelity emotion aggregation: collapse only runs of >= 4 consecutive unquoted pure bursts
  const formattedLines: Array<{ seq: number; timestamp: number; line: string }> = []
  let i = 0
  while (i < renderedEntries.length) {
    const current = renderedEntries[i]
    if (current.burst) {
      let j = i
      while (j < renderedEntries.length && renderedEntries[j].burst) {
        j += 1
      }
      if (j - i >= 4) {
        const run = renderedEntries.slice(i, j)
        const hm = formatTimeHm(run[0].msg.timestamp, options.tzOffsetMinutes)
        formattedLines.push({
          seq: run[0].msg.seq,
          timestamp: run[0].msg.timestamp,
          line: `[${hm}] ${summarizeBurstRun(run)}`,
        })
        i = j
        continue
      }
    }

    const { msg, text } = current
    const hm = formatTimeHm(msg.timestamp, options.tzOffsetMinutes)
    const speaker = nameMap.get(msg.user_id) ?? sanitizeDisplayName(null, null, msg.user_id)
    const replySeq = msg.reply_to_msg_id ? seqByMsgId.get(msg.reply_to_msg_id) : undefined
    const replyTag = replySeq !== undefined ? ` ->#${replySeq}` : msg.reply_to_msg_id ? ' ->引用' : ''
    const reacts = totalReactionCount(msg)
    const reactTag = reacts > 0 ? ` [赞×${reacts}]` : ''
    const essenceTag = options.essenceMsgIds?.has(msg.msg_id) ? ' [精华]' : ''
    const mediaShaTags = (msg.media ?? [])
      .filter(
        (m) =>
          m.sha256 &&
          m.asset?.kind === 'image' &&
          m.asset?.file_status === 'stored' &&
          isReadableCardImage(m.asset.width, m.asset.height),
      )
      .map((m) => `[图id:${(m.sha256 as string).slice(0, 8)}]`)
      .join('')
    const mediaSuffix = mediaShaTags ? ` ${mediaShaTags}` : ''

    formattedLines.push({
      seq: msg.seq,
      timestamp: msg.timestamp,
      line: `[#${msg.seq} ${hm} ${speaker}${replyTag}] ${text}${mediaSuffix}${reactTag}${essenceTag}`,
    })
    i += 1
  }

  // Reserve room for system prompt + JSON output guidance
  const budgetTokens = Math.max(2000, Math.floor(options.maxInputTokens * 0.72))
  const silenceGapMs = Math.max(1, options.silenceGapMinutes) * 60_000
  const overlap = Math.max(0, options.chunkOverlapMessages)

  const lineTokens = formattedLines.map((l) => estimateTokens(l.line) + 1)
  const totalEstimatedTokens = lineTokens.reduce((a, b) => a + b, 0)

  const chunks: PreprocessedChunk[] = []
  if (formattedLines.length === 0) {
    return {
      nameMap,
      suppressedUsers,
      formattedLines,
      chunks: [],
      visionCandidates: [],
      totalEstimatedTokens: 0,
    }
  }

  if (totalEstimatedTokens <= budgetTokens) {
    chunks.push({
      index: 0,
      startTs: formattedLines[0].timestamp,
      endTs: formattedLines[formattedLines.length - 1].timestamp,
      messageCount: formattedLines.length,
      estimatedTokens: totalEstimatedTokens,
      text: formattedLines.map((l) => l.line).join('\n'),
      seqs: formattedLines.map((l) => l.seq),
    })
  } else {
    let start = 0
    while (start < formattedLines.length) {
      let acc = 0
      let end = start
      while (end < formattedLines.length && acc + lineTokens[end] <= budgetTokens) {
        acc += lineTokens[end]
        end += 1
      }
      if (end === start) end += 1

      if (end < formattedLines.length) {
        // Search back up to 30% of chunk span for the largest silence gap
        const searchStart = Math.max(start + 1, Math.floor(start + (end - start) * 0.7))
        let bestIdx = end
        let bestGap = -1
        for (let k = searchStart; k < end; k += 1) {
          const gap = formattedLines[k].timestamp - formattedLines[k - 1].timestamp
          if (gap > bestGap) {
            bestGap = gap
            bestIdx = k
          }
        }
        if (bestGap >= silenceGapMs || bestIdx > start + 1) {
          end = bestIdx
        }
      }

      const slice = formattedLines.slice(start, end)
      chunks.push({
        index: chunks.length,
        startTs: slice[0].timestamp,
        endTs: slice[slice.length - 1].timestamp,
        messageCount: slice.length,
        estimatedTokens: slice.reduce((sum, _, idx) => sum + lineTokens[start + idx], 0),
        text: slice.map((l) => l.line).join('\n'),
        seqs: slice.map((l) => l.seq),
      })

      if (end >= formattedLines.length) break
      start = Math.max(start + 1, end - overlap)
    }
  }

  return {
    nameMap,
    suppressedUsers,
    formattedLines,
    chunks,
    visionCandidates: selectVisionCandidates(activeOrdered, options.maxOnDemandVisionPerReport),
    totalEstimatedTokens,
  }
}
