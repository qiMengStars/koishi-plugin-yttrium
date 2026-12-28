import { describe, expect, it, vi } from 'vitest'
import { SqliteDatabase } from '../src/db/sqlite'
import { runMigrations } from '../src/db/migrations'
import { YttriumRepository } from '../src/db/repository'
import { LlmClient } from '../src/llm/client'
import { SummaryPipeline } from '../src/summary/pipeline'
import {
  buildCollisionSafeNameMap,
  detectRepetitiveSpamUsers,
  isReadableCardImage,
  preprocessMessages,
  resolveAtMentions,
} from '../src/summary/preprocess'
import { DEFAULT_CONFIG, type EnrichedMessage, type IridiumServiceApi } from '../src/types'

function makeMsg(seq: number, userId: string, card: string, text: string, ts: number, extra?: Partial<EnrichedMessage>): EnrichedMessage {
  return {
    seq,
    guild_id: '1001',
    msg_id: `m${seq}`,
    message_seq: seq,
    channel_id: '1001',
    self_id: 'bot',
    user_id: userId,
    timestamp: ts,
    segments_json: '[]',
    plain_text: text,
    reply_to_msg_id: null,
    reply_to_user_id: null,
    reply_snapshot_json: null,
    has_media: 0,
    has_link: 0,
    has_forward: 0,
    has_file: 0,
    is_bot: 0,
    recalled: 0,
    recalled_at: null,
    recalled_by: null,
    segments: text ? [{ type: 'text', text }] : [],
    senderSnapshot: {
      guild_id: '1001',
      user_id: userId,
      nickname: card,
      card,
      role: 'member',
      title: '',
      first_seen: ts,
      last_seen: ts,
      avatar_sha256: `ava_${userId}`,
    },
    ...extra,
  }
}

