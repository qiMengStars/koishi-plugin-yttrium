import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { Context as KoishiContext } from 'koishi'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SqliteDatabase } from '../src/db/sqlite'
import { runMigrations } from '../src/db/migrations'
import { YttriumRepository } from '../src/db/repository'
import {
  MIN_WEB_TOKEN_LENGTH,
  WebArchiveHandler,
  mountWebArchivePanel,
  timingSafeTokenMatch,
} from '../src/web/server'
import { DEFAULT_CONFIG, type IridiumServiceApi, type ReportViewModel } from '../src/types'

const requireFromHere = createRequire(import.meta.url)
const { Context } = requireFromHere('koishi') as { Context: new () => KoishiContext }

const TOKEN = 'yttrium-secret-token-2026'

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yttrium-p4-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

function makeSampleVm(): ReportViewModel {
  return {
    id: 'rpt_web_1',
    guildId: '1001',
    guildName: '测试群',
    guildAvatarSha256: null,
    reportType: 'daily',
    periodFrom: 1_700_000_000_000,
    periodTo: 1_700_010_000_000,
    dateLabel: '2026-12-27',
    title: '测试日报',
    overview: '概览内容',
    stats: {
      totalMessages: 25,
      activeUsers: 5,
      topicCount: 1,
      mediaCount: 1,
      linkCount: 1,
      forwardCount: 0,
      fileCount: 0,
      hourlyDistribution: new Array(24).fill(0),
      topSpeakers: [],
      eventCounts: {},
    },
    topics: [
      {
        index: 1,
        title: 'Web 归档面板讨论',
        summary: '大家确认需要强制鉴权。',
        heatScore: 20,
        participantCount: 3,
        messageCount: 10,
        startTs: 1_700_001_000_000,
        endTs: 1_700_002_000_000,
        tags: ['归档面板', '鉴权'],
        anchors: [5],
        quotes: [],
        links: [],
        media: [],
      },
    ],
    misc: [],
    model: 'cn:deepseek-v4.1-flash',
    tzOffsetMinutes: 480,
    createdAt: 1_700_015_000_000,
    createdBy: null,
  }
}

