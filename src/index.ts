import path from 'node:path'
import { Context, Schema } from 'koishi'
import { SqliteDatabase } from './db/sqlite'
import { runMigrations } from './db/migrations'
import { YttriumRepository } from './db/repository'
import { LlmClient } from './llm/client'
import { SummaryPipeline } from './summary/pipeline'
import { PuppeteerReportRenderer } from './render/puppeteer'
import { DEFAULT_CONFIG, type YttriumConfig } from './types'

export const name = 'yttrium'
export const inject = {
  required: ['iridium'],
  optional: ['puppeteer'],
}

const LlmSlotOverrideSchema = Schema.object({
  baseUrl: Schema.string().description('覆盖默认 OpenAI 兼容接口地址'),
  apiKey: Schema.string().role('secret').description('覆盖默认 API Key'),
  model: Schema.string().description('覆盖默认模型名称'),
  maxInputTokens: Schema.number().min(4096).max(1_000_000).description('覆盖有效质量上下文窗口（tokens）'),
  jsonMode: Schema.union(['auto', 'json_object', 'prompt']).description('JSON 输出兼容模式'),
  temperature: Schema.number().min(0).max(2),
  timeoutMs: Schema.number().min(5000).max(300_000),
})

export const Config: Schema<YttriumConfig> = Schema.object({
  llm: Schema.object({
    default: Schema.object({
      baseUrl: Schema.string().default(DEFAULT_CONFIG.llm.default.baseUrl).description('OpenAI 兼容接口地址，例如 https://api.example.com/v1'),
      apiKey: Schema.string().role('secret').default(DEFAULT_CONFIG.llm.default.apiKey),
      model: Schema.string().default(DEFAULT_CONFIG.llm.default.model),
      maxInputTokens: Schema.number().min(4096).max(1_000_000).default(DEFAULT_CONFIG.llm.default.maxInputTokens),
      jsonMode: Schema.union(['auto', 'json_object', 'prompt']).default(DEFAULT_CONFIG.llm.default.jsonMode),
      temperature: Schema.number().min(0).max(2).default(DEFAULT_CONFIG.llm.default.temperature),
      timeoutMs: Schema.number().min(5000).max(300_000).default(DEFAULT_CONFIG.llm.default.timeoutMs),
    }).default(DEFAULT_CONFIG.llm.default),
    summary: LlmSlotOverrideSchema.description('可选：总结专用模型覆盖'),
    search: LlmSlotOverrideSchema.description('可选：检索专用模型覆盖'),
  }),
  summary: Schema.object({
    minMessagesForSummary: Schema.number().min(1).default(DEFAULT_CONFIG.summary.minMessagesForSummary),
    maxOnDemandVisionPerReport: Schema.number().min(0).max(30).default(DEFAULT_CONFIG.summary.maxOnDemandVisionPerReport),
    visionTimeoutMs: Schema.number().min(1000).max(60_000).default(DEFAULT_CONFIG.summary.visionTimeoutMs),
    visionTotalBudgetMs: Schema.number().min(1000).max(180_000).default(DEFAULT_CONFIG.summary.visionTotalBudgetMs),
    silenceGapMinutes: Schema.number().min(1).max(240).default(DEFAULT_CONFIG.summary.silenceGapMinutes),
    chunkOverlapMessages: Schema.number().min(0).max(30).default(DEFAULT_CONFIG.summary.chunkOverlapMessages),
    tzOffsetMinutes: Schema.number().min(-720).max(840).default(DEFAULT_CONFIG.summary.tzOffsetMinutes),
    tonePrompt: Schema.string().default(DEFAULT_CONFIG.summary.tonePrompt),
  }).default(DEFAULT_CONFIG.summary),
  render: Schema.object({
    viewportWidth: Schema.number().min(320).max(720).default(DEFAULT_CONFIG.render.viewportWidth),
    deviceScaleFactor: Schema.number().min(1).max(3).default(DEFAULT_CONFIG.render.deviceScaleFactor),
    maxPageHeight: Schema.number().min(1200).max(12_000).default(DEFAULT_CONFIG.render.maxPageHeight),
    webpQuality: Schema.number().min(50).max(100).default(DEFAULT_CONFIG.render.webpQuality),
    renderTimeoutMs: Schema.number().min(5000).max(120_000).default(DEFAULT_CONFIG.render.renderTimeoutMs),
  }).default(DEFAULT_CONFIG.render),
  storage: Schema.object({
    dbPath: Schema.string().default(DEFAULT_CONFIG.storage.dbPath),
    artifactsDir: Schema.string().default(DEFAULT_CONFIG.storage.artifactsDir),
    maxStorageMB: Schema.number().min(16).default(DEFAULT_CONFIG.storage.maxStorageMB),
    cacheRetentionDays: Schema.number().min(1).default(DEFAULT_CONFIG.storage.cacheRetentionDays),
  }).default(DEFAULT_CONFIG.storage),
  guildAliases: Schema.dict(Schema.string()).default({}),
  routes: Schema.dict(
    Schema.object({
      targetGuildIds: Schema.array(Schema.string()).default([]),
      albumName: Schema.string(),
      albumId: Schema.string(),
    }),
  ).default({}),
}) as unknown as Schema<YttriumConfig>

