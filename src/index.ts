import path from 'node:path'
import crypto from 'node:crypto'
import { Context, Schema, h, type Bot, type Session } from 'koishi'
import { SqliteDatabase } from './db/sqlite'
import { runMigrations } from './db/migrations'
import { YttriumRepository } from './db/repository'
import { LlmClient } from './llm/client'
import { SummaryPipeline } from './summary/pipeline'
import { CatchupService } from './summary/catchup'
import { FollowupService } from './summary/followup'
import { AgenticSearchService, type PinnedQuoteTarget } from './search/agent'
import { classifyUnifiedQuery, detectQuoteCommandAlias } from './search/router'
import { executeFastSearch, parseSearchQuery } from './search/syntax'
import {
  PuppeteerReportRenderer,
  RenderError,
  collectSearchMediaDataUris,
} from './render/puppeteer'
import {
  buildSearchStandaloneHtml,
  chooseSearchDisplayMode,
  toSearchCardItems,
} from './render/search-card'
import { buildImagePagesForwardFragment, buildMergedForwardFragment } from './delivery/forward'
import { ArtifactStore } from './storage/artifacts'
import { ReportDispatcher, type DeliveryTarget } from './delivery/dispatcher'
import { SummaryScheduler, resolveScheduledWindow } from './scheduler/cron'
import { mountWebArchivePanel } from './web/server'
import { formatGuildResolveError, resolveGuildTarget } from './utils/guild-resolver'
import { parseTimeWindow } from './utils/time-window'
import { formatTimeHm } from './summary/preprocess'
import { formatMessageSemantics, sanitizeDisplayName, sanitizeHttpUrl } from './utils/sanitize'
import {
  DEFAULT_CONFIG,
  type OneBotInternalLike,
  type RenderedPage,
  type SearchCardViewModel,
  type SearchDisplayMode,
  type YttriumConfig,
} from './types'

export const name = 'yttrium'
export const inject = {
  iridium: { required: true },
  puppeteer: { required: false },
  server: { required: false },
}

const LlmSlotOverrideSchema = Schema.object({
  baseUrl: Schema.string().description('覆盖默认 OpenAI 兼容接口地址'),
  apiKey: Schema.string().role('secret').description('覆盖默认 API Key'),
  model: Schema.string().description('覆盖默认模型名称'),
  maxInputTokens: Schema.number().min(4096).max(1_000_000).description('覆盖有效质量上下文窗口（tokens）'),
  maxOutputTokens: Schema.number().min(512).max(65_536).description('覆盖最大输出 tokens（思考模型建议 >= 16384）'),
  jsonMode: Schema.union(['auto', 'json_object', 'prompt']).description('JSON 输出兼容模式'),
  temperature: Schema.number().min(0).max(2),
  timeoutMs: Schema.number().min(5000).max(300_000),
  stream: Schema.boolean().description('使用 SSE 流式接收，避免中转站/CDN 对非流式长请求空闲超时'),
})

