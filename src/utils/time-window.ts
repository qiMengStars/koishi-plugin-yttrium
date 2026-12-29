export interface TimeWindow {
  from: number
  to: number
  label: string
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const RELATIVE_RE = /^(?:最近|近)?\s*(\d+(?:\.\d+)?)\s*(mins?|m|hrs?|h|days?|d|分钟|分|小时|时|天|日)$/i

function localDayStartMs(year: number, month1Based: number, day: number, tzOffsetMinutes: number): number {
  const probe = new Date(Date.UTC(year, month1Based - 1, day, 0, 0, 0, 0))
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month1Based - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`无效日期：${year}-${String(month1Based).padStart(2, '0')}-${String(day).padStart(2, '0')}`)
  }
  return probe.getTime() - tzOffsetMinutes * 60_000
}

function getLocalDateParts(ts: number, tzOffsetMinutes: number): { year: number; month: number; day: number } {
  const d = new Date(ts + tzOffsetMinutes * 60_000)
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  }
}

function parseSingleDate(text: string, tzOffsetMinutes: number): { start: number; end: number; dateStr: string } {
  const m = DATE_RE.exec(text)
  if (!m) {
    throw new Error(`无法解析日期：${text}`)
  }
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const start = localDayStartMs(year, month, day, tzOffsetMinutes)
  return { start, end: start + 86_400_000 - 1, dateStr: text }
}

export function parseTimeWindow(
  spec: string | undefined,
  now = Date.now(),
  tzOffsetMinutes = 480,
): TimeWindow {
  const raw = (spec ?? '').trim().toLowerCase()

  if (!raw) {
    return {
      from: now - 24 * 3_600_000,
      to: now,
      label: '近24小时',
    }
  }

  if (raw === 'today' || raw === '今天' || raw === '今日') {
    const { year, month, day } = getLocalDateParts(now, tzOffsetMinutes)
    const start = localDayStartMs(year, month, day, tzOffsetMinutes)
    const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    return { from: start, to: now, label: dateStr }
  }

  if (raw === 'yesterday' || raw === '昨天' || raw === '昨日') {
    const { year, month, day } = getLocalDateParts(now - 86_400_000, tzOffsetMinutes)
    const start = localDayStartMs(year, month, day, tzOffsetMinutes)
    const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    return { from: start, to: start + 86_400_000 - 1, label: dateStr }
  }

  const relMatch = RELATIVE_RE.exec(raw)
  if (relMatch) {
    const value = Number(relMatch[1])
    const unit = relMatch[2].toLowerCase()
    const isMin = unit === 'm' || unit === 'min' || unit === 'mins' || unit === '分' || unit === '分钟'
    const isDay = unit === 'd' || unit === 'day' || unit === 'days' || unit === '天' || unit === '日'
    const durationMs = isMin ? value * 60_000 : isDay ? value * 86_400_000 : value * 3_600_000
    if (!Number.isFinite(durationMs) || durationMs < 60_000 || durationMs > 90 * 86_400_000) {
      throw new Error(`时间窗口超出范围（支持 1m–90d）：${spec}`)
    }
    const labelUnit = isMin ? '分钟' : isDay ? '天' : '小时'
    return {
      from: now - Math.round(durationMs),
      to: now,
      label: `近${value}${labelUnit}`,
    }
  }

  const rangeParts = raw.split(/~|\.\./)
  if (rangeParts.length === 2) {
    const left = parseSingleDate(rangeParts[0].trim(), tzOffsetMinutes)
    const right = parseSingleDate(rangeParts[1].trim(), tzOffsetMinutes)
    if (left.start > right.end) {
      throw new Error(`起始日期不能晚于结束日期：${spec}`)
    }
    return {
      from: left.start,
      to: right.end,
      label: `${left.dateStr} ~ ${right.dateStr}`,
    }
  }

  if (DATE_RE.test(raw)) {
    const single = parseSingleDate(raw, tzOffsetMinutes)
    return {
      from: single.start,
      to: single.end,
      label: single.dateStr,
    }
  }

  throw new Error(
    `无法识别的时间窗口「${spec}」（默认近24小时；支持 30m / 6h / 12小时 / 3d / 3天 / today / yesterday / YYYY-MM-DD / YYYY-MM-DD~YYYY-MM-DD）`,
  )
}

export function getLocalDateKey(ts: number, tzOffsetMinutes = 480): string {
  const { year, month, day } = getLocalDateParts(ts, tzOffsetMinutes)
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}
