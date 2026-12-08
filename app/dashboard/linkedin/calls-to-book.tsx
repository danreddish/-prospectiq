'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { INTENT_LABELS, type CallBooking, type ReplyIntent } from '@/lib/call-booking/types'
import { formatSlot, toLocalInput } from '@/lib/call-booking/slots'

// v86: "Calls to book" on the LinkedIn pipeline page. Each lead who has said
// yes to a call waits here with a drafted reply. Approving sends it (and,
// with Google Calendar, books the call). Nothing goes out before that.

interface Adviser {
  name: string
  mode: string
  link: boolean
  minutes: number
  timezone: string
  google: boolean
  googleProblem: string | null
}

interface BookingsData {
  enabled: boolean
  admin?: boolean
  waiting?: CallBooking[]
  recent?: CallBooking[]
  advisers?: Record<string, Adviser>
  error?: string
}

const UK = 'Europe/London'

function ago(iso: string): string {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} min ago`
  const hours = Math.round(mins / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.round(hours / 24)
  return `${days} day${days === 1 ? '' : 's'} ago`
}

function outcomeLine(b: CallBooking, tz: string): string {
  if (b.status === 'booked') return b.booking_time ? `Booked for ${formatSlot(b.booking_time, tz)}` : 'Booked'
  if (b.status === 'dismissed') return b.error ? `Dismissed: ${b.error}` : 'Dismissed'
  if (b.slots?.length) return `Offered ${b.slots.map((x) => formatSlot(x, tz)).join(' or ')}`
  if (b.mode === 'link') return 'Booking link sent'
  return 'Reply sent'
}

function BookingCard({ b, adviser, admin, onDone }: { b: CallBooking; adviser: Adviser | undefined; admin: boolean; onDone: () => void }) {
  const tz = adviser?.timezone || UK
  const [message, setMessage] = useState(b.draft || '')
  const [time, setTime] = useState(b.booking_time ? toLocalInput(new Date(b.booking_time.start), tz) : '')
  const [email, setEmail] = useState(b.lead_email || '')
  const [sendInvite, setSendInvite] = useState(!!b.lead_email)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const booking = b.mode === 'google' && !!b.booking_time
  const intent = b.intent !== 'unread' ? INTENT_LABELS[b.intent as ReplyIntent] : 'Reply'
  const first = (b.lead_name || 'them').split(' ')[0]
  const emailOk = !email.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
  // A press that never finished (the page or the connection dropped).
  const stuck = b.status === 'sending' && Date.now() - Date.parse(b.updated_at) > 2 * 60 * 1000
  const sending = b.status === 'sending' && !stuck

  async function act(action: 'approve' | 'dismiss') {
    setBusy(true)
    try {
      const res = await fetch(`/api/call-bookings/${b.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          action === 'dismiss'
            ? { action }
            : {
                action,
                message,
                booking_time_local: booking ? time : null,
                invite_email: booking ? email.trim() || null : undefined,
                send_invite: booking ? sendInvite && !!email.trim() : undefined,
              }
        ),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || 'Something went wrong')
      toast.success(action === 'dismiss' ? 'Dismissed' : booking ? `Booked and sent to ${first}` : `Sent to ${first}`)
      onDone()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Something went wrong')
      setConfirming(false)
      onDone()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="border border-brand-charcoal rounded-lg p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          {b.lead_profile_url ? (
            <a href={b.lead_profile_url} target="_blank" rel="noopener noreferrer" className="text-brand-cream font-semibold hover:text-brand-rose-gold">
              {b.lead_name || 'LinkedIn lead'}
            </a>
          ) : (
            <span className="text-brand-cream font-semibold">{b.lead_name || 'LinkedIn lead'}</span>
          )}
          <p className="text-brand-beige text-xs">
            {[b.lead_company, admin && adviser ? `for ${adviser.name}` : null, `replied ${ago(b.reply_at)}`].filter(Boolean).join(' · ')}
          </p>
        </div>
        <span className="inline-block border border-brand-rose-gold/60 text-brand-cream rounded-full px-2 py-0.5 text-xs" title={b.reading ? `${Math.round(b.reading.confidence * 100)}% sure` : undefined}>
          {intent}
        </span>
      </div>

      <blockquote className="border-l-2 border-brand-rose-gold/60 pl-3 text-brand-cream text-sm whitespace-pre-wrap">{b.reply_text}</blockquote>

      {b.reading?.note && <p className="text-amber-400 text-xs">{b.reading.note}</p>}
      {b.error && <p className="text-red-400 text-xs">{b.error}</p>}
      {stuck && <p className="text-amber-400 text-xs">This was being sent when something went wrong. Pressing approve again checks the conversation first, so it won&apos;t go twice.</p>}

      <div className="text-brand-beige text-xs">
        {booking ? (
          'Approving puts the call in the calendar and sends this message.'
        ) : b.mode === 'google' && b.slots?.length ? (
          <>Offers {b.slots.map((x) => formatSlot(x, tz)).join(' or ')}. When {first} picks one, it comes back here to book.</>
        ) : b.mode === 'link' ? (
          'Sends the booking link. They pick a time and it lands in the calendar.'
        ) : (
          'Asks them for a time.'
        )}
      </div>

      {booking && (
        <div className="grid sm:grid-cols-2 gap-3">
          <label className="text-brand-beige text-xs flex flex-col gap-1">
            Call time (UK)
            <input type="datetime-local" value={time} step={900} onChange={(e) => setTime(e.target.value)} className="text-sm py-1.5 px-2" />
          </label>
          <label className="text-brand-beige text-xs flex flex-col gap-1">
            Their email for the invite
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Not known yet" className="text-sm py-1.5 px-2" />
          </label>
          <label className="text-brand-cream text-xs flex items-center gap-2 sm:col-span-2">
            <input type="checkbox" className="w-4 h-4 p-0" checked={sendInvite && !!email.trim()} disabled={!email.trim()} onChange={(e) => setSendInvite(e.target.checked)} />
            Email {first} a calendar invite with a Google Meet link
          </label>
          {time && b.booking_time && time !== toLocalInput(new Date(b.booking_time.start), tz) && (
            <p className="text-amber-400 text-xs sm:col-span-2">You changed the time. Change it in the message too.</p>
          )}
        </div>
      )}

      <label className="block">
        <span className="text-brand-beige text-xs">Message to {first} on LinkedIn</span>
        <textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={Math.min(8, Math.max(3, message.split('\n').length + 1))} className="w-full mt-1 text-sm" />
      </label>

      {confirming ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-brand-cream text-sm">{booking ? `Book the call and send this to ${first} now?` : `Send this to ${first} on LinkedIn now?`}</p>
          <button onClick={() => act('approve')} disabled={busy} className="btn-primary text-xs px-3 py-1.5">
            {busy ? 'Sending...' : 'Yes, send'}
          </button>
          <button onClick={() => setConfirming(false)} disabled={busy} className="btn-secondary text-xs px-3 py-1.5">
            Cancel
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <button onClick={() => setConfirming(true)} disabled={busy || !message.trim() || (booking && (!time || !emailOk)) || sending} className="btn-primary text-xs px-3 py-1.5">
            {sending ? 'Sending...' : booking ? 'Approve, book and send' : 'Approve and send'}
          </button>
          <button onClick={() => act('dismiss')} disabled={busy || sending} className="btn-secondary text-xs px-3 py-1.5">
            Dismiss
          </button>
          {b.lead_profile_url && (
            <a href={b.lead_profile_url} target="_blank" rel="noopener noreferrer" className="text-brand-beige text-xs hover:text-brand-rose-gold">
              Open their profile
            </a>
          )}
        </div>
      )}
    </div>
  )
}

