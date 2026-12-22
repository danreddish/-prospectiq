import { NextResponse } from 'next/server'
import { createAdminClient, createClient } from '@/lib/supabase/server'
import { isAdmin } from '@/lib/admin'
import { BOOKING_COLUMNS, enabledGrants } from '@/lib/call-booking/process'
import { bookingSettingsFrom } from '@/lib/call-booking/types'
import { googleCalendarStatus } from '@/lib/google-calendar'

export const dynamic = 'force-dynamic'

// v86: calls waiting for approval, plus the last two weeks' decisions.
// Advisers see their own; admins see everyone's (Dan runs client campaigns).

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } }

export async function GET() {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401, ...NO_STORE })
  const admin = isAdmin(user.email)
  const db = createAdminClient()

  const grants = await enabledGrants(db, admin ? {} : { userId: user.id })
  if (grants.length === 0) return NextResponse.json({ enabled: false, admin, waiting: [], recent: [] }, NO_STORE)

  const since = new Date(Date.now() - 14 * 86400000).toISOString()
  let waitingQ = db.from('call_bookings').select(BOOKING_COLUMNS).in('status', ['to_approve', 'sending', 'failed']).order('reply_at', { ascending: false }).limit(50)
  let recentQ = db.from('call_bookings').select(BOOKING_COLUMNS).in('status', ['sent', 'booked', 'dismissed']).gte('updated_at', since).order('updated_at', { ascending: false }).limit(30)
  if (!admin) {
    waitingQ = waitingQ.eq('user_id', user.id)
    recentQ = recentQ.eq('user_id', user.id)
  }
  const [waitingRes, recentRes] = await Promise.all([waitingQ, recentQ])
  if (waitingRes.error) return NextResponse.json({ error: waitingRes.error.message }, { status: 500, ...NO_STORE })

  // Who each call is for, and how they take calls, so the card can say.
  const rows = [...(waitingRes.data || []), ...(recentRes.data || [])]
  const userIds = Array.from(new Set([...rows.map((r) => r.user_id as string), ...grants.map((g) => g.userId)]))
  const { data: profiles } = await db.from('profiles').select('id, email, full_name, sender_name, booking_settings').in('id', userIds)
  const advisers: Record<string, { name: string; mode: string; link: boolean; minutes: number; timezone: string; google: boolean; googleProblem: string | null }> = {}
  await Promise.all(
    (profiles || []).map(async (p) => {
      const s = bookingSettingsFrom(p.booking_settings)
      const google = s.mode === 'google' ? await googleCalendarStatus(p.id as string) : null
      advisers[p.id as string] = {
        name: (p.full_name as string | null) || (p.sender_name as string | null) || (p.email as string),
        mode: s.mode,
        link: !!s.link_url,
        minutes: s.minutes,
        timezone: s.timezone,
        google: !!google?.connected,
        googleProblem: google?.problem || null,
      }
    })
  )

  return NextResponse.json(
    {
      enabled: true,
      admin,
      waiting: waitingRes.data || [],
      recent: recentRes.data || [],
      advisers,
      campaigns: grants.map((g) => ({ userId: g.userId, campaignId: g.campaignId, workspaceId: g.workspaceId, name: g.campaignName })),
    },
    NO_STORE
  )
}
