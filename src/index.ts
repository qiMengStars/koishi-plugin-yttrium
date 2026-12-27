import path from 'node:path'
import { Context, Schema, h, type Bot, type Session } from 'koishi'
import { SqliteDatabase } from './db/sqlite'
import { runMigrations } from './db/migrations'
import { YttriumRepository } from './db/repository'
import { LlmClient } from './llm/client'
import { SummaryPipeline } from './summary/pipeline'
import { CatchupService } from './summary/catchup'
import { FollowupService } from './summary/followup'
import { PuppeteerReportRenderer, RenderError } from './render/puppeteer'
import { ArtifactStore } from './storage/artifacts'
import { ReportDispatcher, type DeliveryTarget } from './delivery/dispatcher'
import { SummaryScheduler } from './scheduler/cron'
import { formatGuildResolveError, resolveGuildTarget } from './utils/guild-resolver'
import { parseTimeWindow } from './utils/time-window'
import { DEFAULT_CONFIG, type OneBotInternalLike, type RenderedPage, type YttriumConfig } from './types'

export const name = 'yttrium'
export const inject = {
  iridium: { required: true },
  puppeteer: { required: false },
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
  schedule: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_CONFIG.schedule.enabled),
    guilds: Schema.array(Schema.string()).default(DEFAULT_CONFIG.schedule.guilds),
    time: Schema.string().default(DEFAULT_CONFIG.schedule.time).description('定时日报基准时间（HH:mm，推荐闲时 23:30 或 00:10）'),
    staggerMinutes: Schema.number().min(0).max(60).default(DEFAULT_CONFIG.schedule.staggerMinutes),
    uploadAlbum: Schema.boolean().default(DEFAULT_CONFIG.schedule.uploadAlbum),
    minMessagesOverride: Schema.number().min(1),
  }),
  followup: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_CONFIG.followup.enabled),
    requireAtInGroup: Schema.boolean().default(DEFAULT_CONFIG.followup.requireAtInGroup),
    maxContextMessages: Schema.number().min(10).max(120).default(DEFAULT_CONFIG.followup.maxContextMessages),
  }).default(DEFAULT_CONFIG.followup),
  commands: Schema.object({
    authority: Schema.number().min(0).max(5).default(DEFAULT_CONFIG.commands.authority),
    enableChineseAliases: Schema.boolean().default(DEFAULT_CONFIG.commands.enableChineseAliases),
    enableShortAliases: Schema.boolean().default(DEFAULT_CONFIG.commands.enableShortAliases),
  }).default(DEFAULT_CONFIG.commands),
  guildAliases: Schema.dict(Schema.string()).default({}),
  routes: Schema.dict(
    Schema.object({
      targetGuildIds: Schema.array(Schema.string()).default([]),
      albumName: Schema.string(),
      albumId: Schema.string(),
    }),
  ).default({}),
}) as unknown as Schema<YttriumConfig>

function extractBotInternal(bot: { internal?: unknown } | undefined): OneBotInternalLike | undefined {
  if (!bot?.internal || typeof bot.internal !== 'object') return undefined
  return bot.internal as OneBotInternalLike
}

function extractSentIds(raw: unknown): string[] {
  if (typeof raw === 'string' || typeof raw === 'number') return [String(raw)]
  if (Array.isArray(raw)) return raw.map((x) => String(x)).filter(Boolean)
  return []
}

function hasMentionOfBot(session: Session): boolean {
  if (!session.selfId) return false
  if (session.stripped?.atSelf) return true
  const elements = session.elements ?? []
  return elements.some((el) => el.type === 'at' && String(el.attrs?.id) === String(session.selfId))
}