export const Config: Schema<YttriumConfig> = Schema.object({
  llm: Schema.object({
    default: Schema.object({
      baseUrl: Schema.string().default(DEFAULT_CONFIG.llm.default.baseUrl).description('OpenAI 兼容接口地址，例如 https://api.example.com/v1'),
      apiKey: Schema.string().role('secret').default(DEFAULT_CONFIG.llm.default.apiKey),
      model: Schema.string().default(DEFAULT_CONFIG.llm.default.model),
      maxInputTokens: Schema.number().min(4096).max(1_000_000).default(DEFAULT_CONFIG.llm.default.maxInputTokens),
      maxOutputTokens: Schema.number().min(512).max(65_536).default(DEFAULT_CONFIG.llm.default.maxOutputTokens ?? 16_384).description('最大输出 tokens（含思考 tokens；建议 >= 16384）'),
      jsonMode: Schema.union(['auto', 'json_object', 'prompt']).default(DEFAULT_CONFIG.llm.default.jsonMode),
      temperature: Schema.number().min(0).max(2).default(DEFAULT_CONFIG.llm.default.temperature),
      timeoutMs: Schema.number().min(5000).max(300_000).default(DEFAULT_CONFIG.llm.default.timeoutMs),
      stream: Schema.boolean().default(DEFAULT_CONFIG.llm.default.stream ?? true).description('使用 SSE 流式接收，避免中转站/CDN 对非流式长请求空闲超时'),
    }).default({
      ...DEFAULT_CONFIG.llm.default,
      maxOutputTokens: DEFAULT_CONFIG.llm.default.maxOutputTokens ?? 16_384,
      stream: DEFAULT_CONFIG.llm.default.stream ?? true,
    }),
    summary: LlmSlotOverrideSchema.description('可选：总结专用模型覆盖'),
    search: LlmSlotOverrideSchema.description('可选：检索专用模型覆盖'),
    fallbacks: Schema.array(LlmSlotOverrideSchema)
      .default([])
      .description('备用模型回退列表：主接口失败（如 401/429/5xx/超时/网络错误）时按顺序自动切换'),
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
    ignoreUserIds: Schema.array(Schema.string()).default(DEFAULT_CONFIG.summary.ignoreUserIds ?? []).description('总结时忽略的噪声/刷屏账号 QQ 号列表'),
  }).default({ ...DEFAULT_CONFIG.summary, ignoreUserIds: DEFAULT_CONFIG.summary.ignoreUserIds ?? [] }),
  render: Schema.object({
    viewportWidth: Schema.number().min(320).max(720).default(DEFAULT_CONFIG.render.viewportWidth),
    deviceScaleFactor: Schema.number().min(1).max(3).default(DEFAULT_CONFIG.render.deviceScaleFactor),
    maxPageHeight: Schema.number().min(1200).max(12_000).default(DEFAULT_CONFIG.render.maxPageHeight),
    webpQuality: Schema.number().min(50).max(100).default(DEFAULT_CONFIG.render.webpQuality),
    renderTimeoutMs: Schema.number().min(5000).max(120_000).default(DEFAULT_CONFIG.render.renderTimeoutMs),
    imageFormat: Schema.union(['webp', 'png'])
      .default(DEFAULT_CONFIG.render.imageFormat ?? 'webp')
      .description('发送到群聊与群相册的图片格式（默认 webp，体积更小；如遇兼容问题可切换 png）'),
    multiPageForward: Schema.boolean()
      .default(DEFAULT_CONFIG.render.multiPageForward ?? true)
      .description('多页长图（≥2 页）使用合并转发发送，避免群消息穿插乱序'),
  }).default({
    ...DEFAULT_CONFIG.render,
    imageFormat: DEFAULT_CONFIG.render.imageFormat ?? 'webp',
    multiPageForward: DEFAULT_CONFIG.render.multiPageForward ?? true,
  }),
  storage: Schema.object({
    dbPath: Schema.string().default(DEFAULT_CONFIG.storage.dbPath),
    artifactsDir: Schema.string().default(DEFAULT_CONFIG.storage.artifactsDir),
    maxStorageMB: Schema.number().min(16).default(DEFAULT_CONFIG.storage.maxStorageMB),
    cacheRetentionDays: Schema.number().min(1).default(DEFAULT_CONFIG.storage.cacheRetentionDays),
  }).default(DEFAULT_CONFIG.storage),
  schedule: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_CONFIG.schedule.enabled),
    guilds: Schema.array(Schema.string()).default(DEFAULT_CONFIG.schedule.guilds),
    time: Schema.string().default(DEFAULT_CONFIG.schedule.time).description('定时日报基准时间（HH:mm，如 19:00 或 00:10）'),
    staggerMinutes: Schema.number().min(0).max(60).default(DEFAULT_CONFIG.schedule.staggerMinutes),
    uploadAlbum: Schema.boolean().default(DEFAULT_CONFIG.schedule.uploadAlbum),
    minMessagesOverride: Schema.number().min(1),
    windowMode: Schema.union(['auto', 'calendar_day', 'rolling_24h']).default(DEFAULT_CONFIG.schedule.windowMode ?? 'auto').description('统计时间窗：auto（06:00–21:59 用近24h滚动窗，其余用自然日）、calendar_day（自然日）、rolling_24h（前一日定时点至今24h）'),
    rollingHours: Schema.number().min(1).max(168).default(DEFAULT_CONFIG.schedule.rollingHours ?? 24).description('rolling_24h 模式下的回溯小时数（默认 24 小时，范围 1–168）'),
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
  search: Schema.object({
    maxAgentRounds: Schema.number().min(1).max(12).default(DEFAULT_CONFIG.search.maxAgentRounds),
    maxToolResultItems: Schema.number().min(5).max(100).default(DEFAULT_CONFIG.search.maxToolResultItems),
    defaultSearchLimit: Schema.number().min(5).max(100).default(DEFAULT_CONFIG.search.defaultSearchLimit),
    defaultCardMaxItems: Schema.number().min(3).max(30).default(DEFAULT_CONFIG.search.defaultCardMaxItems),
  }).default(DEFAULT_CONFIG.search),
  web: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_CONFIG.web.enabled).description('默认关闭；开启后必须配置 ≥16 位访问令牌'),
    pathPrefix: Schema.string().default(DEFAULT_CONFIG.web.pathPrefix),
    token: Schema.string().role('secret').default(DEFAULT_CONFIG.web.token),
    allowQueryToken: Schema.boolean().default(DEFAULT_CONFIG.web.allowQueryToken),
  }).default(DEFAULT_CONFIG.web),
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

