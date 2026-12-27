import type { ScheduleConfig } from '../types'
import { getLocalDateKey } from '../utils/time-window'

export interface ScheduledSlot {
  guildId: string
  hour: number
  minute: number
}

const HM_RE = /^(\d{1,2}):(\d{2})$/

export function computeStaggeredSlots(
  guilds: string[],
  baseTimeHm: string,
  staggerMinutes: number,
): ScheduledSlot[] {
  const m = HM_RE.exec(baseTimeHm.trim())
  if (!m) {
    throw new Error(`Invalid schedule time "${baseTimeHm}", expected HH:mm`)
  }
  const baseHour = Number(m[1])
  const baseMinute = Number(m[2])
  if (baseHour < 0 || baseHour > 23 || baseMinute < 0 || baseMinute > 59) {
    throw new Error(`Out-of-range schedule time "${baseTimeHm}"`)
  }

  const baseTotal = baseHour * 60 + baseMinute
  const step = Math.max(0, Math.trunc(staggerMinutes))
  const uniqueGuilds = [...new Set(guilds.map((g) => g.trim()).filter(Boolean))]

  return uniqueGuilds.map((guildId, idx) => {
    const total = (baseTotal + idx * step) % 1440
    return {
      guildId,
      hour: Math.floor(total / 60),
      minute: total % 60,
    }
  })
}

export interface SummarySchedulerOptions {
  config: ScheduleConfig
  tzOffsetMinutes: number
  onRunGuild: (guildId: string, dateKey: string, now: number) => Promise<void>
  onPruneStorage?: () => Promise<void>
  onError?: (err: unknown, context: string) => void
  tickIntervalMs?: number
}

export class SummaryScheduler {
  private timer: ReturnType<typeof setInterval> | null = null
  private lastPruneAt = 0
  private readonly ranKeys = new Set<string>()
  private readonly slots: ScheduledSlot[]
  private running = false

  constructor(private readonly options: SummarySchedulerOptions) {
    this.slots =
      options.config.enabled && options.config.guilds.length > 0
        ? computeStaggeredSlots(
            options.config.guilds,
            options.config.time,
            options.config.staggerMinutes,
          )
        : []
  }

  getSlots(): ScheduledSlot[] {
    return [...this.slots]
  }

  start(): void {
    if (this.timer) return
    const interval = this.options.tickIntervalMs ?? 30_000
    this.lastPruneAt = Date.now()
    this.timer = setInterval(() => {
      void this.tick()
    }, interval)
    this.timer.unref?.()
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  async tick(now = Date.now()): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      if (this.options.onPruneStorage && now - this.lastPruneAt >= 12 * 3_600_000) {
        this.lastPruneAt = now
        await this.options.onPruneStorage().catch((err) => {
          this.options.onError?.(err, 'storage-prune')
        })
      }

      if (!this.options.config.enabled || this.slots.length === 0) return

      const shifted = new Date(now + this.options.tzOffsetMinutes * 60_000)
      const hour = shifted.getUTCHours()
      const minute = shifted.getUTCMinutes()
      const dateKey = getLocalDateKey(now, this.options.tzOffsetMinutes)

      for (const slot of this.slots) {
        if (slot.hour !== hour || slot.minute !== minute) continue
        const key = `${slot.guildId}|${dateKey}`
        if (this.ranKeys.has(key)) continue
        this.ranKeys.add(key)
        await this.options.onRunGuild(slot.guildId, dateKey, now).catch((err) => {
          this.options.onError?.(err, `scheduled-summary:${slot.guildId}`)
        })
      }

      // Keep ranKeys bounded
      if (this.ranKeys.size > 500) {
        for (const k of this.ranKeys) {
          if (!k.endsWith(`|${dateKey}`)) this.ranKeys.delete(k)
        }
      }
    } finally {
      this.running = false
    }
  }
}
