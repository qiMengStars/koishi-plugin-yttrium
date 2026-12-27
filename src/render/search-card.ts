import type {
  EnrichedMessage,
  MediaDataUriMap,
  SearchCardItem,
  SearchCardViewModel,
  SearchDisplayMode,
} from '../types'
import {
  escapeHtml,
  formatMessageSemantics,
  sanitizeDisplayName,
  sanitizeHttpUrl,
} from '../utils/sanitize'
import { formatTimeHm, totalReactionCount } from '../summary/preprocess'
import { EDITORIAL_BASE_CSS, planTopicPages } from './template'

export { planTopicPages }

const SEARCH_CARD_CSS = `
  .search-header {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 16px;
    padding: 15px 15px 13px;
    margin-bottom: 11px;
  }
  .search-header-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 6px;
  }
  .search-title {
    font-size: 15px;
    font-weight: 700;
    color: var(--ink);
    word-break: break-word;
  }
  .search-meta {
    font-size: 11px;
    color: var(--muted);
    margin-bottom: 8px;
  }
  .search-answer {
    font-size: 13px;
    color: #2C3545;
    line-height: 1.62;
    white-space: pre-wrap;
    word-break: break-word;
    background: var(--accent-soft);
    border-radius: 10px;
    padding: 10px 11px;
    margin-top: 6px;
  }
  .hit-card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 13px;
    padding: 11px 12px;
    margin-bottom: 9px;
  }
  .hit-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 6px;
  }
  .hit-meta {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 11px;
    color: var(--subtle);
  }
  .hit-author { color: var(--accent); font-weight: 700; font-size: 12px; }
  .hit-seq {
    font-size: 10px;
    color: var(--muted);
    background: var(--bg);
    border-radius: 4px;
    padding: 0 5px;
  }
  .hit-text {
    font-size: 12.8px;
    color: #2C3545;
    line-height: 1.58;
    word-break: break-word;
    white-space: pre-wrap;
  }
  mark.hl {
    background: #FEF3C7;
    color: #92400E;
    padding: 0 2px;
    border-radius: 3px;
  }
`

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Matches search terms on the UNESCAPED raw text first, then HTML-escapes each
 * slice separately so HTML entities (&amp;, &lt;, &quot;) are never corrupted.
 */
export function highlightEscapedText(rawText: string, terms: string[]): string {
  const validTerms = [...new Set(terms.map((t) => t.trim()).filter((t) => t.length >= 1))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 8)
  if (validTerms.length === 0) return escapeHtml(rawText)

  const pattern = new RegExp(`(${validTerms.map(escapeRegExp).join('|')})`, 'gi')
  let result = ''
  let lastIndex = 0
  for (const match of rawText.matchAll(pattern)) {
    const start = match.index ?? 0
    if (start > lastIndex) {
      result += escapeHtml(rawText.slice(lastIndex, start))
    }
    result += `<mark class="hl">${escapeHtml(match[0])}</mark>`
    lastIndex = start + match[0].length
  }
  if (lastIndex < rawText.length) {
    result += escapeHtml(rawText.slice(lastIndex))
  }
  return result
}

export function chooseSearchDisplayMode(params: {
  requested: SearchDisplayMode
  kind: 'fast' | 'ask'
  answerLength: number
  itemCount: number
  hasImages: boolean
  isLinkOrFileHeavy: boolean
}): Exclude<SearchDisplayMode, 'auto'> {
  if (params.requested !== 'auto') return params.requested

  if (params.kind === 'fast') {
    if (params.isLinkOrFileHeavy || params.itemCount >= 20) return 'forward'
    if (params.itemCount <= 2) return 'text'
    if (params.hasImages && params.itemCount >= 3) return 'image'
    return 'forward'
  }

  // kind === 'ask'
  if (params.isLinkOrFileHeavy && params.answerLength < 220) return 'forward'
  if (params.hasImages || params.itemCount >= 4 || params.answerLength >= 260) return 'image'
  return 'text'
}

export function toSearchCardItems(
  messages: EnrichedMessage[],
  linkBySeq?: Map<number, Array<{ url: string; domain: string; title: string | null }>>,
): SearchCardItem[] {
  return messages.map((msg) => {
    const mediaSha256s = (msg.media ?? [])
      .filter((m) => m.sha256 && m.asset?.kind === 'image' && m.asset.file_status === 'stored')
      .map((m) => m.sha256 as string)
      .slice(0, 2)

    return {
      seq: msg.seq,
      msgId: msg.msg_id,
      userId: msg.user_id,
      senderName: sanitizeDisplayName(
        msg.senderSnapshot?.card,
        msg.senderSnapshot?.nickname,
        msg.user_id,
        14,
      ),
      avatarSha256: msg.senderSnapshot?.avatar_sha256 ?? null,
      timestamp: msg.timestamp,
      text: formatMessageSemantics(msg),
      mediaSha256s,
      links: linkBySeq?.get(msg.seq) ?? [],
      reactionCount: totalReactionCount(msg),
    }
  })
}

function formatItemDateTime(ts: number, tzOffsetMinutes: number): string {
  const d = new Date(ts + tzOffsetMinutes * 60_000)
  const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  return `${dateStr} ${formatTimeHm(ts, tzOffsetMinutes)}`
}

