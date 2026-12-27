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
})
