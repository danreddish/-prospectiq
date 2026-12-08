import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createAdminClient, createClient } from '@/lib/supabase/server'
import { isAdmin } from '@/lib/admin'
import { enabledGrants } from '@/lib/call-booking/process'
import { CALL_LENGTHS, bookingSettingsFrom, cleanBookingLink } from '@/lib/call-booking/types'
import { googleCalendarStatus } from '@/lib/google-calendar'

export const dynamic = 'force-dynamic'

// v86: how the signed-in adviser takes calls when a LinkedIn lead says yes.

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } }

const Body = z.object({
  mode: z.enum(['link', 'google']),
  link_url: z.string().max(500).nullable().optional(),
  minutes: z.number().int().refine((n) => CALL_LENGTHS.includes(n)),
  start_hour: z.number().int().min(0).max(23),
  end_hour: z.number().int().min(1).max(24),
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  notice_hours: z.number().int().min(0).max(168),
  days_ahead: z.number().int().min(2).max(30),
})

export async function GET() {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401, ...NO_STORE })
  const [{ data: profile }, google, grants] = await Promise.all([
    supabase.from('profiles').select('booking_settings').eq('id', user.id).single(),
    googleCalendarStatus(user.id),
    enabledGrants(createAdminClient(), { userId: user.id }),
  ])
  return NextResponse.json(
    { settings: bookingSettingsFrom(profile?.booking_settings), google, switchedOn: grants.length > 0 || isAdmin(user.email) },
    NO_STORE
  )
}

export async function POST(req: NextRequest) {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401, ...NO_STORE })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Some of the call settings are not valid.' }, { status: 400, ...NO_STORE })
  const b = parsed.data
  const link = cleanBookingLink(b.link_url)
  if (b.link_url && b.link_url.trim() && !link) return NextResponse.json({ error: 'The booking link needs to be a full https address.' }, { status: 400, ...NO_STORE })
  if (b.mode === 'link' && !link) return NextResponse.json({ error: 'Add your booking link, or choose Google Calendar.' }, { status: 400, ...NO_STORE })
  if (b.end_hour - b.start_hour < 1) return NextResponse.json({ error: 'The last hour needs to be after the first.' }, { status: 400, ...NO_STORE })
  const settings = bookingSettingsFrom({ ...b, link_url: link, timezone: 'Europe/London' })
  const { error } = await supabase.from('profiles').update({ booking_settings: settings }).eq('id', user.id)
  if (error) {
    const missing = /booking_settings/.test(error.message)
    return NextResponse.json({ error: missing ? 'Run migration 013 in Supabase first.' : error.message }, { status: 500, ...NO_STORE })
  }
  return NextResponse.json({ ok: true, settings }, NO_STORE)
}
