import type { SqliteDatabase } from './sqlite'

interface Migration {
  version: number
  name: string
  up(db: SqliteDatabase): void
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_yttrium_ledger',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS reports (
          id TEXT PRIMARY KEY,
          guild_id TEXT NOT NULL,
          report_type TEXT NOT NULL,
          period_from INTEGER NOT NULL,
          period_to INTEGER NOT NULL,
          title TEXT NOT NULL,
          overview TEXT NOT NULL,
          stats_json TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          html_path TEXT,
          image_paths_json TEXT,
          model TEXT NOT NULL,
          token_usage_json TEXT,
          created_at INTEGER NOT NULL,
          created_by TEXT
        );

        CREATE TABLE IF NOT EXISTS report_topics (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          report_id TEXT NOT NULL,
          guild_id TEXT NOT NULL,
          topic_index INTEGER NOT NULL,
          title TEXT NOT NULL,
          summary TEXT NOT NULL,
          heat_score REAL NOT NULL DEFAULT 0,
          participant_count INTEGER NOT NULL DEFAULT 0,
          message_count INTEGER NOT NULL DEFAULT 0,
          start_ts INTEGER NOT NULL,
          end_ts INTEGER NOT NULL,
          tags_json TEXT NOT NULL,
          anchors_json TEXT NOT NULL,
          quotes_json TEXT NOT NULL,
          links_json TEXT NOT NULL,
          media_sha256s_json TEXT NOT NULL,
          FOREIGN KEY (report_id) REFERENCES reports(id) ON DELETE CASCADE
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS topics_fts USING fts5(
          title,
          summary,
          tags_text,
          tokenize='trigram'
        );

        CREATE TABLE IF NOT EXISTS interaction_deliveries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          ref_id TEXT NOT NULL,
          source_guild_id TEXT NOT NULL,
          target_guild_id TEXT,
          target_channel_id TEXT NOT NULL,
          sent_msg_ids_json TEXT NOT NULL,
          context_json TEXT NOT NULL,
          album_id TEXT,
          album_uploaded INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS user_cursors (
          guild_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          last_catchup_seq INTEGER NOT NULL,
          last_catchup_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id, user_id)
        );

        CREATE INDEX IF NOT EXISTS idx_reports_guild_period ON reports(guild_id, period_from DESC, period_to DESC);
        CREATE INDEX IF NOT EXISTS idx_report_topics_report ON report_topics(report_id, topic_index ASC);
        CREATE INDEX IF NOT EXISTS idx_report_topics_guild_ts ON report_topics(guild_id, start_ts DESC, end_ts DESC);
        CREATE INDEX IF NOT EXISTS idx_deliveries_created ON interaction_deliveries(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_deliveries_ref ON interaction_deliveries(kind, ref_id);
      `)
    },
  },
]

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version

export function getUserVersion(db: SqliteDatabase): number {
  const rows = db.pragma('user_version') as Array<{ user_version?: number }>
  const value = rows[0]?.user_version
  return typeof value === 'number' ? value : 0
}

export function runMigrations(db: SqliteDatabase): number {
  let version = getUserVersion(db)

  for (const migration of MIGRATIONS) {
    if (migration.version <= version) continue
    db.transaction(() => {
      migration.up(db)
      db.pragma(`user_version = ${migration.version}`)
    })()
    version = migration.version
  }

  return version
}