function extractPlainQuestion(session: Session): string {
  const raw = session.stripped?.content ?? session.content ?? ''
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function apply(ctx: Context, config: YttriumConfig): void {
  const logger = ctx.logger('yttrium')
  const baseDir = ctx.baseDir || process.cwd()
  const dbPath = path.isAbsolute(config.storage.dbPath)
    ? config.storage.dbPath
    : path.resolve(baseDir, config.storage.dbPath)
  const artifactsDir = path.isAbsolute(config.storage.artifactsDir)
    ? config.storage.artifactsDir
    : path.resolve(baseDir, config.storage.artifactsDir)

  const db = new SqliteDatabase(dbPath)
  runMigrations(db)
  const repo = new YttriumRepository(db)
  const artifacts = new ArtifactStore(artifactsDir, config.storage)
  const llm = new LlmClient({ config: config.llm })
  const summaryPipeline = new SummaryPipeline({
    iridium: ctx.iridium,
    repo,
    llm,
    config: config.summary,
  })
  const catchupService = new CatchupService({
    iridium: ctx.iridium,
    repo,
    llm,
  })
  const followupService = new FollowupService({
    iridium: ctx.iridium,
    repo,
    llm,
    config: config.followup,
    tzOffsetMinutes: config.summary.tzOffsetMinutes,
  })
  const renderer = new PuppeteerReportRenderer(() => ctx.puppeteer, config.render)
  const dispatcher = new ReportDispatcher({
    iridium: ctx.iridium,
    repo,
    renderer,
    artifacts,
  })

  const authority = config.commands.authority
  const resolveGuildForSession = (
    query: string | undefined,
    session: Session,
  ): { ok: true; guildId: string; displayName: string } | { ok: false; message: string } => {
    const target = query?.trim() || session.guildId?.trim() || ''
    if (!target) {
      return { ok: false, message: '请通过 -g <群号|群名|别名> 指定目标群。' }
    }
    const resolved = resolveGuildTarget(target, ctx.iridium, config.guildAliases)
    if (resolved.status === 'matched') {
      return { ok: true, guildId: resolved.guildId, displayName: resolved.displayName }
    }
    return { ok: false, message: formatGuildResolveError(target, resolved) }
  }

  const sendPagesViaBot = async (
    bot: Bot,
    target: DeliveryTarget,
    pages: RenderedPage[],
  ): Promise<string[]> => {
    const sentIds: string[] = []
    for (const page of pages) {
      const imgEl = h.image(page.png, 'image/png')
      const res = await bot.sendMessage(target.channelId, imgEl, target.guildId ?? undefined)
      sentIds.push(...extractSentIds(res))
    }
    return sentIds
  }

  // Command: yttrium.summary
  const sumCmd = ctx
    .command('yttrium.summary [window:string]', '生成群聊话题内聚总结', { authority })
    .option('guild', '-g <target:string> 目标群号、群名或别名')
    .option('to', '--to <target:string> 将结果跨群发送到指定目标群')
    .option('html', '--html 同步导出独立单页 HTML')
    .option('album', '--album 上传至配置的群相册')
    .option('force', '--force 忽略最小消息数阈值强制生成')
    .option('noImage', '--no-image 仅入库不渲染图片')
  if (config.commands.enableChineseAliases) sumCmd.alias('日报')
  if (config.commands.enableShortAliases) sumCmd.alias('yt.sum')

  sumCmd.action(async ({ session, options }, windowSpec) => {
    if (!session || !session.bot) return
    const targetGuild = resolveGuildForSession(options?.guild, session)
    if (!targetGuild.ok) return targetGuild.message

    let win
    try {
      win = parseTimeWindow(windowSpec, Date.now(), config.summary.tzOffsetMinutes)
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }

    const gen = await summaryPipeline.generate({
      guildId: targetGuild.guildId,
      from: win.from,
      to: win.to,
      reportType: 'manual',
      createdBy: session.userId ?? null,
      force: Boolean(options?.force),
    })

    if (gen.skipped) {
      return `群「${targetGuild.displayName}」在 ${win.label} 仅 ${gen.totalMessages} 条消息（低于阈值 ${config.summary.minMessagesForSummary}），已跳过。如需强制生成请加 --force。`
    }

    let archive
    try {
      archive = await dispatcher.renderAndArchive(gen.viewModel, {
        saveHtml: Boolean(options?.html),
        skipImage: Boolean(options?.noImage),
      })
    } catch (err) {
      if (err instanceof RenderError) {
        logger.error(err.message, err.causeError)
        // Strict no-fallback contract: alert clearly instead of dumping plain text
        return `总结已入库（${gen.viewModel.id}），但长图渲染失败：${err.message}。已按策略中止文本降级发送。`
      }
      throw err
    }

    if (options?.noImage) {
      const htmlNote = archive.htmlPath ? `\nHTML 已保存：${archive.htmlPath}` : ''
      return `总结已入库（${gen.viewModel.id}，共 ${gen.viewModel.topics.length} 个话题）。${htmlNote}`
    }

    let deliveryTargets: DeliveryTarget[] = [
      { channelId: session.channelId ?? targetGuild.guildId, guildId: session.guildId ?? null },
    ]
    if (options?.to) {
      const dest = resolveGuildForSession(options.to, session)
      if (!dest.ok) return dest.message
      deliveryTargets = [{ channelId: dest.guildId, guildId: dest.guildId }]
    }

    const route = config.routes[targetGuild.guildId]
    const albumCfg =
      options?.album && (route?.albumId || route?.albumName)
        ? {
            guildId: deliveryTargets[0].guildId ?? targetGuild.guildId,
            albumId: route.albumId,
            albumName: route.albumName,
          }
        : undefined

    const delivered = await dispatcher.deliverReport({
      vm: gen.viewModel,
      pages: archive.pages,
      targets: deliveryTargets,
      sendPages: (target, pages) => sendPagesViaBot(session.bot!, target, pages),
      internal: extractBotInternal(session.bot),
      album: albumCfg,
    })

    const notices: string[] = []
    if (archive.htmlPath) notices.push(`HTML 已归档：${archive.htmlPath}`)
    if (options?.album && !albumCfg) {
      notices.push('未配置该群的相册名或相册 ID，已跳过相册上传。')
    }
    if (delivered.albumResult && !delivered.albumResult.ok) {
      notices.push(`相册告警：${delivered.albumResult.message}`)
    }
    if (notices.length > 0) return notices.join('\n')
  })

  // Command: yttrium.catchup
  const catchupCmd = ctx
    .command('yttrium.catchup [window:string]', '个人增量补课速读', { authority })
    .option('guild', '-g <target:string> 目标群号、群名或别名')
    .option('force', '--force 强制重新提炼增量摘要')
  if (config.commands.enableChineseAliases) catchupCmd.alias('补课')
  if (config.commands.enableShortAliases) catchupCmd.alias('yt.catchup')

  catchupCmd.action(async ({ session, options }, windowSpec) => {
    if (!session || !session.userId) return
    const targetGuild = resolveGuildForSession(options?.guild, session)
    if (!targetGuild.ok) return targetGuild.message

    let win: { from?: number; to?: number } = {}
    if (windowSpec) {
      try {
        const parsed = parseTimeWindow(windowSpec, Date.now(), config.summary.tzOffsetMinutes)
        win = { from: parsed.from, to: parsed.to }
      } catch (err) {
        return err instanceof Error ? err.message : String(err)
      }
    }

    const result = await catchupService.generateCatchup({
      guildId: targetGuild.guildId,
      userId: session.userId,
      from: win.from,
      to: win.to,
      tzOffsetMinutes: config.summary.tzOffsetMinutes,
      force: Boolean(options?.force),
    })

    return `【${targetGuild.displayName} · 个人补课】\n${result.text}`
  })

  // Command: yttrium.reports
  const reportsCmd = ctx
    .command('yttrium.reports', '查看历史日报列表', { authority })
    .option('guild', '-g <target:string> 目标群号、群名或别名')
    .option('limit', '-n <count:number> 返回条数', { fallback: 10 })
  if (config.commands.enableChineseAliases) reportsCmd.alias('历史日报')
  if (config.commands.enableShortAliases) reportsCmd.alias('yt.reports')

  reportsCmd.action(({ session, options }) => {
    if (!session) return
    const targetGuild = resolveGuildForSession(options?.guild, session)
    if (!targetGuild.ok) return targetGuild.message

    const rows = repo.listReports(targetGuild.guildId, options?.limit ?? 10)
    if (rows.length === 0) {
      return `群「${targetGuild.displayName}」暂无已归档日报。`
    }
    const lines = rows.map((r) => `- ${r.id} | ${r.title}`)
    return `【${targetGuild.displayName} · 历史日报】\n${lines.join('\n')}`
  })

  // Command: yttrium.export
  const exportCmd = ctx
    .command('yttrium.export <reportId:string>', '重新渲染或导出历史日报为单页 HTML', { authority })
    .option('html', '--html 导出独立单页 HTML')
    .option('image', '--image 重新渲染并发送长图')
  if (config.commands.enableChineseAliases) exportCmd.alias('导出日报')
  if (config.commands.enableShortAliases) exportCmd.alias('yt.export')

  exportCmd.action(async ({ session, options }, reportId) => {
    if (!session || !session.bot) return
    const vm = repo.getReportViewModel(reportId)
    if (!vm) return `未找到日报：${reportId}`

    const wantHtml = Boolean(options?.html) || !options?.image
    const wantImage = Boolean(options?.image)

    try {
      const archive = await dispatcher.renderAndArchive(vm, {
        saveHtml: wantHtml,
        skipImage: !wantImage,
      })

      if (wantImage && archive.pages.length > 0) {
        await dispatcher.deliverReport({
          vm,
          pages: archive.pages,
          targets: [{ channelId: session.channelId ?? vm.guildId, guildId: session.guildId ?? null }],
          sendPages: (target, pages) => sendPagesViaBot(session.bot!, target, pages),
        })
      }

      if (archive.htmlPath) {
        return `已导出独立 HTML：${path.resolve(artifactsDir, archive.htmlPath)}`
      }
      return `已完成日报重绘（${archive.pages.length} 页）。`
    } catch (err) {
      if (err instanceof RenderError) {
        logger.error(err.message, err.causeError)
        return `重绘失败：${err.message}。已按策略中止文本降级发送。`
      }
      throw err
    }
  })

  // Quote-reply multi-turn follow-up middleware
  ctx.middleware(async (session, next) => {
    const quoteMsgId = session.quote?.id ? String(session.quote.id) : undefined
    if (!quoteMsgId) return next()

    const question = extractPlainQuestion(session)
    const delivery = followupService.findTriggerDelivery({
      isDirect: Boolean(session.isDirect),
      quoteMsgId,
      targetGuildId: session.guildId,
      mentionedBot: hasMentionOfBot(session),
      question,
    })
    if (!delivery) return next()

    // Respect authority guard silently when restricted to admins
    if (authority > 0) {
      const userAuth = (session.user as { authority?: number } | undefined)?.authority ?? 0
      if (userAuth < authority) return
    }

    try {
      const res = await followupService.answerFollowup({ delivery, question })
      const sent = await session.send(res.answer)
      const sentIds = extractSentIds(sent)
      if (sentIds.length > 0) {
        repo.recordDelivery({
          kind: 'search',
          refId: `fu_${Date.now()}`,
          sourceGuildId: res.sourceGuildId,
          targetGuildId: session.guildId ?? null,
          targetChannelId: session.channelId ?? res.sourceGuildId,
          sentMsgIds: sentIds,
          context: {
            question,
            answer: res.answer,
            citedSeqs: res.citedSeqs,
          },
        })
      }
    } catch (err) {
      logger.warn(`followup failed: ${err instanceof Error ? err.message : String(err)}`)
      return '追问处理失败，请稍后重试。'
    }
  })

  // Staggered scheduler + periodic artifact LRU pruning
  const scheduler = new SummaryScheduler({
    config: config.schedule,
    tzOffsetMinutes: config.summary.tzOffsetMinutes,
    onRunGuild: async (guildId, _dateKey, now) => {
      const win = parseTimeWindow('today', now, config.summary.tzOffsetMinutes)
      const gen = await summaryPipeline.generate({
        guildId,
        from: win.from,
        to: win.to,
        reportType: 'daily',
        createdBy: 'schedule',
      })
      if (gen.skipped) return

      const route = config.routes[guildId]
      const targetGuildIds = route?.targetGuildIds?.length ? route.targetGuildIds : [guildId]
      const bot = ctx.bots.find((b) => b.platform === 'onebot' && b.status === 1) ?? ctx.bots[0]
      if (!bot) {
        logger.warn(`no online bot available for scheduled delivery of ${guildId}`)
        return
      }

      const archive = await dispatcher.renderAndArchive(gen.viewModel, { saveHtml: false })
      const delivered = await dispatcher.deliverReport({
        vm: gen.viewModel,
        pages: archive.pages,
        targets: targetGuildIds.map((gid) => ({ channelId: gid, guildId: gid })),
        sendPages: (target, pages) => sendPagesViaBot(bot, target, pages),
        internal: extractBotInternal(bot),
        album:
          config.schedule.uploadAlbum && (route?.albumId || route?.albumName)
            ? {
                guildId: targetGuildIds[0],
                albumId: route.albumId,
                albumName: route.albumName,
              }
            : undefined,
      })

      if (delivered.albumResult && !delivered.albumResult.ok) {
        logger.warn(`scheduled album upload warning for ${guildId}: ${delivered.albumResult.message}`)
      }
    },
    onPruneStorage: async () => {
      const pruned = await artifacts.pruneStorage(repo)
      if (pruned.deletedFiles > 0) {
        logger.info(`pruned ${pruned.deletedFiles} cached artifact files (${pruned.freedBytes} bytes)`)
      }
    },
    onError: (err, label) => {
      logger.error(`scheduler error (${label}): ${err instanceof Error ? err.message : String(err)}`)
    },
  })

  ctx.on('ready', () => {
    scheduler.start()
    logger.info(`yttrium initialized (${db.driverName}) at ${dbPath}`)
  })

  ctx.on('dispose', () => {
    scheduler.stop()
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
export { CatchupService } from './summary/catchup'
export { FollowupService } from './summary/followup'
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
export { ArtifactStore } from './storage/artifacts'
export { ReportDispatcher } from './delivery/dispatcher'
export { uploadImagesToGroupAlbum } from './delivery/onebot-album'
export { SummaryScheduler, computeStaggeredSlots } from './scheduler/cron'
export { resolveGuildTarget, formatGuildResolveError } from './utils/guild-resolver'
export { parseTimeWindow, getLocalDateKey } from './utils/time-window'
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
