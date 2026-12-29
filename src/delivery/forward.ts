import { h, type Element } from 'koishi'
import type { RenderedPage, SearchCardItem, SendImageFormat } from '../types'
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

/**
 * Wraps multi-page rendered summary/search image cards into a single merged-forward
 * message so pages stay in exact order without being interleaved by group chat.
 */
export function buildImagePagesForwardFragment(params: {
  pages: RenderedPage[]
  imageFormat: SendImageFormat
  botId?: string
  botName?: string
  headerText?: string
}): Element {
  const authorAttrs: Record<string, string> = {
    name: params.botName || 'Yttrium',
  }
  if (params.botId) {
    authorAttrs.id = params.botId
  }

  const nodes: Element[] = []
  if (params.headerText) {
    nodes.push(h('message', {}, [h('author', authorAttrs), params.headerText]))
  }
  for (const page of params.pages) {
    const usePng = params.imageFormat === 'png' || (page.webp.length === 0 && page.png.length > 0)
    const imgEl = h.image(usePng ? page.png : page.webp, usePng ? 'image/png' : 'image/webp')
    nodes.push(h('message', {}, [h('author', authorAttrs), imgEl]))
  }
  return h('message', { forward: true }, nodes)
}
