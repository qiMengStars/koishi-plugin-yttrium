import type { ScheduleConfig, ScheduleWindowMode } from '../types'
import { getLocalDateKey, parseTimeWindow, type TimeWindow } from '../utils/time-window'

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

export function resolveScheduledWindow(
  scheduleTime: string,
  dateKey: string,
  now: number,
  tzOffsetMinutes: number,
  windowMode: ScheduleWindowMode = 'auto',
  rollingHours = 24,
): TimeWindow {
  const m = HM_RE.exec(scheduleTime.trim())
  const schedHour = m ? Number(m[1]) : Number.parseInt(scheduleTime.split(':')[0] ?? '23', 10)
  const schedMinute = m ? Number(m[2]) : 0
  const slotDay = parseTimeWindow(dateKey, now, tzOffsetMinutes)
  const useRolling =
    windowMode === 'rolling_24h' ||
    (windowMode === 'auto' && Number.isFinite(schedHour) && schedHour >= 6 && schedHour < 22)
  if (useRolling && Number.isFinite(schedHour) && Number.isFinite(schedMinute)) {
    const hours = Math.min(168, Math.max(1, Math.round(rollingHours)))
    const slotBaseTs = slotDay.from + (schedHour * 60 + schedMinute) * 60_000
    const from = slotBaseTs - hours * 3_600_000
    const to = Math.min(slotBaseTs - 1, now)
    const startKey = getLocalDateKey(from, tzOffsetMinutes)
    const hm = `${String(schedHour).padStart(2, '0')}:${String(schedMinute).padStart(2, '0')}`
    const startShifted = new Date(from + tzOffsetMinutes * 60_000)
    const startHm = `${String(startShifted.getUTCHours()).padStart(2, '0')}:${String(startShifted.getUTCMinutes()).padStart(2, '0')}`
    return {
      from,
      to,
      label: `${startKey} ${hours === 24 ? hm : startHm} ~ ${dateKey} ${hm}`,
    }
  }
  if (Number.isFinite(schedHour) && schedHour < 6) {
    const prevKey = getLocalDateKey(slotDay.from - 1, tzOffsetMinutes)
    return parseTimeWindow(prevKey, now, tzOffsetMinutes)
  }
  return {
    from: slotDay.from,
    to: Math.min(slotDay.to, now),
    label: slotDay.label,
  }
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
  private runningPromise: Promise<void> | null = null
  private stopped = false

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
    this.stopped = false
    const interval = this.options.tickIntervalMs ?? 30_000
    // Trigger initial prune check ~5 min after startup so frequent restarts don't starve cleanup
    this.lastPruneAt = Date.now() - (12 * 3_600_000 - 5 * 60_000)
    this.timer = setInterval(() => {
      void this.tick()
    }, interval)
    this.timer.unref?.()
  }

  async stop(timeoutMs = 5000): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (!this.runningPromise) return
    let timer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      this.runningPromise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs))
      }),
    ])
    if (timer) clearTimeout(timer)
  }

  tick(now = Date.now()): Promise<void> {
    if (this.runningPromise) return this.runningPromise
    this.runningPromise = this.runTick(now).finally(() => {
      this.runningPromise = null
    })
    return this.runningPromise
  }

  private async runTick(now: number): Promise<void> {
    if (this.stopped) return
    if (this.options.onPruneStorage && now - this.lastPruneAt >= 12 * 3_600_000) {
      this.lastPruneAt = now
      await this.options.onPruneStorage().catch((err) => {
        this.options.onError?.(err, 'storage-prune')
      })
    }

    if (!this.options.config.enabled || this.slots.length === 0 || this.stopped) return

    const shifted = new Date(now + this.options.tzOffsetMinutes * 60_000)
    const nowMinutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
    const graceMinutes = 30

    for (const slot of this.slots) {
      if (this.stopped) break
      const slotMinutes = slot.hour * 60 + slot.minute
      const elapsed = (nowMinutes - slotMinutes + 1440) % 1440
      if (elapsed < 0 || elapsed >= graceMinutes) continue

      // When crossing midnight inside the grace window, attribute run key to the slot's calendar day
      const slotTs = now - elapsed * 60_000
      const dateKey = getLocalDateKey(slotTs, this.options.tzOffsetMinutes)
      const key = `${slot.guildId}|${dateKey}`
      if (this.ranKeys.has(key)) continue
      this.ranKeys.add(key)
      await this.options.onRunGuild(slot.guildId, dateKey, now).catch((err) => {
        this.options.onError?.(err, `scheduled-summary:${slot.guildId}`)
      })
    }

    // Keep ranKeys bounded
    const currentDateKey = getLocalDateKey(now, this.options.tzOffsetMinutes)
    if (this.ranKeys.size > 500) {
      for (const k of this.ranKeys) {
        if (!k.endsWith(`|${currentDateKey}`)) this.ranKeys.delete(k)
      }
    }
  }
}
