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
import { ArtifactStore } from '../src/storage/artifacts'
import { uploadImagesToGroupAlbum } from '../src/delivery/onebot-album'
import { CatchupService } from '../src/summary/catchup'
import { FollowupService } from '../src/summary/followup'
import { computeStaggeredSlots, resolveScheduledWindow, SummaryScheduler } from '../src/scheduler/cron'
import { resolveGuildTarget } from '../src/utils/guild-resolver'
import { parseTimeWindow } from '../src/utils/time-window'
import {
  DEFAULT_CONFIG,
  type EnrichedMessage,
  type IridiumServiceApi,
  type RenderedPage,
  type ReportViewModel,
} from '../src/types'

const requireFromHere = createRequire(import.meta.url)
const { Context } = requireFromHere('koishi') as { Context: new () => KoishiContext }

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yttrium-p2-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

function makeSampleVm(id = 'rpt_p2_1'): ReportViewModel {
  return {
    id,
    guildId: '1001',
    guildName: '摄影群',
    guildAvatarSha256: null,
    reportType: 'daily',
    periodFrom: 1_700_000_000_000,
    periodTo: 1_700_010_000_000,
    dateLabel: '2026-12-27',
    title: '摄影群日报',
    overview: '讨论了相机设置。',
    stats: {
      totalMessages: 20,
      activeUsers: 4,
      topicCount: 1,
      mediaCount: 0,
      linkCount: 0,
      forwardCount: 0,
      fileCount: 0,
      hourlyDistribution: new Array(24).fill(0),
      topSpeakers: [],
      eventCounts: {},
    },
    topics: [
      {
        index: 1,
        title: '测光模式讨论',
        summary: '评价测光适合大多数日常场景。',
        heatScore: 20,
        participantCount: 3,
        messageCount: 12,
        startTs: 1_700_001_000_000,
        endTs: 1_700_002_000_000,
        tags: ['测光', '相机'],
        anchors: [10],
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

function makeMsg(seq: number, userId: string, text: string, ts: number, extra?: Partial<EnrichedMessage>): EnrichedMessage {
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
      nickname: `User${userId}`,
      card: `Card${userId}`,
      role: 'member',
      title: '',
      first_seen: ts,
      last_seen: ts,
      avatar_sha256: null,
    },
    ...extra,
  }
}

describe('Phase 2 modules', () => {
  it('resolves guilds strictly by alias, ID, unique name, and returns ambiguous on multi-match', () => {
    const iridium = {
      getGuildHistory: (gid: string) => ({
        names: [{ guild_id: gid, name: gid === '1001' ? '摄影交流群' : '摄影二手群', first_seen: 1, last_seen: 1 }],
        avatars: [],
      }),
      listGuilds: () => [
        { guildId: '1001', latestName: '摄影交流群', messageCount: 10, lastMessageAt: 1 },
        { guildId: '2002', latestName: '摄影二手群', messageCount: 5, lastMessageAt: 1 },
      ],
      resolveGuildByName: (q: string) => {
        if (q === '1001') {
          return [{ guildId: '1001', latestName: '摄影交流群', matchedName: '摄影交流群', isLatestName: true, matchScore: 100 }]
        }
        if (q === '摄影') {
          return [
            { guildId: '1001', latestName: '摄影交流群', matchedName: '摄影交流群', isLatestName: true, matchScore: 80 },
            { guildId: '2002', latestName: '摄影二手群', matchedName: '摄影二手群', isLatestName: true, matchScore: 80 },
          ]
        }
        return []
      },
    } as unknown as IridiumServiceApi

    expect(resolveGuildTarget('相机', iridium, { 相机: '1001' })).toMatchObject({
      status: 'matched',
      guildId: '1001',
      matchedBy: 'alias',
    })
    expect(resolveGuildTarget('1001', iridium)).toMatchObject({
      status: 'matched',
      guildId: '1001',
      matchedBy: 'id',
    })
    expect(resolveGuildTarget('摄影', iridium).status).toBe('ambiguous')
    expect(resolveGuildTarget('不存在', iridium).status).toBe('not_found')
  })

  it('parses relative, named, single-date, and range time windows accurately', () => {
    // 2026-12-27 12:00:00 +08:00 = 2026-12-27T04:00:00Z
    const now = Date.UTC(2026, 11, 27, 4, 0, 0)
    expect(parseTimeWindow(undefined, now, 480)).toEqual({
      from: now - 24 * 3_600_000,
      to: now,
      label: '近24小时',
    })
    expect(parseTimeWindow('today', now, 480)).toEqual({
      from: Date.UTC(2026, 11, 26, 16, 0, 0),
      to: now,
      label: '2026-12-27',
    })
    expect(parseTimeWindow('yesterday', now, 480).label).toBe('2026-12-26')
    expect(parseTimeWindow('6h', now, 480)).toEqual({
      from: now - 6 * 3_600_000,
      to: now,
      label: '近6小时',
    })
    expect(parseTimeWindow('30m', now, 480)).toEqual({
      from: now - 30 * 60_000,
      to: now,
      label: '近30分钟',
    })
    expect(parseTimeWindow('30分钟', now, 480).from).toBe(now - 30 * 60_000)
    expect(parseTimeWindow('12小时', now, 480).from).toBe(now - 12 * 3_600_000)
    expect(parseTimeWindow('近6小时', now, 480).from).toBe(now - 6 * 3_600_000)
    expect(parseTimeWindow('1.5h', now, 480).from).toBe(now - 90 * 60_000)
    expect(parseTimeWindow('3天', now, 480).from).toBe(now - 3 * 86_400_000)
    expect(parseTimeWindow('最近2天', now, 480).from).toBe(now - 2 * 86_400_000)
    expect(parseTimeWindow('2026-12-01~2026-12-03', now, 480).label).toBe('2026-12-01 ~ 2026-12-03')
    expect(() => parseTimeWindow('2026-12-05~2026-12-01', now, 480)).toThrow()
    expect(() => parseTimeWindow('invalid', now, 480)).toThrow()
  })

  it('archives artifacts and prunes expired/LRU files without deleting SQLite ledger rows', async () => {
    const dir = await makeTempDir()
    const db = new SqliteDatabase(':memory:')
    runMigrations(db)
    const repo = new YttriumRepository(db)
    repo.saveReport(makeSampleVm('rpt_old'))
    repo.saveReport(makeSampleVm('rpt_new'))

    const store = new ArtifactStore(dir, { maxStorageMB: 1, cacheRetentionDays: 7 })
    const page: RenderedPage = { index: 1, total: 1, width: 420, height: 800, png: Buffer.alloc(10), webp: Buffer.alloc(200) }
    const oldImgs = await store.saveReportImages('1001', 'rpt_old', [page])
    const newImgs = await store.saveReportImages('1001', 'rpt_new', [page])
    repo.updateReportArtifacts('rpt_old', { imagePaths: oldImgs })
    repo.updateReportArtifacts('rpt_new', { imagePaths: newImgs })

    const oldFileAbs = store.resolvePath(oldImgs[0])
    const oldTime = new Date(Date.now() - 10 * 86_400_000)
    await fs.utimes(oldFileAbs, oldTime, oldTime)

    const pruned = await store.pruneStorage(repo)
    expect(pruned.deletedFiles).toBe(1)
    expect(repo.getReport('rpt_old')).not.toBeNull()
    expect(repo.getReport('rpt_old')?.image_paths_json).toBeNull()
    expect(repo.getReport('rpt_new')?.image_paths_json).not.toBeNull()

    db.close()
  })

  it('uploads PNG pages via base64:// to existing album and alerts on missing album without creating', async () => {
    const calls: Array<{ action: string; params?: Record<string, unknown> }> = []
    const internal = {
      _request: vi.fn(async (action: string, params?: Record<string, unknown>) => {
        calls.push({ action, params })
        if (action === 'get_group_album_list') {
          return {
            retcode: 0,
            data: { album_list: [{ album_id: 'alb_1', album_name: '群日报归档' }] },
          }
        }
        return { retcode: 0, data: {} }
      }),
    }

    const page: RenderedPage = {
      index: 1,
      total: 1,
      width: 420,
      height: 800,
      png: Buffer.from('fake-png'),
      webp: Buffer.from('fake-webp'),
    }

    const ok = await uploadImagesToGroupAlbum(internal, {
      guildId: '1001',
      albumName: '群日报归档',
      pages: [page],
    })
    expect(ok).toMatchObject({ ok: true, albumId: 'alb_1', uploadedCount: 1 })
    expect(calls[1].action).toBe('upload_image_to_qun_album')
    expect(calls[1].params?.file).toBe(`base64://${page.webp.toString('base64')}`)

    const okPng = await uploadImagesToGroupAlbum(internal, {
      guildId: '1001',
      albumName: '群日报归档',
      pages: [page],
      imageFormat: 'png',
    })
    expect(okPng).toMatchObject({ ok: true, albumId: 'alb_1', uploadedCount: 1 })
    expect(calls[calls.length - 1].params?.file).toBe(`base64://${page.png.toString('base64')}`)

    const missing = await uploadImagesToGroupAlbum(internal, {
      guildId: '1001',
      albumName: '不存在的相册',
      pages: [page],
    })
    expect(missing.ok).toBe(false)
    expect(missing.reason).toBe('album_not_found')
    expect(calls.some((c) => c.action.includes('create_'))).toBe(false)
  })

  it('prefers batch upload_images_to_qun_album for multi-page uploads and falls back only on unsupported action', async () => {
    const pages: RenderedPage[] = [
      { index: 1, total: 2, width: 420, height: 800, png: Buffer.from('p1'), webp: Buffer.from('w1') },
      { index: 2, total: 2, width: 420, height: 800, png: Buffer.from('p2'), webp: Buffer.from('w2') },
    ]
    const albumListResp = {
      retcode: 0,
      data: { album_list: [{ album_id: 'alb_1', album_name: '群分析' }] },
    }

    // 1. Batch action supported -> single call with files array
    const batchCalls: Array<{ action: string; params?: Record<string, unknown> }> = []
    const batchInternal = {
      _request: vi.fn(async (action: string, params?: Record<string, unknown>) => {
        batchCalls.push({ action, params })
        if (action === 'get_group_album_list') return albumListResp
        return { retcode: 0, data: { count: 2 } }
      }),
    }
    const batchRes = await uploadImagesToGroupAlbum(batchInternal, {
      guildId: '1001',
      albumId: 'alb_1',
      pages,
      paceDelayMs: 0,
    })
    expect(batchRes).toMatchObject({ ok: true, albumId: 'alb_1', uploadedCount: 2 })
    expect(batchCalls.map((c) => c.action)).toEqual(['get_group_album_list', 'upload_images_to_qun_album'])
    expect(batchCalls[1].params?.files).toEqual([
      `base64://${pages[0].webp.toString('base64')}`,
      `base64://${pages[1].webp.toString('base64')}`,
    ])

    // 2. Batch action returns 1404 -> falls back to paced sequential single-image calls
    const fbCalls: string[] = []
    const fbInternal = {
      _request: vi.fn(async (action: string) => {
        fbCalls.push(action)
        if (action === 'get_group_album_list') return albumListResp
        if (action === 'upload_images_to_qun_album') return { retcode: 1404, message: 'not found' }
        return { retcode: 0, data: null }
      }),
    }
    const fbRes = await uploadImagesToGroupAlbum(fbInternal, {
      guildId: '1001',
      albumId: 'alb_1',
      pages,
      paceDelayMs: 0,
    })
    expect(fbRes).toMatchObject({ ok: true, albumId: 'alb_1', uploadedCount: 2 })
    expect(fbCalls).toEqual([
      'get_group_album_list',
      'upload_images_to_qun_album',
      'upload_image_to_qun_album',
      'upload_image_to_qun_album',
    ])

    // 3. Batch action fails with real upload error -> does NOT retry/double-upload sequentially
    const errCalls: string[] = []
    const errInternal = {
      _request: vi.fn(async (action: string) => {
        errCalls.push(action)
        if (action === 'get_group_album_list') return albumListResp
        if (action === 'upload_images_to_qun_album') return { retcode: 500, message: 'upload slice failed' }
        return { retcode: 0, data: null }
      }),
    }
    const errRes = await uploadImagesToGroupAlbum(errInternal, {
      guildId: '1001',
      albumId: 'alb_1',
      pages,
      paceDelayMs: 0,
    })
    expect(errRes.ok).toBe(false)
    expect(errRes.reason).toBe('upload_failed')
    expect(errCalls).toEqual(['get_group_album_list', 'upload_images_to_qun_album'])
  })

  it('handles personal catchup reusing report topics and quote follow-up anti-false-trigger guards', async () => {
    const db = new SqliteDatabase(':memory:')
    runMigrations(db)
    const repo = new YttriumRepository(db)
    const vm = makeSampleVm('rpt_today')
    repo.saveReport(vm)

    const mentionMsg = makeMsg(20, 'u2', '@u1 帮忙看下', 1_700_011_000_000)
    const replyMsg = makeMsg(21, 'u3', '收到', 1_700_012_000_000)
    const reactedMsg = makeMsg(22, 'u1', '我的神图', 1_700_013_000_000, {
      reactions: [{ guild_id: '1001', msg_id: 'm22', emoji_id: '424', count: 4, updated_at: 1_700_013_500_000 }],
    })

    const mockIridium = {
      queryMessages: (filter: { mentionsUserId?: string; replyToUserId?: string; minReactionCount?: number; order?: string; userIds?: string[] }) => {
        if (filter.mentionsUserId) return [mentionMsg]
        if (filter.replyToUserId) return [replyMsg]
        if (filter.minReactionCount) return [reactedMsg]
        if (filter.userIds && filter.order === 'desc') return []
        return [mentionMsg]
      },
      getContextWindow: () => [makeMsg(10, 'u2', '评价测光很稳', 1_700_001_500_000)],
    } as unknown as IridiumServiceApi

    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          model: 'test',
          choices: [{ message: { content: '大家确认评价测光最适合日常 [2023-11-15 06:25 · Cardu2]' } }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch

    const llm = new LlmClient({
      config: { default: { ...DEFAULT_CONFIG.llm.default, baseUrl: 'https://api.example.com/v1', apiKey: 'k' } },
      fetchFn,
    })

    const catchup = new CatchupService({ iridium: mockIridium, repo, llm })
    const cu = await catchup.generateCatchup({
      guildId: '1001',
      userId: 'u1',
      from: 1_700_000_000_000,
      to: 1_700_015_000_000,
      now: 1_700_015_000_000,
    })
    expect(cu.reusedReportId).toBe('rpt_today')
    expect(cu.mentionCount).toBe(1)
    expect(cu.replyCount).toBe(1)
    expect(cu.reactedCount).toBe(1)
    expect(repo.getUserCursor('1001', 'u1')?.last_catchup_seq).toBe(20)
    // Only 1 incremental msg (<5), so catchup should NOT even call LLM
    expect(fetchFn).not.toHaveBeenCalled()

    // Historical catchup query must NOT pollute user_cursors
    const beforeCursor = repo.getUserCursor('1001', 'u1')?.last_catchup_seq
    await catchup.generateCatchup({
      guildId: '1001',
      userId: 'u1',
      from: 1_700_000_000_000,
      to: 1_700_005_000_000,
      now: 1_700_090_000_000,
    })
    expect(repo.getUserCursor('1001', 'u1')?.last_catchup_seq).toBe(beforeCursor)

    // Quote follow-up delivery guard
    repo.recordDelivery({
      kind: 'report',
      refId: 'rpt_today',
      sourceGuildId: '1001',
      targetGuildId: '1001',
      targetChannelId: '1001',
      sentMsgIds: ['9001'],
      context: { reportId: 'rpt_today' },
    })

    const followup = new FollowupService({
      iridium: mockIridium,
      repo,
      llm,
      config: { enabled: true, requireAtInGroup: true, maxContextMessages: 30 },
    })

    // Group quote without @bot -> ignored
    expect(
      followup.findTriggerDelivery({
        isDirect: false,
        quoteMsgId: '9001',
        targetGuildId: '1001',
        mentionedBot: false,
        question: '哈哈哈笑死',
      }),
    ).toBeNull()

    // Group quote with @bot -> triggered
    const hit = followup.findTriggerDelivery({
      isDirect: false,
      quoteMsgId: '9001',
      targetGuildId: '1001',
      mentionedBot: true,
      question: '测光结论是什么',
    })
    expect(hit?.ref_id).toBe('rpt_today')

    // DM direct quote without @bot -> triggered
    expect(
      followup.findTriggerDelivery({
        isDirect: true,
        quoteMsgId: '9001',
        mentionedBot: false,
        question: '再展开说说',
      })?.ref_id,
    ).toBe('rpt_today')

    const ans = await followup.answerFollowup({ delivery: hit!, question: '测光结论是什么' })
    expect(ans.citedSeqs).toEqual([10])
    expect(ans.answer).toContain('评价测光')

    db.close()
  })

  it('computes staggered cron slots wrapping midnight and deduplicates runs per day', async () => {
    const slots = computeStaggeredSlots(['g1', 'g2', 'g3', 'g1'], '23:55', 4)
    expect(slots).toEqual([
      { guildId: 'g1', hour: 23, minute: 55 },
      { guildId: 'g2', hour: 23, minute: 59 },
      { guildId: 'g3', hour: 0, minute: 3 },
    ])

    const ran: string[] = []
    const scheduler = new SummaryScheduler({
      config: { enabled: true, guilds: ['g1'], time: '23:30', staggerMinutes: 3, uploadAlbum: false },
      tzOffsetMinutes: 480,
      onRunGuild: async (gid) => {
        ran.push(gid)
      },
    })

    // 2026-12-27 23:30 +08:00 = 2026-12-27T15:30:00Z
    const t = Date.UTC(2026, 11, 27, 15, 30, 0)
    await scheduler.tick(t)
    await scheduler.tick(t + 15_000)
    expect(ran).toEqual(['g1'])

    // Grace window: tick running 4 min late still triggers scheduled guild
    const ranLate: string[] = []
    const lateScheduler = new SummaryScheduler({
      config: { enabled: true, guilds: ['g2'], time: '23:30', staggerMinutes: 0, uploadAlbum: false },
      tzOffsetMinutes: 480,
      onRunGuild: async (gid) => {
        ranLate.push(gid)
      },
    })
    await lateScheduler.tick(t + 4 * 60_000)
    expect(ranLate).toEqual(['g2'])
  })

  it('resolves deterministic scheduled windows across midnight and deduplicates daily reports', () => {
    // 2026-12-29 00:10 +08:00 -> summarizes full 2026-12-28
    const nowMorning = Date.UTC(2026, 11, 28, 16, 10, 0)
    const morningWin = resolveScheduledWindow('00:10', '2026-12-29', nowMorning, 480)
    expect(morningWin.label).toBe('2026-12-28')
    expect(morningWin.to - morningWin.from).toBe(86_400_000 - 1)

    // 23:50 slot running late at 2026-12-29 00:05 +08:00 -> still targets 2026-12-28 full day
    const nowAfterMidnight = Date.UTC(2026, 11, 28, 16, 5, 0)
    const lateEveningWin = resolveScheduledWindow('23:50', '2026-12-28', nowAfterMidnight, 480)
    expect(lateEveningWin.label).toBe('2026-12-28')
    expect(lateEveningWin.to - lateEveningWin.from).toBe(86_400_000 - 1)

    // 19:00 +08:00 auto mode -> rolling 24h [2026-12-28 19:00, 2026-12-29 18:59:59.999]
    const now1900 = Date.UTC(2026, 11, 29, 11, 0, 0)
    const rollingAuto = resolveScheduledWindow('19:00', '2026-12-29', now1900, 480)
    expect(rollingAuto.label).toBe('2026-12-28 19:00 ~ 2026-12-29 19:00')
    expect(rollingAuto.from).toBe(Date.UTC(2026, 11, 28, 11, 0, 0))
    expect(rollingAuto.to).toBe(now1900 - 1)
    expect(rollingAuto.to - rollingAuto.from).toBe(86_400_000 - 1)

    // Staggered guild running at 19:12 stays anchored to base 19:00 (deterministic dedup, zero drift)
    const rollingStaggered = resolveScheduledWindow('19:00', '2026-12-29', now1900 + 12 * 60_000, 480)
    expect(rollingStaggered.from).toBe(rollingAuto.from)
    expect(rollingStaggered.to).toBe(rollingAuto.to)

    // Explicit calendar_day at 19:00 -> [2026-12-29 00:00, 2026-12-29 19:00]
    const cal1900 = resolveScheduledWindow('19:00', '2026-12-29', now1900, 480, 'calendar_day')
    expect(cal1900.from).toBe(Date.UTC(2026, 11, 28, 16, 0, 0))
    expect(cal1900.to).toBe(now1900)

    // Explicit rolling_24h at 00:10 -> [2026-12-28 00:10, 2026-12-29 00:09:59.999]
    const rollingMidnight = resolveScheduledWindow('00:10', '2026-12-29', nowMorning, 480, 'rolling_24h')
    expect(rollingMidnight.from).toBe(Date.UTC(2026, 11, 27, 16, 10, 0))
    expect(rollingMidnight.to).toBe(nowMorning - 1)
    expect(rollingMidnight.to - rollingMidnight.from).toBe(86_400_000 - 1)

    // Explicit rolling_24h with custom 12h lookback
    const rolling12h = resolveScheduledWindow('19:00', '2026-12-29', now1900, 480, 'rolling_24h', 12)
    expect(rolling12h.from).toBe(now1900 - 12 * 3_600_000)
    expect(rolling12h.to).toBe(now1900 - 1)
    expect(rolling12h.label).toBe('2026-12-29 07:00 ~ 2026-12-29 19:00')

    // DB-backed idempotency guard matches existing daily report by period_from
    const db = new SqliteDatabase(':memory:')
    runMigrations(db)
    const repo = new YttriumRepository(db)
    const vm = makeSampleVm('rpt_daily_dedup')
    vm.reportType = 'daily'
    vm.periodFrom = morningWin.from
    vm.periodTo = morningWin.to
    repo.saveReport(vm, {
      tokenUsage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })

    const dup = repo
      .listReports(vm.guildId, 10)
      .find((r) => r.report_type === 'daily' && Math.abs(r.period_from - morningWin.from) < 60_000)
    expect(dup?.id).toBe('rpt_daily_dedup')

    const nextDayWin = resolveScheduledWindow('00:10', '2026-12-30', nowMorning + 86_400_000, 480)
    const notDup = repo
      .listReports(vm.guildId, 10)
      .find((r) => r.report_type === 'daily' && Math.abs(r.period_from - nextDayWin.from) < 60_000)
    expect(notDup).toBeUndefined()
    db.close()
  })

  it('mounts compiled dist/index.js in a real Koishi Context and disposes cleanly', async () => {
    const dir = await makeTempDir()
    const yttrium = requireFromHere('../dist/index.js') as typeof import('../src/index')
    const ctx = new Context()

    ctx.provide('iridium', {
      queryMessages: () => [],
      getGuildActivityStats: () => ({
        guildId: '1',
        from: 0,
        to: 1,
        totalMessages: 0,
        activeUsers: 0,
        mediaCount: 0,
        linkCount: 0,
        forwardCount: 0,
        fileCount: 0,
        hourlyDistribution: new Array(24).fill(0),
        topSpeakers: [],
        topReactedMessages: [],
        eventCounts: {},
      }),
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
    const rootCmd = ctx.$commander.get('yttrium')
    expect(rootCmd).toBeDefined()
    expect(rootCmd?.config.authority).toBe(4)
    expect(ctx.$commander.get('yttrium.summary')).toBeDefined()
    expect(ctx.$commander.get('yttrium.catchup')).toBeDefined()
    expect(ctx.$commander.get('yttrium.reports')).toBeDefined()
    expect(ctx.$commander.get('yttrium.export')).toBeDefined()
    await ctx.stop()
  })
})
