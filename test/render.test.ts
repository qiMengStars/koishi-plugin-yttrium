import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { buildPageHtml, planTopicPages } from '../src/render/template'
import { buildStandaloneHtml } from '../src/render/html-export'
import { PuppeteerReportRenderer, RenderError } from '../src/render/puppeteer'
import { formatDateLabel } from '../src/summary/preprocess'
import { DEFAULT_CONFIG, type ReportViewModel } from '../src/types'

const requireFromHere = createRequire(import.meta.url)

function sampleVm(): ReportViewModel {
  return {
    id: 'rpt_render_1',
    guildId: '1001',
    guildName: '<Script>摄影群</Script>',
    guildAvatarSha256: null,
    reportType: 'daily',
    periodFrom: 1_700_000_000_000,
    periodTo: 1_700_086_400_000,
    dateLabel: '2026-12-27',
    title: '日报标题 <XSS>',
    overview: '今日整体活跃，讨论了两个话题。',
    stats: {
      totalMessages: 120,
      activeUsers: 15,
      topicCount: 2,
      mediaCount: 8,
      linkCount: 2,
      forwardCount: 1,
      fileCount: 0,
      hourlyDistribution: Array.from({ length: 24 }, (_, h) => (h === 21 ? 30 : 2)),
      topSpeakers: [{ userId: 'u1', name: 'Alice', count: 25 }],
      eventCounts: {},
    },
    topics: [
      {
        index: 1,
        title: '话题一',
        summary: '讨论内容 <b>转义测试</b>',
        heatScore: 40,
        participantCount: 6,
        messageCount: 30,
        startTs: 1_700_010_000_000,
        endTs: 1_700_020_000_000,
        tags: ['测试标签'],
        anchors: [11, 12],
        quotes: [
          {
            lines: [
              {
                msgSeq: 11,
                userId: 'u1',
                senderName: 'Alice',
                avatarSha256: null,
                timestamp: 1_700_010_000_000,
                text: '这波很稳',
                reactionCount: 4,
              },
            ],
          },
        ],
        links: [
          {
            msgSeq: 12,
            url: 'https://github.com/koishijs/koishi',
            domain: 'github.com',
            title: 'Koishi',
            desc: null,
            senderName: 'Alice',
            timestamp: 1_700_010_500_000,
          },
          {
            msgSeq: 13,
            url: 'javascript:alert(1)',
            domain: 'bad',
            title: 'evil',
            desc: null,
            senderName: 'Eve',
            timestamp: 1_700_010_600_000,
          },
        ],
        media: [],
      },
    ],
    misc: [{ kind: 'note', text: '零散好玩的梗' }],
    model: 'cn:deepseek-v4.1-flash',
    tzOffsetMinutes: 480,
    createdAt: 1_700_090_000_000,
    createdBy: null,
  }
}