function formatDateTimeShort(ts: number, tzOffsetMinutes: number): string {
  const d = new Date(ts + tzOffsetMinutes * 60_000)
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  return `${mm}-${dd} ${formatTimeHm(ts, tzOffsetMinutes)}`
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
  const llm = new LlmClient({
    config: config.llm,
    onFallback: (info) => {
      logger.warn(
        `LLM primary failed (${info.fromModel} @ ${info.fromBaseUrl}: ${info.reason}), falling back to ${info.toModel} @ ${info.toBaseUrl}`,
      )
    },
  })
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
  const agentSearch = new AgenticSearchService({
    iridium: ctx.iridium,
    repo,
    llm,
    config: config.search,
  })
  const followupService = new FollowupService({
    iridium: ctx.iridium,
    repo,
    llm,
    config: config.followup,
    tzOffsetMinutes: config.summary.tzOffsetMinutes,
    agentSearch,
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
      // If deployed with low command authority, restrict non-admins to the current group only
      const userAuth = (session.user as { authority?: number } | undefined)?.authority ?? 0
      if (authority < 4 && userAuth < 4 && session.guildId && resolved.guildId !== session.guildId) {
        return { ok: false, message: '非管理员仅可查询当前群聊。' }
      }
      return { ok: true, guildId: resolved.guildId, displayName: resolved.displayName }
    }
    return { ok: false, message: formatGuildResolveError(target, resolved) }
  }

  const formatCommandFailure = (label: string, err: unknown): string => {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(`${label} failed: ${msg}`)
    return `${label}失败：${msg.slice(0, 260)}`
  }

  const sendImageFormat = config.render.imageFormat ?? 'webp'
  const multiPageForward = config.render.multiPageForward ?? true
  const sendPagesViaBot = async (
    bot: Bot,
    target: DeliveryTarget,
    pages: RenderedPage[],
    headerText?: string,
    quoteMsgId?: string,
  ): Promise<string[]> => {
    if (pages.length >= 2 && multiPageForward) {
      try {
        const fragment = buildImagePagesForwardFragment({
          pages,
          imageFormat: sendImageFormat,
          botId: bot.selfId,
          botName: bot.user?.name || 'Yttrium',
          headerText,
        })
        const res = await bot.sendMessage(target.channelId, fragment, target.guildId ?? undefined)
        return extractSentIds(res)
      } catch (err) {
        logger.warn(
          `merged forward send failed (${pages.length} pages), falling back to sequential images: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    const sentIds: string[] = []
    for (let i = 0; i < pages.length; i += 1) {
      const page = pages[i]
      const usePng = sendImageFormat === 'png' || (page.webp.length === 0 && page.png.length > 0)
      const imgEl = h.image(usePng ? page.png : page.webp, usePng ? 'image/png' : 'image/webp')
      if (pages.length === 1 && i === 0 && quoteMsgId) {
        try {
          const res = await bot.sendMessage(
            target.channelId,
            [h.quote(quoteMsgId), imgEl],
            target.guildId ?? undefined,
          )
          sentIds.push(...extractSentIds(res))
          continue
        } catch (err) {
          logger.warn(
            `native quote on single image failed (msgId=${quoteMsgId}), falling back to plain image: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      const res = await bot.sendMessage(target.channelId, imgEl, target.guildId ?? undefined)
      sentIds.push(...extractSentIds(res))
    }
    return sentIds
  }

  const sendNativeQuoteMessage = async (
    session: Session,
    target: { msgId: string; seq: number; guildId: string; timestamp: number; senderName: string },
    note?: string,
  ): Promise<string[]> => {
    const caption =
      note?.trim() ||
      `定位 #${target.seq}（${formatDateTimeShort(target.timestamp, config.summary.tzOffsetMinutes)} · ${target.senderName}）`
    const sent = await session.send([h.quote(target.msgId), h.text(caption)])
    return extractSentIds(sent)
  }

  // Parent command: yttrium (enables `/help` & `/help yttrium` discovery via Bot)
  const rootCmd = ctx
    .command('yttrium', '群聊总结与统一检索引用（Yttrium）', { authority })
    .usage(
      '日常使用：/日报(总结)、/补课(未读速读)、/问(统一查库/问答/引用，兼容 /问群 /引用 /定位)、/搜群(等同 /问 --fast)；引用日报或回答并 @Bot 可继续追问。低频：/历史日报、/导出日报。',
    )
  if (config.commands.enableShortAliases) rootCmd.alias('yt')

  // Command: yttrium.summary
  const sumCmd = ctx
    .command('yttrium.summary [window:string]', '生成群聊话题内聚总结', { authority })
    .usage(
      '默认总结最近 24 小时。支持直接传时长或用 -d 指定：/日报 6h、/日报 12小时、/日报 30分钟、/日报 3d、/日报 today、/日报 yesterday、/日报 2026-12-28、/日报 2026-12-25~2026-12-28。',
    )
    .option('guild', '-g <target:string> 目标群号、群名或别名')
    .option('duration', '-d <window:string> 显式指定总结时长或时间段，如 30m / 6h / 12小时 / 3d / today / 2026-12-28')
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
      const effectiveWindow = options?.duration?.trim() || windowSpec
      win = parseTimeWindow(effectiveWindow, Date.now(), config.summary.tzOffsetMinutes)
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }

    let gen
    try {
      gen = await summaryPipeline.generate({
        guildId: targetGuild.guildId,
        from: win.from,
        to: win.to,
        reportType: 'manual',
        createdBy: session.userId ?? null,
        force: Boolean(options?.force),
      })
    } catch (err) {
      return formatCommandFailure('总结生成', err)
    }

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
            imageFormat: sendImageFormat,
          }
        : undefined

    const delivered = await dispatcher.deliverReport({
      vm: gen.viewModel,
      pages: archive.pages,
      targets: deliveryTargets,
      sendPages: (target, pages) =>
        sendPagesViaBot(
          session.bot!,
          target,
          pages,
          `${gen.viewModel.title}（${gen.viewModel.dateLabel} · 共 ${pages.length} 页）`,
        ),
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
    .usage('不传参数时从个人上次游标补课；也可显式指定时长或日期，如 /补课 6h、/补课 12小时、/补课 today。')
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

    let result
    try {
      result = await catchupService.generateCatchup({
        guildId: targetGuild.guildId,
        userId: session.userId,
        from: win.from,
        to: win.to,
        tzOffsetMinutes: config.summary.tzOffsetMinutes,
        force: Boolean(options?.force),
      })
    } catch (err) {
      return formatCommandFailure('个人补课', err)
    }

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
    const userAuth = (session.user as { authority?: number } | undefined)?.authority ?? 0
    if (authority < 4 && userAuth < 4 && session.guildId && vm.guildId !== session.guildId) {
      return '非管理员仅可导出当前群的日报。'
    }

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
          sendPages: (target, pages) =>
            sendPagesViaBot(
              session.bot!,
              target,
              pages,
              `${vm.title}（${vm.dateLabel} · 共 ${pages.length} 页）`,
            ),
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

  const resolveDisplayOverride = (opts?: {
    image?: boolean
    forward?: boolean
    text?: boolean
    html?: boolean
  }): SearchDisplayMode => {
    if (opts?.html) return 'html'
    if (opts?.image) return 'image'
    if (opts?.forward) return 'forward'
    if (opts?.text) return 'text'
    return 'auto'
  }

  const sendSearchOutput = async (params: {
    session: Session
    vm: SearchCardViewModel
    mode: Exclude<SearchDisplayMode, 'auto'>
    textFallback: string
    citedSeqs: number[]
    question: string
    answerText: string
    pinnedQuote?: PinnedQuoteTarget
    requestedMode?: SearchDisplayMode
  }): Promise<string | void> => {
    const { session, vm, mode, pinnedQuote, requestedMode } = params
    const sentIds: string[] = []
    const canNativeQuote = Boolean(pinnedQuote && session.guildId && session.guildId === pinnedQuote.guildId)

    const buildQuoteTarget = (pq: PinnedQuoteTarget) => ({
      msgId: pq.msgId,
      seq: pq.seq,
      guildId: pq.guildId,
      timestamp: pq.message.timestamp,
      senderName: sanitizeDisplayName(
        pq.message.senderSnapshot?.card,
        pq.message.senderSnapshot?.nickname,
        pq.message.user_id,
        14,
      ),
    })

    // Quote-only intent: send native QQ jump-quote directly (unless user explicitly requested another format)
    if (
      canNativeQuote &&
      pinnedQuote &&
      pinnedQuote.mode === 'quote_only' &&
      (!requestedMode || requestedMode === 'auto')
    ) {
      try {
        sentIds.push(...(await sendNativeQuoteMessage(session, buildQuoteTarget(pinnedQuote), pinnedQuote.note)))
      } catch (err) {
        logger.warn(
          `native quote-only send failed (msgId=${pinnedQuote.msgId}): ${err instanceof Error ? err.message : String(err)}`,
        )
        const fallbackSent = await session.send(params.textFallback)
        sentIds.push(...extractSentIds(fallbackSent))
      }
      if (sentIds.length > 0) {
        repo.recordDelivery({
          kind: 'search',
          refId: vm.id,
          sourceGuildId: vm.guildId,
          targetGuildId: session.guildId ?? null,
          targetChannelId: session.channelId ?? vm.guildId,
          sentMsgIds: sentIds,
          context: {
            question: params.question,
            answer: params.answerText,
            citedSeqs: params.citedSeqs,
          },
        })
      }
      return
    }

    if (mode === 'html') {
      const mediaMap = await collectSearchMediaDataUris(vm, ctx.iridium)
      const html = buildSearchStandaloneHtml(vm, mediaMap)
      const rel = await artifacts.saveReportHtml(vm.guildId, vm.id, html)
      return `已导出检索结果 HTML：${path.resolve(artifactsDir, rel)}`
    }

    if (mode === 'image') {
      let pages: RenderedPage[]
      try {
        const mediaMap = await collectSearchMediaDataUris(vm, ctx.iridium)
        pages = await renderer.renderSearchCard(vm, mediaMap)
      } catch (err) {
        if (err instanceof RenderError) {
          logger.error(err.message, err.causeError)
          return `检索结果长图渲染失败：${err.message}。已按策略中止文本降级发送（如需纯文本请加 --text）。`
        }
        throw err
      }
      const target: DeliveryTarget = {
        channelId: session.channelId ?? vm.guildId,
        guildId: session.guildId ?? null,
      }
      sentIds.push(
        ...(await sendPagesViaBot(
          session.bot!,
          target,
          pages,
          `${vm.guildName} · ${vm.query}（共 ${pages.length} 页）`,
          canNativeQuote && pinnedQuote ? pinnedQuote.msgId : undefined,
        )),
      )
      // For multi-page cards, attach one compact native QQ quote beneath the forward bundle
      if (canNativeQuote && pinnedQuote && pages.length >= 2) {
        try {
          sentIds.push(...(await sendNativeQuoteMessage(session, buildQuoteTarget(pinnedQuote), pinnedQuote.note)))
        } catch (err) {
          logger.warn(
            `native quote attachment failed (msgId=${pinnedQuote.msgId}): ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      // Optionally append clickable plain URLs beneath image cards when links exist
      if (vm.clickableLinks.length > 0) {
        const linkLines = vm.clickableLinks
          .slice(0, 5)
          .map((l) => `- ${sanitizeHttpUrl(l.url)}`)
          .filter(Boolean)
        if (linkLines.length > 0) {
          const linkSent = await session.send(`相关链接：\n${linkLines.join('\n')}`)
          sentIds.push(...extractSentIds(linkSent))
        }
      }
    } else if (mode === 'forward') {
      const fragment = buildMergedForwardFragment(
        vm.items,
        vm.tzOffsetMinutes,
        `${vm.guildName} · ${vm.query}（共命中 ${vm.totalMatched} 条）${vm.answer ? `\n${vm.answer}` : ''}`,
      )
      const sent = await session.send(fragment)
      sentIds.push(...extractSentIds(sent))
      if (canNativeQuote && pinnedQuote) {
        try {
          sentIds.push(...(await sendNativeQuoteMessage(session, buildQuoteTarget(pinnedQuote), pinnedQuote.note)))
        } catch (err) {
          logger.warn(
            `native quote attachment failed (msgId=${pinnedQuote.msgId}): ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
    } else {
      if (canNativeQuote && pinnedQuote) {
        try {
          const sent = await session.send([h.quote(pinnedQuote.msgId), h.text(params.textFallback)])
          sentIds.push(...extractSentIds(sent))
        } catch (err) {
          logger.warn(
            `native quote on text failed (msgId=${pinnedQuote.msgId}): ${err instanceof Error ? err.message : String(err)}`,
          )
          const sent = await session.send(params.textFallback)
          sentIds.push(...extractSentIds(sent))
        }
      } else {
        const sent = await session.send(params.textFallback)
        sentIds.push(...extractSentIds(sent))
      }
    }

    if (sentIds.length > 0) {
      repo.recordDelivery({
        kind: 'search',
        refId: vm.id,
        sourceGuildId: vm.guildId,
        targetGuildId: session.guildId ?? null,
        targetChannelId: session.channelId ?? vm.guildId,
        sentMsgIds: sentIds,
        context: {
          question: params.question,
          answer: params.answerText,
          citedSeqs: params.citedSeqs,
        },
      })
    }
  }

  const runFastSearchAndSend = async (
    session: Session,
    targetGuild: { guildId: string; displayName: string },
    rawQuery: string,
    options?: {
      limit?: number
      image?: boolean
      forward?: boolean
      text?: boolean
      html?: boolean
      recalled?: boolean
      bot?: boolean
    },
  ): Promise<string | void> => {
    const parsed = parseSearchQuery(rawQuery, {
      now: Date.now(),
      tzOffsetMinutes: config.summary.tzOffsetMinutes,
    })
    const limit = Math.min(100, Math.max(1, options?.limit ?? config.search.defaultSearchLimit))
    const res = executeFastSearch(ctx.iridium, parsed, {
      guildIds: [targetGuild.guildId],
      limit,
      includeRecalled: options?.recalled ? true : undefined,
      includeBot: options?.bot ? true : undefined,
    })

    if (res.total === 0) {
      return `在「${targetGuild.displayName}」全量记录中未找到匹配「${rawQuery}」的消息。`
    }

    const linkBySeq = new Map<number, Array<{ url: string; domain: string; title: string | null }>>()
    for (const l of res.links) {
      const list = linkBySeq.get(l.msg_seq) ?? []
      list.push({ url: l.url, domain: l.domain, title: l.title })
      linkBySeq.set(l.msg_seq, list)
    }

    const items = toSearchCardItems(res.messages, linkBySeq)
    const hasImages = items.some((i) => i.mediaSha256s.length > 0)
    const isLinkOrFileHeavy = Boolean(parsed.linkDomain || parsed.hasLink || parsed.hasFile)
    const requested = resolveDisplayOverride(options)
    const mode = chooseSearchDisplayMode({
      requested,
      kind: 'fast',
      answerLength: 0,
      itemCount: items.length,
      hasImages,
      isLinkOrFileHeavy,
    })

    const clickableLinks = res.links
      .map((l) => {
        const safe = sanitizeHttpUrl(l.url)
        return safe ? { url: safe, domain: l.domain, title: l.title } : null
      })
      .filter((x): x is { url: string; domain: string; title: string | null } => Boolean(x))
      .slice(0, 8)

    const vm: SearchCardViewModel = {
      id: `srch_${targetGuild.guildId}_${crypto.randomBytes(3).toString('hex')}`,
      guildId: targetGuild.guildId,
      guildName: targetGuild.displayName,
      query: rawQuery,
      subtitle: `全库共命中 ${res.total} 条（展示 ${items.length} 条）`,
      totalMatched: res.total,
      highlightTerms: parsed.highlightTerms,
      items: mode === 'image' ? items.slice(0, config.search.defaultCardMaxItems) : items,
      clickableLinks,
      tzOffsetMinutes: config.summary.tzOffsetMinutes,
      createdAt: Date.now(),
    }

    const textLines = items.slice(0, 10).map((it) => {
      const d = new Date(it.timestamp + config.summary.tzOffsetMinutes * 60_000)
      const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
      const hm = formatTimeHm(it.timestamp, config.summary.tzOffsetMinutes)
      return `[${dateStr} ${hm} · ${it.senderName} #${it.seq}] ${it.text}`
    })
    const textFallback = `【${targetGuild.displayName}】共命中 ${res.total} 条：\n${textLines.join('\n')}`

    return sendSearchOutput({
      session,
      vm,
      mode,
      textFallback,
      citedSeqs: items.map((i) => i.seq),
      question: rawQuery,
      answerText: textFallback,
      requestedMode: requested,
    })
  }

  // Command: yttrium.search (zero LLM, fast orthogonal syntax — alias to /问 --fast)
  const searchCmd = ctx
    .command('yttrium.search <query:text>', '零 LLM 极速查原话列表（等同 /问 --fast）', { authority })
    .option('guild', '-g <target:string> 目标群号、群名或别名')
    .option('limit', '-n <count:number> 返回条数')
    .option('image', '--image 强制长图输出')
    .option('forward', '--forward 强制合并转发输出')
    .option('text', '--text 强制纯文本输出')
    .option('html', '--html 导出单页 HTML')
    .option('recalled', '--recalled 包含已撤回消息')
    .option('bot', '--bot 包含机器人消息')
  if (config.commands.enableChineseAliases) searchCmd.alias('搜群')
  if (config.commands.enableShortAliases) searchCmd.alias('yt.search')

  searchCmd.action(async ({ session, options }, rawQuery) => {
    if (!session || !session.bot) return
    const targetGuild = resolveGuildForSession(options?.guild, session)
    if (!targetGuild.ok) return targetGuild.message
    return runFastSearchAndSend(session, targetGuild, rawQuery ?? '', options)
  })

  // Unified command: yttrium.ask (direct #seq quote + fast syntax + Agentic Search + native QQ quote)
  const askCmd = ctx
    .command('yttrium.ask <question:text>', '统一群聊检索、自然语言问答与原生消息引用', { authority })
    .option('guild', '-g <target:string> 目标群号、群名或别名')
    .option('limit', '-n <count:number> 快检索返回条数')
    .option('fast', '--fast 强制走零 LLM 极速检索')
    .option('image', '--image 强制长图输出')
    .option('forward', '--forward 强制合并转发输出')
    .option('text', '--text 强制纯文本输出')
    .option('html', '--html 导出单页 HTML')
    .option('recalled', '--recalled 包含已撤回消息')
    .option('bot', '--bot 快检索包含机器人消息')
  if (config.commands.enableChineseAliases) {
    askCmd.alias('问').alias('问群').alias('引用').alias('定位')
  }
  if (config.commands.enableShortAliases) askCmd.alias('yt.ask')

  askCmd.action(async ({ session, options }, question) => {
    if (!session || !session.bot) return
    const targetGuild = resolveGuildForSession(options?.guild, session)
    if (!targetGuild.ok) return targetGuild.message

    const q = (question ?? '').trim()
    if (!q) return '请输入要检索、提问或引用的内容（支持 #消息编号、from:关键词 或自然语言）。'

    const route = classifyUnifiedQuery(q, {
      forceFast: Boolean(options?.fast),
      preferQuoteOnly: detectQuoteCommandAlias(session.content),
    })

    if (route.kind === 'direct_quote') {
      const probe = ctx.iridium.getContextWindow({ seq: route.seq }, 0, 0, {
        includeRecalled: true,
        includeBot: true,
        expand: { senderSnapshot: true, media: true, reactions: true, reply: true },
      })
      const msg = probe.find((m) => m.seq === route.seq)
      if (!msg || msg.guild_id !== targetGuild.guildId) {
        return `未在「${targetGuild.displayName}」找到消息 #${route.seq}。`
      }
      if (msg.recalled && !options?.recalled) {
        return `消息 #${route.seq} 已被撤回，如需强制引用请加 --recalled。`
      }
      const senderName = sanitizeDisplayName(
        msg.senderSnapshot?.card,
        msg.senderSnapshot?.nickname,
        msg.user_id,
        14,
      )
      const timeLabel = formatDateTimeShort(msg.timestamp, config.summary.tzOffsetMinutes)
      const preview = formatMessageSemantics(msg)
      if (!session.guildId || session.guildId !== targetGuild.guildId) {
        return `原生 QQ 引用仅限在目标群内发出。\n[${timeLabel} · ${senderName} #${msg.seq}] ${preview}`
      }
      if (!msg.msg_id) {
        return `消息 #${route.seq} 缺少原生消息 ID，无法发起引用。\n[${timeLabel} · ${senderName} #${msg.seq}] ${preview}`
      }
      const sentIds = await sendNativeQuoteMessage(
        session,
        {
          msgId: String(msg.msg_id),
          seq: msg.seq,
          guildId: msg.guild_id,
          timestamp: msg.timestamp,
          senderName,
        },
        route.note,
      )
      if (sentIds.length > 0) {
        repo.recordDelivery({
          kind: 'search',
          refId: `qt_${targetGuild.guildId}_${msg.seq}`,
          sourceGuildId: targetGuild.guildId,
          targetGuildId: session.guildId,
          targetChannelId: session.channelId ?? targetGuild.guildId,
          sentMsgIds: sentIds,
          context: {
            question: q,
            answer: `[${timeLabel} · ${senderName} #${msg.seq}] ${preview}`,
            citedSeqs: [msg.seq],
          },
        })
      }
      return
    }

    if (route.kind === 'fast_syntax') {
      return runFastSearchAndSend(session, targetGuild, route.query, options)
    }

    // Load quoted normal group message as seed context when invoking /问 while replying to a message
    let contextHint:
      | {
          quotedMessage?: ReturnType<typeof ctx.iridium.getContextWindow>[number]
          seedMessages?: ReturnType<typeof ctx.iridium.getContextWindow>
          preferQuoteOnly?: boolean
        }
      | undefined
    const quoteMsgId = session.quote?.id ? String(session.quote.id) : undefined
    if (quoteMsgId && session.guildId === targetGuild.guildId) {
      const win = ctx.iridium.getContextWindow({ guildId: targetGuild.guildId, msgId: quoteMsgId }, 3, 3, {
        includeRecalled: Boolean(options?.recalled),
        expand: { senderSnapshot: true, media: true, reactions: true, reply: true },
      })
      const guildWin = win.filter((m) => m.guild_id === targetGuild.guildId)
      const quotedMessage = guildWin.find((m) => String(m.msg_id) === quoteMsgId)
      if (guildWin.length > 0) {
        contextHint = {
          quotedMessage,
          seedMessages: guildWin,
          preferQuoteOnly: route.quoteOnlyHint,
        }
      }
    }
    if (!contextHint && route.quoteOnlyHint) {
      contextHint = { preferQuoteOnly: true }
    }

    let res
    try {
      res = await agentSearch.search({
        guildId: targetGuild.guildId,
        question: route.question,
        includeRecalled: Boolean(options?.recalled),
        tzOffsetMinutes: config.summary.tzOffsetMinutes,
        contextHint,
      })
    } catch (err) {
      return formatCommandFailure('历史检索', err)
    }

    const items = toSearchCardItems(res.evidenceMessages)
    const hasImages = items.some((i) => i.mediaSha256s.length > 0)
    const isLinkOrFileHeavy = res.clickableLinks.length >= 3
    const requested = resolveDisplayOverride(options)
    const mode = chooseSearchDisplayMode({
      requested,
      kind: 'ask',
      answerLength: res.answer.length,
      itemCount: items.length,
      hasImages,
      isLinkOrFileHeavy,
    })

    const vm: SearchCardViewModel = {
      id: `ask_${targetGuild.guildId}_${crypto.randomBytes(3).toString('hex')}`,
      guildId: targetGuild.guildId,
      guildName: targetGuild.displayName,
      query: route.question,
      subtitle: `检索 ${res.roundsUsed} 轮 · 证据 ${items.length} 条`,
      answer: res.answer,
      totalMatched: items.length,
      highlightTerms: res.highlightTerms,
      items: mode === 'image' ? items.slice(0, config.search.defaultCardMaxItems) : items,
      clickableLinks: res.clickableLinks,
      tzOffsetMinutes: config.summary.tzOffsetMinutes,
      createdAt: Date.now(),
    }

    return sendSearchOutput({
      session,
      vm,
      mode,
      textFallback: res.answer,
      citedSeqs: res.citedSeqs,
      question: route.question,
      answerText: res.answer,
      pinnedQuote: res.pinnedQuote,
      requestedMode: requested,
    })
  })

  // Quote-reply multi-turn follow-up middleware (unified on AgenticSearchService + rich cards)
  ctx.middleware(async (session, next) => {
    const quoteMsgId = session.quote?.id ? String(session.quote.id) : undefined
    if (!quoteMsgId) return next()

    const question = extractPlainQuestion(session)
    // Never hijack explicit slash commands typed while quoting a bot report/answer
    if (question.startsWith('/')) return next()

    const delivery = followupService.findTriggerDelivery({
      isDirect: Boolean(session.isDirect),
      quoteMsgId,
      targetGuildId: session.guildId,
      mentionedBot: hasMentionOfBot(session),
      question,
    })
    if (!delivery) return next()

    // Load authority via Koishi observeUser before checking; pass through non-matching messages with next()
    if (authority > 0) {
      try {
        await session.observeUser(['authority'])
      } catch {
        return next()
      }
      const userAuth = (session.user as { authority?: number } | undefined)?.authority ?? 0
      if (userAuth < authority) return next()
    }

    try {
      const res = await followupService.answerFollowup({ delivery, question })
      if (res.agentResult) {
        const resolved = resolveGuildTarget(res.sourceGuildId, ctx.iridium, config.guildAliases)
        const guildName = resolved.status === 'matched' ? resolved.displayName : res.sourceGuildId
        const items = toSearchCardItems(res.agentResult.evidenceMessages)
        const hasImages = items.some((i) => i.mediaSha256s.length > 0)
        const isLinkOrFileHeavy = res.agentResult.clickableLinks.length >= 3
        const mode = chooseSearchDisplayMode({
          requested: 'auto',
          kind: 'ask',
          answerLength: res.answer.length,
          itemCount: items.length,
          hasImages,
          isLinkOrFileHeavy,
        })
        const vm: SearchCardViewModel = {
          id: `fu_${res.sourceGuildId}_${crypto.randomBytes(3).toString('hex')}`,
          guildId: res.sourceGuildId,
          guildName,
          query: question,
          subtitle: `追问检索 ${res.agentResult.roundsUsed} 轮 · 证据 ${items.length} 条`,
          answer: res.answer,
          totalMatched: items.length,
          highlightTerms: res.agentResult.highlightTerms,
          items: mode === 'image' ? items.slice(0, config.search.defaultCardMaxItems) : items,
          clickableLinks: res.agentResult.clickableLinks,
          tzOffsetMinutes: config.summary.tzOffsetMinutes,
          createdAt: Date.now(),
        }
        return await sendSearchOutput({
          session,
          vm,
          mode,
          textFallback: res.answer,
          citedSeqs: res.citedSeqs,
          question,
          answerText: res.answer,
          pinnedQuote: res.pinnedQuote,
          requestedMode: 'auto',
        })
      }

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
    onRunGuild: async (guildId, dateKey, now) => {
      const bot = ctx.bots.find((b) => b.platform === 'onebot' && b.status === 1)
      if (!bot) {
        logger.warn(`no online onebot available for scheduled delivery of ${guildId}`)
        return
      }

      const win = resolveScheduledWindow(
        config.schedule.time,
        dateKey,
        now,
        config.summary.tzOffsetMinutes,
        config.schedule.windowMode,
        config.schedule.rollingHours,
      )

      const existingDaily = repo
        .listReports(guildId, 10)
        .find((r) => r.report_type === 'daily' && Math.abs(r.period_from - win.from) < 60_000)
      if (existingDaily) {
        logger.info(
          `scheduled daily report already exists for ${guildId} (${win.label}: ${existingDaily.id}), skipping`,
        )
        return
      }

      const gen = await summaryPipeline.generate({
        guildId,
        from: win.from,
        to: win.to,
        reportType: 'daily',
        createdBy: 'schedule',
        minMessagesOverride: config.schedule.minMessagesOverride,
      })
      if (gen.skipped) return

      const route = config.routes[guildId]
      const targetGuildIds = route?.targetGuildIds?.length ? route.targetGuildIds : [guildId]

      let archive
      try {
        archive = await dispatcher.renderAndArchive(gen.viewModel, { saveHtml: false })
      } catch (err) {
        if (err instanceof RenderError) {
          logger.error(
            `scheduled render failed for ${guildId} (${gen.viewModel.id}): ${err.message}`,
            err.causeError,
          )
          return
        }
        throw err
      }

      const delivered = await dispatcher.deliverReport({
        vm: gen.viewModel,
        pages: archive.pages,
        targets: targetGuildIds.map((gid) => ({ channelId: gid, guildId: gid })),
        sendPages: (target, pages) =>
          sendPagesViaBot(
            bot,
            target,
            pages,
            `${gen.viewModel.title}（${gen.viewModel.dateLabel} · 共 ${pages.length} 页）`,
          ),
        internal: extractBotInternal(bot),
        album:
          config.schedule.uploadAlbum && (route?.albumId || route?.albumName)
            ? {
                guildId: targetGuildIds[0],
                albumId: route.albumId,
                albumName: route.albumName,
                imageFormat: sendImageFormat,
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

  const disposeWeb = mountWebArchivePanel(
    ctx.server,
    {
      iridium: ctx.iridium,
      repo,
      config: config.web,
      tzOffsetMinutes: config.summary.tzOffsetMinutes,
    },
    logger,
  )

  ctx.on('ready', () => {
    scheduler.start()
    logger.info(`yttrium initialized (${db.driverName}) at ${dbPath}`)
  })

  ctx.on('dispose', async () => {
    disposeWeb?.()
    await scheduler.stop(5000)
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
export { FollowupService, selectRelevantReportAnchors } from './summary/followup'
export {
  buildCollisionSafeNameMap,
  detectRepetitiveSpamUsers,
  formatDateLabel,
  formatTimeHm,
  isReadableCardImage,
  preprocessMessages,
  resolveAtMentions,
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
  collectSearchMediaDataUris,
} from './render/puppeteer'
export {
  buildSearchMeasureDocumentHtml,
  buildSearchPageHtml,
  buildSearchStandaloneHtml,
  chooseSearchDisplayMode,
  highlightEscapedText,
  toSearchCardItems,
} from './render/search-card'
export { buildImagePagesForwardFragment, buildMergedForwardFragment } from './delivery/forward'
export { AgenticSearchService } from './search/agent'
export { classifyUnifiedQuery, detectQuoteCommandAlias } from './search/router'
export { executeFastSearch, parseSearchQuery, tokenizeQuery } from './search/syntax'
export {
  MIN_WEB_TOKEN_LENGTH,
  WebArchiveHandler,
  mountWebArchivePanel,
  normalizePathPrefix,
  timingSafeTokenMatch,
} from './web/server'
export { ArtifactStore } from './storage/artifacts'
export { ReportDispatcher } from './delivery/dispatcher'
export { uploadImagesToGroupAlbum } from './delivery/onebot-album'
export { SummaryScheduler, computeStaggeredSlots, resolveScheduledWindow } from './scheduler/cron'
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
  stripThinkBlocks,
  truncateGraphemes,
} from './utils/sanitize'
