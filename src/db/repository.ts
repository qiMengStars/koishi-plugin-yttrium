import type { SqliteDatabase } from './sqlite'
import { escapeFtsPhrase, escapeLike } from '../utils/sanitize'
import type {
  DeliveryKind,
  InteractionDeliveryRecord,
  ReportRecord,
  ReportTopicRecord,
  ReportViewModel,
  TokenUsage,
  TopicSearchHit,
  UserCursorRecord,
} from '../types'

export interface SaveReportMeta {
  tokenUsage?: TokenUsage | null
  htmlPath?: string | null
  imagePaths?: string[] | null
}

export interface RecordDeliveryInput {
  kind: DeliveryKind
  refId: string
  sourceGuildId: string
  targetGuildId?: string | null
  targetChannelId: string
  sentMsgIds: string[]
  context?: Record<string, unknown>
  albumId?: string | null
  albumUploaded?: boolean
  createdAt?: number
}

export interface TopicSearchOptions {
  guildIds?: string[]
  from?: number
  to?: number
  limit?: number
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export class YttriumRepository {
  constructor(private readonly db: SqliteDatabase) {}

  saveReport(viewModel: ReportViewModel, meta?: SaveReportMeta): ReportRecord {
    const saveTx = this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT id FROM reports WHERE id = ?')
        .get<{ id: string }>(viewModel.id)

      if (existing) {
        const oldTopics = this.db
          .prepare('SELECT id FROM report_topics WHERE report_id = ?')
          .all<{ id: number }>(viewModel.id)
        for (const t of oldTopics) {
          this.db.prepare('DELETE FROM topics_fts WHERE rowid = ?').run(t.id)
        }
        this.db.prepare('DELETE FROM report_topics WHERE report_id = ?').run(viewModel.id)
        this.db.prepare('DELETE FROM reports WHERE id = ?').run(viewModel.id)
      }

      const statsJson = JSON.stringify(viewModel.stats)
      const payloadJson = JSON.stringify(viewModel)
      const htmlPath = meta?.htmlPath ?? null
      const imagePathsJson = meta?.imagePaths ? JSON.stringify(meta.imagePaths) : null
      const tokenUsageJson = meta?.tokenUsage ? JSON.stringify(meta.tokenUsage) : null

      this.db
        .prepare(
          `INSERT INTO reports (
             id, guild_id, report_type, period_from, period_to,
             title, overview, stats_json, payload_json,
             html_path, image_paths_json, model, token_usage_json,
             created_at, created_by
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          viewModel.id,
          viewModel.guildId,
          viewModel.reportType,
          viewModel.periodFrom,
          viewModel.periodTo,
          viewModel.title,
          viewModel.overview,
          statsJson,
          payloadJson,
          htmlPath,
          imagePathsJson,
          viewModel.model,
          tokenUsageJson,
          viewModel.createdAt,
          viewModel.createdBy,
        )

      const insertTopic = this.db.prepare(
        `INSERT INTO report_topics (
           report_id, guild_id, topic_index, title, summary,
           heat_score, participant_count, message_count,
           start_ts, end_ts, tags_json, anchors_json,
           quotes_json, links_json, media_sha256s_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertFts = this.db.prepare(
        `INSERT INTO topics_fts (rowid, title, summary, tags_text)
         VALUES (?, ?, ?, ?)`,
      )

      for (const topic of viewModel.topics) {
        const res = insertTopic.run(
          viewModel.id,
          viewModel.guildId,
          topic.index,
          topic.title,
          topic.summary,
          topic.heatScore,
          topic.participantCount,
          topic.messageCount,
          topic.startTs,
          topic.endTs,
          JSON.stringify(topic.tags),
          JSON.stringify(topic.anchors),
          JSON.stringify(topic.quotes),
          JSON.stringify(topic.links),
          JSON.stringify(topic.media.map((m) => m.sha256)),
        )
        insertFts.run(res.lastInsertRowid, topic.title, topic.summary, topic.tags.join(' '))
      }

      return this.db
        .prepare('SELECT * FROM reports WHERE id = ?')
        .get<ReportRecord>(viewModel.id) as ReportRecord
    })

    return saveTx()
  }

  getReport(id: string): ReportRecord | null {
    return this.db.prepare('SELECT * FROM reports WHERE id = ?').get<ReportRecord>(id) ?? null
  }

  getReportViewModel(id: string): ReportViewModel | null {
    const row = this.getReport(id)
    if (!row) return null
    return safeParseJson<ReportViewModel | null>(row.payload_json, null)
  }

  getReportTopics(reportId: string): ReportTopicRecord[] {
    return this.db
      .prepare('SELECT * FROM report_topics WHERE report_id = ? ORDER BY topic_index ASC')
      .all<ReportTopicRecord>(reportId)
  }

  listReports(guildId: string, limit = 20, offset = 0): ReportRecord[] {
    const safeLimit = Math.min(200, Math.max(1, Math.trunc(limit)))
    const safeOffset = Math.max(0, Math.trunc(offset))
    return this.db
      .prepare(
        `SELECT * FROM reports
         WHERE guild_id = ?
         ORDER BY period_to DESC, created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all<ReportRecord>(guildId, safeLimit, safeOffset)
  }

  findLatestReportCovering(guildId: string, from: number, to: number): ReportRecord | null {
    return (
      this.db
        .prepare(
          `SELECT * FROM reports
           WHERE guild_id = ?
             AND report_type IN ('daily', 'manual')
             AND period_to >= ?
             AND period_from <= ?
           ORDER BY period_to DESC, created_at DESC
           LIMIT 1`,
        )
        .get<ReportRecord>(guildId, from, to) ?? null
    )
  }

  updateReportArtifacts(
    id: string,
    artifacts: { htmlPath?: string | null; imagePaths?: string[] | null },
  ): void {
    const existing = this.getReport(id)
    if (!existing) return
    const htmlPath = artifacts.htmlPath !== undefined ? artifacts.htmlPath : existing.html_path
    const imagePathsJson =
      artifacts.imagePaths !== undefined
        ? artifacts.imagePaths
          ? JSON.stringify(artifacts.imagePaths)
          : null
        : existing.image_paths_json
    this.db
      .prepare('UPDATE reports SET html_path = ?, image_paths_json = ? WHERE id = ?')
      .run(htmlPath, imagePathsJson, id)
  }

  searchTopics(query: string, options?: TopicSearchOptions): TopicSearchHit[] {
    const kw = query.trim()
    if (!kw) return []

    const where: string[] = []
    const params: unknown[] = []

    if (options?.guildIds !== undefined) {
      if (options.guildIds.length === 0) return []
      where.push(`rt.guild_id IN (${options.guildIds.map(() => '?').join(', ')})`)
      params.push(...options.guildIds)
    }

    if (options?.from !== undefined) {
      where.push('rt.end_ts >= ?')
      params.push(options.from)
    }

    if (options?.to !== undefined) {
      where.push('rt.start_ts <= ?')
      params.push(options.to)
    }

    if ([...kw].length >= 3) {
      where.push('rt.id IN (SELECT rowid FROM topics_fts WHERE topics_fts MATCH ?)')
      params.push(escapeFtsPhrase(kw))
    } else {
      const like = `%${escapeLike(kw)}%`
      where.push(
        "(rt.title LIKE ? ESCAPE '\\' OR rt.summary LIKE ? ESCAPE '\\' OR rt.tags_json LIKE ? ESCAPE '\\')",
      )
      params.push(like, like, like)
    }

    const limit = Math.min(100, Math.max(1, Math.trunc(options?.limit ?? 20)))
    const rows = this.db
      .prepare(
        `SELECT rt.* FROM report_topics rt
         WHERE ${where.join(' AND ')}
         ORDER BY rt.end_ts DESC, rt.heat_score DESC
         LIMIT ?`,
      )
      .all<ReportTopicRecord>(...params, limit)

    return rows.map((row) => ({
      ...row,
      tags: safeParseJson<string[]>(row.tags_json, []),
      anchors: safeParseJson<number[]>(row.anchors_json, []),
    }))
  }

  recordDelivery(input: RecordDeliveryInput): InteractionDeliveryRecord {
    const res = this.db
      .prepare(
        `INSERT INTO interaction_deliveries (
           kind, ref_id, source_guild_id, target_guild_id, target_channel_id,
           sent_msg_ids_json, context_json, album_id, album_uploaded, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.kind,
        input.refId,
        input.sourceGuildId,
        input.targetGuildId ?? null,
        input.targetChannelId,
        JSON.stringify(input.sentMsgIds),
        JSON.stringify(input.context ?? {}),
        input.albumId ?? null,
        input.albumUploaded ? 1 : 0,
        input.createdAt ?? Date.now(),
      )

    return this.db
      .prepare('SELECT * FROM interaction_deliveries WHERE id = ?')
      .get<InteractionDeliveryRecord>(res.lastInsertRowid) as InteractionDeliveryRecord
  }

  findDeliveryBySentMsgId(msgId: string, targetGuildId?: string): InteractionDeliveryRecord | null {
    const trimmed = msgId.trim()
    if (!trimmed) return null

    const like = `%${escapeLike(`"${trimmed}"`)}%`
    const where = ["sent_msg_ids_json LIKE ? ESCAPE '\\'"]
    const params: unknown[] = [like]
    if (targetGuildId !== undefined) {
      where.push('target_guild_id = ?')
      params.push(targetGuildId)
    }

    const candidates = this.db
      .prepare(
        `SELECT * FROM interaction_deliveries
         WHERE ${where.join(' AND ')}
         ORDER BY created_at DESC, id DESC
         LIMIT 10`,
      )
      .all<InteractionDeliveryRecord>(...params)

    for (const row of candidates) {
      const ids = safeParseJson<string[]>(row.sent_msg_ids_json, [])
      if (ids.includes(trimmed)) return row
    }
    return null
  }

  getUserCursor(guildId: string, userId: string): UserCursorRecord | null {
    return (
      this.db
        .prepare('SELECT * FROM user_cursors WHERE guild_id = ? AND user_id = ?')
        .get<UserCursorRecord>(guildId, userId) ?? null
    )
  }

  upsertUserCursor(guildId: string, userId: string, lastCatchupSeq: number, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO user_cursors (guild_id, user_id, last_catchup_seq, last_catchup_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(guild_id, user_id) DO UPDATE SET
           last_catchup_seq = MAX(user_cursors.last_catchup_seq, excluded.last_catchup_seq),
           last_catchup_at = excluded.last_catchup_at`,
      )
      .run(guildId, userId, lastCatchupSeq, now)
  }
}