describe('Renderer & HTML export', () => {
  it('plans whole-card pagination without splitting any topic card and balances page heights', () => {
    const pages = planTopicPages([1200, 1400, 1500, 1100, 900], 500, 120, 3800)
    expect(pages).toEqual([[0, 1], [2, 3, 4]])

    // Balanced DP splits 4 equal cards into 2+2 instead of greedy 3+1
    expect(planTopicPages([900, 900, 900, 900], 300, 100, 3200)).toEqual([[0, 1], [2, 3]])

    // Single oversized card stays alone on its page instead of looping or splitting
    expect(planTopicPages([5000, 600], 500, 120, 3800)).toEqual([[0], [1]])
  })

  it('renders inline avatars safely, displays headline/topSpeakers, hero highlights, brief split, and merges consecutive quotes', () => {
    const vm = sampleVm()
    vm.speakerAvatars = { 'Alice': 'ava_alice', '<Eve>': 'ava_eve' }
    vm.stats.topSpeakers = [{ userId: 'u1', name: 'Alice', count: 25, avatarSha256: 'ava_alice' }]
    vm.topics[0].tier = 'hero'
    vm.topics[0].category = 'tech'
    vm.topics[0].highlights = ['Alice 提出了关键方案', '讨论了 <Eve> 的边界']
    vm.topics[0].participants = [{ userId: 'u1', name: 'Alice', avatarSha256: 'ava_alice' }]
    vm.topics[0].quotes = [
      {
        lines: [
          { msgSeq: 11, userId: 'u1', senderName: 'Alice', avatarSha256: 'ava_alice', timestamp: 1_700_010_000_000, text: '第一句', reactionCount: 2 },
          { msgSeq: 12, userId: 'u1', senderName: 'Alice', avatarSha256: 'ava_alice', timestamp: 1_700_010_010_000, text: '第二句', reactionCount: 1 },
        ],
      },
    ]
    const mediaMap = { ava_alice: 'data:image/webp;base64,AAA=', ava_eve: 'data:image/webp;base64,BBB=' }
    const html = buildPageHtml(vm, mediaMap, [0, 1], 1, 2)
    expect(html).toContain('日报标题 &lt;XSS&gt;')
    expect(html).toContain('今日活跃群像')
    expect(html).toContain('热议焦点')
    expect(html).toContain('inline-person')
    expect(html).toContain('&lt;Eve&gt;')
    expect(html).not.toContain('<Eve>')
    expect(html).toContain('avatar-stack')
    // Consecutive quote lines from same speaker merge under inline right-floated attribution (no orphaned quote-mark)
    expect(html).toContain('quote-editorial')
    expect(html).toContain('quote-ed-flow')
    expect(html).not.toContain('quote-mark')
    expect(html).toContain('赞 3')
    expect(html).toContain('第 1/2 页')
    expect(html).toContain('#测试标签')

    // @Mention places '@' BEFORE avatar inside the colored inline-person pill with per-character color
    vm.topics[0].summary = '16:12 请 @Alice 检查 bundle.zip 与 /status。19:01 再看 start-bot.bat。'
    const mentionHtml = buildPageHtml(vm, mediaMap, [0], 1, 1)
    expect(mentionHtml).toContain('<span class="at-sign">@</span><img class="inline-ava"')
    expect(mentionHtml).toContain('<span>Alice</span>')
    expect(mentionHtml).toContain('--p-bg:')
    expect(mentionHtml).toContain('inline-file')
    expect(mentionHtml).toContain('bundle.zip')
    expect(mentionHtml).toContain('start-bot.bat')
    expect(mentionHtml).toContain('inline-cmd')
    expect(mentionHtml).toContain('/status')
    // Single-line multi-timestamp prose auto-splits into mini-timeline rows
    expect(mentionHtml).toContain('mini-timeline')
    expect(mentionHtml).toContain('tl-time')
    // Single-speaker quote places floated attribution AFTER text span for true bottom-right anchoring
    expect(mentionHtml.indexOf('第二句')).toBeLessThan(mentionHtml.indexOf('class="quote-ed-attr"'))
    // Inline person pills center vertically (fixes @mention sitting lower than surrounding text) and lift inside quotes
    expect(mentionHtml).toContain('vertical-align: middle;')
    expect(mentionHtml).not.toContain('vertical-align: -2px;')
    expect(mentionHtml).toContain('.quote-editorial .inline-person')
    expect(mentionHtml).toContain('.dlg-bubble .inline-person')

    // Multi-speaker dialogue quotes use calm neutral bubbles with subtle left color edge instead of nested pastel fill
    vm.topics[0].quotes.push({
      lines: [
        { msgSeq: 16, userId: 'u1', senderName: 'Alice', avatarSha256: 'ava_alice', timestamp: 1_700_010_900_000, text: '先这样', reactionCount: 0 },
        { msgSeq: 17, userId: 'u2', senderName: 'Bob', avatarSha256: null, timestamp: 1_700_010_910_000, text: '同意', reactionCount: 0 },
      ],
    })
    const dlgHtml = buildPageHtml(vm, mediaMap, [0], 1, 1)
    expect(dlgHtml).toContain('<div class="dlg-bubble" style="border-left:2.5px solid ')
    expect(dlgHtml).not.toContain('border-color:transparent;')

    // Titleless generic links are hidden in static PNG mode, leaked [图id:...] is stripped, and image provenance badge renders
    vm.topics[0].summary = '请看这张截图 [图id:2f86073e]'
    vm.topics[0].links.push({
      msgSeq: 14,
      url: 'https://b23.tv/ABC',
      domain: 'b23.tv',
      title: null,
      desc: null,
      senderName: 'Alice',
      timestamp: 1_700_010_700_000,
    })
    vm.topics[0].media = [
      { sha256: 'ava_alice', kind: 'image', mime: 'image/webp', visionSummary: null, msgSeq: 15, senderName: 'Alice', timestamp: 1_700_010_800_000 },
    ]
    const staticHtml = buildPageHtml(vm, mediaMap, [0], 1, 1)
    expect(staticHtml).not.toContain('b23.tv')
    expect(staticHtml).not.toContain('[图id:')
    expect(staticHtml).toContain('media-credit')
    expect(staticHtml).toContain('Alice · ')

    // Brief topics collapse into one 今日插曲速览 card alongside compact/hero cards
    vm.topics.push({
      ...vm.topics[0],
      index: 2,
      tier: 'compact',
      title: '中间态小卡',
      tags: ['中卡标签'],
    })
    vm.topics.push({
      ...vm.topics[0],
      index: 3,
      tier: 'brief',
      title: '晚间小插曲',
      summary: '一句话记录短插曲。',
      tags: ['插曲'],
    })
    const multiHtml = buildPageHtml(vm, mediaMap, [0, 1, 2], 1, 1)
    expect(multiHtml).toContain('tier-compact')
    expect(multiHtml).toContain('今日插曲速览')
    expect(multiHtml).toContain('晚间小插曲')
    expect(multiHtml).toContain('#插曲')
  })

  it('escapes HTML, enforces Noto Sans font only, and drops javascript: links', () => {
    const vm = sampleVm()
    const pageHtml = buildPageHtml(vm, {}, [0, 1], 1, 1)
    expect(pageHtml).toContain('Noto Sans CJK SC')
    expect(pageHtml).toContain('&lt;Script&gt;摄影群&lt;/Script&gt;')
    expect(pageHtml).not.toContain('<Script>')
    expect(pageHtml).not.toContain('javascript:alert(1)')

    const standalone = buildStandaloneHtml(vm, {})
    expect(standalone).toContain('href="https://github.com/koishijs/koishi"')
    expect(standalone).toContain('data-copy="https://github.com/koishijs/koishi"')
    expect(standalone).toContain('查看锚点消息（2）')
    expect(standalone).not.toContain('javascript:alert(1)')
  })

  it('throws RenderError when puppeteer is unavailable (strict no-fallback)', async () => {
    const renderer = new PuppeteerReportRenderer(() => undefined, DEFAULT_CONFIG.render)
    await expect(renderer.render(sampleVm())).rejects.toBeInstanceOf(RenderError)
  })

  it('builds merged-forward image nodes in order with author, header, and requested format', () => {
    const { buildImagePagesForwardFragment } = requireFromHere('../dist/index.js') as typeof import('../src/index')
    const pages = [
      { index: 1, total: 2, width: 420, height: 2000, webp: Buffer.from('webp1'), png: Buffer.from('png1') },
      { index: 2, total: 2, width: 420, height: 1800, webp: Buffer.from('webp2'), png: Buffer.from('png2') },
    ]
    const webpFrag = buildImagePagesForwardFragment({
      pages,
      imageFormat: 'webp',
      botId: '123456',
      botName: 'TestBot',
      headerText: '日报标题（共 2 页）',
    })
    expect(webpFrag.type).toBe('message')
    expect(webpFrag.attrs.forward).toBe(true)
    expect(webpFrag.children).toHaveLength(3)
    expect(webpFrag.children[0].children[0].type).toBe('author')
    expect(webpFrag.children[0].children[0].attrs).toEqual({ id: '123456', name: 'TestBot' })
    expect(webpFrag.children[0].children[1].attrs.content).toBe('日报标题（共 2 页）')
    expect(webpFrag.children[1].children[1].type).toBe('img')
    expect(webpFrag.children[1].children[1].attrs.src).toBe(`data:image/webp;base64,${Buffer.from('webp1').toString('base64')}`)
    expect(webpFrag.children[2].children[1].attrs.src).toBe(`data:image/webp;base64,${Buffer.from('webp2').toString('base64')}`)

    const pngFrag = buildImagePagesForwardFragment({ pages, imageFormat: 'png' })
    expect(pngFrag.children).toHaveLength(2)
    expect(pngFrag.children[0].children[1].attrs.src).toBe(`data:image/png;base64,${Buffer.from('png1').toString('base64')}`)
  })

  it('formats rolling date labels accurately and aligns sparkline axis and cross-day phase dividers', () => {
    const tz = 480
    const ts = (isoUtc8: string) => Date.parse(`${isoUtc8}+08:00`)

    expect(formatDateLabel(ts('2026-12-30T00:00:00'), ts('2026-12-30T23:59:59'), tz)).toBe('2026-12-30')
    expect(formatDateLabel(ts('2026-12-29T19:00:00'), ts('2026-12-30T18:59:59'), tz)).toBe('2026-12-29 19:00 ~ 12-30 18:59')
    expect(formatDateLabel(ts('2026-12-30T12:00:00'), ts('2026-12-30T18:00:00'), tz)).toBe('2026-12-30 12:00 ~ 18:00')
    expect(formatDateLabel(ts('2026-12-28T00:00:00'), ts('2026-12-30T23:59:59'), tz)).toBe('2026-12-28 ~ 2026-12-30')

    // Rolling 24h window: 2026-12-29 19:00 ~ 12-30 18:59
    const rollingVm = sampleVm()
    rollingVm.periodFrom = ts('2026-12-29T19:00:00')
    rollingVm.periodTo = ts('2026-12-30T18:59:59')
    rollingVm.dateLabel = formatDateLabel(rollingVm.periodFrom, rollingVm.periodTo, tz)
    rollingVm.stats.hourlyDistribution = Array.from({ length: 24 }, (_, h) => (h === 22 ? 50 : h === 10 ? 12 : 1))
    rollingVm.topics = [
      { ...rollingVm.topics[0], index: 1, title: '晚间话题', startTs: ts('2026-12-29T20:10:00'), endTs: ts('2026-12-29T21:00:00') },
      { ...rollingVm.topics[0], index: 2, title: '凌晨话题', startTs: ts('2026-12-30T01:20:00'), endTs: ts('2026-12-30T02:00:00') },
      { ...rollingVm.topics[0], index: 3, title: '上午话题', startTs: ts('2026-12-30T10:15:00'), endTs: ts('2026-12-30T11:00:00') },
    ]
    const rollingHtml = buildPageHtml(rollingVm, {}, [0, 1, 2], 1, 1)
    expect(rollingHtml).toContain('2026-12-29 19:00 ~ 12-30 18:59')
    expect(rollingHtml).toContain('<span>19:00</span><span>01:00</span><span>07:00</span><span>13:00</span><span>18:59</span>')
    expect(rollingHtml).toContain('spark-midnight-sep')
    expect(rollingHtml).toContain('峰值 22:00 · 50 条')
    expect(rollingHtml).toContain('12-29 傍晚与晚间 · 18:00–23:59')
    expect(rollingHtml).toContain('12-30 深夜 · 00:00–05:59')
    expect(rollingHtml).toContain('12-30 上午 · 06:00–11:59')

    // Short 6h sub-day window
    const shortVm = sampleVm()
    shortVm.periodFrom = ts('2026-12-30T12:00:00')
    shortVm.periodTo = ts('2026-12-30T18:00:00')
    const shortHtml = buildPageHtml(shortVm, {}, [0], 1, 1)
    expect(shortHtml).toContain('时段活跃节奏（12:00–18:00）')
    expect(shortHtml).toContain('<span>12:00</span>')
    expect(shortHtml).toContain('<span>18:00</span>')

    // Multi-day window (> 25h) keeps 00:00..23:59 with aggregate title
    const multiVm = sampleVm()
    multiVm.periodFrom = ts('2026-12-28T00:00:00')
    multiVm.periodTo = ts('2026-12-30T23:59:59')
    const multiHtml = buildPageHtml(multiVm, {}, [0], 1, 1)
    expect(multiHtml).toContain('各时段活跃分布')
    expect(multiHtml).toContain('<span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:59</span>')
  })
})
