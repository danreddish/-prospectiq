// v86: an adviser's Google Calendar (server only).
//
// Each adviser connects their own Google account once on Settings. Google
// gives a refresh token, kept encrypted in Supabase Vault (migration 013)
// and read only here. Two permissions are asked for:
//   - calendar.freebusy: when they are busy (not what the events are)
//   - calendar.events:   to put an approved call in their diary
// Needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Netlify, from a Google
// Cloud OAuth client whose redirect URI is <site>/api/calendar/google/callback.
// Tokens are never logged or sent to the browser.

import { createHmac, timingSafeEqual } from 'crypto'
import { createAdminClient } from '@/lib/supabase/server'
import type { TimeSlot } from '@/lib/call-booking/types'

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
const CALENDAR_API = 'https://www.googleapis.com/calendar/v3'
const SCOPE_EVENTS = 'https://www.googleapis.com/auth/calendar.events'
const SCOPE_FREEBUSY = 'https://www.googleapis.com/auth/calendar.freebusy'
const SCOPES = ['openid', 'email', SCOPE_FREEBUSY, SCOPE_EVENTS]
const STATE_TTL_MS = 15 * 60 * 1000

/** Thrown when there is no working Google connection for the adviser. */
export class CalendarNotConnected extends Error {}

export function googleCalendarConfigured(): boolean {
  return !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)
}

export function googleRedirectUri(origin: string): string {
  return `${origin}/api/calendar/google/callback`
}

function stateSignature(userId: string, exp: number): string {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) throw new Error('ProspectIQ is missing its service key')
  return createHmac('sha256', key).update(`google-calendar:${userId}:${exp}`).digest('hex')
}

/** Google's consent page for this user, coming back to this site. */
export function googleConsentUrl(userId: string, origin: string, loginHint?: string | null): string {
  const exp = Date.now() + STATE_TTL_MS
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    redirect_uri: googleRedirectUri(origin),
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    // Always ask, so Google always returns a refresh token.
    prompt: 'consent',
    include_granted_scopes: 'true',
    state: `${userId}.${exp}.${stateSignature(userId, exp)}`,
  })
  if (loginHint) params.set('login_hint', loginHint)
  return `${AUTH_URL}?${params}`
}

/** The user the state was made for, if it is ours, unexpired and theirs. */
export function verifyGoogleState(state: string, signedInUserId: string): boolean {
  const [userId, expRaw, sig] = (state || '').split('.')
  const exp = Number(expRaw)
  if (!userId || !sig || !Number.isFinite(exp) || exp < Date.now() || userId !== signedInUserId) return false
  try {
    const expected = Buffer.from(stateSignature(userId, exp), 'hex')
    const given = Buffer.from(sig, 'hex')
    return expected.length === given.length && timingSafeEqual(expected, given)
  } catch {
    return false
  }
}

async function postForm(url: string, form: Record<string, string>, timeoutMs = 6000): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return { status: res.status, body }
}

function emailFromIdToken(idToken: unknown): string | null {
  if (typeof idToken !== 'string') return null
  try {
    const part = idToken.split('.')[1]
    const json = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
    return typeof json.email === 'string' ? json.email : null
  } catch {
    return null
  }
}

/**
 * Swaps the code Google sent back for tokens and saves the refresh token.
 * Returns the Google account's email.
 */
export async function connectGoogleCalendar(userId: string, code: string, origin: string): Promise<string | null> {
  const { status, body } = await postForm(TOKEN_URL, {
    code,
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
    redirect_uri: googleRedirectUri(origin),
    grant_type: 'authorization_code',
  })
  if (status !== 200) {
    throw new Error(`Google said no (${String(body.error_description || body.error || status)}).`)
  }
  const granted = String(body.scope || '').split(/\s+/)
  if (!granted.includes(SCOPE_EVENTS) || !granted.includes(SCOPE_FREEBUSY)) {
    // Granular consent lets people untick a box. Hand back what was given.
    if (typeof body.access_token === 'string') await postForm(REVOKE_URL, { token: body.access_token }).catch(() => null)
    throw new Error('Both calendar boxes need ticking on Google\'s screen: seeing when you are free, and adding events. Connect again and tick both.')
  }
  const refresh = typeof body.refresh_token === 'string' ? body.refresh_token : ''
  if (!refresh) throw new Error('Google did not hand over long-term access. Remove ProspectIQ from your Google account\'s third-party access, then connect again.')
  const email = emailFromIdToken(body.id_token)
  const { error } = await createAdminClient().rpc('calendar_connection_save', { p_user: userId, p_email: email, p_token: refresh })
  if (error) throw new Error(`Could not save the connection: ${error.message}`)
  console.log(`[Calendar] Google Calendar connected for ${userId}`)
  return email
}

export interface CalendarStatus {
  configured: boolean
  connected: boolean
  email: string | null
  problem: string | null
}

export async function googleCalendarStatus(userId: string): Promise<CalendarStatus> {
  const configured = googleCalendarConfigured()
  const { data, error } = await createAdminClient().from('calendar_connections').select('account_email, last_error').eq('user_id', userId).maybeSingle()
  if (error) return { configured, connected: false, email: null, problem: /does not exist|schema cache/i.test(error.message) ? 'Run migration 013 in Supabase first.' : error.message }
  return { configured, connected: !!data, email: (data?.account_email as string | null) || null, problem: (data?.last_error as string | null) || null }
}

async function noteProblem(userId: string, problem: string | null): Promise<void> {
  await createAdminClient().from('calendar_connections').update({ last_error: problem }).eq('user_id', userId)
}