export default function CallsToBook() {
  const [data, setData] = useState<BookingsData | null>(null)
  const [checking, setChecking] = useState(false)
  const [showRecent, setShowRecent] = useState(false)
  const [autoChecked, setAutoChecked] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/call-bookings', { cache: 'no-store' })
      const json = (await res.json()) as BookingsData
      setData(res.ok ? json : { enabled: false, error: json.error })
    } catch {
      setData({ enabled: false })
    }
  }, [])

  async function check(quiet = false) {
    setChecking(true)
    let read = 0
    let toApprove = 0
    try {
      // A few replies per request; keep going while there are more.
      for (let i = 0; i < 6; i++) {
        const res = await fetch('/api/call-bookings/check', { method: 'POST' })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(json.error || 'Could not check for replies')
        read += json.read || 0
        toApprove += json.toApprove || 0
        if (json.problems?.length && !quiet) toast.error(json.problems[0])
        if (!json.more) break
      }
      if (toApprove) toast.success(`${toApprove} new ${toApprove === 1 ? 'call' : 'calls'} to approve`)
      else if (!quiet) toast.success(read ? `${read} new ${read === 1 ? 'reply' : 'replies'} read, none about a call` : 'No new replies')
    } catch (err) {
      if (!quiet) toast.error(err instanceof Error ? err.message : 'Could not check for replies')
    } finally {
      setChecking(false)
      load()
    }
  }

  useEffect(() => {
    load()
  }, [load])

  // Opening the page also picks up, quietly, any reply the webhook missed.
  const enabled = !!data?.enabled
  useEffect(() => {
    if (enabled && !autoChecked) {
      setAutoChecked(true)
      check(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, autoChecked])

  if (!data?.enabled) return null
  const waiting = data.waiting || []
  const recent = data.recent || []
  const advisers = data.advisers || {}
  const admin = !!data.admin
  const setupProblems = Object.entries(advisers)
    .filter(([, a]) => (a.mode === 'google' && !a.google && !a.link) || (a.mode === 'link' && !a.link))
    .map(([, a]) => a.name)

  return (
    <section className="border border-brand-rose-gold/40 rounded-lg p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-brand-cream font-semibold">Calls to book {waiting.length > 0 && <span className="text-brand-rose-gold">({waiting.length})</span>}</h2>
          <p className="text-brand-beige text-xs mt-1">People who said yes to a call. Check the reply, edit if you like, then approve. Nothing is sent until you do.</p>
        </div>
        <button onClick={() => check()} disabled={checking} className="btn-secondary text-xs px-3 py-1.5">
          {checking ? 'Checking...' : 'Check for new replies'}
        </button>
      </div>

      {setupProblems.length > 0 && (
        <p className="text-amber-400 text-xs mt-3">
          {admin ? `${setupProblems.join(', ')} ${setupProblems.length === 1 ? 'has' : 'have'} no booking link or calendar set up, so replies ask for a time instead.` : 'No booking link or calendar set up yet, so replies ask for a time instead.'}{' '}
          {!admin && (
            <Link href="/dashboard/settings#call-booking" className="underline">
              Set it up
            </Link>
          )}
        </p>
      )}

      <div className="mt-4 space-y-4">
        {waiting.length === 0 ? (
          <p className="text-brand-beige text-sm">Nothing waiting. When someone says yes, it shows here.</p>
        ) : (
          waiting.map((b) => <BookingCard key={`${b.id}-${b.updated_at}`} b={b} adviser={advisers[b.user_id]} admin={admin} onDone={load} />)
        )}
      </div>

      {recent.length > 0 && (
        <div className="mt-4">
          <button onClick={() => setShowRecent(!showRecent)} className="text-brand-beige text-xs hover:text-brand-rose-gold">
            {showRecent ? 'Hide' : 'Show'} the last two weeks ({recent.length})
          </button>
          {showRecent && (
            <ul className="mt-2 divide-y divide-brand-charcoal border border-brand-charcoal rounded-lg">
              {recent.map((b) => (
                <li key={b.id} className="p-3 text-sm flex flex-wrap justify-between gap-2">
                  <span className="text-brand-cream">
                    {b.lead_name}
                    {admin && advisers[b.user_id] ? <span className="text-brand-beige text-xs"> · for {advisers[b.user_id].name}</span> : null}
                  </span>
                  <span className="text-brand-beige text-xs">
                    {outcomeLine(b, advisers[b.user_id]?.timezone || UK)}
                    {b.event?.link && (
                      <>
                        {' · '}
                        <a href={b.event.link} target="_blank" rel="noopener noreferrer" className="hover:text-brand-rose-gold">
                          Open in calendar
                        </a>
                      </>
                    )}
                    {b.decided_at ? ` · ${ago(b.decided_at)}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}
