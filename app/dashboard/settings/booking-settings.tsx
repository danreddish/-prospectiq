'use client'

import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { CALL_LENGTHS, DEFAULT_BOOKING_SETTINGS, type BookingSettings } from '@/lib/call-booking/types'

// v86: Settings > Call booking. How the adviser takes calls when a LinkedIn
// lead says yes: their booking link, or times from their Google Calendar.
// Shown once call booking is switched on for one of their campaigns.

interface GoogleStatus {
  configured: boolean
  connected: boolean
  email: string | null
  problem: string | null
}

const DAYS = [
  { n: 1, label: 'Mon' },
  { n: 2, label: 'Tue' },
  { n: 3, label: 'Wed' },
  { n: 4, label: 'Thu' },
  { n: 5, label: 'Fri' },
  { n: 6, label: 'Sat' },
  { n: 7, label: 'Sun' },
]
const HOURS = Array.from({ length: 25 }, (_, h) => h)
const NOTICE = [
  { h: 0, label: 'No minimum' },
  { h: 2, label: '2 hours' },
  { h: 4, label: '4 hours' },
  { h: 24, label: '1 day' },
  { h: 48, label: '2 days' },
]
const AHEAD = [5, 7, 10, 14, 21]

const hourLabel = (h: number) => (h === 0 || h === 24 ? 'midnight' : h === 12 ? 'midday' : h < 12 ? `${h}am` : `${h - 12}pm`)

