import type { MediaDataUriMap, ReportTopicModel, ReportViewModel } from '../types'
import { escapeHtml, sanitizeHttpUrl } from '../utils/sanitize'
import { formatTimeHm } from '../summary/preprocess'

export const EDITORIAL_BASE_CSS = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --bg: #F6F7F9;
    --card: #FFFFFF;
    --ink: #1D2430;
    --muted: #667085;
    --subtle: #8C96A6;
    --line: #E6E9EF;
    --accent: #3B5B7C;
    --accent-soft: #EEF3F8;
    --quote-bg: #F8FAFC;
    --chip-bg: #F1F4F8;
  }
  html, body {
    background: var(--bg);
    color: var(--ink);
    font-family: "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", sans-serif;
    -webkit-font-smoothing: antialiased;
    font-size: 13.5px;
    line-height: 1.58;
  }
  .page-canvas {
    width: 420px;
    background: var(--bg);
    padding: 16px 14px 20px;
  }
  .masthead {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 16px;
    padding: 16px 16px 14px;
    margin-bottom: 12px;
  }
  .masthead-top {
    display: flex;
    align-items: center;
    gap: 11px;
    margin-bottom: 12px;
  }
  .guild-avatar {
    width: 42px;
    height: 42px;
    border-radius: 12px;
    object-fit: cover;
    background: var(--accent-soft);
    border: 1px solid var(--line);
    flex-shrink: 0;
  }
  .guild-avatar-fallback {
    width: 42px;
    height: 42px;
    border-radius: 12px;
    background: var(--accent);
    color: #fff;
    font-weight: 700;
    font-size: 16px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .masthead-meta { min-width: 0; flex: 1; }
  .masthead-title {
    font-size: 16px;
    font-weight: 700;
    color: var(--ink);
    line-height: 1.3;
    word-break: break-word;
  }
  .masthead-sub {
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 2px;
  }
  .brand-pill {
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: var(--accent);
    background: var(--accent-soft);
    border-radius: 999px;
    padding: 3px 8px;
    flex-shrink: 0;
  }
  .metrics-row {
    display: flex;
    gap: 8px;
    margin-bottom: 10px;
  }
  .metric-box {
    flex: 1;
    background: var(--quote-bg);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 6px 8px;
    text-align: center;
  }
  .metric-val {
    font-size: 15px;
    font-weight: 700;
    color: var(--accent);
    line-height: 1.25;
  }
  .metric-lbl {
    font-size: 10.5px;
    color: var(--muted);
  }
  .sparkline-wrap {
    margin: 8px 0 10px;
    padding: 8px 10px 6px;
    background: var(--quote-bg);
    border-radius: 10px;
  }
  .sparkline-bars {
    display: flex;
    align-items: flex-end;
    gap: 3px;
    height: 28px;
  }
  .spark-bar {
    flex: 1;
    background: #C5D2DF;
    border-radius: 2px 2px 0 0;
    min-height: 2px;
  }
  .spark-bar.peak { background: var(--accent); }
  .sparkline-axis {
    display: flex;
    justify-content: space-between;
    font-size: 9.5px;
    color: var(--subtle);
    margin-top: 4px;
  }
  .overview-text {
    font-size: 12.5px;
    color: #364152;
    line-height: 1.6;
    border-top: 1px dashed var(--line);
    padding-top: 10px;
  }
  .cont-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 4px 10px;
    margin-bottom: 10px;
    border-bottom: 1px solid var(--line);
    font-size: 11.5px;
    color: var(--muted);
  }
  .cont-header strong {
    color: var(--ink);
    font-weight: 700;
  }
  .topic-card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 14px 14px 13px;
    margin-bottom: 11px;
  }
  .topic-head {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin-bottom: 7px;
  }
  .topic-num {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 21px;
    height: 21px;
    padding: 0 5px;
    border-radius: 7px;
    background: var(--accent);
    color: #fff;
    font-size: 11px;
    font-weight: 700;
    margin-top: 1px;
    flex-shrink: 0;
  }
  .topic-title {
    font-size: 14.5px;
    font-weight: 700;
    color: var(--ink);
    line-height: 1.35;
    word-break: break-word;
  }
  .topic-meta {
    font-size: 11px;
    color: var(--subtle);
    margin: 0 0 8px 29px;
  }
  .topic-summary {
    font-size: 13px;
    color: #2C3545;
    line-height: 1.64;
    word-break: break-word;
  }
  .media-grid {
    display: grid;
    gap: 6px;
    margin-top: 10px;
  }
  .media-grid.cols-1 { grid-template-columns: 1fr; }
  .media-grid.cols-2 { grid-template-columns: 1fr 1fr; }
  .media-thumb {
    width: 100%;
    max-height: 220px;
    object-fit: cover;
    border-radius: 9px;
    border: 1px solid var(--line);
    display: block;
    background: var(--quote-bg);
  }
  .quote-list {
    margin-top: 10px;
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .quote-group {
    background: var(--quote-bg);
    border-left: 3px solid var(--accent);
    border-radius: 0 9px 9px 0;
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .quote-line {
    display: flex;
    gap: 7px;
    align-items: flex-start;
  }
  .quote-avatar {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    object-fit: cover;
    flex-shrink: 0;
    background: #DDE4EC;
    margin-top: 1px;
  }
  .quote-avatar-fallback {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: #D7E1EC;
    color: var(--accent);
    font-size: 10px;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 1px;
  }
  .quote-body { min-width: 0; flex: 1; font-size: 12px; color: #344054; line-height: 1.5; }
  .quote-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 10.5px;
    color: var(--subtle);
    margin-bottom: 1px;
  }
  .quote-author { color: var(--accent); font-weight: 700; }
  .react-badge {
    font-size: 10px;
    color: var(--accent);
    background: var(--accent-soft);
    border-radius: 999px;
    padding: 0 6px;
    font-weight: 600;
  }
  .link-chips {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin-top: 9px;
  }
  .link-chip {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 9px;
    background: var(--chip-bg);
    border: 1px solid var(--line);
    border-radius: 8px;
    font-size: 11.5px;
    color: #2C3E50;
    text-decoration: none;
    word-break: break-word;
  }
  .link-domain {
    font-size: 10px;
    font-weight: 700;
    color: var(--accent);
    background: #FFFFFF;
    border: 1px solid var(--line);
    border-radius: 5px;
    padding: 1px 5px;
    flex-shrink: 0;
  }
  .link-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tag-row {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 9px;
  }
  .tag-pill {
    font-size: 10px;
    color: var(--muted);
    background: var(--bg);
    border-radius: 5px;
    padding: 1px 6px;
  }
  .misc-card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 12px 14px;
    margin-bottom: 11px;
  }
  .misc-title {
    font-size: 12.5px;
    font-weight: 700;
    color: var(--accent);
    margin-bottom: 6px;
  }
  .misc-item {
    font-size: 12px;
    color: #364152;
    padding: 4px 0;
    border-top: 1px dashed var(--line);
    word-break: break-word;
  }
  .misc-item:first-of-type { border-top: none; }
  .page-footer {
    text-align: center;
    font-size: 10.5px;
    color: var(--subtle);
    padding: 4px 0 0;
  }
`

/**
 * Pure pagination helper: assigns whole card indices to pages without ever
 * splitting a card across pages.
 */
export function planTopicPages(
  cardHeights: number[],
  firstHeaderHeight: number,
  contHeaderHeight: number,
  maxPageHeight: number,
): number[][] {
  if (cardHeights.length === 0) return [[]]
  const limit = Math.max(400, maxPageHeight)
  const pages: number[][] = []
  let currentPage: number[] = []
  let usedHeight = firstHeaderHeight

  for (let i = 0; i < cardHeights.length; i += 1) {
    const cardH = Math.max(0, cardHeights[i])
    if (currentPage.length > 0 && usedHeight + cardH > limit) {
      pages.push(currentPage)
      currentPage = [i]
      usedHeight = contHeaderHeight + cardH
    } else {
      currentPage.push(i)
      usedHeight += cardH
    }
  }
  if (currentPage.length > 0) {
    pages.push(currentPage)
  }
  return pages
}

function renderAvatar(sha256: string | null | undefined, label: string, mediaMap: MediaDataUriMap, cls: string, fallbackCls: string): string {
  const uri = sha256 ? mediaMap[sha256] : undefined
  if (uri && uri.startsWith('data:image/')) {
    return `<img class="${cls}" src="${escapeHtml(uri)}" alt="" />`
  }
  const initial = [...label][0] ?? '群'
  return `<div class="${fallbackCls}">${escapeHtml(initial)}</div>`
}

function renderSparkline(hourly: number[]): string {
  const buckets = hourly.length === 24 ? hourly : new Array<number>(24).fill(0)
  const max = Math.max(1, ...buckets)
  const bars = buckets
    .map((v) => {
      const pct = Math.max(6, Math.round((v / max) * 100))
      const cls = v >= max * 0.75 && v > 0 ? 'spark-bar peak' : 'spark-bar'
      return `<div class="${cls}" style="height:${pct}%"></div>`
    })
    .join('')
  return `
    <div class="sparkline-wrap">
      <div class="sparkline-bars">${bars}</div>
      <div class="sparkline-axis"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:59</span></div>
    </div>
  `
}

export function renderMastheadHtml(vm: ReportViewModel, mediaMap: MediaDataUriMap): string {
  return `
    <header class="masthead" data-role="masthead">
      <div class="masthead-top">
        ${renderAvatar(vm.guildAvatarSha256, vm.guildName, mediaMap, 'guild-avatar', 'guild-avatar-fallback')}
        <div class="masthead-meta">
          <div class="masthead-title">${escapeHtml(vm.guildName)}</div>
          <div class="masthead-sub">${escapeHtml(vm.dateLabel)}</div>
        </div>
        <span class="brand-pill">YTTRIUM</span>
      </div>
      <div class="metrics-row">
        <div class="metric-box"><div class="metric-val">${vm.stats.totalMessages}</div><div class="metric-lbl">消息数</div></div>
        <div class="metric-box"><div class="metric-val">${vm.stats.activeUsers}</div><div class="metric-lbl">活跃群友</div></div>
        <div class="metric-box"><div class="metric-val">${vm.stats.topicCount}</div><div class="metric-lbl">话题数</div></div>
      </div>
      ${renderSparkline(vm.stats.hourlyDistribution)}
      <p class="overview-text">${escapeHtml(vm.overview)}</p>
    </header>
  `
}

export function renderContinuationHeaderHtml(vm: ReportViewModel, pageNum: number, totalPages: number): string {
  return `
    <div class="cont-header" data-role="cont-header">
      <strong>${escapeHtml(vm.guildName)}</strong>
      <span>${escapeHtml(vm.dateLabel)} · ${pageNum}/${totalPages}</span>
    </div>
  `
}

export function renderTopicCardHtml(
  topic: ReportTopicModel,
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
  interactive = false,
): string {
  const startHm = formatTimeHm(topic.startTs, vm.tzOffsetMinutes)
  const endHm = formatTimeHm(topic.endTs, vm.tzOffsetMinutes)
  const spanLabel = startHm === endHm ? startHm : `${startHm}–${endHm}`
  const meta = `${spanLabel} · ${topic.participantCount} 人参与 · ${topic.messageCount} 条消息`

  const thumbItems = topic.media
    .map((m) => ({ media: m, uri: mediaMap[m.sha256] }))
    .filter((x): x is { media: ReportTopicModel['media'][number]; uri: string } => Boolean(x.uri && x.uri.startsWith('data:image/')))
    .slice(0, 2)

  const mediaHtml =
    thumbItems.length > 0
      ? `<div class="media-grid cols-${thumbItems.length}">${thumbItems
          .map((x) => `<img class="media-thumb" src="${escapeHtml(x.uri)}" alt="${escapeHtml(x.media.visionSummary ?? '')}" />`)
          .join('')}</div>`
      : ''

  const quotesHtml =
    topic.quotes.length > 0
      ? `<div class="quote-list">${topic.quotes
          .map(
            (group) =>
              `<div class="quote-group">${group.lines
                .map((line) => {
                  const hm = formatTimeHm(line.timestamp, vm.tzOffsetMinutes)
                  const react = line.reactionCount > 0 ? `<span class="react-badge">赞 ${line.reactionCount}</span>` : ''
                  return `<div class="quote-line">
                    ${renderAvatar(line.avatarSha256, line.senderName, mediaMap, 'quote-avatar', 'quote-avatar-fallback')}
                    <div class="quote-body">
                      <div class="quote-meta"><span class="quote-author">${escapeHtml(line.senderName)}</span><span>${escapeHtml(hm)}</span>${react}</div>
                      <div>${escapeHtml(line.text)}</div>
                    </div>
                  </div>`
                })
                .join('')}</div>`,
          )
          .join('')}</div>`
      : ''

  const linksHtml =
    topic.links.length > 0
      ? `<div class="link-chips">${topic.links
          .map((l) => {
            const safeUrl = sanitizeHttpUrl(l.url)
            if (!safeUrl) return ''
            const label = escapeHtml(l.title || safeUrl)
            const domain = escapeHtml(l.domain)
            if (interactive) {
              return `<div class="link-chip-row">
                <a class="link-chip" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">
                  <span class="link-domain">${domain}</span>
                  <span class="link-title">${label}</span>
                </a>
                <button class="copy-btn" type="button" data-copy="${escapeHtml(safeUrl)}">复制</button>
              </div>`
            }
            return `<div class="link-chip"><span class="link-domain">${domain}</span><span class="link-title">${label}</span></div>`
          })
          .join('')}</div>`
      : ''

  const tagsHtml =
    interactive && topic.tags.length > 0
      ? `<div class="tag-row">${topic.tags.map((tag) => `<span class="tag-pill">#${escapeHtml(tag)}</span>`).join('')}</div>`
      : ''

  const anchorHtml =
    interactive && topic.anchors.length > 0
      ? `<details class="anchor-details"><summary>查看锚点消息（${topic.anchors.length}）</summary><div class="anchor-list">${topic.anchors.map((s) => `#${s}`).join(' · ')}</div></details>`
      : ''

  return `
    <article class="topic-card" data-role="card">
      <div class="topic-head">
        <span class="topic-num">${topic.index}</span>
        <h2 class="topic-title">${escapeHtml(topic.title)}</h2>
      </div>
      <div class="topic-meta">${escapeHtml(meta)}</div>
      <p class="topic-summary">${escapeHtml(topic.summary)}</p>
      ${mediaHtml}
      ${quotesHtml}
      ${linksHtml}
      ${tagsHtml}
      ${anchorHtml}
    </article>
  `
}

export function renderMiscCardHtml(vm: ReportViewModel): string {
  if (vm.misc.length === 0) return ''
  const items = vm.misc
    .map((m) => {
      const safeUrl = sanitizeHttpUrl(m.url)
      const who = m.senderName ? `<strong>${escapeHtml(m.senderName)}：</strong>` : ''
      const content = safeUrl
        ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);text-decoration:none;">${escapeHtml(m.text)}</a>`
        : escapeHtml(m.text)
      return `<div class="misc-item">${who}${content}</div>`
    })
    .join('')
  return `
    <section class="misc-card" data-role="card">
      <div class="misc-title">其他拾遗</div>
      ${items}
    </section>
  `
}

