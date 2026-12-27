import { describe, expect, it } from 'vitest'
import { buildPageHtml, planTopicPages } from '../src/render/template'
import { buildStandaloneHtml } from '../src/render/html-export'
import { PuppeteerReportRenderer, RenderError } from '../src/render/puppeteer'
import { DEFAULT_CONFIG, type ReportViewModel } from '../src/types'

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
  it('plans whole-card pagination without splitting any topic card', () => {
    const pages = planTopicPages([1200, 1400, 1500, 1100, 900], 500, 120, 3800)
    expect(pages).toEqual([[0, 1], [2, 3, 4]])

    // Single oversized card stays alone on its page instead of looping or splitting
    expect(planTopicPages([5000, 600], 500, 120, 3800)).toEqual([[0], [1]])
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
})