export default function BookingSettingsSection() {
  const [loaded, setLoaded] = useState(false)
  const [visible, setVisible] = useState(false)
  const [s, setS] = useState<BookingSettings>(DEFAULT_BOOKING_SETTINGS)
  const [link, setLink] = useState('')
  const [google, setGoogle] = useState<GoogleStatus | null>(null)
  const [saving, setSaving] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)

  useEffect(() => {
    // Coming back from Google.
    const params = new URLSearchParams(window.location.search)
    const calendar = params.get('calendar')
    if (calendar === 'connected') toast.success('Google Calendar connected')
    if (calendar === 'error') toast.error(params.get('calendar_message') || 'Google Calendar was not connected')
    if (calendar === 'not_set_up') toast.error('Google Calendar is not set up in ProspectIQ yet. Use your booking link for now.')
    if (calendar) {
      params.delete('calendar')
      params.delete('calendar_message')
      window.history.replaceState(null, '', `${window.location.pathname}${params.toString() ? `?${params}` : ''}${window.location.hash}`)
    }
    ;(async () => {
      try {
        const res = await fetch('/api/calendar/settings', { cache: 'no-store' })
        const json = await res.json()
        if (!res.ok) throw new Error(json.error || 'Could not load')
        setS(json.settings)
        setLink(json.settings.link_url || '')
        setGoogle(json.google)
        setVisible(!!json.switchedOn)
      } catch {
        setVisible(false)
      } finally {
        setLoaded(true)
      }
    })()
  }, [])

  const set = <K extends keyof BookingSettings>(k: K, v: BookingSettings[K]) => setS((prev) => ({ ...prev, [k]: v }))

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    try {
      const res = await fetch('/api/calendar/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...s, link_url: link.trim() || null }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || 'Could not save')
      setS(json.settings)
      setLink(json.settings.link_url || '')
      toast.success('Call booking saved')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save')
    } finally {
      setSaving(false)
    }
  }

  async function disconnect() {
    if (!window.confirm('Disconnect Google Calendar? ProspectIQ will use your booking link instead until you connect it again.')) return
    setDisconnecting(true)
    try {
      const res = await fetch('/api/calendar/google/disconnect', { method: 'POST' })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || 'Could not disconnect')
      setGoogle(json.google)
      toast.success('Google Calendar disconnected')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not disconnect')
    } finally {
      setDisconnecting(false)
    }
  }

  if (!loaded || !visible) return null

  return (
    <div id="call-booking" className="bg-brand-charcoal-deep rounded-xl border border-brand-charcoal p-6 mb-8 scroll-mt-8">
      <h2 className="text-brand-cream font-display text-lg mb-2">Call booking</h2>
      <p className="text-brand-beige text-sm mb-5">
        When someone in your LinkedIn campaign says yes to a call, ProspectIQ drafts your reply and shows it on the LinkedIn pipeline page. Nothing is sent or booked until you approve it.
      </p>
      <form onSubmit={save} className="space-y-5">
        <fieldset className="space-y-2">
          <legend className="block text-brand-cream text-sm font-medium mb-1.5">How should they book?</legend>
          <label className="flex items-start gap-3 text-sm text-brand-cream cursor-pointer">
            <input type="radio" name="booking-mode" className="w-4 h-4 p-0 mt-0.5" checked={s.mode === 'link'} onChange={() => set('mode', 'link')} />
            <span>
              Send my booking link
              <span className="block text-brand-beige text-xs">Calendly, GHL or any booking page. They pick a time and it lands in your calendar.</span>
            </span>
          </label>
          <label className="flex items-start gap-3 text-sm text-brand-cream cursor-pointer">
            <input type="radio" name="booking-mode" className="w-4 h-4 p-0 mt-0.5" checked={s.mode === 'google'} onChange={() => set('mode', 'google')} />
            <span>
              Offer two times from my Google Calendar
              <span className="block text-brand-beige text-xs">ProspectIQ checks when you are free and offers two times. When they pick one, you approve and it goes in your diary with a Google Meet link.</span>
            </span>
          </label>
        </fieldset>

        <div>
          <label className="block text-brand-cream text-sm font-medium mb-1.5">Booking link</label>
          <input type="url" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://calendly.com/your-name/30min" className="w-full" />
          <p className="text-brand-beige text-xs mt-1">
            {s.mode === 'google' ? 'Optional. Used if your calendar can\'t be reached or has no free times.' : 'Sent to anyone who says yes.'}
          </p>
        </div>

        {s.mode === 'google' && (
          <div className="space-y-4 border-t border-brand-charcoal pt-4">
            <div>
              <p className="text-brand-cream text-sm font-medium mb-1.5">Google Calendar</p>
              {!google?.configured ? (
                <p className="text-amber-400 text-sm">Google Calendar isn&apos;t set up in ProspectIQ yet. Use your booking link for now.</p>
              ) : google.connected ? (
                <div className="flex flex-wrap items-center gap-3">
                  <p className="text-brand-cream text-sm">Connected{google.email ? ` as ${google.email}` : ''}</p>
                  <button type="button" onClick={disconnect} disabled={disconnecting} className="btn-secondary text-xs px-3 py-1.5">
                    {disconnecting ? 'Disconnecting...' : 'Disconnect'}
                  </button>
                </div>
              ) : (
                <a href="/api/calendar/google/connect" className="btn-primary text-sm inline-block">
                  Connect Google Calendar
                </a>
              )}
              {google?.problem && <p className="text-amber-400 text-xs mt-2">{google.problem}</p>}
              <p className="text-brand-beige text-xs mt-2">ProspectIQ only sees when you are busy, not what your events are, and only adds calls you approve.</p>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <label className="block text-brand-cream text-sm font-medium">
                Call length
                <select value={s.minutes} onChange={(e) => set('minutes', Number(e.target.value))} className="w-full mt-1.5 text-sm">
                  {CALL_LENGTHS.map((m) => (
                    <option key={m} value={m}>
                      {m} minutes
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-brand-cream text-sm font-medium">
                Earliest offered
                <select value={s.notice_hours} onChange={(e) => set('notice_hours', Number(e.target.value))} className="w-full mt-1.5 text-sm">
                  {NOTICE.map((n) => (
                    <option key={n.h} value={n.h}>
                      {n.h === 0 ? n.label : `${n.label} from now`}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div>
              <p className="text-brand-cream text-sm font-medium mb-1.5">Days you take calls</p>
              <div className="flex flex-wrap gap-3">
                {DAYS.map((d) => (
                  <label key={d.n} className="flex items-center gap-1.5 text-sm text-brand-cream">
                    <input
                      type="checkbox"
                      className="w-4 h-4 p-0"
                      checked={s.weekdays.includes(d.n)}
                      onChange={(e) => set('weekdays', e.target.checked ? [...s.weekdays, d.n].sort() : s.weekdays.filter((x) => x !== d.n))}
                    />
                    {d.label}
                  </label>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-4">
              <label className="block text-brand-cream text-sm font-medium">
                From
                <select value={s.start_hour} onChange={(e) => set('start_hour', Number(e.target.value))} className="w-full mt-1.5 text-sm">
                  {HOURS.slice(0, 24).map((h) => (
                    <option key={h} value={h}>
                      {hourLabel(h)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-brand-cream text-sm font-medium">
                Until
                <select value={s.end_hour} onChange={(e) => set('end_hour', Number(e.target.value))} className="w-full mt-1.5 text-sm">
                  {HOURS.slice(1).map((h) => (
                    <option key={h} value={h}>
                      {hourLabel(h)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-brand-cream text-sm font-medium">
                Look ahead
                <select value={s.days_ahead} onChange={(e) => set('days_ahead', Number(e.target.value))} className="w-full mt-1.5 text-sm">
                  {AHEAD.map((d) => (
                    <option key={d} value={d}>
                      {d} days
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="text-brand-beige text-xs">Times are UK time.</p>
          </div>
        )}

        <button type="submit" className="btn-primary text-sm" disabled={saving || s.weekdays.length === 0}>
          {saving ? 'Saving...' : 'Save call booking'}
        </button>
      </form>
    </div>
  )
}
