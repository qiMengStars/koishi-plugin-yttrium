import type { Context } from 'koishi'
import type {
  EnrichedMessage,
  ForwardTreeNode,
  HydratedMediaItem,
  IridiumServiceApi,
} from 'koishi-plugin-iridium'

export type { EnrichedMessage, ForwardTreeNode, HydratedMediaItem, IridiumServiceApi }

export type JsonMode = 'auto' | 'json_object' | 'prompt'
export type ReportType = 'daily' | 'weekly' | 'monthly' | 'manual' | 'catchup'
export type DeliveryKind = 'report' | 'search'
export type SearchDisplayMode = 'auto' | 'image' | 'forward' | 'text' | 'html'

export interface LlmSlotConfig {
  baseUrl?: string
  apiKey?: string
  model?: string
  maxInputTokens?: number
  maxOutputTokens?: number
  jsonMode?: JsonMode
  temperature?: number
  timeoutMs?: number
  stream?: boolean
  extraBody?: Record<string, unknown>
}

export interface LlmConfig {
  default: Required<Pick<LlmSlotConfig, 'baseUrl' | 'apiKey' | 'model' | 'maxInputTokens' | 'jsonMode' | 'temperature' | 'timeoutMs'>> & {
    maxOutputTokens?: number
    stream?: boolean
    extraBody?: Record<string, unknown>
  }
  summary?: LlmSlotConfig
  search?: LlmSlotConfig
  fallbacks?: LlmSlotConfig[]
}

export interface SummaryConfig {
  minMessagesForSummary: number
  maxOnDemandVisionPerReport: number
  visionTimeoutMs: number
  visionTotalBudgetMs: number
  silenceGapMinutes: number
  chunkOverlapMessages: number
  tzOffsetMinutes: number
  tonePrompt: string
  ignoreUserIds?: string[]
}

export type SendImageFormat = 'webp' | 'png'

export interface RenderConfig {
  viewportWidth: number
  deviceScaleFactor: number
  maxPageHeight: number
  webpQuality: number
  renderTimeoutMs: number
  imageFormat?: SendImageFormat
  multiPageForward?: boolean
}

export interface StorageConfig {
  dbPath: string
  artifactsDir: string
  maxStorageMB: number
  cacheRetentionDays: number
}

export interface GuildRouteConfig {
  targetGuildIds: string[]
  albumName?: string
  albumId?: string
}

export type ScheduleWindowMode = 'auto' | 'calendar_day' | 'rolling_24h'

export interface ScheduleConfig {
  enabled: boolean
  guilds: string[]
  time: string
  staggerMinutes: number
  uploadAlbum: boolean
  minMessagesOverride?: number
  windowMode?: ScheduleWindowMode
  rollingHours?: number
}

export interface FollowupConfig {
  enabled: boolean
  requireAtInGroup: boolean
  maxContextMessages: number
}

export interface CommandsConfig {
  authority: number
  enableChineseAliases: boolean
  enableShortAliases: boolean
}

export interface SearchConfig {
  maxAgentRounds: number
  maxToolResultItems: number
  defaultSearchLimit: number
  defaultCardMaxItems: number
}

export interface WebPanelConfig {
  enabled: boolean
  pathPrefix: string
  token: string
  allowQueryToken: boolean
}

export interface YttriumConfig {
  llm: LlmConfig
  summary: SummaryConfig
  render: RenderConfig
  storage: StorageConfig
  schedule: ScheduleConfig
  followup: FollowupConfig
  commands: CommandsConfig
  search: SearchConfig
  web: WebPanelConfig
  guildAliases: Record<string, string>
  routes: Record<string, GuildRouteConfig>
}