/** A fresh access token for the adviser, or CalendarNotConnected. */
async function accessToken(userId: string, timeoutMs = 5000): Promise<string> {
  if (!googleCalendarConfigured()) throw new CalendarNotConnected('Google Calendar is not set up in ProspectIQ yet.')
  const { data: refresh, error } = await createAdminClient().rpc('calendar_connection_token', { p_user: userId })
  if (error) throw new Error(`Could not read the calendar connection: ${error.message}`)
  if (typeof refresh !== 'string' || !refresh) throw new CalendarNotConnected('Google Calendar is not connected. Connect it on Settings.')
  const { status, body } = await postForm(TOKEN_URL, {
    refresh_token: refresh,
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
    grant_type: 'refresh_token',
  }, timeoutMs)
  if (status !== 200 || typeof body.access_token !== 'string') {
    const reason = String(body.error || status)
    if (reason === 'invalid_grant') {
      await noteProblem(userId, 'Google has ended this connection. Connect Google Calendar again on Settings.')
      throw new CalendarNotConnected('Google has ended the calendar connection. Connect it again on Settings.')
    }
    throw new Error(`Google would not refresh access (${reason}).`)
  }
  return body.access_token
}

async function calendarRequest(token: string, path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${CALENDAR_API}${path}`, {
    method: init.method || 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(init.timeoutMs ?? 5000),
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return { status: res.status, body }
}

function googleError(body: Record<string, unknown>, status: number): string {
  const e = body.error as { message?: string } | string | undefined
  return (typeof e === 'string' ? e : e?.message) || `HTTP ${status}`
}

/** When the adviser is busy between two instants (their primary calendar). */
export async function busyTimes(userId: string, from: Date, to: Date, timezone: string, timeoutMs = 5000): Promise<TimeSlot[]> {
  const startedAt = Date.now()
  const token = await accessToken(userId, Math.max(1000, timeoutMs - 1000))
  const { status, body } = await calendarRequest(token, '/freeBusy', {
    method: 'POST',
    timeoutMs: Math.max(1000, timeoutMs - (Date.now() - startedAt)),
    body: { timeMin: from.toISOString(), timeMax: to.toISOString(), timeZone: timezone, items: [{ id: 'primary' }] },
  })
  if (status !== 200) throw new Error(`Google Calendar would not say when you are free (${googleError(body, status)}).`)
  const cal = ((body.calendars as Record<string, { busy?: { start: string; end: string }[]; errors?: unknown[] }>) || {}).primary
  if (cal?.errors?.length) throw new Error('Google Calendar could not read your main calendar.')
  return (cal?.busy || []).map((b) => ({ start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString() }))
}

export interface CalendarEvent {
  id: string
  link: string | null
  meet: string | null
}

function eventFrom(body: Record<string, unknown>): CalendarEvent {
  const conf = body.conferenceData as { entryPoints?: { entryPointType?: string; uri?: string }[] } | undefined
  const meet = conf?.entryPoints?.find((e) => e.entryPointType === 'video')?.uri || (typeof body.hangoutLink === 'string' ? body.hangoutLink : null)
  return { id: String(body.id), link: typeof body.htmlLink === 'string' ? body.htmlLink : null, meet: meet || null }
}

/**
 * Puts the call in the adviser's diary with a Google Meet link. The event id
 * comes from the booking, so pressing approve twice can't make two events.
 * With an attendee email and sendInvite, Google emails them the invite.
 */
export async function createCallEvent(
  userId: string,
  input: { bookingId: string; summary: string; description: string; slot: TimeSlot; timezone: string; attendeeEmail?: string | null; sendInvite: boolean }
): Promise<CalendarEvent> {
  const token = await accessToken(userId)
  const id = `piq${input.bookingId.replace(/[^0-9a-f]/gi, '').toLowerCase()}`
  const attendees = input.attendeeEmail && input.sendInvite ? [{ email: input.attendeeEmail }] : []
  const { status, body } = await calendarRequest(
    token,
    `/calendars/primary/events?conferenceDataVersion=1&sendUpdates=${attendees.length ? 'all' : 'none'}`,
    {
      method: 'POST',
      timeoutMs: 7000,
      body: {
        id,
        summary: input.summary,
        description: input.description,
        start: { dateTime: input.slot.start, timeZone: input.timezone },
        end: { dateTime: input.slot.end, timeZone: input.timezone },
        attendees,
        conferenceData: { createRequest: { requestId: id, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
        reminders: { useDefault: true },
      },
    }
  )
  if (status === 200) return eventFrom(body)
  if (status === 409) {
    // Already made on an earlier press: use that one.
    const existing = await calendarRequest(token, `/calendars/primary/events/${id}`)
    if (existing.status === 200) return eventFrom(existing.body)
  }
  throw new Error(`Google Calendar would not add the call (${googleError(body, status)}).`)
}

/** Ends the connection: tells Google, then forgets the token. */
export async function disconnectGoogleCalendar(userId: string): Promise<void> {
  const admin = createAdminClient()
  const { data: refresh } = await admin.rpc('calendar_connection_token', { p_user: userId })
  if (typeof refresh === 'string' && refresh) await postForm(REVOKE_URL, { token: refresh }, 4000).catch(() => null)
  const { error } = await admin.rpc('calendar_connection_delete', { p_user: userId })
  if (error) throw new Error(`Could not remove the connection: ${error.message}`)
  console.log(`[Calendar] Google Calendar disconnected for ${userId}`)
}
