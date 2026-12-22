// v86: call booking. Types, settings and labels shared by the browser and
// the server. No secrets and no server-only imports here.

export type BookingMode = 'link' | 'google'

/** How an adviser takes calls. Saved in profiles.booking_settings. */
export interface BookingSettings {
  mode: BookingMode
  /** Calendly, GHL or any https booking page. Used in link mode. */
  link_url: string | null
  /** Call length in minutes (Google mode). */
  minutes: number
  /** First and last hour calls can start and end, in the adviser's time zone (Google mode). */
  start_hour: number
  end_hour: number
  /** ISO weekdays calls can be on: 1 = Monday ... 7 = Sunday (Google mode). */
  weekdays: number[]
  /** Hours from now before the first time offered (Google mode). */
  notice_hours: number
  /** How many days ahead to look for times (Google mode). */
  days_ahead: number
  timezone: string
}

export const DEFAULT_BOOKING_SETTINGS: BookingSettings = {
  mode: 'link',
  link_url: null,
  minutes: 30,
  start_hour: 9,
  end_hour: 17,
  weekdays: [1, 2, 3, 4, 5],
  notice_hours: 24,
  days_ahead: 10,
  timezone: 'Europe/London',
}

export const CALL_LENGTHS = [15, 20, 30, 45, 60]

/** A usable https booking link, or null. */
export function cleanBookingLink(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v) return null
  try {
    const u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`)
    if (u.protocol !== 'https:' || !u.hostname.includes('.')) return null
    return u.toString()
  } catch {
    return null
  }
}

function intIn(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

/** Whatever is saved, made safe to use, with defaults for anything missing. */
export function bookingSettingsFrom(raw: unknown): BookingSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const d = DEFAULT_BOOKING_SETTINGS
  const start = intIn(r.start_hour, 0, 23, d.start_hour)
  const end = intIn(r.end_hour, 1, 24, d.end_hour)
  const weekdays = Array.isArray(r.weekdays)
    ? Array.from(new Set(r.weekdays.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x >= 1 && x <= 7))).sort()
    : d.weekdays
  return {
    mode: r.mode === 'google' ? 'google' : 'link',
    link_url: cleanBookingLink(r.link_url),
    minutes: CALL_LENGTHS.includes(Number(r.minutes)) ? Number(r.minutes) : d.minutes,
    start_hour: end > start ? start : d.start_hour,
    end_hour: end > start ? end : d.end_hour,
    weekdays: weekdays.length ? weekdays : d.weekdays,
    notice_hours: intIn(r.notice_hours, 0, 168, d.notice_hours),
    days_ahead: intIn(r.days_ahead, 2, 30, d.days_ahead),
    timezone: typeof r.timezone === 'string' && r.timezone ? r.timezone : d.timezone,
  }
}

export type CallBookingStatus = 'checking' | 'ignored' | 'to_approve' | 'sending' | 'sent' | 'booked' | 'dismissed' | 'superseded' | 'failed'

/**
 * What the reply was. The first three are about a call and get a draft;
 * the rest are recorded so the same reply is not read twice.
 */
export type ReplyIntent =
  | 'agreed_to_call'
  | 'proposed_time'
  | 'picked_offered_time'
  | 'interested_not_call'
  | 'question'
  | 'not_now'
  | 'not_interested'
  | 'out_of_office'
  | 'other'

export const BOOKING_INTENTS: ReplyIntent[] = ['agreed_to_call', 'proposed_time', 'picked_offered_time']

export const INTENT_LABELS: Record<ReplyIntent, string> = {
  agreed_to_call: 'Said yes to a call',
  proposed_time: 'Suggested a time',
  picked_offered_time: 'Picked one of the times',
  interested_not_call: 'Interested, no call yet',
  question: 'Asked a question',
  not_now: 'Not right now',
  not_interested: 'Not interested',
  out_of_office: 'Out of office',
  other: 'Something else',
}

export interface TimeSlot {
  /** ISO, UTC */
  start: string
  end: string
}

export interface ThreadMessage {
  from: 'us' | 'them'
  body: string
  at: string | null
}

/** What the AI made of a reply. */
export interface ReplyReading {
  intent: ReplyIntent
  /** 0 to 1 */
  confidence: number
  /** One short line on what they said. */
  summary: string
  /** A time they asked for, in the adviser's time zone, "YYYY-MM-DDTHH:mm". */
  proposed_local: string | null
  /** A day they asked for without a clock time, "YYYY-MM-DD". */
  proposed_day_local: string | null
  /** Morning or afternoon, when they said which. */
  proposed_part: 'morning' | 'afternoon' | null
  /** 1 or 2 when they picked one of the times offered. */
  picked_slot: number | null
  /** An email address they gave in the reply. */
  email: string | null
  /** Why no call can be booked yet, when that is the case (Google mode). */
  note?: string
}

/** A row of call_bookings as the approval screen sees it. */
export interface CallBooking {
  id: string
  user_id: string
  workspace_id: string | null
  heyreach_campaign_id: number | null
  linkedin_account_id: number
  conversation_id: string
  prospect_id: string | null
  lead_name: string | null
  lead_company: string | null
  lead_profile_url: string | null
  lead_email: string | null
  reply_text: string
  reply_at: string
  thread: ThreadMessage[]
  intent: ReplyIntent | 'unread'
  reading: ReplyReading | null
  status: CallBookingStatus
  mode: BookingMode | 'none' | null
  draft: string | null
  slots: TimeSlot[] | null
  booking_time: TimeSlot | null
  event: { id: string; link: string | null; meet: string | null } | null
  parent_id: string | null
  sent_message: string | null
  error: string | null
  decided_at: string | null
  created_at: string
  updated_at: string
}