export interface YttriumRuntime {
  db: SqliteDatabase
  repo: YttriumRepository
  llm: LlmClient
  summaryPipeline: SummaryPipeline
  renderer: PuppeteerReportRenderer
}

export function apply(ctx: Context, config: YttriumConfig): void {
  const logger = ctx.logger('yttrium')
  const baseDir = ctx.baseDir || process.cwd()
  const dbPath = path.isAbsolute(config.storage.dbPath)
    ? config.storage.dbPath
    : path.resolve(baseDir, config.storage.dbPath)

  const db = new SqliteDatabase(dbPath)
  runMigrations(db)
  const repo = new YttriumRepository(db)
  const llm = new LlmClient({ config: config.llm })
  const summaryPipeline = new SummaryPipeline({
    iridium: ctx.iridium,
    repo,
    llm,
    config: config.summary,
  })
  const renderer = new PuppeteerReportRenderer(() => ctx.puppeteer, config.render)

  logger.info(`yttrium ledger initialized (${db.driverName}) at ${dbPath}`)

  // Keep references alive for Phase 2 command/scheduler wiring
  void summaryPipeline
  void renderer
  void repo

  ctx.on('dispose', () => {
    db.close()
    logger.info('yttrium disposed cleanly')
  })
}

export * from './types'
export { SqliteDatabase } from './db/sqlite'
export { runMigrations, LATEST_SCHEMA_VERSION } from './db/migrations'
export { YttriumRepository } from './db/repository'
export { LlmClient, stripThinkingAndFences } from './llm/client'
export { SummaryPipeline } from './summary/pipeline'
export {
  buildCollisionSafeNameMap,
  formatDateLabel,
  formatTimeHm,
  preprocessMessages,
  selectVisionCandidates,
} from './summary/preprocess'
export {
  EDITORIAL_BASE_CSS,
  buildMeasureDocumentHtml,
  buildPageHtml,
  planTopicPages,
} from './render/template'
export { buildStandaloneHtml } from './render/html-export'
export {
  PuppeteerReportRenderer,
  RenderError,
  SerialRenderQueue,
  collectReportMediaDataUris,
} from './render/puppeteer'
export {
  escapeFtsPhrase,
  escapeHtml,
  escapeLike,
  estimateTokens,
  formatMessageSemantics,
  normalizeSearchText,
  sanitizeDisplayName,
  sanitizeHttpUrl,
  stripInvisibleAndControl,
  truncateGraphemes,
} from './utils/sanitize'
