import { describe, expect, it } from 'vitest'
import { SqliteDatabase } from '../src/db/sqlite'
import { LATEST_SCHEMA_VERSION, runMigrations } from '../src/db/migrations'
import { YttriumRepository } from '../src/db/repository'
import type { ReportViewModel } from '../src/types'

function createSampleReport(id = 'rpt_1'): ReportViewModel {
  return {
    id,
    guildId: '1001',
    guildName: '摄影交流群',
    guildAvatarSha256: null,
    reportType: 'daily',
    periodFrom: 1_700_000_000_000,
    periodTo: 1_700_086_400_000,
    dateLabel: '2026-12-27',
    title: '摄影交流群 · 2026-12-27',
    overview: '今天重点讨论了新镜头评测与后期调色。',
    stats: {
      totalMessages: 42,
      activeUsers: 6,
      topicCount: 1,
      mediaCount: 5,
      linkCount: 1,
      forwardCount: 0,
      fileCount: 0,
      hourlyDistribution: new Array(24).fill(0),
      topSpeakers: [{ userId: 'u1', name: 'Alice', count: 15 }],
      eventCounts: {},
    },
    topics: [
      {
        index: 1,
        title: '50mm f1.4 镜头实测对比',
        summary: '大家讨论了暗光对焦与紫边控制，结论是新版光学表现提升明显。',
        heatScore: 30,
        participantCount: 4,
        messageCount: 18,
        startTs: 1_700_010_000_000,
        endTs: 1_700_020_000_000,
        tags: ['镜头评测', '摄影器材', '50mm', '暗光对焦'],
        anchors: [101, 108, 115],
        quotes: [],
        links: [],
        media: [],
      },
    ],
    misc: [],
    model: 'cn:deepseek-v4.1-flash',
    tzOffsetMinutes: 480,
    createdAt: 1_700_090_000_000,
    createdBy: 'admin',
  }
}

describe('Yttrium SQLite ledger', () => {
  it('migrates cleanly, stores reports with FTS5 trigram and LIKE fallback, and re-saves idempotently', () => {
    const db = new SqliteDatabase(':memory:')
    try {
      expect(runMigrations(db)).toBe(LATEST_SCHEMA_VERSION)
      expect(runMigrations(db)).toBe(LATEST_SCHEMA_VERSION)

      const repo = new YttriumRepository(db)
      const vm = createSampleReport()
      repo.saveReport(vm, {
        tokenUsage: { promptTokens: 500, completionTokens: 200, totalTokens: 700 },
      })

      expect(repo.getReport('rpt_1')?.title).toBe(vm.title)
      expect(repo.getReportViewModel('rpt_1')?.topics).toHaveLength(1)
      expect(repo.listReports('1001')).toHaveLength(1)
      expect(repo.findLatestReportCovering('1001', 1_700_010_000_000, 1_700_020_000_000)?.id).toBe('rpt_1')

      // >=3 char trigram FTS5 hit via backfilled tag
      const hitFts = repo.searchTopics('摄影器材', { guildIds: ['1001'] })
      expect(hitFts).toHaveLength(1)
      expect(hitFts[0].anchors).toEqual([101, 108, 115])

      // 1-2 char LIKE fallback
      expect(repo.searchTopics('镜头', { guildIds: ['1001'] })).toHaveLength(1)
      expect(repo.searchTopics('摄影', { guildIds: ['2002'] })).toEqual([])

      // Overwrite existing report replaces FTS row cleanly
      const updated = createSampleReport()
      updated.topics[0].title = '完全不同的主题'
      updated.topics[0].summary = '现在讨论部署教程。'
      updated.topics[0].tags = ['部署教程']
      repo.saveReport(updated)
      expect(repo.searchTopics('摄影器材')).toEqual([])
      expect(repo.searchTopics('部署教程')).toHaveLength(1)

      // Update artifacts
      repo.updateReportArtifacts('rpt_1', { htmlPath: 'reports/r1.html', imagePaths: ['r1_1.webp'] })
      expect(repo.getReport('rpt_1')?.html_path).toBe('reports/r1.html')

      // Deliveries & exact msgId lookup (no substring collision between "10" and "100")
      repo.recordDelivery({
        kind: 'search',
        refId: 'srch_1',
        sourceGuildId: '1001',
        targetGuildId: '1001',
        targetChannelId: '1001',
        sentMsgIds: ['100', '101'],
        context: { question: '之前聊的镜头' },
      })
      expect(repo.findDeliveryBySentMsgId('10', '1001')).toBeNull()
      expect(repo.findDeliveryBySentMsgId('100', '1001')?.ref_id).toBe('srch_1')

      // User catch-up cursor only advances monotonically
      repo.upsertUserCursor('1001', 'u1', 50, 1000)
      repo.upsertUserCursor('1001', 'u1', 30, 2000)
      expect(repo.getUserCursor('1001', 'u1')).toMatchObject({
        last_catchup_seq: 50,
        last_catchup_at: 2000,
      })
    } finally {
      db.close()
    }
  })
})
