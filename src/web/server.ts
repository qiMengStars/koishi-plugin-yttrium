import crypto from 'node:crypto'
import type { YttriumRepository } from '../db/repository'
import { buildStandaloneHtml } from '../render/html-export'
import { collectReportMediaDataUris } from '../render/puppeteer'
import { executeFastSearch, parseSearchQuery } from '../search/syntax'
import { EDITORIAL_BASE_CSS } from '../render/template'
import { stripInvisibleAndControl } from '../utils/sanitize'
import type {
  IridiumServiceApi,
  KoaContextLike,
  KoishiServerLike,
  WebPanelConfig,
} from '../types'

export const MIN_WEB_TOKEN_LENGTH = 16

export interface WebRequest {
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string | undefined>
}

export interface WebResponse {
  status: number
  headers: Record<string, string>
  body: string | Buffer
}

export function normalizePathPrefix(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed || trimmed === '/') return '/yttrium'
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

/**
 * Constant-time token comparison via SHA-256 digests so length differences
 * never leak through early returns.
 */
export function timingSafeTokenMatch(expected: string, actual: string): boolean {
  if (!expected || !actual) return false
  const digestA = crypto.createHash('sha256').update(expected, 'utf8').digest()
  const digestB = crypto.createHash('sha256').update(actual, 'utf8').digest()
  return crypto.timingSafeEqual(digestA, digestB)
}

function jsonRes(status: number, data: unknown): WebResponse {
  return {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
    body: JSON.stringify(data),
  }
}