describe('Summary preprocessing & pipeline', () => {
  it('uses collision-safe short real nicknames and aggregates pure burst runs while preserving quoted short replies', () => {
    const base = Date.UTC(2026, 11, 27, 10, 0, 0)
    const msgs: EnrichedMessage[] = [
      makeMsg(1, '10001111', '小明', '今天看这个新框架挺不错', base),
      makeMsg(2, '10002222', '小明', '行', base + 1000, { reply_to_msg_id: 'm1' }),
      makeMsg(3, '10003333', 'Alice', '草', base + 2000),
      makeMsg(4, '10004444', 'Bob', '草', base + 3000),
      makeMsg(5, '10005555', 'Carol', '？', base + 4000),
      makeMsg(6, '10006666', 'Dave', '666', base + 5000),
    ]

    const nameMap = buildCollisionSafeNameMap(msgs)
    expect(nameMap.get('10001111')).toBe('小明#1111')
    expect(nameMap.get('10002222')).toBe('小明#2222')
    expect(nameMap.get('10003333')).toBe('Alice')

    const pre = preprocessMessages(msgs, {
      tzOffsetMinutes: 480,
      maxInputTokens: 32_000,
      silenceGapMinutes: 20,
      chunkOverlapMessages: 2,
      maxOnDemandVisionPerReport: 6,
    })

    // Msg #2 ("行") is a reply, so it must NOT be swallowed into the burst aggregate
    expect(pre.formattedLines.some((l) => l.seq === 2 && l.line.includes('->#1') && l.line.includes('行'))).toBe(true)
    // Pure unquoted burst run (4 msgs) is folded into a fidelity emotion density marker
    expect(pre.formattedLines.some((l) => l.line.includes('+4人集中反应(4条)'))).toBe(true)
  })

  it('detects repetitive template-spam bots, resolves @QQ mentions, and filters extreme aspect-ratio images', () => {
    const base = Date.UTC(2026, 11, 27, 10, 0, 0)
    const spamText = '重复自动回复模板消息测试内容，这里是固定欢迎语与重复占位文本，用于触发高频模板刷屏检测逻辑的通用示例文案'
    const msgs: EnrichedMessage[] = [
      makeMsg(1, '900000001', 'SpamBot', spamText + '1', base),
      makeMsg(2, '900000001', 'SpamBot', spamText + '2', base + 1000),
      makeMsg(3, '900000001', 'SpamBot', spamText + '3', base + 2000),
      makeMsg(4, '900000001', 'SpamBot', spamText + '4', base + 3000),
      makeMsg(5, '100000005', 'Alice', '@100000006 这回好了 [图片: [图片]]', base + 4000),
      makeMsg(6, '100000006', 'Bob', '收到', base + 5000),
    ]

    const spam = detectRepetitiveSpamUsers(msgs)
    expect(spam.has('900000001')).toBe(true)
    expect(spam.has('100000005')).toBe(false)

    const nameMap = buildCollisionSafeNameMap(msgs)
    expect(resolveAtMentions('@100000006 这回好了 [图片: [图片]]', nameMap)).toBe('@Bob 这回好了 [图片]')

    expect(isReadableCardImage(800, 800)).toBe(true)
    expect(isReadableCardImage(1200, 800)).toBe(true)
    expect(isReadableCardImage(500, 1200)).toBe(false) // tall text wall screenshot
    expect(isReadableCardImage(null, null)).toBe(true)

    const pre = preprocessMessages(msgs, {
      tzOffsetMinutes: 480,
      maxInputTokens: 32_000,
      silenceGapMinutes: 20,
      chunkOverlapMessages: 2,
      maxOnDemandVisionPerReport: 6,
    })
    expect(pre.suppressedUsers.has('900000001')).toBe(true)
    expect(pre.formattedLines.every((l) => !l.line.includes('SpamBot'))).toBe(true)
    expect(pre.formattedLines.some((l) => l.line.includes('@Bob'))).toBe(true)
  })

  it('skips below minMessagesForSummary and degrades gracefully when on-demand vision fails', async () => {
    const db = new SqliteDatabase(':memory:')
    runMigrations(db)
    const repo = new YttriumRepository(db)

    const base = Date.UTC(2026, 11, 27, 4, 0, 0)
    const messages: EnrichedMessage[] = [
      makeMsg(1, 'u1', 'Alice', '部署 Koishi 时数据库报错 503', base, {
        has_link: 1,
        has_media: 1,
        segments: [
          { type: 'text', text: '部署 Koishi 时数据库报错 503' },
          { type: 'image', media_ref_id: 7 },
        ],
        media: [
          {
            id: 7,
            msg_seq: 1,
            forward_node_id: null,
            sha256: 'ab12cd34ef567890',
            idx: 0,
            link_status: 'linked',
            source_url: null,
            file_name: null,
            size_bytes: 2000,
            sub_type: null,
            summary_hint: null,
            asset: {
              sha256: 'ab12cd34ef567890',
              category: 'chat',
              kind: 'image',
              mime: 'image/webp',
              local_path: 'ab/12/ab12cd34ef567890.webp',
              file_status: 'stored',
              size_bytes: 2000,
              width: 1024,
              height: 768,
              duration_ms: null,
              vision_summary: null,
              vision_status: 'none',
              transcript_text: null,
              asr_status: 'none',
              ocr_text: null,
              ocr_status: 'none',
              created_at: base,
              last_used_at: base,
            },
          },
        ],
        reactions: [{ guild_id: '1001', msg_id: 'm1', emoji_id: '424', count: 3, updated_at: base }],
      }),
      makeMsg(2, 'u2', 'Bob', '看我发的那篇迁移指南就行', base + 60_000),
    ]

    const ensureVisionSpy = vi.fn(async () => {
      throw new Error('503 no_healthy_account')
    })

    const mockIridium = {
      getGuildActivityStats: () => ({
        guildId: '1001',
        from: base,
        to: base + 3600_000,
        totalMessages: messages.length,
        activeUsers: 2,
        mediaCount: 1,
        linkCount: 1,
        forwardCount: 0,
        fileCount: 0,
        hourlyDistribution: new Array(24).fill(0),
        topSpeakers: [{ userId: 'u1', count: 1, card: 'Alice' }],
        topReactedMessages: [],
        eventCounts: {},
      }),
      queryMessages: () => messages,
      queryLinks: () => [
        {
          id: 9,
          msg_seq: 1,
          msg_id: 'm1',
          guild_id: '1001',
          user_id: 'u1',
          timestamp: base,
          url: 'https://github.com/koishijs/koishi',
          domain: 'github.com',
          title: 'Koishi 仓库',
          desc: null,
          kind: 'url' as const,
          sender_card: 'Alice',
          sender_nickname: 'Alice',
        },
      ],
      getGroupEvents: () => [],
      getGuildHistory: () => ({
        names: [{ guild_id: '1001', name: '技术交流群', first_seen: base, last_seen: base }],
        avatars: [{ entity_type: 'guild' as const, entity_id: '1001', sha256: 'guild_ava', first_seen: base, last_seen: base }],
      }),
      ensureVisionSummary: ensureVisionSpy,
    } as unknown as IridiumServiceApi

    const fetchFn = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          model: 'cn:deepseek-v4.1-flash',
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: '技术群日报',
                  overview: '集中解决了部署 503 报错问题。',
                  topics: [
                    {
                      title: 'Koishi 数据库 503 排查',
                      summary: 'Alice 反馈部署报错 503，Bob 建议参考迁移指南排查。',
                      tags: ['Koishi', '部署报错', '503'],
                      anchorSeqs: [1, 2],
                      // Deliberately return drifted seq 999 with accurate excerpt to test fuzzy realignment
                      quotes: [{ msgSeqs: [999], excerpt: '数据库报错 503' }],
                      linkIds: [9],
                      featuredMediaIds: ['ab12cd34'],
                    },
                  ],
                  misc: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const llm = new LlmClient({
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
        },
      },
      fetchFn,
    })

    const pipeline = new SummaryPipeline({
      iridium: mockIridium,
      repo,
      llm,
      config: { ...DEFAULT_CONFIG.summary, minMessagesForSummary: 15 },
    })

    // Below threshold -> skipped cleanly without calling LLM
    const skipped = await pipeline.generate({ guildId: '1001', from: base, to: base + 3600_000 })
    expect(skipped).toEqual({ skipped: true, reason: 'below_min_messages', totalMessages: 2 })
    expect(fetchFn).not.toHaveBeenCalled()

    // Forced run -> vision fails gracefully, quote realigns to seq 1, link & media backfilled by ID
    const res = await pipeline.generate({
      guildId: '1001',
      from: base,
      to: base + 3600_000,
      force: true,
    })
    expect(ensureVisionSpy).toHaveBeenCalledWith('ab12cd34ef567890')
    expect(res.skipped).toBe(false)
    if (!res.skipped) {
      expect(res.visionAnalyzed).toBe(0)
      const topic = res.viewModel.topics[0]
      expect(topic.quotes[0].lines[0].msgSeq).toBe(1)
      expect(topic.links[0].url).toBe('https://github.com/koishijs/koishi')
      expect(topic.media[0].sha256).toBe('ab12cd34ef567890')
      expect(repo.searchTopics('部署报错')).toHaveLength(1)
    }

    // Regression: essence_add / essence_remove replay via payload_json.msgId + minMessagesOverride
    const capturedPrompts: string[] = []
    const fetchCapture = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }
      capturedPrompts.push(b.messages[1]?.content ?? '')
      return new Response(
        JSON.stringify({
          model: 'test',
          choices: [{ message: { content: JSON.stringify({ title: 't', overview: 'o', topics: [], misc: [] }) } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch
    const essenceIridium = {
      ...mockIridium,
      getGroupEvents: () => [
        { id: 1, guild_id: '1001', type: 'essence_add', operator_id: 'u1', target_id: 'u1', payload_json: JSON.stringify({ msgId: 'm1' }), timestamp: base + 10 },
        { id: 2, guild_id: '1001', type: 'essence_add', operator_id: 'u1', target_id: 'u2', payload_json: JSON.stringify({ msgId: 'm2' }), timestamp: base + 20 },
        { id: 3, guild_id: '1001', type: 'essence_remove', operator_id: 'u1', target_id: 'u2', payload_json: JSON.stringify({ msgId: 'm2' }), timestamp: base + 30 },
      ],
    } as unknown as IridiumServiceApi
    const essencePipe = new SummaryPipeline({
      iridium: essenceIridium,
      repo,
      llm: new LlmClient({
        config: { default: { ...DEFAULT_CONFIG.llm.default, baseUrl: 'https://api.example.com/v1', apiKey: 'k' } },
        fetchFn: fetchCapture,
      }),
      config: { ...DEFAULT_CONFIG.summary, minMessagesForSummary: 15 },
    })
    const overRes = await essencePipe.generate({
      guildId: '1001',
      from: base,
      to: base + 3600_000,
      minMessagesOverride: 2,
    })
    expect(overRes.skipped).toBe(false)
    expect(capturedPrompts[0]).toMatch(/\[#1 .*? \[精华\]/)
    expect(capturedPrompts[0]).not.toMatch(/\[#2 .*? \[精华\]/)

    db.close()
  })
})
