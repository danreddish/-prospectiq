// v86: finding free times in an adviser's diary. Pure functions, no imports
// beyond the types, safe in the browser. Time zones use Intl, so British
// Summer Time is handled without a date library.

import type { BookingSettings, TimeSlot } from './types'

interface LocalParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  /** ISO weekday: 1 = Monday ... 7 = Sunday */
  weekday: number
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }
const formatters = new Map<string, Intl.DateTimeFormat>()

function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    })
    formatters.set(tz, f)
  }
  return f
}

/** The wall-clock date and time at an instant in a time zone. */
export function localParts(date: Date, tz: string): LocalParts {
  const out: Record<string, string> = {}
  for (const p of partsFormatter(tz).formatToParts(date)) out[p.type] = p.value
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    weekday: WEEKDAYS[out.weekday] || 1,
  }
}

/** Minutes the time zone is ahead of UTC at an instant (60 in British Summer Time). */
export function tzOffsetMinutes(date: Date, tz: string): number {
  const p = localParts(date, tz)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
  return Math.round((asUtc - Math.floor(date.getTime() / 60000) * 60000) / 60000)
}

/** The instant a wall-clock time happens in a time zone. */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  const first = tzOffsetMinutes(new Date(guess), tz)
  let t = guess - first * 60000
  const second = tzOffsetMinutes(new Date(t), tz)
  if (second !== first) t = guess - second * 60000
  return new Date(t)
}

/** "2026-12-10T14:00" in the adviser's time zone, as an instant. Null if it isn't a real time. */
export function parseLocal(value: string | null | undefined, tz: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec((value || '').trim())
  if (!m) return null
  const [y, mo, d, h, mi] = m.slice(1).map(Number)
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null
  const date = zonedToUtc(y, mo, d, h, mi, tz)
  const back = localParts(date, tz)
  // 31 February and the like roll over; refuse them.
  if (back.day !== d || back.month !== mo) return null
  return date
}

/** An instant as "YYYY-MM-DDTHH:mm" in a time zone (for date inputs and the AI). */
export function toLocalInput(date: Date, tz: string): string {
  const p = localParts(date, tz)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${p.year}-${two(p.month)}-${two(p.day)}T${two(p.hour)}:${two(p.minute)}`
}

function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end
}

function toMs(busy: TimeSlot[]): { start: number; end: number }[] {
  return busy
    .map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }))
    .filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end) && b.end > b.start)
}

/** True when nothing in the busy list overlaps the slot. */
export function isFree(slot: TimeSlot, busy: TimeSlot[]): boolean {
  const s = { start: Date.parse(slot.start), end: Date.parse(slot.end) }
  return toMs(busy).every((b) => !overlaps(s, b))
}

/** A slot of the adviser's call length starting at an instant. */
export function slotAt(start: Date, minutes: number): TimeSlot {
  return { start: start.toISOString(), end: new Date(start.getTime() + minutes * 60000).toISOString() }
}

/**
 * Every free start time, earliest first, on the half hour, inside the
 * adviser's days and hours, at least notice_hours from now and within
 * days_ahead days.
 */
export function freeStarts(busy: TimeSlot[], s: BookingSettings, now: Date, from?: Date): Date[] {
  const busyMs = toMs(busy)
  const earliest = Math.max(now.getTime() + s.notice_hours * 3600000, from ? from.getTime() : 0)
  // Look from the later of today and the day asked for, days_ahead days on.
  const firstDay = localParts(new Date(Math.max(now.getTime(), from ? from.getTime() : 0)), s.timezone)
  const out: Date[] = []
  for (let offset = 0; offset <= s.days_ahead; offset++) {
    // Walk calendar days in the adviser's zone (noon avoids clock-change edges).
    const noon = zonedToUtc(firstDay.year, firstDay.month, firstDay.day + offset, 12, 0, s.timezone)
    const day = localParts(noon, s.timezone)
    if (!s.weekdays.includes(day.weekday)) continue
    for (let minutes = s.start_hour * 60; minutes + s.minutes <= s.end_hour * 60; minutes += 30) {
      const start = zonedToUtc(day.year, day.month, day.day, Math.floor(minutes / 60), minutes % 60, s.timezone)
      const range = { start: start.getTime(), end: start.getTime() + s.minutes * 60000 }
      if (range.start < earliest) continue
      if (busyMs.some((b) => overlaps(range, b))) continue
      out.push(start)
    }
  }
  return out
}

/**
 * Two times to offer: the earliest free one, then one on a later day,
 * at the other end of the day where possible (a morning and an afternoon),
 * so the lead has a real choice.
 */
export function pickTwoSlots(busy: TimeSlot[], s: BookingSettings, now: Date, from?: Date): TimeSlot[] {
  const starts = freeStarts(busy, s, now, from)
  if (starts.length === 0) return []
  const first = starts[0]
  const firstDay = localParts(first, s.timezone)
  const firstMorning = firstDay.hour < 12
  const dayKey = (d: Date) => {
    const p = localParts(d, s.timezone)
    return p.year * 10000 + p.month * 100 + p.day
  }
  const laterDays = starts.filter((d) => dayKey(d) > dayKey(first))
  const nextDay = laterDays.length ? dayKey(laterDays[0]) : null
  const onNextDay = nextDay === null ? [] : laterDays.filter((d) => dayKey(d) === nextDay)
  const hourOf = (d: Date) => localParts(d, s.timezone).hour
  // A morning first means an afternoon second, ideally mid-afternoon, and
  // the other way round, ideally mid-morning.
  const preferred = firstMorning ? (h: number) => h >= 14 && h < 16 : (h: number) => h >= 10 && h < 12
  const second =
    onNextDay.find((d) => preferred(hourOf(d))) ||
    onNextDay.find((d) => hourOf(d) < 12 !== firstMorning) ||
    onNextDay[0] ||
    // Nothing on a later day: the same day, at least two hours on.
    starts.find((d) => d.getTime() >= first.getTime() + 2 * 3600000) ||
    starts[1]
  return [slotAt(first, s.minutes), ...(second ? [slotAt(second, s.minutes)] : [])]
}

/** True when a time falls on one of the adviser's days and inside their hours. */
export function inWorkingHours(slot: TimeSlot, s: BookingSettings): boolean {
  const start = localParts(new Date(slot.start), s.timezone)
  const end = new Date(slot.end)
  const endParts = localParts(end, s.timezone)
  const endMinutes = endParts.hour * 60 + endParts.minute + (endParts.day !== start.day ? 24 * 60 : 0)
  return s.weekdays.includes(start.weekday) && start.hour * 60 + start.minute >= s.start_hour * 60 && endMinutes <= s.end_hour * 60
}

/** "Tuesday 15 December at 10am", in the adviser's time zone. */
export function formatSlot(slot: TimeSlot | string, tz: string): string {
  const date = new Date(typeof slot === 'string' ? slot : slot.start)
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long' }).format(date)
  const p = localParts(date, tz)
  const h = p.hour % 12 === 0 ? 12 : p.hour % 12
  const time = p.hour === 12 && p.minute === 0 ? 'midday' : `${h}${p.minute ? `:${String(p.minute).padStart(2, '0')}` : ''}${p.hour < 12 ? 'am' : 'pm'}`
  return `${day} at ${time}`
}
