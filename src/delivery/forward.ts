import { h, type Element } from 'koishi'
import type { SearchCardItem } from '../types'
import { sanitizeHttpUrl } from '../utils/sanitize'
import { formatTimeHm } from '../summary/preprocess'

function formatItemDateTime(ts: number, tzOffsetMinutes: number): string {
  const d = new Date(ts + tzOffsetMinutes * 60_000)
  const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  return `${dateStr} ${formatTimeHm(ts, tzOffsetMinutes)}`
}

/**
 * Builds a Koishi merged-forward message fragment preserving sender names,
 * timestamps, and clickable URLs without flooding the group chat.
 */
export function buildMergedForwardFragment(
  items: SearchCardItem[],
  tzOffsetMinutes: number,
  headerText?: string,
): Element {
  const nodes: Element[] = []
  if (headerText) {
    nodes.push(h('message', { nickname: 'Yttrium' }, headerText))
  }
  for (const item of items) {
    const dt = formatItemDateTime(item.timestamp, tzOffsetMinutes)
    const linkLines = item.links
      .map((l) => {
        const safe = sanitizeHttpUrl(l.url)
        return safe ? `\n${safe}` : ''
      })
      .join('')
    const body = `[${dt} #${item.seq}]\n${item.text}${linkLines}`
    nodes.push(h('message', { userId: item.userId, nickname: item.senderName }, body))
  }
  return h('message', { forward: true }, nodes)
}