function renderHitCardHtml(
  item: SearchCardItem,
  vm: SearchCardViewModel,
  mediaMap: MediaDataUriMap,
  interactive: boolean,
): string {
  const avaUri = item.avatarSha256 ? mediaMap[item.avatarSha256] : undefined
  const avatarHtml =
    avaUri && avaUri.startsWith('data:image/')
      ? `<img class="quote-avatar" src="${escapeHtml(avaUri)}" alt="" />`
      : `<div class="quote-avatar-fallback">${escapeHtml([...item.senderName][0] ?? '群')}</div>`

  const reactBadge =
    item.reactionCount > 0 ? `<span class="react-badge">赞 ${item.reactionCount}</span>` : ''

  const thumbHtml = item.mediaSha256s
    .map((sha) => mediaMap[sha])
    .filter((uri): uri is string => Boolean(uri && uri.startsWith('data:image/')))
    .slice(0, 2)
  const mediaBlock =
    thumbHtml.length > 0
      ? `<div class="media-grid cols-${thumbHtml.length}">${thumbHtml
          .map((u) => `<img class="media-thumb" src="${escapeHtml(u)}" alt="" />`)
          .join('')}</div>`
      : ''

  const linksBlock =
    item.links.length > 0
      ? `<div class="link-chips">${item.links
          .map((l) => {
            const safeUrl = sanitizeHttpUrl(l.url)
            if (!safeUrl) return ''
            const label = escapeHtml(l.title || safeUrl)
            const domain = escapeHtml(l.domain)
            if (interactive) {
              return `<a class="link-chip" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer"><span class="link-domain">${domain}</span><span class="link-title">${label}</span></a>`
            }
            return `<div class="link-chip"><span class="link-domain">${domain}</span><span class="link-title">${label}</span></div>`
          })
          .join('')}</div>`
      : ''

  return `
    <article class="hit-card" data-role="card">
      <div class="hit-head">
        ${avatarHtml}
        <div class="hit-meta">
          <span class="hit-author">${escapeHtml(item.senderName)}</span>
          <span>${escapeHtml(formatItemDateTime(item.timestamp, vm.tzOffsetMinutes))}</span>
          <span class="hit-seq">#${item.seq}</span>
          ${reactBadge}
        </div>
      </div>
      <div class="hit-text">${highlightEscapedText(item.text, vm.highlightTerms)}</div>
      ${mediaBlock}
      ${linksBlock}
    </article>
  `
}

function renderSearchHeaderHtml(vm: SearchCardViewModel): string {
  const answerBlock = vm.answer
    ? `<div class="search-answer">${highlightEscapedText(vm.answer, vm.highlightTerms)}</div>`
    : ''
  return `
    <header class="search-header" data-role="masthead">
      <div class="search-header-top">
        <div class="search-title">${escapeHtml(vm.query)}</div>
        <span class="brand-pill">YTTRIUM SEARCH</span>
      </div>
      <div class="search-meta">${escapeHtml(vm.guildName)} · ${escapeHtml(vm.subtitle)}</div>
      ${answerBlock}
    </header>
  `
}

function renderSearchContHeaderHtml(vm: SearchCardViewModel, pageNum: number, totalPages: number): string {
  return `
    <div class="cont-header" data-role="cont-header">
      <strong>${escapeHtml(vm.guildName)} · 检索结果</strong>
      <span>${pageNum}/${totalPages}</span>
    </div>
  `
}

export function buildSearchMeasureDocumentHtml(
  vm: SearchCardViewModel,
  mediaMap: MediaDataUriMap,
  viewportWidth = 420,
): string {
  const cards = vm.items.map((item) => renderHitCardHtml(item, vm, mediaMap, false)).join('')
  const widthCss = `.page-canvas{width:${Math.max(320, Math.min(720, Math.trunc(viewportWidth)))}px;}`
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>${EDITORIAL_BASE_CSS}${SEARCH_CARD_CSS}${widthCss}</style></head><body><div class="page-canvas">${renderSearchHeaderHtml(vm)}${renderSearchContHeaderHtml(vm, 2, 2)}${cards}<footer class="page-footer">Yttrium × Iridium</footer></div></body></html>`
}

export function buildSearchPageHtml(
  vm: SearchCardViewModel,
  mediaMap: MediaDataUriMap,
  cardIndices: number[],
  pageNum: number,
  totalPages: number,
  viewportWidth = 420,
): string {
  const header =
    pageNum === 1 ? renderSearchHeaderHtml(vm) : renderSearchContHeaderHtml(vm, pageNum, totalPages)
  const cards = cardIndices
    .map((idx) => (vm.items[idx] ? renderHitCardHtml(vm.items[idx], vm, mediaMap, false) : ''))
    .join('')
  const footerTag = totalPages > 1 ? ` · 第 ${pageNum}/${totalPages} 页` : ''
  const widthCss = `.page-canvas{width:${Math.max(320, Math.min(720, Math.trunc(viewportWidth)))}px;}`
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>${EDITORIAL_BASE_CSS}${SEARCH_CARD_CSS}${widthCss}</style></head><body><div class="page-canvas">${header}${cards}<footer class="page-footer">Yttrium × Iridium · 共命中 ${vm.totalMatched} 条${footerTag}</footer></div></body></html>`
}

export function buildSearchStandaloneHtml(
  vm: SearchCardViewModel,
  mediaMap: MediaDataUriMap = {},
): string {
  const cards = vm.items.map((item) => renderHitCardHtml(item, vm, mediaMap, true)).join('')
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(vm.query)} · 检索结果</title>
  <style>${EDITORIAL_BASE_CSS}${SEARCH_CARD_CSS}body{padding:18px 12px 36px;}.page-canvas{max-width:520px;width:100%;margin:0 auto;padding:0;}</style>
</head>
<body>
  <main class="page-canvas">
    ${renderSearchHeaderHtml(vm)}
    ${cards}
    <footer class="page-footer">Yttrium × Iridium · 共命中 ${vm.totalMatched} 条</footer>
  </main>
</body>
</html>`
}