export const DEFAULT_CONFIG: YttriumConfig = {
  llm: {
    default: {
      baseUrl: '',
      apiKey: '',
      model: 'cn:deepseek-v4.1-flash',
      maxInputTokens: 32_000,
      maxOutputTokens: 16_384,
      jsonMode: 'auto',
      temperature: 0.3,
      timeoutMs: 180_000,
      stream: true,
    },
    fallbacks: [],
  },
  summary: {
    minMessagesForSummary: 15,
    maxOnDemandVisionPerReport: 6,
    visionTimeoutMs: 12_000,
    visionTotalBudgetMs: 30_000,
    silenceGapMinutes: 20,
    chunkOverlapMessages: 6,
    tzOffsetMinutes: 480,
    tonePrompt: '文风平衡、克制且易读，也可贴合群聊本身氛围，旨在让不常看群的人高效了解群聊。',
    ignoreUserIds: [],
  },
  render: {
    viewportWidth: 420,
    deviceScaleFactor: 2,
    maxPageHeight: 3800,
    webpQuality: 88,
    renderTimeoutMs: 30_000,
    imageFormat: 'webp',
    multiPageForward: true,
  },
  storage: {
    dbPath: 'data/yttrium.db',
    artifactsDir: 'data/yttrium-artifacts',
    maxStorageMB: 256,
    cacheRetentionDays: 30,
  },
  schedule: {
    enabled: false,
    guilds: [],
    time: '23:30',
    staggerMinutes: 3,
    uploadAlbum: false,
    windowMode: 'auto',
    rollingHours: 24,
  },
  followup: {
    enabled: true,
    requireAtInGroup: true,
    maxContextMessages: 40,
  },
  commands: {
    authority: 4,
    enableChineseAliases: true,
    enableShortAliases: true,
  },
  search: {
    maxAgentRounds: 6,
    maxToolResultItems: 35,
    defaultSearchLimit: 30,
    defaultCardMaxItems: 12,
  },
  web: {
    enabled: false,
    pathPrefix: '/yttrium',
    token: '',
    allowQueryToken: false,
  },
  guildAliases: {},
  routes: {},
}

export interface ReportQuoteLine {
  msgSeq: number
  userId: string
  senderName: string
  avatarSha256: string | null
  timestamp: number
  text: string
  reactionCount: number
}

export interface ReportQuoteGroup {
  lines: ReportQuoteLine[]
  excerpt?: string
}

export interface ReportLinkItem {
  id?: number
  msgSeq: number
  url: string
  domain: string
  title: string | null
  desc: string | null
  senderName: string
  timestamp: number
}

export type TopicTier = 'hero' | 'standard' | 'compact' | 'brief'
export type TopicCategory = 'tech' | 'game' | 'life' | 'fun' | 'mood' | 'other'

export interface TopicParticipant {
  userId: string
  name: string
  avatarSha256: string | null
}

export interface ReportMediaItem {
  sha256: string
  kind: string
  mime: string | null
  visionSummary: string | null
  msgSeq: number
  width?: number | null
  height?: number | null
  senderName?: string | null
  timestamp?: number | null
}

export interface ReportTopicModel {
  index: number
  title: string
  summary: string
  tier?: TopicTier
  category?: TopicCategory
  highlights?: string[]
  participants?: TopicParticipant[]
  heatScore: number
  participantCount: number
  messageCount: number
  startTs: number
  endTs: number
  tags: string[]
  anchors: number[]
  quotes: ReportQuoteGroup[]
  links: ReportLinkItem[]
  media: ReportMediaItem[]
}

export interface ReportMiscItem {
  kind: 'quote' | 'link' | 'note'
  text: string
  url?: string
  senderName?: string
  avatarSha256?: string | null
  category?: string
  msgSeq?: number
  timestamp?: number
}

export interface ReportStatsSummary {
  totalMessages: number
  activeUsers: number
  topicCount: number
  mediaCount: number
  linkCount: number
  forwardCount: number
  fileCount: number
  hourlyDistribution: number[]
  topSpeakers: Array<{ userId: string; name: string; count: number; avatarSha256?: string | null }>
  eventCounts: Record<string, number>
}

