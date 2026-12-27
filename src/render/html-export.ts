import type { MediaDataUriMap, ReportViewModel } from '../types'
import { escapeHtml } from '../utils/sanitize'
import {
  EDITORIAL_BASE_CSS,
  renderFooterHtml,
  renderMastheadHtml,
  renderMiscCardHtml,
  renderTopicCardHtml,
} from './template'

const STANDALONE_EXTRA_CSS = `
  body { padding: 18px 12px 36px; }
  .standalone-shell {
    max-width: 520px;
    margin: 0 auto;
    background: var(--bg);
  }
  .page-canvas { width: 100%; padding: 0; }
  .link-chip-row { display: flex; gap: 6px; align-items: stretch; }
  .link-chip-row .link-chip { flex: 1; min-width: 0; }
  .copy-btn {
    border: 1px solid var(--line);
    background: #FFFFFF;
    color: var(--accent);
    border-radius: 8px;
    padding: 0 9px;
    font-size: 11px;
    font-family: inherit;
    cursor: pointer;
    flex-shrink: 0;
  }
  .copy-btn:hover { background: var(--accent-soft); }
  .anchor-details {
    margin-top: 8px;
    font-size: 11px;
    color: var(--muted);
  }
  .anchor-details summary {
    cursor: pointer;
    user-select: none;
    color: var(--accent);
  }
  .anchor-list {
    margin-top: 4px;
    padding: 6px 8px;
    background: var(--quote-bg);
    border-radius: 6px;
    word-break: break-all;
  }
`

const COPY_SCRIPT = `
document.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('.copy-btn');
  if (!btn) return;
  const text = btn.getAttribute('data-copy') || '';
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = old; }, 1200);
  } catch {
    btn.textContent = '复制失败';
  }
});
`

export function buildStandaloneHtml(vm: ReportViewModel, mediaMap: MediaDataUriMap = {}): string {
  const topicCards = vm.topics.map((t) => renderTopicCardHtml(t, vm, mediaMap, true)).join('')
  const miscCard = renderMiscCardHtml(vm)

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(vm.title)}</title>
  <style>${EDITORIAL_BASE_CSS}${STANDALONE_EXTRA_CSS}</style>
</head>
<body>
  <div class="standalone-shell">
    <main class="page-canvas">
      ${renderMastheadHtml(vm, mediaMap)}
      ${topicCards}
      ${miscCard}
      ${renderFooterHtml(vm, 1, 1)}
    </main>
  </div>
  <script>${COPY_SCRIPT}</script>
</body>
</html>`
}