describe('Phase 4 authenticated read-only Web archive panel', () => {
  it('refuses to mount when token is missing or shorter than 16 chars', () => {
    const db = new SqliteDatabase(':memory:')
    runMigrations(db)
    const repo = new YttriumRepository(db)
    const logger = { warn: vi.fn(), info: vi.fn() }
    const server = { get: vi.fn() }

    expect(
      mountWebArchivePanel(
        server,
        {
          iridium: {} as IridiumServiceApi,
          repo,
          config: { enabled: true, pathPrefix: '/yttrium', token: 'short', allowQueryToken: false },
        },
        logger,
      ),
    ).toBeNull()
    expect(MIN_WEB_TOKEN_LENGTH).toBe(16)
    expect(server.get).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalled()
    expect(timingSafeTokenMatch(TOKEN, TOKEN)).toBe(true)
    expect(timingSafeTokenMatch(TOKEN, 'wrong')).toBe(false)

    db.close()
  })

  it('enforces auth, method guard, SPA isolation, and serves all 8 read-only API routes', async () => {
    const db = new SqliteDatabase(':memory:')
    runMigrations(db)
    const repo = new YttriumRepository(db)
    repo.saveReport(makeSampleVm())

    const fakePng = Buffer.from([137, 80, 78, 71])
    const iridium = {
      listGuilds: () => [{ guildId: '1001', latestName: '\u200B测试群', messageCount: 25, lastMessageAt: 1_700_010_000_000 }],
      queryLinks: () => [
        {
          id: 1,
          msg_seq: 5,
          msg_id: 'm5',
          guild_id: '1001',
          user_id: 'u1',
          timestamp: 1_700_001_000_000,
          url: 'https://github.com/koishijs/koishi',
          domain: 'github.com',
          title: 'Koishi',
          desc: null,
          kind: 'url' as const,
        },
      ],
      searchMessageStats: () => ({
        total: 1,
        earliestTimestamp: 1_700_001_000_000,
        latestTimestamp: 1_700_001_000_000,
        byMonth: [{ month: '2023-11', count: 1 }],
        byUser: [{ userId: 'u1', count: 1 }],
      }),
      queryMessages: () => [
        {
          seq: 5,
          guild_id: '1001',
          msg_id: 'm5',
          user_id: 'u1',
          timestamp: 1_700_001_000_000,
          plain_text: '强制鉴权讨论',
          has_media: 0,
          has_link: 0,
        },
      ],
      getContextWindow: () => [
        {
          seq: 5,
          user_id: 'u1',
          plain_text: '强制鉴权讨论',
          media: [
            {
              id: 1,
              source_url: 'https://internal.example.com/signed',
              asset: { sha256: 'aaaaaaaaaaaaaaaa', local_path: '/opt/secret/a.png', mime: 'image/png' },
            },
          ],
        },
      ],
      getReplyChain: () => [],
      getForwardTree: () => [],
      readMediaBuffer: async (sha: string) =>
        sha === 'aaaaaaaaaaaaaaaa' || sha === 'cccccccccccccccc' ? fakePng : null,
      getMediaAsset: (sha: string) =>
        sha === 'aaaaaaaaaaaaaaaa'
          ? { mime: 'image/png' }
          : sha === 'cccccccccccccccc'
            ? { mime: 'image/svg+xml' }
            : null,
    } as unknown as IridiumServiceApi

    const handler = new WebArchiveHandler({
      iridium,
      repo,
      config: { enabled: true, pathPrefix: '/yttrium/', token: TOKEN, allowQueryToken: false },
    })

    // Non-GET rejected
    expect((await handler.handle({ method: 'POST', path: '/yttrium/api/guilds', query: {}, headers: {} })).status).toBe(405)

    // SPA shell has Noto Sans CJK SC and NEVER embeds server token
    const spa = await handler.handle({ method: 'GET', path: '/yttrium', query: {}, headers: {} })
    expect(spa.status).toBe(200)
    expect(String(spa.body)).toContain('Noto Sans CJK SC')
    expect(String(spa.body)).not.toContain(TOKEN)

    // Auth required
    expect((await handler.handle({ method: 'GET', path: '/yttrium/api/guilds', query: {}, headers: {} })).status).toBe(401)
    expect(
      (await handler.handle({ method: 'GET', path: '/yttrium/api/guilds', query: { token: TOKEN }, headers: {} })).status,
    ).toBe(401)

    const authHeaders = { authorization: `Bearer ${TOKEN}` }
    // 1. /guilds
    const gRes = await handler.handle({ method: 'GET', path: '/yttrium/api/guilds', query: {}, headers: authHeaders })
    expect(gRes.status).toBe(200)
    expect(JSON.parse(String(gRes.body)).guilds[0].latestName).toBe('测试群')

    // 2. /reports
    const rList = await handler.handle({
      method: 'GET',
      path: '/yttrium/api/reports',
      query: { guildId: '1001' },
      headers: authHeaders,
    })
    expect(JSON.parse(String(rList.body)).reports).toHaveLength(1)

    // 3. /reports/:id & 4. /reports/:id/html
    const rOne = await handler.handle({
      method: 'GET',
      path: '/yttrium/api/reports/rpt_web_1',
      query: {},
      headers: authHeaders,
    })
    expect(JSON.parse(String(rOne.body)).report.title).toBe('测试日报')
    const rHtml = await handler.handle({
      method: 'GET',
      path: '/yttrium/api/reports/rpt_web_1/html',
      query: {},
      headers: authHeaders,
    })
    expect(rHtml.status).toBe(200)
    expect(String(rHtml.body)).toContain('Web 归档面板讨论')

    // 5. /links
    const lRes = await handler.handle({
      method: 'GET',
      path: '/yttrium/api/links',
      query: { guildId: '1001', domain: 'github.com' },
      headers: authHeaders,
    })
    expect(JSON.parse(String(lRes.body)).links).toHaveLength(1)

    // 6. /search (two-tier: topics + raw messages)
    const sRes = await handler.handle({
      method: 'GET',
      path: '/yttrium/api/search',
      query: { guildId: '1001', q: '鉴权' },
      headers: authHeaders,
    })
    const sJson = JSON.parse(String(sRes.body))
    expect(sJson.topics).toHaveLength(1)
    expect(sJson.totalMessages).toBe(1)

    // 7. /context
    const cRes = await handler.handle({
      method: 'GET',
      path: '/yttrium/api/context',
      query: { seq: '5' },
      headers: authHeaders,
    })
    expect(JSON.parse(String(cRes.body)).window).toHaveLength(1)

    // 8. /media/:sha256
    const mRes = await handler.handle({
      method: 'GET',
      path: '/yttrium/api/media/aaaaaaaaaaaaaaaa',
      query: {},
      headers: authHeaders,
    })
    expect(mRes.status).toBe(200)
    expect(mRes.headers['X-Content-Type-Options']).toBe('nosniff')
    expect(mRes.headers['Content-Type']).toBe('image/png')
    expect(
      (await handler.handle({ method: 'GET', path: '/yttrium/api/media/bbbbbbbbbbbbbbbb', query: {}, headers: authHeaders }))
        .status,
    ).toBe(404)

    // Regression: malformed percent-encoding returns 400 (not 500)
    expect(
      (await handler.handle({ method: 'GET', path: '/yttrium/api/reports/%E0%A4%A', query: {}, headers: authHeaders }))
        .status,
    ).toBe(400)

    // Regression: image/svg+xml must NOT be served inline in SPA origin
    const svgRes = await handler.handle({
      method: 'GET',
      path: '/yttrium/api/media/cccccccccccccccc',
      query: {},
      headers: authHeaders,
    })
    expect(svgRes.status).toBe(200)
    expect(svgRes.headers['Content-Type']).toBe('application/octet-stream')
    expect(svgRes.headers['Content-Disposition']).toBe('attachment')
    expect(svgRes.headers['Content-Security-Policy']).toContain("default-src 'none'")

    // Regression: /api/context strips internal local_path and source_url
    const cJson = JSON.parse(String(cRes.body))
    expect(cJson.window[0].media[0].source_url).toBeUndefined()
    expect(cJson.window[0].media[0].asset.local_path).toBeUndefined()

    db.close()
  })

  it('mounts and disposes Web archive panel cleanly via compiled dist/index.js', async () => {
    const dir = await makeTempDir()
    const yttrium = requireFromHere('../dist/index.js') as typeof import('../src/index')
    const ctx = new Context()
    const disposeSpy = vi.fn()
    const getSpy = vi.fn(() => disposeSpy)

    ctx.provide('iridium', {
      listGuilds: () => [],
      queryMessages: () => [],
      searchMessageStats: () => ({ total: 0, earliestTimestamp: null, latestTimestamp: null, byMonth: [], byUser: [] }),
      queryLinks: () => [],
      findHotWindows: () => [],
      resolveGuildByName: () => [],
      getGuildHistory: () => ({ names: [], avatars: [] }),
    } as never)
    ctx.provide('server', { get: getSpy } as never)

    ctx.plugin(yttrium, {
      ...DEFAULT_CONFIG,
      storage: {
        ...DEFAULT_CONFIG.storage,
        dbPath: path.join(dir, 'yttrium.db'),
        artifactsDir: path.join(dir, 'artifacts'),
      },
      web: {
        enabled: true,
        pathPrefix: '/yttrium',
        token: TOKEN,
        allowQueryToken: false,
      },
    })

    await ctx.start()
    expect(getSpy).toHaveBeenCalledTimes(1)
    await ctx.stop()
    expect(disposeSpy).toHaveBeenCalledTimes(1)
  })
})