export interface ReportViewModel {
  id: string
  guildId: string
  guildName: string
  guildAvatarSha256: string | null
  speakerAvatars?: Record<string, string>
  reportType: ReportType
  periodFrom: number
  periodTo: number
  dateLabel: string
  title: string
  overview: string
  stats: ReportStatsSummary
  topics: ReportTopicModel[]
  misc: ReportMiscItem[]
  model: string
  tzOffsetMinutes: number
  createdAt: number
  createdBy: string | null
}

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedTokens?: number
}

export interface ReportRecord {
  id: string
  guild_id: string
  report_type: ReportType
  period_from: number
  period_to: number
  title: string
  overview: string
  stats_json: string
  payload_json: string
  html_path: string | null
  image_paths_json: string | null
  model: string
  token_usage_json: string | null
  created_at: number
  created_by: string | null
}

export interface ReportTopicRecord {
  id: number
  report_id: string
  guild_id: string
  topic_index: number
  title: string
  summary: string
  heat_score: number
  participant_count: number
  message_count: number
  start_ts: number
  end_ts: number
  tags_json: string
  anchors_json: string
  quotes_json: string
  links_json: string
  media_sha256s_json: string
}

export interface TopicSearchHit extends ReportTopicRecord {
  tags: string[]
  anchors: number[]
}

export interface InteractionDeliveryRecord {
  id: number
  kind: DeliveryKind
  ref_id: string
  source_guild_id: string
  target_guild_id: string | null
  target_channel_id: string
  sent_msg_ids_json: string
  context_json: string
  album_id: string | null
  album_uploaded: number
  created_at: number
}

export interface UserCursorRecord {
  guild_id: string
  user_id: string
  last_catchup_seq: number
  last_catchup_at: number
}

export interface MediaDataUriMap {
  [sha256: string]: string
}

export interface RenderedPage {
  index: number
  total: number
  width: number
  height: number
  png: Buffer
  webp: Buffer
}

export interface SearchCardItem {
  seq: number
  msgId: string
  userId: string
  senderName: string
  avatarSha256: string | null
  timestamp: number
  text: string
  mediaSha256s: string[]
  links: Array<{ url: string; domain: string; title: string | null }>
  reactionCount: number
}

export interface SearchCardViewModel {
  id: string
  guildId: string
  guildName: string
  query: string
  subtitle: string
  answer?: string
  totalMatched: number
  highlightTerms: string[]
  items: SearchCardItem[]
  clickableLinks: Array<{ url: string; domain: string; title: string | null }>
  tzOffsetMinutes: number
  createdAt: number
}

export interface PuppeteerPageLike {
  setViewport(viewport: { width: number; height: number; deviceScaleFactor?: number }): Promise<void>
  setContent(html: string, options?: { waitUntil?: string; timeout?: number }): Promise<void>
  evaluate<T, A extends unknown[] = []>(fn: (...args: A) => T | Promise<T>, ...args: A): Promise<T>
  screenshot(options?: {
    type?: 'png' | 'webp' | 'jpeg'
    quality?: number
    fullPage?: boolean
    clip?: { x: number; y: number; width: number; height: number }
  }): Promise<Buffer | Uint8Array>
  close(): Promise<void>
}

export interface PuppeteerServiceLike {
  page(): Promise<PuppeteerPageLike>
}

export interface OneBotInternalLike {
  _request?(action: string, params?: Record<string, unknown>): Promise<unknown>
}

export interface KoaContextLike {
  method: string
  path: string
  url?: string
  query?: Record<string, string | string[] | undefined>
  headers: Record<string, string | string[] | undefined>
  status: number
  type?: string
  body: unknown
  set?(field: string, value: string): void
}

export interface KoishiServerLike {
  get?(path: string | RegExp, callback: (koaCtx: KoaContextLike) => unknown): (() => void) | boolean | void
}

declare module 'koishi' {
  interface Context {
    puppeteer?: PuppeteerServiceLike
    server?: KoishiServerLike
  }
}

export type _KoishiContextRef = Context
