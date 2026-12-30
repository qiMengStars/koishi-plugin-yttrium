import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { Context as KoishiContext } from 'koishi'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SqliteDatabase } from '../src/db/sqlite'
import { runMigrations } from '../src/db/migrations'
import { YttriumRepository } from '../src/db/repository'
import { LlmClient } from '../src/llm/client'
import { executeFastSearch, parseSearchQuery, tokenizeQuery } from '../src/search/syntax'
import { AgenticSearchService } from '../src/search/agent'
import { classifyUnifiedQuery, detectQuoteCommandAlias } from '../src/search/router'
import { FollowupService, selectRelevantReportAnchors } from '../src/summary/followup'
import {
  buildSearchPageHtml,
  buildSearchStandaloneHtml,
  chooseSearchDisplayMode,
  highlightEscapedText,
} from '../src/render/search-card'
import {
  DEFAULT_CONFIG,
  type EnrichedMessage,
  type IridiumServiceApi,
  type ReportViewModel,
  type SearchCardViewModel,
} from '../src/types'

const requireFromHere = createRequire(import.meta.url)
const { Context } = requireFromHere('koishi') as { Context: new () => KoishiContext }

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yttrium-p3-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

function makeMsg(seq: number, userId: string, text: string, ts: number): EnrichedMessage {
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
    segments: [{ type: 'text', text }],
    senderSnapshot: {
      guild_id: '1001',
      user_id: userId,
      nickname: `Nick${userId}`,
      card: `Card${userId}`,
      role: 'member',
      title: '',
      first_seen: ts,
      last_seen: ts,
      avatar_sha256: null,
    },
  }
}

