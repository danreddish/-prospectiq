// v86: call booking, server side.
//
// 1. A reply arrives (HeyReach webhook, or "Check for new replies").
// 2. The conversation is read back from HeyReach with the workspace's key.
// 3. Claude reads the lead's latest reply. Anything that isn't about a call
//    is recorded as ignored, so it is never read twice.
// 4. For a yes, the answer is drafted from the adviser's booking settings:
//    their booking link, or two free times from their Google Calendar, or a
//    confirmation of the time the lead asked for or picked.
// 5. It waits on the LinkedIn pipeline page for the adviser (or an admin)
//    to approve. Only then is the event made and the message sent.

import { createAdminClient } from '@/lib/supabase/server'
import { getChatroom, getConversations, heyReachError, lookupHeyReachCampaign, sendInboxMessage, type InboxConversation } from '@/lib/heyreach'
import { workspaceKey } from '@/lib/heyreach-workspaces'
import { linkedInProfileSlug } from '@/lib/linkedin'
import { cleanPersonName } from '@/lib/names'
import { voiceSampleFrom } from '@/lib/voice'
import { OUT_OF_CREDIT_MESSAGE, isOutOfCredit } from '@/lib/ai-engine'
import { CalendarNotConnected, busyTimes, createCallEvent } from '@/lib/google-calendar'
import { draftReply, fallbackDraft, readReply, type ReplyPlan } from './classify'
import { formatSlot, inWorkingHours, isFree, parseLocal, pickTwoSlots, slotAt, toLocalInput, zonedToUtc } from './slots'
import {
  BOOKING_INTENTS,
  bookingSettingsFrom,
  type BookingSettings,
  type CallBooking,
  type ReplyReading,
  type ThreadMessage,
  type TimeSlot,
} from './types'

type Admin = ReturnType<typeof createAdminClient>

/** Below this the reply is treated as not a yes. */
export const MIN_CONFIDENCE = 0.55
/** A reply left "being read" this long (a timed-out request) can be read again. */
const STALE_CHECK_MS = 2 * 60 * 1000
/** "Check for new replies" looks back this far. */
export const MAX_REPLY_AGE_DAYS = 14

export const BOOKING_COLUMNS =
  'id, user_id, workspace_id, heyreach_campaign_id, linkedin_account_id, conversation_id, prospect_id, lead_name, lead_company, lead_profile_url, lead_email, reply_text, reply_at, thread, intent, reading, status, mode, draft, slots, booking_time, event, parent_id, sent_message, error, decided_at, created_at, updated_at'