function parseIntParam(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function buildArchiveSpaHtml(prefix: string): string {
  const safePrefix = JSON.stringify(prefix)
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Yttrium 群聊档案面板</title>
  <style>
    ${EDITORIAL_BASE_CSS}
    body { padding: 20px 14px 40px; }
    .app-shell { max-width: 820px; margin: 0 auto; }
    .panel { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 14px 16px; margin-bottom: 12px; }
    .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    input, select, button { font-family: inherit; font-size: 13px; border: 1px solid var(--line); border-radius: 8px; padding: 7px 10px; background: #fff; color: var(--ink); }
    input { flex: 1; min-width: 140px; }
    button { background: var(--accent); color: #fff; border-color: var(--accent); cursor: pointer; font-weight: 600; }
    button.ghost { background: #fff; color: var(--accent); }
    button.tab.active { background: var(--accent); color: #fff; }
    button.tab { background: var(--chip-bg); color: var(--ink); border-color: var(--line); }
    .row { padding: 9px 0; border-top: 1px dashed var(--line); }
    .row:first-of-type { border-top: none; }
    .meta { font-size: 11.5px; color: var(--muted); margin-top: 2px; }
    .link { color: var(--accent); text-decoration: none; word-break: break-all; }
    .hidden { display: none; }
    pre { white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: 12.5px; }
  </style>
</head>
<body>
  <div class="app-shell">
    <div class="panel">
      <div class="bar" style="justify-content:space-between;">
        <div>
          <strong style="font-size:17px;">Yttrium 只读档案面板</strong>
          <div class="meta">基于 Iridium 本地持久化数据库 · 强制令牌鉴权</div>
        </div>
        <span class="brand-pill">READ-ONLY</span>
      </div>
      <div class="bar" style="margin-top:10px;">
        <input id="tokenInput" type="password" placeholder="输入访问令牌（Bearer Token）" autocomplete="off" />
        <button id="saveTokenBtn" type="button">连接</button>
        <select id="guildSelect" style="min-width:160px;"></select>
      </div>
      <div id="statusMsg" class="meta" style="margin-top:6px;">请先输入访问令牌。</div>
    </div>

    <div id="mainPanel" class="hidden">
      <div class="panel bar">
        <button class="tab active" data-tab="reports" type="button">历次日报</button>
        <button class="tab" data-tab="links" type="button">链接资源库</button>
        <button class="tab" data-tab="search" type="button">两级检索</button>
      </div>

      <section id="tab-reports" class="panel"></section>

      <section id="tab-links" class="panel hidden">
        <div class="bar" style="margin-bottom:8px;">
          <input id="linkDomain" placeholder="域名（可选，如 github.com）" />
          <input id="linkQuery" placeholder="关键词（可选）" />
          <button id="loadLinksBtn" type="button">筛选</button>
        </div>
        <div id="linksBody"></div>
      </section>

      <section id="tab-search" class="panel hidden">
        <div class="bar" style="margin-bottom:8px;">
          <input id="searchInput" placeholder="支持正交语法，如 from:Alice domain:github.com koishi" />
          <button id="searchBtn" type="button">检索</button>
        </div>
        <div id="searchBody"></div>
      </section>

      <section id="contextPanel" class="panel hidden"></section>
    </div>
  </div>
  <script>
    const PREFIX = ${safePrefix};
    const tokenInput = document.getElementById('tokenInput');
    const guildSelect = document.getElementById('guildSelect');
    const statusMsg = document.getElementById('statusMsg');
    const mainPanel = document.getElementById('mainPanel');
    const contextPanel = document.getElementById('contextPanel');

    let token = sessionStorage.getItem('yttrium_token') || '';
    if (token) tokenInput.value = token;

    function esc(s) {
      return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }
    function safeUrl(u) {
      try { const p = new URL(u); return (p.protocol === 'http:' || p.protocol === 'https:') ? p.href : ''; } catch { return ''; }
    }
    async function api(path) {
      const res = await fetch(PREFIX + path, { headers: { Authorization: 'Bearer ' + token } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }
    async function loadGuilds() {
      const data = await api('/api/guilds');
      guildSelect.innerHTML = data.guilds.map(g => '<option value="' + esc(g.guildId) + '">' + esc(g.latestName) + ' (' + esc(g.messageCount) + ')</option>').join('');
      mainPanel.classList.remove('hidden');
      statusMsg.textContent = '已连接，共 ' + data.guilds.length + ' 个已记录群。';
      await loadReports();
    }
    async function loadReports() {
      const gid = guildSelect.value;
      const box = document.getElementById('tab-reports');
      if (!gid) { box.innerHTML = '<div class="meta">暂无群数据</div>'; return; }
      const data = await api('/api/reports?guildId=' + encodeURIComponent(gid) + '&limit=20');
      if (!data.reports.length) { box.innerHTML = '<div class="meta">该群暂无已归档日报。</div>'; return; }
      box.innerHTML = data.reports.map(r => '<div class="row"><div><strong>' + esc(r.title) + '</strong></div><div class="meta">' + esc(r.id) + '</div><pre style="margin-top:4px;">' + esc(r.overview) + '</pre></div>').join('');
    }
    async function loadLinks() {
      const gid = guildSelect.value;
      const d = document.getElementById('linkDomain').value.trim();
      const q = document.getElementById('linkQuery').value.trim();
      const params = new URLSearchParams({ guildId: gid, limit: '50' });
      if (d) params.set('domain', d);
      if (q) params.set('q', q);
      const data = await api('/api/links?' + params.toString());
      const box = document.getElementById('linksBody');
      if (!data.links.length) { box.innerHTML = '<div class="meta">未找到匹配链接。</div>'; return; }
      box.innerHTML = data.links.map(l => {
        const href = safeUrl(l.url);
        const a = href ? '<a class="link" target="_blank" rel="noopener noreferrer" href="' + esc(href) + '">' + esc(l.title || href) + '</a>' : esc(l.title || l.url);
        return '<div class="row"><div><span class="link-domain">' + esc(l.domain) + '</span> ' + a + '</div><div class="meta">' + esc(l.sender_card || l.sender_nickname || l.user_id) + ' · #' + esc(l.msg_seq) + '</div></div>';
      }).join('');
    }
    async function runSearch() {
      const gid = guildSelect.value;
      const q = document.getElementById('searchInput').value.trim();
      if (!q) return;
      const data = await api('/api/search?guildId=' + encodeURIComponent(gid) + '&q=' + encodeURIComponent(q) + '&limit=30');
      const box = document.getElementById('searchBody');
      const topicsHtml = data.topics.map(t => '<div class="row"><div><strong>[话题] ' + esc(t.title) + '</strong></div><pre>' + esc(t.summary) + '</pre></div>').join('');
      const msgsHtml = data.messages.map(m => '<div class="row"><div class="meta">#' + esc(m.seq) + ' · ' + esc(m.sender) + ' · ' + esc(new Date(m.timestamp).toLocaleString()) + ' <button class="ghost" style="padding:2px 6px;font-size:11px;" onclick="loadContext(' + Number(m.seq) + ')">上下文</button></div><pre>' + esc(m.plain_text) + '</pre></div>').join('');
      box.innerHTML = '<div class="meta" style="margin-bottom:6px;">话题命中 ' + data.topics.length + ' 条 · 原文全库共命中 ' + data.totalMessages + ' 条</div>' + topicsHtml + msgsHtml;
    }
    window.loadContext = async function(seq) {
      const data = await api('/api/context?seq=' + encodeURIComponent(seq) + '&before=8&after=8');
      contextPanel.classList.remove('hidden');
      contextPanel.innerHTML = '<strong>上下文展开（#' + esc(seq) + '）</strong>' + data.window.map(m => '<div class="row"><div class="meta">#' + esc(m.seq) + ' · ' + esc(m.user_id) + '</div><pre>' + esc(m.plain_text) + '</pre></div>').join('');
    };
    document.getElementById('saveTokenBtn').addEventListener('click', async () => {
      token = tokenInput.value.trim();
      sessionStorage.setItem('yttrium_token', token);
      try { await loadGuilds(); } catch (e) { statusMsg.textContent = '连接失败：' + e.message; mainPanel.classList.add('hidden'); }
    });
    guildSelect.addEventListener('change', () => loadReports().catch(e => statusMsg.textContent = e.message));
    document.getElementById('loadLinksBtn').addEventListener('click', () => loadLinks().catch(e => statusMsg.textContent = e.message));
    document.getElementById('searchBtn').addEventListener('click', () => runSearch().catch(e => statusMsg.textContent = e.message));
    document.querySelectorAll('.tab').forEach(btn => btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      ['reports','links','search'].forEach(id => document.getElementById('tab-' + id).classList.toggle('hidden', id !== btn.dataset.tab));
      if (btn.dataset.tab === 'links') loadLinks().catch(e => statusMsg.textContent = e.message);
    }));
    if (token) loadGuilds().catch(e => statusMsg.textContent = '连接失败：' + e.message);
  </script>
</body>
</html>`
}

const SAFE_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

function safeDecodeParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

function sanitizeContextMessage(msg: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...msg }
  if (Array.isArray(copy.media)) {
    copy.media = copy.media.map((item) => {
      if (!item || typeof item !== 'object') return item
      const m = { ...(item as Record<string, unknown>) }
      delete m.source_url
      if (m.asset && typeof m.asset === 'object') {
        const a = { ...(m.asset as Record<string, unknown>) }
        delete a.local_path
        m.asset = a
      }
      return m
    })
  }
  return copy
}

export interface WebArchiveHandlerDeps {
  iridium: IridiumServiceApi
  repo: YttriumRepository
  config: WebPanelConfig
  tzOffsetMinutes?: number
}

export class WebArchiveHandler {
  readonly prefix: string
  private readonly spaHtml: string

  constructor(private readonly deps: WebArchiveHandlerDeps) {
    this.prefix = normalizePathPrefix(deps.config.pathPrefix)
    this.spaHtml = buildArchiveSpaHtml(this.prefix)
  }

  private extractProvidedToken(req: WebRequest): string {
    const auth = req.headers.authorization ?? req.headers.Authorization
    if (auth) {
      const m = /^Bearer\s+(.+)$/i.exec(auth.trim())
      if (m) return m[1].trim()
    }
    const headerToken = req.headers['x-yttrium-token'] ?? req.headers['X-Yttrium-Token']
    if (headerToken) return headerToken.trim()
    if (this.deps.config.allowQueryToken && req.query.token) {
      return req.query.token.trim()
    }
    return ''
  }

  async handle(req: WebRequest): Promise<WebResponse> {
    if (req.method.toUpperCase() !== 'GET') {
      return jsonRes(405, { error: 'Method Not Allowed' })
    }

    const reqPath = req.path.replace(/\/+$/, '') || '/'
    if (reqPath === this.prefix) {
      return {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
        body: this.spaHtml,
      }
    }

    const apiPrefix = `${this.prefix}/api/`
    if (!reqPath.startsWith(apiPrefix)) {
      return jsonRes(404, { error: 'Not Found' })
    }

    const provided = this.extractProvidedToken(req)
    if (!timingSafeTokenMatch(this.deps.config.token.trim(), provided)) {
      return jsonRes(401, { error: 'Unauthorized' })
    }

    const subPath = reqPath.slice(apiPrefix.length)
    const { iridium, repo } = this.deps
    const tzOffset = this.deps.tzOffsetMinutes ?? 480

    if (subPath === 'guilds') {
      const guilds = iridium.listGuilds().map((g) => ({
        ...g,
        latestName: stripInvisibleAndControl(g.latestName) || g.guildId,
      }))
      return jsonRes(200, { guilds })
    }

    if (subPath === 'reports') {
      const guildId = (req.query.guildId ?? '').trim()
      if (!guildId) return jsonRes(400, { error: 'guildId is required' })
      const limit = parseIntParam(req.query.limit, 20, 1, 100)
      const offset = parseIntParam(req.query.offset, 0, 0, 10_000)
      const reports = repo.listReports(guildId, limit, offset)
      return jsonRes(200, { reports })
    }

    const reportHtmlMatch = /^reports\/([^/]+)\/html$/.exec(subPath)
    if (reportHtmlMatch) {
      const id = safeDecodeParam(reportHtmlMatch[1])
      if (id === null) return jsonRes(400, { error: 'Malformed report id' })
      const vm = repo.getReportViewModel(id)
      if (!vm) return jsonRes(404, { error: 'Report not found' })
      const mediaMap = await collectReportMediaDataUris(vm, iridium)
      const html = buildStandaloneHtml(vm, mediaMap)
      return {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
        body: html,
      }
    }

    const reportMatch = /^reports\/([^/]+)$/.exec(subPath)
    if (reportMatch) {
      const id = safeDecodeParam(reportMatch[1])
      if (id === null) return jsonRes(400, { error: 'Malformed report id' })
      const vm = repo.getReportViewModel(id)
      if (!vm) return jsonRes(404, { error: 'Report not found' })
      return jsonRes(200, { report: vm })
    }

    if (subPath === 'links') {
      const guildId = (req.query.guildId ?? '').trim()
      const limit = parseIntParam(req.query.limit, 50, 1, 200)
      const links = iridium.queryLinks({
        guildIds: guildId ? [guildId] : undefined,
        domain: req.query.domain?.trim() || undefined,
        keyword: req.query.q?.trim() || undefined,
        limit,
      })
      return jsonRes(200, { links })
    }

    if (subPath === 'search') {
      const q = (req.query.q ?? '').trim()
      if (!q) return jsonRes(400, { error: 'q is required' })
      const guildId = (req.query.guildId ?? '').trim()
      const limit = parseIntParam(req.query.limit, 30, 1, 100)
      const guildIds = guildId ? [guildId] : iridium.listGuilds().map((g) => g.guildId)

      const parsed = parseSearchQuery(q, { tzOffsetMinutes: tzOffset })
      const topics = repo.searchTopics(parsed.keyword ?? q, {
        guildIds,
        from: parsed.from,
        to: parsed.to,
        limit: 15,
      })
      const fast = executeFastSearch(iridium, parsed, { guildIds, limit })

      return jsonRes(200, {
        topics,
        totalMessages: fast.total,
        stats: fast.stats,
        messages: fast.messages.map((m) => ({
          seq: m.seq,
          guild_id: m.guild_id,
          user_id: m.user_id,
          sender: m.senderSnapshot?.card || m.senderSnapshot?.nickname || m.user_id,
          timestamp: m.timestamp,
          plain_text: m.plain_text,
          has_media: m.has_media,
          has_link: m.has_link,
        })),
        links: fast.links,
      })
    }

    if (subPath === 'context') {
      const seq = parseIntParam(req.query.seq, 0, 1, Number.MAX_SAFE_INTEGER)
      if (!seq) return jsonRes(400, { error: 'valid seq is required' })
      const before = parseIntParam(req.query.before, 10, 0, 50)
      const after = parseIntParam(req.query.after, 10, 0, 50)
      return jsonRes(200, {
        window: iridium
          .getContextWindow({ seq }, before, after, {
            expand: { senderSnapshot: true, reply: true, reactions: true, media: true },
          })
          .map((m) => sanitizeContextMessage(m as unknown as Record<string, unknown>)),
        replyChain: iridium
          .getReplyChain({ seq }, 12)
          .map((m) => sanitizeContextMessage(m as unknown as Record<string, unknown>)),
        forwardTree: iridium.getForwardTree(seq),
      })
    }

    const mediaMatch = /^media\/([a-fA-F0-9]{16,128})$/.exec(subPath)
    if (mediaMatch) {
      const sha256 = mediaMatch[1].toLowerCase()
      const buf = await iridium.readMediaBuffer(sha256)
      if (!buf) return jsonRes(404, { error: 'Media not found' })
      const asset = iridium.getMediaAsset(sha256)
      const rawMime = (asset?.mime ?? '').split(';')[0].trim().toLowerCase()
      // Only allow safe raster images inline; block SVG/HTML to prevent same-origin stored XSS
      const isSafeRaster = SAFE_INLINE_IMAGE_MIMES.has(rawMime)
      return {
        status: 200,
        headers: {
          'Content-Type': isSafeRaster ? rawMime : 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          ...(isSafeRaster ? {} : { 'Content-Disposition': 'attachment' }),
          'Cache-Control': 'private, max-age=3600',
        },
        body: buf,
      }
    }

    return jsonRes(404, { error: 'Not Found' })
  }
}

function flattenQuery(raw?: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw) return out
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = v
    else if (Array.isArray(v) && typeof v[0] === 'string') out[k] = v[0]
  }
  return out
}

function flattenHeaders(raw: Record<string, string | string[] | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(raw)) {
    out[k.toLowerCase()] = typeof v === 'string' ? v : Array.isArray(v) ? v[0] : undefined
  }
  return out
}

export function mountWebArchivePanel(
  server: KoishiServerLike | undefined,
  deps: WebArchiveHandlerDeps,
  logger: { warn: (msg: string) => void; info: (msg: string) => void },
): (() => void) | null {
  if (!deps.config.enabled) return null

  const token = deps.config.token.trim()
  if (token.length < MIN_WEB_TOKEN_LENGTH) {
    logger.warn(
      `Web archive panel refused to mount: token must be at least ${MIN_WEB_TOKEN_LENGTH} characters`,
    )
    return null
  }

  if (!server || typeof server.get !== 'function') {
    logger.warn('Web archive panel enabled, but Koishi server service is unavailable')
    return null
  }

  const handler = new WebArchiveHandler(deps)
  const handleKoa = async (koaCtx: KoaContextLike) => {
    const res = await handler.handle({
      method: koaCtx.method,
      path: koaCtx.path,
      query: flattenQuery(koaCtx.query),
      headers: flattenHeaders(koaCtx.headers),
    })
    koaCtx.status = res.status
    for (const [k, v] of Object.entries(res.headers)) {
      koaCtx.set?.(k, v)
    }
    koaCtx.body = res.body
  }

  const escaped = handler.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const routePattern = new RegExp(`^${escaped}(?:/.*)?$`)
  const dispose = server.get(routePattern, handleKoa)
  logger.info(`Web archive panel mounted (read-only, token auth) at ${handler.prefix}`)

  return () => {
    if (typeof dispose === 'function') dispose()
  }
}