describe('Phase 3 search & adaptive presentation', () => {
  it('tokenizes quotes/symbols safely and parses Chinese + English orthogonal syntax', () => {
    expect(tokenizeQuery(`from:"Alice Bob" "C++ 100%" #tag domain:github.com`)).toEqual([
      'from:Alice Bob',
      'C++ 100%',
      '#tag',
      'domain:github.com',
    ])

    const parsed = parseSearchQuery(
      `发送者:"Alice Bob" domain:github.com 含:图 赞:5 2026-10..2026-12 error:503 "C++ 100%"`,
      { tzOffsetMinutes: 480 },
    )
    expect(parsed.senderQuery).toBe('Alice Bob')
    expect(parsed.linkDomain).toBe('github.com')
    expect(parsed.hasMedia).toBe(true)
    expect(parsed.minReactionCount).toBe(5)
    expect(parsed.includeRecalled).toBeUndefined()
    expect(parsed.from).toBe(Date.UTC(2026, 9, 1, 0, 0, 0) - 480 * 60_000)
    expect(parsed.to).toBe(Date.UTC(2027, 0, 1, 0, 0, 0) - 480 * 60_000 - 1)
    // Unknown colon tokens stay as literal keyword
    expect(parsed.keyword).toBe('error:503 C++ 100%')
  })

  it('executes zero-LLM fast search combining stats, messages, and links', () => {
    const msg = makeMsg(12, 'u1', 'koishi 部署教程', 1_700_000_000_000)
    const iridium = {
      resolveUserByName: () => [{ user_id: 'u1' }],
      searchMessageStats: () => ({
        total: 120,
        earliestTimestamp: 1_700_000_000_000,
        latestTimestamp: 1_700_000_000_000,
        byMonth: [{ month: '2026-12', count: 120 }],
        byUser: [{ userId: 'u1', count: 120 }],
      }),
      queryMessages: () => [msg],
      queryLinks: () => [
        {
          id: 1,
          msg_seq: 12,
          msg_id: 'm12',
          guild_id: '1001',
          user_id: 'u1',
          timestamp: 1_700_000_000_000,
          url: 'https://github.com/koishijs/koishi',
          domain: 'github.com',
          title: 'Koishi',
          desc: null,
          kind: 'url' as const,
        },
      ],
    } as unknown as IridiumServiceApi

    const res = executeFastSearch(iridium, parseSearchQuery('from:Alice domain:github.com koishi'), {
      guildIds: ['1001'],
    })
    expect(res.total).toBe(120)
    expect(res.messages).toHaveLength(1)
    expect(res.links).toHaveLength(1)
  })

  it('runs 3-tier Agentic Search (topics -> findHotWindows -> getContext -> answer) with prefix stability', async () => {
    const db = new SqliteDatabase(':memory:')
    runMigrations(db)
    const repo = new YttriumRepository(db)
    const heatedMsg = makeMsg(77, 'u2', '你们别再争论 tabs 还是 spaces 了！', 1_700_050_000_000)

    const mockIridium = {
      searchMessageStats: () => ({ total: 0, earliestTimestamp: null, latestTimestamp: null, byMonth: [], byUser: [] }),
      queryMessages: () => [],
      findHotWindows: () => [
        {
          startTs: 1_700_049_000_000,
          endTs: 1_700_052_000_000,
          messageCount: 180,
          activeUsers: 12,
          reactionTotal: 45,
          heatScore: 315,
          sampleSeqs: [77],
        },
      ],
      getContextWindow: () => [heatedMsg],
      queryLinks: () => [],
      resolveUserByName: () => [],
      getReplyChain: () => [],
      getForwardTree: () => [],
      getGroupEvents: () => [],
    } as unknown as IridiumServiceApi

    const systemPrompts: string[] = []
    let turn = 0
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> }
      systemPrompts.push(body.messages[0]?.content ?? '')
      turn += 1
      if (turn === 1) {
        return new Response(
          JSON.stringify({
            model: 'test',
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [
                    { id: 'c1', type: 'function', function: { name: 'searchTopics', arguments: '{"query":"吵架"}' } },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          }),
          { status: 200 },
        )
      }
      if (turn === 2) {
        return new Response(
          JSON.stringify({
            model: 'test',
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [
                    { id: 'c2', type: 'function', function: { name: 'findHotWindows', arguments: '{"bucketHours":2}' } },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          }),
          { status: 200 },
        )
      }
      if (turn === 3) {
        return new Response(
          JSON.stringify({
            model: 'test',
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [
                    { id: 'c3', type: 'function', function: { name: 'getContext', arguments: '{"seq":77}' } },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          model: 'test',
          choices: [
            {
              message: {
                content: '那次高能讨论是关于 tabs 还是 spaces [2023-11-15 19:13 · Cardu2] #77',
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const llm = new LlmClient({
      config: { default: { ...DEFAULT_CONFIG.llm.default, baseUrl: 'https://api.example.com/v1', apiKey: 'k' } },
      fetchFn,
    })

    const agent = new AgenticSearchService({
      iridium: mockIridium,
      repo,
      llm,
      config: DEFAULT_CONFIG.search,
    })
    const result = await agent.search({ guildId: '1001', question: '之前吵得很凶那次是什么事？' })
    expect(result.roundsUsed).toBe(4)
    expect(result.citedSeqs).toEqual([77])
    expect(result.evidenceMessages).toHaveLength(1)
    expect(result.answer).toContain('tabs 还是 spaces')
    // Prefix cache invariant: identical static system prompt across all rounds
    expect(new Set(systemPrompts).size).toBe(1)

    db.close()
  })

  it('routes adaptive display modes accurately and highlights search HTML safely', () => {
    expect(
      chooseSearchDisplayMode({
        requested: 'auto',
        kind: 'fast',
        answerLength: 0,
        itemCount: 2,
        hasImages: false,
        isLinkOrFileHeavy: false,
      }),
    ).toBe('text')
    expect(
      chooseSearchDisplayMode({
        requested: 'auto',
        kind: 'fast',
        answerLength: 0,
        itemCount: 5,
        hasImages: true,
        isLinkOrFileHeavy: false,
      }),
    ).toBe('image')
    expect(
      chooseSearchDisplayMode({
        requested: 'auto',
        kind: 'fast',
        answerLength: 0,
        itemCount: 5,
        hasImages: true,
        isLinkOrFileHeavy: true,
      }),
    ).toBe('forward')
    expect(
      chooseSearchDisplayMode({
        requested: 'html',
        kind: 'ask',
        answerLength: 20,
        itemCount: 1,
        hasImages: false,
        isLinkOrFileHeavy: false,
      }),
    ).toBe('html')

    expect(highlightEscapedText('<b>koishi</b> 插件', ['koishi'])).toBe(
      '&lt;b&gt;<mark class="hl">koishi</mark>&lt;/b&gt; 插件',
    )
    // Regression: matching "amp" / "lt" / "quot" / "a" must NOT corrupt HTML entities
    expect(highlightEscapedText('a & b <c> "q"', ['amp', 'lt', 'quot', 'a'])).toBe(
      '<mark class="hl">a</mark> &amp; b &lt;c&gt; &quot;q&quot;',
    )

    const vm: SearchCardViewModel = {
      id: 'srch_1',
      guildId: '1001',
      guildName: '技术群',
      query: 'koishi',
      subtitle: '共命中 1 条',
      answer: '找到一条关于 koishi 的讨论',
      totalMatched: 1,
      highlightTerms: ['koishi'],
      items: [
        {
          seq: 1,
          msgId: 'm1',
          userId: 'u1',
          senderName: 'Alice',
          avatarSha256: null,
          timestamp: 1_700_000_000_000,
          text: '推荐 koishi <script>alert(1)</script>',
          mediaSha256s: [],
          links: [
            { url: 'https://github.com/koishijs/koishi', domain: 'github.com', title: 'Koishi' },
            { url: 'javascript:alert(1)', domain: 'bad', title: 'evil' },
          ],
          reactionCount: 2,
        },
      ],
      clickableLinks: [],
      tzOffsetMinutes: 480,
      createdAt: 1_700_000_000_000,
    }

    const pageHtml = buildSearchPageHtml(vm, {}, [0], 1, 1)
    expect(pageHtml).toContain('Noto Sans CJK SC')
    expect(pageHtml).toContain('<mark class="hl">koishi</mark>')
    expect(pageHtml).not.toContain('<script>')
    expect(pageHtml).not.toContain('javascript:alert(1)')

    const standalone = buildSearchStandaloneHtml(vm)
    expect(standalone).toContain('href="https://github.com/koishijs/koishi"')
    expect(standalone).not.toContain('javascript:alert(1)')
  })

  it('registers yttrium.search and yttrium.ask in compiled dist/index.js', async () => {
    const dir = await makeTempDir()
    const yttrium = requireFromHere('../dist/index.js') as typeof import('../src/index')
    const ctx = new Context()

    ctx.provide('iridium', {
      queryMessages: () => [],
      searchMessageStats: () => ({ total: 0, earliestTimestamp: null, latestTimestamp: null, byMonth: [], byUser: [] }),
      queryLinks: () => [],
      findHotWindows: () => [],
      listGuilds: () => [],
      resolveGuildByName: () => [],
      getGuildHistory: () => ({ names: [], avatars: [] }),
    } as never)

    ctx.plugin(yttrium, {
      ...DEFAULT_CONFIG,
      storage: {
        ...DEFAULT_CONFIG.storage,
        dbPath: path.join(dir, 'yttrium.db'),
        artifactsDir: path.join(dir, 'artifacts'),
      },
    })

    await ctx.start()
    expect(ctx.$commander.get('yttrium.search')).toBeDefined()
    expect(ctx.$commander.get('yttrium.ask')).toBeDefined()
    await ctx.stop()
  })

  it('blocks cross-guild seq access in AgenticSearchService and recursively flattens nested forward trees', async () => {
    const db = new SqliteDatabase(':memory:')
    runMigrations(db)
    const repo = new YttriumRepository(db)
    const foreignMsg = { ...makeMsg(999, 'u9', 'secret from guild 2002', 1_700_050_000_000), guild_id: '2002' }
    const ownMsg = makeMsg(55, 'u1', 'forward root in 1001', 1_700_050_000_000)
    const toolOutputs: string[] = []

    const mockIridium = {
      searchMessageStats: () => ({ total: 0, earliestTimestamp: null, latestTimestamp: null, byMonth: [], byUser: [] }),
      queryMessages: () => [],
      findHotWindows: () => [],
      getContextWindow: ({ seq }: { seq: number }) => (seq === 999 ? [foreignMsg] : seq === 55 ? [ownMsg] : []),
      getReplyChain: ({ seq }: { seq: number }) => (seq === 999 ? [foreignMsg] : []),
      getForwardTree: () => [
        {
          id: 1,
          root_msg_seq: 55,
          parent_node_id: null,
          forward_id: 'f1',
          depth: 0,
          node_index: 0,
          sender_id: 'u1',
          sender_name: 'Alice',
          reply_to_msg_id: null,
          segments_json: '[]',
          plain_text: 'outer',
          timestamp: 1_700_050_000_000,
          children: [
            {
              id: 2,
              root_msg_seq: 55,
              parent_node_id: 1,
              forward_id: 'f2',
              depth: 1,
              node_index: 0,
              sender_id: 'u2',
              sender_name: 'Bob',
              reply_to_msg_id: null,
              segments_json: '[]',
              plain_text: 'nested child secret clue',
              timestamp: 1_700_050_000_000,
              children: [],
            },
          ],
        },
      ],
      queryLinks: () => [],
      resolveUserByName: () => [],
      getGroupEvents: () => [],
    } as unknown as IridiumServiceApi

    let callCount = 0
    const fetchFn = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> }
      for (const m of body.messages) {
        if (m.role === 'tool' && !toolOutputs.includes(m.content)) toolOutputs.push(m.content)
      }
      callCount += 1
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            model: 'test',
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [
                    { id: 't1', type: 'function', function: { name: 'getContext', arguments: '{"seq":999}' } },
                    { id: 't2', type: 'function', function: { name: 'getReplyChain', arguments: '{"seq":999}' } },
                    { id: 't3', type: 'function', function: { name: 'getForwardTree', arguments: '{"seq":999}' } },
                    { id: 't4', type: 'function', function: { name: 'getForwardTree', arguments: '{"seq":55}' } },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          model: 'test',
          choices: [{ message: { content: '<think>hidden</think>已检查完毕' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const agent = new AgenticSearchService({
      iridium: mockIridium,
      repo,
      llm: new LlmClient({
        config: { default: { ...DEFAULT_CONFIG.llm.default, baseUrl: 'https://api.example.com/v1', apiKey: 'k' } },
        fetchFn,
      }),
      config: DEFAULT_CONFIG.search,
    })

    const res = await agent.search({ guildId: '1001', question: 'test isolation' })
    expect(res.answer).toBe('已检查完毕')
    expect(toolOutputs.join('\n')).not.toContain('secret from guild 2002')
    expect(toolOutputs.join('\n')).toContain('Access denied')
    expect(toolOutputs.join('\n')).toContain('nested child secret clue')
    db.close()
  })

  it('classifies unified queries, quote aliases, and bare numeric questions accurately', () => {
    expect(classifyUnifiedQuery('#86213')).toEqual({ kind: 'direct_quote', seq: 86213 })
    expect(classifyUnifiedQuery('#86213 找到了')).toEqual({
      kind: 'direct_quote',
      seq: 86213,
      note: '找到了',
    })
    expect(classifyUnifiedQuery('引用 86213 找到了')).toEqual({
      kind: 'direct_quote',
      seq: 86213,
      note: '找到了',
    })
    expect(classifyUnifiedQuery('86213')).toEqual({ kind: 'direct_quote', seq: 86213 })
    expect(classifyUnifiedQuery('86213 原话', { preferQuoteOnly: true })).toEqual({
      kind: 'direct_quote',
      seq: 86213,
      note: '原话',
    })
    // Bare number followed by question text must NOT become a direct quote
    expect(classifyUnifiedQuery('100 块钱够不够')).toEqual({
      kind: 'agent',
      question: '100 块钱够不够',
      quoteOnlyHint: false,
    })
    expect(classifyUnifiedQuery('from:Alice domain:github.com')).toEqual({
      kind: 'fast_syntax',
      query: 'from:Alice domain:github.com',
    })
    expect(classifyUnifiedQuery('没用的东西', { forceFast: true })).toEqual({
      kind: 'fast_syntax',
      query: '没用的东西',
    })
    expect(classifyUnifiedQuery('沉汐酱汁的 我是个没用的东西 原始消息引用')).toEqual({
      kind: 'agent',
      question: '沉汐酱汁的 我是个没用的东西 原始消息引用',
      quoteOnlyHint: true,
    })
    expect(classifyUnifiedQuery('没用的东西', { preferQuoteOnly: true })).toEqual({
      kind: 'agent',
      question: '没用的东西',
      quoteOnlyHint: true,
    })

    expect(detectQuoteCommandAlias('<quote id="1"/><at id="2"/> /引用 没用的东西')).toBe(true)
    expect(detectQuoteCommandAlias('定位 86213')).toBe(true)
    expect(detectQuoteCommandAlias('/问 没用的东西')).toBe(false)
  })

  it('selects relevant topic anchors instead of truncating to the first two topics', () => {
    const topics = Array.from({ length: 20 }, (_, i) => {
      const idx = i + 1
      if (idx === 18) {
        return {
          index: 18,
          title: '沉汐酱汁的深夜倾诉',
          summary: '深夜自认没用的东西、缺乏安全感。',
          heatScore: 40,
          participantCount: 3,
          messageCount: 30,
          startTs: 1_700_000_000_000 + idx * 1000,
          endTs: 1_700_000_000_500 + idx * 1000,
          tags: ['倾诉', '情绪'],
          anchors: [86050, 86091, 86213],
          quotes: [],
          links: [],
          media: [],
        }
      }
      return {
        index: idx,
        title: `普通话题 ${idx}`,
        summary: `讨论日常闲聊 ${idx}`,
        heatScore: 20,
        participantCount: 2,
        messageCount: 10,
        startTs: 1_700_000_000_000 + idx * 1000,
        endTs: 1_700_000_000_500 + idx * 1000,
        tags: ['闲聊'],
        anchors: [82000 + idx * 10, 82001 + idx * 10],
        quotes: [],
        links: [],
        media: [],
      }
    })

    const vm: ReportViewModel = {
      id: 'rpt_20',
      guildId: '1001',
      guildName: '月池塘',
      guildAvatarSha256: null,
      reportType: 'daily',
      periodFrom: 1_700_000_000_000,
      periodTo: 1_700_000_100_000,
      dateLabel: '2026-12-30',
      title: '测试日报',
      overview: '总览',
      stats: {
        totalMessages: 500,
        activeUsers: 10,
        topicCount: 20,
        mediaCount: 0,
        linkCount: 0,
        forwardCount: 0,
        fileCount: 0,
        hourlyDistribution: Array(24).fill(0),
        topSpeakers: [],
        eventCounts: {},
      },
      topics,
      misc: [],
      model: 'test',
      tzOffsetMinutes: 480,
      createdAt: 1_700_000_100_000,
      createdBy: null,
    }

    expect(selectRelevantReportAnchors(vm, '沉汐酱汁的 我是个没用的东西 原始消息引用', 6).slice(0, 3)).toEqual([
      86050, 86091, 86213,
    ])
    expect(selectRelevantReportAnchors(vm, '话题18 在说什么', 6).slice(0, 3)).toEqual([
      86050, 86091, 86213,
    ])
    expect(selectRelevantReportAnchors(vm, '引用 #86213', 6)[0]).toBe(86213)
  })

  it('supports pinQuote with guild isolation and recalled guard, and delegates FollowupService to Agent', async () => {
    const dir = await makeTempDir()
    const db = new SqliteDatabase(path.join(dir, 'yttrium-pin.db'))
    runMigrations(db)
    const repo = new YttriumRepository(db)

    const targetMsg: EnrichedMessage = {
      seq: 86213,
      guild_id: '1001',
      msg_id: '2122034460',
      message_seq: 219840,
      channel_id: '1001',
      self_id: '3644289697',
      user_id: '3210065424',
      timestamp: 1_798_565_194_000,
      segments_json: '[]',
      segments: [],
      plain_text: '我是个没用的东西',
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
      senderSnapshot: {
        guild_id: '1001',
        user_id: '3210065424',
        card: '沉汐酱汁',
        nickname: '沉汐',
        role: 'member',
        title: '',
        first_seen: 1_798_565_194_000,
        last_seen: 1_798_565_194_000,
        avatar_sha256: null,
      },
    }
    const otherGuildMsg: EnrichedMessage = {
      ...targetMsg,
      seq: 99999,
      guild_id: '2002',
      msg_id: '99999000',
      plain_text: 'other guild private message',
    }
    const recalledMsg: EnrichedMessage = {
      ...targetMsg,
      seq: 86214,
      msg_id: '2122034461',
      recalled: 1,
      plain_text: 'recalled line',
    }

    const mockIridium = {
      getContextWindow: ({ seq }: { seq?: number }) => {
        if (seq === 86213) return [targetMsg]
        if (seq === 99999) return [otherGuildMsg]
        if (seq === 86214) return [recalledMsg]
        return []
      },
      searchMessageStats: () => ({
        total: 1,
        earliestTimestamp: targetMsg.timestamp,
        latestTimestamp: targetMsg.timestamp,
        byMonth: [],
        byUser: [],
      }),
      queryMessages: () => [targetMsg],
    } as unknown as IridiumServiceApi

    repo.saveReport(
      {
        id: 'rpt_follow',
        guildId: '1001',
        guildName: '月池塘',
        guildAvatarSha256: null,
        reportType: 'daily',
        periodFrom: 1_798_500_000_000,
        periodTo: 1_798_580_000_000,
        dateLabel: '2026-12-30',
        title: '月池塘日报',
        overview: '总览',
        stats: {
          totalMessages: 100,
          activeUsers: 5,
          topicCount: 1,
          mediaCount: 0,
          linkCount: 0,
          forwardCount: 0,
          fileCount: 0,
          hourlyDistribution: Array(24).fill(0),
          topSpeakers: [],
          eventCounts: {},
        },
        topics: [
          {
            index: 18,
            title: '深夜倾诉',
            summary: '沉汐酱汁深夜倾诉。',
            heatScore: 40,
            participantCount: 2,
            messageCount: 10,
            startTs: targetMsg.timestamp,
            endTs: targetMsg.timestamp + 60_000,
            tags: ['倾诉'],
            anchors: [86213],
            quotes: [],
            links: [],
            media: [],
          },
        ],
        misc: [],
        model: 'test',
        tzOffsetMinutes: 480,
        createdAt: 1_798_580_000_000,
        createdBy: null,
      },
    )

    const delivery = repo.recordDelivery({
      kind: 'report',
      refId: 'rpt_follow',
      sourceGuildId: '1001',
      targetGuildId: '1001',
      targetChannelId: '1001',
      sentMsgIds: ['555'],
      context: { reportId: 'rpt_follow' },
    })

    const toolOutputs: string[] = []
    let callIdx = 0
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      callIdx += 1
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content?: string }>
      }
      if (callIdx === 2) {
        const lastTools = (body.messages ?? []).filter((m) => m.role === 'tool').map((m) => m.content ?? '')
        toolOutputs.push(...lastTools)
        return new Response(
          JSON.stringify({
            model: 'test',
            choices: [
              {
                message: {
                  content: '已定位到沉汐酱汁在 01:26 的原话（#86213）。',
                },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          model: 'test',
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  { id: 'p1', type: 'function', function: { name: 'pinQuote', arguments: '{"seq":99999}' } },
                  { id: 'p2', type: 'function', function: { name: 'pinQuote', arguments: '{"seq":86214}' } },
                  {
                    id: 'p3',
                    type: 'function',
                    function: { name: 'pinQuote', arguments: '{"seq":86213,"mode":"quote_only","note":"找到了原话"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const llm = new LlmClient({
      config: { default: { ...DEFAULT_CONFIG.llm.default, baseUrl: 'https://api.example.com/v1', apiKey: 'k' } },
      fetchFn,
    })
    const agent = new AgenticSearchService({ iridium: mockIridium, repo, llm, config: DEFAULT_CONFIG.search })
    const followup = new FollowupService({
      iridium: mockIridium,
      repo,
      llm,
      config: DEFAULT_CONFIG.followup,
      agentSearch: agent,
    })

    const ans = await followup.answerFollowup({
      delivery,
      question: '沉汐酱汁的 我是个没用的东西 原始消息引用',
    })
    expect(toolOutputs.join('\n')).toContain('Access denied')
    expect(toolOutputs.join('\n')).toContain('recalled')
    expect(ans.agentResult).toBeDefined()
    expect(ans.pinnedQuote?.seq).toBe(86213)
    expect(ans.pinnedQuote?.msgId).toBe('2122034460')
    expect(ans.pinnedQuote?.mode).toBe('quote_only')
    expect(ans.pinnedQuote?.note).toBe('找到了原话')
    expect(ans.citedSeqs).toContain(86213)
    db.close()
  })
})