export interface BookingGrant {
  userId: string
  campaignId: number
  workspaceId: string | null
  campaignName: string | null
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Assigned campaigns with call booking switched on. A missing column (migration 013 not run) reads as none. */
export async function enabledGrants(admin: Admin, filter: { workspaceId?: string | null; userId?: string } = {}): Promise<BookingGrant[]> {
  let q = admin.from('heyreach_campaign_access').select('user_id, heyreach_campaign_id, workspace_id, campaign_name, assigned_at').eq('call_booking', true)
  if (filter.userId) q = q.eq('user_id', filter.userId)
  if (filter.workspaceId !== undefined) q = filter.workspaceId === null ? q.is('workspace_id', null) : q.eq('workspace_id', filter.workspaceId)
  const { data, error } = await q.order('assigned_at', { ascending: true })
  if (error) {
    console.warn(`[CallBooking] Could not read the call booking switches: ${error.message}`)
    return []
  }
  return (data || []).map((r) => ({
    userId: r.user_id as string,
    campaignId: Number(r.heyreach_campaign_id),
    workspaceId: (r.workspace_id as string | null) || null,
    campaignName: (r.campaign_name as string | null) || null,
  }))
}

interface ProspectRow {
  id: string
  user_id: string
  name: string
  company: string | null
  email: string | null
  linkedin_url: string | null
  heyreach: { profile_url?: string; first_name?: string; last_name?: string; msgs?: Record<string, string>; push?: { heyreach_campaign_id?: number; heyreach_workspace_id?: string | null } } | null
}

/** ProspectIQ's prospects for these advisers that went to HeyReach. */
export async function prospectsFor(admin: Admin, userIds: string[]): Promise<ProspectRow[]> {
  if (userIds.length === 0) return []
  const { data, error } = await admin
    .from('prospects')
    .select('id, user_id, name, company, email, linkedin_url, heyreach')
    .in('user_id', userIds)
    .not('heyreach', 'is', null)
    .limit(5000)
  if (error) {
    console.warn(`[CallBooking] Could not read prospects: ${error.message}`)
    return []
  }
  return (data || []) as ProspectRow[]
}

function findProspect(rows: ProspectRow[], profileUrl: string | null): ProspectRow | null {
  const slug = linkedInProfileSlug(profileUrl)
  if (!slug) return null
  return rows.find((r) => linkedInProfileSlug(r.heyreach?.profile_url || r.linkedin_url) === slug) || null
}

function grantFor(grants: BookingGrant[], workspaceId: string | null, prospect: ProspectRow | null, hintCampaignIds: number[]): BookingGrant | null {
  const here = grants.filter((g) => g.workspaceId === workspaceId)
  if (prospect) {
    const pushed = prospect.heyreach?.push?.heyreach_campaign_id
    const mine = here.filter((g) => g.userId === prospect.user_id)
    const match = mine.find((g) => g.campaignId === pushed) || (hintCampaignIds.length ? mine.find((g) => hintCampaignIds.includes(g.campaignId)) : undefined) || (pushed ? undefined : mine[0])
    if (match) return match
  }
  if (hintCampaignIds.length) return here.find((g) => hintCampaignIds.includes(g.campaignId)) || null
  return null
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

/**
 * The lead's latest reply: everything they wrote since our last message,
 * the time of their last message, and the recent thread. Null when the last
 * word was ours. Our own campaign messages are recognised by their text too,
 * in case HeyReach doesn't mark them.
 */
export function splitReply(conv: InboxConversation, ourTexts: string[] = []): { reply: string; replyAt: string | null; thread: ThreadMessage[] } | null {
  const ours = new Set(ourTexts.filter((t) => typeof t === 'string' && t.trim()).map(norm))
  const thread: ThreadMessage[] = conv.messages.map((m) => ({ from: m.fromUs || ours.has(norm(m.body)) ? 'us' : 'them', body: m.body, at: m.at }))
  let lastUs = -1
  thread.forEach((m, i) => {
    if (m.from === 'us') lastUs = i
  })
  // Outreach always starts with us. No message of ours in a longer thread
  // means the senders weren't marked, so don't guess who said what.
  if (lastUs === -1 && thread.length > 2) return null
  const theirs = thread.slice(lastUs + 1)
  if (theirs.length === 0) return null
  return {
    reply: theirs.map((m) => m.body).join('\n\n').slice(0, 4000),
    replyAt: theirs[theirs.length - 1].at || conv.lastMessageAt,
    thread: thread.slice(-12),
  }
}

interface Adviser {
  senderName: string
  settings: BookingSettings
  voice: string | null
}

async function adviserFor(admin: Admin, userId: string): Promise<Adviser> {
  const { data } = await admin.from('profiles').select('sender_name, full_name, email, booking_settings, service_profile').eq('id', userId).maybeSingle()
  const name = (data?.sender_name as string | null) || (data?.full_name as string | null) || 'The adviser'
  return { senderName: name, settings: bookingSettingsFrom(data?.booking_settings), voice: voiceSampleFrom(data?.service_profile) }
}

function nowInWords(tz: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(now)
}

interface Plan {
  plan: ReplyPlan
  mode: 'link' | 'google' | 'none'
  slots: TimeSlot[] | null
  bookingTime: TimeSlot | null
  note: string | null
}

/** What the answer should offer, from the adviser's settings and diary. */
async function planFor(userId: string, s: BookingSettings, reading: ReplyReading, offered: TimeSlot[], leadEmail: string | null, calendarTimeoutMs = 5000): Promise<Plan> {
  const tz = s.timezone
  let note: string | null = null
  if (s.mode === 'google') {
    try {
      const now = new Date()
      let asked: TimeSlot | null = null
      if (reading.intent === 'picked_offered_time' && reading.picked_slot && offered[reading.picked_slot - 1]) {
        asked = offered[reading.picked_slot - 1]
      } else if (reading.proposed_local) {
        const start = parseLocal(reading.proposed_local, tz)
        if (start && start.getTime() > now.getTime() + 30 * 60000) asked = slotAt(start, s.minutes)
      }
      // Where to start looking: the day they asked for, or today.
      let from: Date | undefined
      const dayText = asked ? toLocalInput(new Date(asked.start), tz).slice(0, 10) : reading.proposed_day_local
      if (dayText) {
        const [y, m, d] = dayText.split('-').map(Number)
        from = zonedToUtc(y, m, d, !asked && reading.proposed_part === 'afternoon' ? 12 : 0, 0, tz)
      }
      const windowEnd = new Date(Math.max(now.getTime(), from ? from.getTime() : 0) + (s.days_ahead + 2) * 86400000)
      const busy = await busyTimes(userId, now, windowEnd, tz, calendarTimeoutMs)
      if (asked) {
        if (isFree(asked, busy)) {
          const outside = !inWorkingHours(asked, s) ? 'That time is free in your calendar but outside your usual call hours.' : null
          return { plan: { kind: 'confirm', time: formatSlot(asked, tz), inviteEmail: leadEmail, meet: true }, mode: 'google', slots: null, bookingTime: asked, note: outside }
        }
        const alternatives = pickTwoSlots(busy, s, now, from)
        if (alternatives.length) {
          return {
            plan: { kind: 'taken', asked: formatSlot(asked, tz), times: alternatives.map((x) => formatSlot(x, tz)), askEmail: !leadEmail },
            mode: 'google',
            slots: alternatives,
            bookingTime: null,
            note: 'The time they asked for is taken in your calendar, so two others are offered.',
          }
        }
      } else {
        const slots = pickTwoSlots(busy, s, now, from)
        if (slots.length) {
          return { plan: { kind: 'offer', times: slots.map((x) => formatSlot(x, tz)), askEmail: !leadEmail }, mode: 'google', slots, bookingTime: null, note: null }
        }
      }
      note = `No free ${s.minutes} minute slot in your calendar in the next ${s.days_ahead} days, within your call hours.`
    } catch (err) {
      note = err instanceof CalendarNotConnected ? err.message : `Could not check your calendar: ${errorText(err)}`
    }
  }
  if (s.link_url) return { plan: { kind: 'link', link: s.link_url }, mode: 'link', slots: null, bookingTime: null, note }
  return {
    plan: { kind: 'ask_time' },
    mode: 'none',
    slots: null,
    bookingTime: null,
    note: note || 'No booking link or calendar is set up yet, so this asks them for a time. Add one on Settings.',
  }
}

export type ProcessOutcome = 'no_reply' | 'too_old' | 'not_switched_on' | 'already_read' | 'no_time' | 'ignored' | 'to_approve' | 'failed'

export interface ProcessResult {
  outcome: ProcessOutcome
  bookingId?: string
  detail?: string
}

/** Claims a reply for reading. Null if it has been read (or is being read) already. */
async function claim(admin: Admin, row: Record<string, unknown>): Promise<string | null> {
  const { data: existing } = await admin
    .from('call_bookings')
    .select('id, status, updated_at')
    .eq('conversation_id', row.conversation_id as string)
    .eq('reply_at', row.reply_at as string)
    .maybeSingle()
  if (existing) {
    const stale = existing.status === 'checking' && Date.parse(existing.updated_at as string) < Date.now() - STALE_CHECK_MS
    if (!stale) return null
    const { data: reclaimed } = await admin
      .from('call_bookings')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', existing.id as string)
      .eq('status', 'checking')
      .lt('updated_at', new Date(Date.now() - STALE_CHECK_MS).toISOString())
      .select('id')
      .maybeSingle()
    return (reclaimed?.id as string) || null
  }
  const { data, error } = await admin.from('call_bookings').insert(row).select('id').single()
  if (error) {
    if (error.code === '23505') return null
    throw new Error(`Could not record the reply: ${error.message}`)
  }
  return data.id as string
}

/**
 * Reads one conversation's latest reply and, for a yes, drafts the answer
 * for approval. Safe to call more than once for the same reply.
 */
export async function processConversation(input: {
  admin: Admin
  workspaceId: string | null
  conv: InboxConversation
  grants: BookingGrant[]
  prospects: ProspectRow[]
  hintCampaignIds?: number[]
  deadline: number
  maxAgeDays?: number
}): Promise<ProcessResult> {
  const { admin, conv, deadline } = input
  const prospect = findProspect(input.prospects, conv.lead.profileUrl)
  const ourTexts = Object.values(prospect?.heyreach?.msgs || {})
  const split = splitReply(conv, ourTexts)
  if (!split) return { outcome: 'no_reply' }
  if (!split.replyAt || !Number.isFinite(Date.parse(split.replyAt))) return { outcome: 'no_time', detail: 'HeyReach gave no time for the reply' }
  const replyAt = new Date(split.replyAt).toISOString()
  if (input.maxAgeDays && Date.parse(replyAt) < Date.now() - input.maxAgeDays * 86400000) return { outcome: 'too_old' }
  const grant = grantFor(input.grants, input.workspaceId, prospect, input.hintCampaignIds || [])
  if (!grant) return { outcome: 'not_switched_on' }
  if (!conv.linkedInAccountId) return { outcome: 'failed', detail: 'HeyReach did not say which LinkedIn account the conversation is on' }

  const leadName =
    [prospect?.heyreach?.first_name, prospect?.heyreach?.last_name].filter(Boolean).join(' ') ||
    cleanPersonName([conv.lead.firstName, conv.lead.lastName].filter(Boolean).join(' ')) ||
    (prospect ? cleanPersonName(prospect.name) : '') ||
    'The lead'
  const firstName = prospect?.heyreach?.first_name || conv.lead.firstName || null
  const knownEmail = prospect?.email || conv.lead.email || null

  const id = await claim(admin, {
    user_id: grant.userId,
    workspace_id: input.workspaceId,
    heyreach_campaign_id: grant.campaignId,
    linkedin_account_id: conv.linkedInAccountId,
    conversation_id: conv.id,
    prospect_id: prospect?.id || null,
    lead_name: leadName,
    lead_company: prospect?.company || conv.lead.company || null,
    lead_profile_url: conv.lead.profileUrl || prospect?.heyreach?.profile_url || prospect?.linkedin_url || null,
    lead_email: knownEmail,
    reply_text: split.reply,
    reply_at: replyAt,
    thread: split.thread,
    status: 'checking',
  })
  if (!id) return { outcome: 'already_read' }

  const update = async (fields: Record<string, unknown>) => {
    const { error } = await admin.from('call_bookings').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', id)
    if (error) throw new Error(`Could not save the reply: ${error.message}`)
  }

  try {
    // Anything older still waiting in this conversation is out of date now.
    await admin.from('call_bookings').update({ status: 'superseded', updated_at: new Date().toISOString() }).eq('conversation_id', conv.id).eq('status', 'to_approve').neq('id', id)

    const { data: parent } = await admin
      .from('call_bookings')
      .select('id, slots')
      .eq('conversation_id', conv.id)
      .eq('status', 'sent')
      .not('slots', 'is', null)
      .order('decided_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    const offered = ((parent?.slots as TimeSlot[] | null) || []).slice(0, 2)
    const adviser = await adviserFor(admin, grant.userId)
    const tz = adviser.settings.timezone

    const readBudget = Math.min(6000, deadline - Date.now() - 2500)
    if (readBudget < 1500) {
      // Not enough time left in this request. The next check reads it.
      await admin.from('call_bookings').delete().eq('id', id).eq('status', 'checking')
      return { outcome: 'already_read', detail: 'Out of time; left for the next check' }
    }
    const reading = await readReply({
      senderName: adviser.senderName,
      leadName,
      thread: split.thread,
      reply: split.reply,
      today: nowInWords(tz),
      timezone: tz,
      offered: offered.map((o) => ({ label: formatSlot(o, tz), local: toLocalInput(new Date(o.start), tz) })),
      timeoutMs: readBudget,
    })

    if (!BOOKING_INTENTS.includes(reading.intent) || reading.confidence < MIN_CONFIDENCE) {
      await update({ status: 'ignored', intent: reading.intent, reading })
      console.log(`[CallBooking] ${leadName}: ${reading.intent} (${reading.confidence.toFixed(2)}), nothing to book`)
      return { outcome: 'ignored', bookingId: id }
    }

    const leadEmail = reading.email || knownEmail
    if (adviser.settings.mode === 'google' && deadline - Date.now() < 3500) {
      // Not enough time left to check the calendar properly. The next check reads it again.
      await admin.from('call_bookings').delete().eq('id', id).eq('status', 'checking')
      return { outcome: 'already_read', detail: 'Out of time before the calendar check; left for the next check' }
    }
    const plan = await planFor(grant.userId, adviser.settings, reading, offered, leadEmail, Math.min(4000, deadline - Date.now() - 1500))
    let draft: string
    const draftBudget = Math.min(6000, deadline - Date.now() - 800)
    if (draftBudget >= 2000) {
      try {
        draft = await draftReply({ senderName: adviser.senderName, leadFirstName: firstName, leadName, thread: split.thread, reply: split.reply, plan: plan.plan, voiceSample: adviser.voice, timeoutMs: draftBudget })
      } catch (err) {
        console.warn(`[CallBooking] Draft for ${leadName} fell back to the plain version: ${errorText(err)}`)
        draft = fallbackDraft(plan.plan, firstName)
      }
    } else {
      draft = fallbackDraft(plan.plan, firstName)
    }

    await update({
      status: 'to_approve',
      intent: reading.intent,
      reading: { ...reading, ...(plan.note ? { note: plan.note } : {}) },
      mode: plan.mode,
      draft,
      slots: plan.slots,
      booking_time: plan.bookingTime,
      lead_email: leadEmail,
      parent_id: (parent?.id as string | undefined) || null,
    })
    console.log(`[CallBooking] ${leadName}: ${reading.intent} (${reading.confidence.toFixed(2)}), drafted ${plan.plan.kind} for approval`)
    return { outcome: 'to_approve', bookingId: id }
  } catch (err) {
    // Leave nothing half-read: the next check tries again.
    await admin.from('call_bookings').delete().eq('id', id).in('status', ['checking'])
    const detail = isOutOfCredit(err) ? OUT_OF_CREDIT_MESSAGE : errorText(err)
    console.error(`[CallBooking] Could not read ${leadName}'s reply: ${detail}`)
    return { outcome: 'failed', detail }
  }
}

/**
 * Looks through the latest conversations in each switched-on campaign for
 * replies not read yet. Stops at the deadline or after maxNew replies read,
 * and says whether there is more to look at.
 */
export async function checkForReplies(input: { admin: Admin; grants: BookingGrant[]; deadline: number; maxNew?: number }): Promise<{ read: number; toApprove: number; more: boolean; problems: string[] }> {
  const { admin, grants, deadline } = input
  const maxNew = input.maxNew ?? 3
  const problems: string[] = []
  let read = 0
  let toApprove = 0
  let more = false
  const campaigns = Array.from(new Map(grants.map((g) => [`${g.workspaceId ?? 'main'}:${g.campaignId}`, g])).values())
  const prospects = await prospectsFor(admin, Array.from(new Set(grants.map((g) => g.userId))))

  for (const g of campaigns) {
    if (deadline - Date.now() < 3500 || read >= maxNew) {
      more = true
      break
    }
    let apiKey: string | undefined
    let items: InboxConversation[] = []
    try {
      apiKey = await workspaceKey(g.workspaceId)
      try {
        ;({ items } = await getConversations({ campaignIds: [g.campaignId] }, { limit: 40, apiKey, timeoutMs: Math.min(5000, deadline - Date.now() - 2500) }))
      } catch (first) {
        // In case HeyReach wants the campaign's LinkedIn accounts named too.
        const campaign = await lookupHeyReachCampaign(g.campaignId, 3000, apiKey)
        if (!campaign?.accountIds.length) throw first
        ;({ items } = await getConversations({ campaignIds: [g.campaignId], linkedInAccountIds: campaign.accountIds }, { limit: 40, apiKey, timeoutMs: Math.min(5000, deadline - Date.now() - 2500) }))
      }
    } catch (err) {
      problems.push(`${g.campaignName || `Campaign ${g.campaignId}`}: ${errorText(err)}`)
      continue
    }
    const cutoff = Date.now() - MAX_REPLY_AGE_DAYS * 86400000
    const candidates = items.filter((c) => {
      const lastFromUs = c.lastMessageFromUs ?? (c.messages.length ? c.messages[c.messages.length - 1].fromUs : null)
      const at = Date.parse(c.lastMessageAt || c.messages[c.messages.length - 1]?.at || '')
      return lastFromUs === false && Number.isFinite(at) && at >= cutoff
    })
    if (candidates.length === 0) continue

    const { data: seenRows } = await admin
      .from('call_bookings')
      .select('conversation_id, reply_at, status, updated_at')
      .in('conversation_id', candidates.map((c) => c.id))
    const seen = new Set(
      (seenRows || [])
        .filter((r) => !(r.status === 'checking' && Date.parse(r.updated_at as string) < Date.now() - STALE_CHECK_MS))
        .map((r) => `${r.conversation_id}|${Date.parse(r.reply_at as string)}`)
    )

    for (const c of candidates) {
      if (deadline - Date.now() < 3500 || read >= maxNew) {
        more = true
        break
      }
      let conv = c
      if (conv.messages.length === 0 && conv.linkedInAccountId) {
        conv = (await getChatroom(conv.linkedInAccountId, conv.id, apiKey, Math.min(4000, deadline - Date.now() - 3000)).catch(() => null)) || c
      }
      const lastTheirs = [...conv.messages].reverse().find((m) => !m.fromUs)
      const at = Date.parse(lastTheirs?.at || conv.lastMessageAt || '')
      if (Number.isFinite(at) && seen.has(`${conv.id}|${at}`)) continue
      const result = await processConversation({ admin, workspaceId: g.workspaceId, conv, grants, prospects, hintCampaignIds: [g.campaignId], deadline, maxAgeDays: MAX_REPLY_AGE_DAYS })
      if (result.outcome === 'ignored' || result.outcome === 'to_approve') read++
      if (result.outcome === 'to_approve') toApprove++
      if (result.outcome === 'failed' && result.detail) problems.push(result.detail)
    }
  }
  return { read, toApprove, more, problems: Array.from(new Set(problems)).slice(0, 5) }
}

export type ApproveResult = { ok: true; booking: CallBooking } | { ok: false; status: number; error: string }

export async function loadBooking(admin: Admin, id: string): Promise<CallBooking | null> {
  const { data } = await admin.from('call_bookings').select(BOOKING_COLUMNS).eq('id', id).maybeSingle()
  return (data as CallBooking | null) || null
}

/**
 * The adviser has approved: check nothing has changed in the conversation,
 * put the call in their calendar if there is a time to book, then send the
 * LinkedIn message from the campaign's account.
 */
export async function approveBooking(input: {
  admin: Admin
  booking: CallBooking
  actorId: string
  message: string
  bookingTime: TimeSlot | null
  inviteEmail: string | null
  sendInvite: boolean
}): Promise<ApproveResult> {
  const { admin, booking } = input
  const message = input.message.trim()
  if (!message) return { ok: false, status: 400, error: 'The message is empty.' }

  // Only one press goes through. A press that died half way (left
  // "sending" for over two minutes) can be pressed again; the conversation
  // check below stops a second copy if the first one did go.
  const now = new Date().toISOString()
  let { data: claimed } = await admin
    .from('call_bookings')
    .update({ status: 'sending', error: null, updated_at: now })
    .eq('id', booking.id)
    .in('status', ['to_approve', 'failed'])
    .select('id')
    .maybeSingle()
  if (!claimed) {
    ;({ data: claimed } = await admin
      .from('call_bookings')
      .update({ status: 'sending', error: null, updated_at: now })
      .eq('id', booking.id)
      .eq('status', 'sending')
      .lt('updated_at', new Date(Date.now() - STALE_CHECK_MS).toISOString())
      .select('id')
      .maybeSingle())
  }
  if (!claimed) return { ok: false, status: 409, error: 'This has already been sent or dismissed. Refresh the page.' }

  const finish = async (fields: Record<string, unknown>) => {
    await admin.from('call_bookings').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', booking.id)
  }
  const backToApproval = async (error: string, status = 409): Promise<ApproveResult> => {
    await finish({ status: 'to_approve', error })
    return { ok: false, status, error }
  }

  let apiKey: string | undefined
  try {
    apiKey = await workspaceKey(booking.workspace_id)
    // Has anything happened in the conversation since this reply?
    const conv = await getChatroom(booking.linkedin_account_id, booking.conversation_id, apiKey, 5000)
    if (!conv) return backToApproval('HeyReach no longer has this conversation. Check it in HeyReach.', 502)
    const since = conv.messages.filter((m) => m.at && Date.parse(m.at) > Date.parse(booking.reply_at) + 1000)
    // An earlier press that timed out may have sent it after all.
    const alreadySent = since.find((m) => m.fromUs && norm(m.body) === norm(message))
    if (alreadySent && (booking.mode !== 'google' || !(input.bookingTime || booking.booking_time) || booking.event)) {
      await finish({ status: booking.event ? 'booked' : 'sent', sent_message: message, error: null, decided_by: input.actorId, decided_at: new Date().toISOString() })
      const fresh = await loadBooking(admin, booking.id)
      return fresh ? { ok: true, booking: fresh } : { ok: false, status: 500, error: 'It had already gone. Refresh the page.' }
    }
    if (since.some((m) => m.fromUs)) {
      await finish({ status: 'dismissed', error: 'Already answered from LinkedIn or HeyReach.', decided_by: input.actorId, decided_at: new Date().toISOString() })
      return { ok: false, status: 409, error: 'Someone has already replied to them from LinkedIn or HeyReach, so nothing was sent.' }
    }
    if (since.some((m) => !m.fromUs)) {
      await finish({ status: 'superseded' })
      return { ok: false, status: 409, error: 'They have written again since. Press "Check for new replies" to read the new message.' }
    }
  } catch (err) {
    return backToApproval(`Could not check the conversation in HeyReach: ${errorText(err)}`, 502)
  }

  // The calendar event, when there is a time to book.
  let event = booking.event
  const slot = input.bookingTime || booking.booking_time
  if (booking.mode === 'google' && slot && !event) {
    if (!Number.isFinite(Date.parse(slot.start)) || Date.parse(slot.start) < Date.now()) return backToApproval('That time has passed. Pick another.', 400)
    const adviser = await adviserFor(admin, booking.user_id)
    const tz = adviser.settings.timezone
    try {
      const busy = await busyTimes(booking.user_id, new Date(Date.parse(slot.start) - 60000), new Date(Date.parse(slot.end) + 60000), tz)
      if (!isFree(slot, busy)) return backToApproval(`${formatSlot(slot, tz)} is no longer free in the calendar. Pick another time.`)
      const leadFirst = (booking.lead_name || 'them').split(' ')[0]
      event = await createCallEvent(booking.user_id, {
        bookingId: booking.id,
        summary: `${adviser.senderName.split(' ')[0]} and ${leadFirst}: intro call`,
        description: `Intro call between ${adviser.senderName} and ${booking.lead_name || 'your LinkedIn contact'}.`,
        slot,
        timezone: tz,
        attendeeEmail: input.inviteEmail,
        sendInvite: input.sendInvite,
      })
      await finish({ event, booking_time: slot, lead_email: input.inviteEmail || booking.lead_email })
      console.log(`[CallBooking] Event made for ${booking.lead_name} at ${slot.start}${input.sendInvite && input.inviteEmail ? ', invite sent' : ''}`)
    } catch (err) {
      return backToApproval(err instanceof CalendarNotConnected ? err.message : `Could not add the call to the calendar: ${errorText(err)}`, 502)
    }
  }

  // The LinkedIn message.
  try {
    const reply = await sendInboxMessage({ conversationId: booking.conversation_id, linkedInAccountId: booking.linkedin_account_id, message }, apiKey, 7000)
    if (!reply.ok) {
      const error = `HeyReach did not send the message (${heyReachError(reply)}).${event ? ' The call is in the calendar already.' : ''}`
      await finish({ status: 'failed', error })
      return { ok: false, status: 502, error }
    }
  } catch (err) {
    const error = `HeyReach did not answer in time (${errorText(err)}). Check the conversation in HeyReach before trying again, as it may have gone.${event ? ' The call is in the calendar already.' : ''}`
    await finish({ status: 'failed', error })
    return { ok: false, status: 504, error }
  }

  await finish({ status: event ? 'booked' : 'sent', sent_message: message, error: null, decided_by: input.actorId, decided_at: new Date().toISOString() })
  console.log(`[CallBooking] ${event ? 'Booked' : 'Sent'}: ${booking.lead_name} (${booking.id})`)
  const fresh = await loadBooking(admin, booking.id)
  return fresh ? { ok: true, booking: fresh } : { ok: false, status: 500, error: 'Sent, but could not reload it.' }
}

/** A slot of the adviser's call length from a "YYYY-MM-DDTHH:mm" in their time zone. */
export function slotFromLocal(local: string, minutes: number, tz: string): TimeSlot | null {
  const start = parseLocal(local, tz)
  return start ? slotAt(start, minutes) : null
}

