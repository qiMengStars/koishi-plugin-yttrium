import type { EnrichedMessage, HydratedMediaItem } from '../types'

// Strip Bidi override/isolate chars, control chars, format chars, Hangul fillers (incl. NFKC \u1160), and Braille blank
const INVISIBLE_RE = /[\u115F\u1160\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u3164\uFFA0\u2800\p{Cc}\p{Cf}]/gu
const NEWLINE_RE = /[\r\n]+/g
const WHITESPACE_RE = /\s+/g

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

export function stripInvisibleAndControl(input: string): string {
  // Fold newlines BEFORE stripping \p{Cc} so \r\n becomes a space instead of concatenating words
  return input
    .replace(NEWLINE_RE, ' ')
    .replace(INVISIBLE_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .trim()
}

export function truncateGraphemes(input: string, maxGraphemes: number): string {
  if (maxGraphemes <= 0) return ''
  if (!graphemeSegmenter) {
    const codepoints = [...input]
    return codepoints.length <= maxGraphemes
      ? input
      : `${codepoints.slice(0, maxGraphemes).join('')}…`
  }

  const segments = [...graphemeSegmenter.segment(input)]
  if (segments.length <= maxGraphemes) return input
  return `${segments
    .slice(0, maxGraphemes)
    .map((s) => s.segment)
    .join('')}…`
}

export function sanitizeDisplayName(
  card?: string | null,
  nickname?: string | null,
  userId?: string | null,
  maxGraphemes = 14,
): string {
  const cleanedCard = card ? stripInvisibleAndControl(card) : ''
  if (cleanedCard) return truncateGraphemes(cleanedCard, maxGraphemes)

  const cleanedNick = nickname ? stripInvisibleAndControl(nickname) : ''
  if (cleanedNick) return truncateGraphemes(cleanedNick, maxGraphemes)

  const cleanedId = userId ? stripInvisibleAndControl(userId) : ''
  if (cleanedId) {
    const tail = cleanedId.length > 4 ? cleanedId.slice(-4) : cleanedId
    return `QQ_${tail}`
  }

  return 'QQ用户'
}

export function normalizeSearchText(input: string): string {
  return stripInvisibleAndControl(input.normalize('NFKC')).toLowerCase()
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function sanitizeHttpUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const trimmed = url.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

export function escapeFtsPhrase(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

/**
 * Rough token estimator calibrated for mixed CJK + ASCII chat logs.
 * CJK characters typically cost ~0.7–1.0 tokens; ASCII averages ~0.25–0.35 tokens/char.
 */
export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      cp >= 0x20000
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return Math.ceil(cjk * 0.9 + other * 0.3)
}

export function stripThinkBlocks(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/i, '').trim()
}

function summarizeMediaItem(
  item: HydratedMediaItem | undefined,
  options?: { segmentType?: 'image' | 'mface' | 'record' | 'video' | 'file'; fallbackHint?: string },
): string {
  const vision = item?.asset?.vision_summary ? stripInvisibleAndControl(item.asset.vision_summary) : ''
  const transcript = item?.asset?.transcript_text ? stripInvisibleAndControl(item.asset.transcript_text) : ''
  const ocr = item?.asset?.ocr_text ? stripInvisibleAndControl(item.asset.ocr_text) : ''
  const fileName = item?.file_name ? stripInvisibleAndControl(item.file_name) : ''
  const hint = item?.summary_hint
    ? stripInvisibleAndControl(item.summary_hint)
    : options?.fallbackHint
      ? stripInvisibleAndControl(options.fallbackHint)
      : ''
  const segType = options?.segmentType
  const kind = item?.asset?.kind

  if (segType === 'record' || kind === 'audio' || transcript) {
    return transcript ? `[语音: ${transcript}]` : '[语音]'
  }
  // Only treat as [文件] when explicitly a file segment or file asset — OneBot images/videos also carry file_name
  if (segType === 'file' || kind === 'file') {
    return fileName ? `[文件: ${fileName}]` : '[文件]'
  }
  if (segType === 'video' || kind === 'video') {
    return fileName ? `[视频: ${fileName}]` : '[视频]'
  }
  if (vision) {
    const label = segType === 'mface' || kind === 'sticker' || kind === 'animated' ? '表情' : '图片'
    return `[${label}: ${vision}]`
  }
  if (ocr) {
    return `[图片文字: ${ocr}]`
  }
  if (hint) {
    return `[图片: ${hint}]`
  }
  return segType === 'mface' || kind === 'sticker' || kind === 'animated' ? '[表情]' : '[图片]'
}

/**
 * Formats an EnrichedMessage into readable, semantic text while preserving
 * non-text payloads (images, stickers, audio, files, cards, forwards, mentions)
 * whose plain_text may be empty.
 */
export function formatMessageSemantics(msg: EnrichedMessage): string {
  const mediaById = new Map<number, HydratedMediaItem>()
  for (const item of msg.media ?? []) {
    mediaById.set(item.id, item)
  }

  const parts: string[] = []

  if (msg.segments && msg.segments.length > 0) {
    for (const seg of msg.segments) {
      switch (seg.type) {
        case 'text': {
          const text = stripInvisibleAndControl(seg.text)
          if (text) parts.push(text)
          break
        }
        case 'at': {
          const label = seg.name ? stripInvisibleAndControl(seg.name) : seg.user_id
          parts.push(`@${label === 'all' ? '全体成员' : label}`)
          break
        }
        case 'reply':
          // Reply link is emitted as structured arrow metadata in the preprocessor
          break
        case 'image': {
          const item = seg.media_ref_id !== undefined ? mediaById.get(seg.media_ref_id) : undefined
          parts.push(summarizeMediaItem(item, { segmentType: 'image', fallbackHint: seg.summary }))
          break
        }
        case 'mface': {
          const item = seg.media_ref_id !== undefined ? mediaById.get(seg.media_ref_id) : undefined
          parts.push(summarizeMediaItem(item, { segmentType: 'mface', fallbackHint: seg.summary ?? '商城表情' }))
          break
        }
        case 'face':
          parts.push(`[表情#${seg.id}]`)
          break
        case 'record': {
          const item = seg.media_ref_id !== undefined ? mediaById.get(seg.media_ref_id) : undefined
          parts.push(summarizeMediaItem(item, { segmentType: 'record' }))
          break
        }
        case 'video': {
          const item = seg.media_ref_id !== undefined ? mediaById.get(seg.media_ref_id) : undefined
          parts.push(summarizeMediaItem(item, { segmentType: 'video' }))
          break
        }
        case 'file': {
          const item = seg.media_ref_id !== undefined ? mediaById.get(seg.media_ref_id) : undefined
          const name = seg.file_name ? stripInvisibleAndControl(seg.file_name) : item?.file_name ?? ''
          parts.push(name ? `[文件: ${name}]` : '[文件]')
          break
        }
        case 'json':
        case 'xml': {
          const title = seg.title ? stripInvisibleAndControl(seg.title) : ''
          const prompt = seg.type === 'json' && seg.prompt ? stripInvisibleAndControl(seg.prompt) : ''
          const url = sanitizeHttpUrl(seg.url)
          const label = title || prompt || '分享卡片'
          parts.push(url ? `[分享: ${label}]` : `[卡片: ${label}]`)
          break
        }
        case 'poke':
          parts.push('[戳一戳]')
          break
        case 'markdown': {
          const md = stripInvisibleAndControl(seg.content)
          if (md) parts.push(md)
          break
        }
        case 'forward': {
          const count = msg.forwardTree?.length ?? 0
          const preview = (msg.forwardTree ?? [])
            .slice(0, 3)
            .map((node) => {
              const who = sanitizeDisplayName(node.sender_name, null, node.sender_id, 10)
              const body = stripInvisibleAndControl(node.plain_text)
              return body ? `${who}: ${truncateGraphemes(body, 28)}` : who
            })
            .filter(Boolean)
            .join(' | ')
          if (count > 0 && preview) {
            parts.push(`[合并转发(${count}条): ${preview}]`)
          } else {
            parts.push(count > 0 ? `[合并转发(${count}条)]` : '[合并转发]')
          }
          break
        }
        case 'inline_keyboard':
          break
        case 'unknown':
          if (seg.raw_type) parts.push(`[${seg.raw_type}]`)
          break
      }
    }
  }

  if (parts.length === 0) {
    const plain = stripInvisibleAndControl(msg.plain_text)
    if (plain) return plain
    if (msg.media && msg.media.length > 0) {
      return msg.media.map((m) => summarizeMediaItem(m)).join(' ')
    }
    return '[空消息]'
  }

  return stripInvisibleAndControl(parts.join(' '))
}