export function renderFooterHtml(vm: ReportViewModel, pageNum: number, totalPages: number): string {
  const pageTag = totalPages > 1 ? ` · 第 ${pageNum}/${totalPages} 页` : ''
  return `<footer class="page-footer">Yttrium × Iridium · ${escapeHtml(vm.dateLabel)}${pageTag}</footer>`
}

export function buildMeasureDocumentHtml(
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
  viewportWidth = 420,
): string {
  const cards = [
    ...vm.topics.map((t) => renderTopicCardHtml(t, vm, mediaMap, false)),
    ...(vm.misc.length > 0 ? [renderMiscCardHtml(vm)] : []),
  ]
  const widthCss = `.page-canvas{width:${Math.max(320, Math.min(720, Math.trunc(viewportWidth)))}px;}`
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>${EDITORIAL_BASE_CSS}${widthCss}</style></head><body><div class="page-canvas" id="root">${renderMastheadHtml(vm, mediaMap)}${renderContinuationHeaderHtml(vm, 2, 2)}${cards.join('')}${renderFooterHtml(vm, 1, 1)}</div></body></html>`
}

export function buildPageHtml(
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
  cardIndices: number[],
  pageNum: number,
  totalPages: number,
  viewportWidth = 420,
): string {
  const allCards = [
    ...vm.topics.map((t) => renderTopicCardHtml(t, vm, mediaMap, false)),
    ...(vm.misc.length > 0 ? [renderMiscCardHtml(vm)] : []),
  ]
  const header =
    pageNum === 1
      ? renderMastheadHtml(vm, mediaMap)
      : renderContinuationHeaderHtml(vm, pageNum, totalPages)
  const selected = cardIndices.map((idx) => allCards[idx] ?? '').join('')
  const widthCss = `.page-canvas{width:${Math.max(320, Math.min(720, Math.trunc(viewportWidth)))}px;}`
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>${EDITORIAL_BASE_CSS}${widthCss}</style></head><body><div class="page-canvas">${header}${selected}${renderFooterHtml(vm, pageNum, totalPages)}</div></body></html>`
}
